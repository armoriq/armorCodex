import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handlePostToolUse, handlePreToolUse, handleSessionEnd, handleUserPromptSubmit } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { planOf } from "./helpers/plan.mjs";

const SESSION = "sess-plan-check";
const PLAN = planOf("inspect", [
  { action: "Bash", arguments: { command: "ls" } },
  { action: "web__run", arguments: { q: "x" } },
  { action: "mcp__claims__lookup", arguments: { id: 7 } }
]);

async function setup({ mode = "enforce", planCheck }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-plan-check-"));
  const config = {
    mode,
    dataDir,
    policyFile: path.join(dataDir, "policy.json"),
    runtimeFile: path.join(dataDir, "runtime.json"),
    apiKey: "ak_test_plancheck00000000000000000000",
    auditEnabled: true,
    useSdkIntent: false,
    intentRequired: true,
    llmId: "openai-codex",
    mcpName: "codex",
    userId: "user-login",
    agentId: "codex",
    debug: false,
    sanitize: { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 }
  };
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const token = { planId: randomUUID(), expiresAt, plan: PLAN, planCheck };
  const session = { plan: PLAN, intentTokenRaw: JSON.stringify(token), expiresAt, planCheck };
  await writeFile(config.runtimeFile, JSON.stringify({ sessions: { [SESSION]: { ...session, updatedAt: expiresAt - 600 } } }));
  return config;
}

const preToolUse = (config, toolName, toolInput = {}) =>
  handlePreToolUse({ hook_event_name: "PreToolUse", session_id: SESSION, tool_name: toolName, tool_input: toolInput }, config);
const decisionOf = (output) => output?.hookSpecificOutput?.permissionDecision ?? "allow";

const blocksBash = (validated) => ({
  validated,
  allowedTools: ["Read", "webrun"],
  deniedTools: ["Bash"],
  deniedReasons: ["Bash: block:no-shell"],
  defaultEnforcementAction: "block"
});

test("enforce mode denies a tool the plan check lists, even when the check passed, and leaves a blocked row", async () => {
  const config = await setup({ planCheck: blocksBash(true) });
  const decision = await preToolUse(config, "Bash", { command: "ls" });
  assert.equal(decisionOf(decision), "deny");
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /ArmorIQ plan check denied Bash \(block:no-shell\)/);
  assert.equal(decisionOf(await preToolUse(config, "webrun", { q: "x" })), "allow");
  assert.deepEqual((queuedRows(config.dataDir)).map((row) => [row.status, row.tool]), [["blocked", "Bash"]]);
});

test("enforce mode denies a listed tool when the check did not validate", async () => {
  const config = await setup({ planCheck: { ...blocksBash(false), deniedReasons: ["Bash: agent_unresolved"] } });
  const decision = await preToolUse(config, "Bash", { command: "ls" });
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /plan check denied Bash \(agent_unresolved\)/);
});

// regression: #403
test("enforce mode denies an MCP tool the plan check lists by the step's tool name", async () => {
  const planCheck = { validated: true, deniedTools: ["lookup"], deniedReasons: ["lookup: block:claims#0"] };
  const decision = await preToolUse(await setup({ planCheck }), "mcp__claims__lookup", { id: 7 });
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /plan check denied mcp__claims__lookup \(block:claims#0\)/);
});

test("monitor mode allows a listed tool, logs it, and its row records the plan check verdict as not enforced", async (t) => {
  const stderr = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const config = await setup({ mode: "monitor", planCheck: blocksBash(true) });
  const before = Date.now();
  assert.equal(
    decisionOf(await handlePreToolUse(
      { hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call_1" },
      config
    )),
    "allow"
  );
  t.mock.restoreAll();
  assert.match(stderr.join(""), /\[armorcodex\] monitor mode: ArmorIQ plan check denied Bash \(block:no-shell\); allowing it/);
  assert.deepEqual(queuedRows(config.dataDir), []);
  const logPath = path.join(config.dataDir, "monitor.jsonl");
  const [entry, ...rest] = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rest, []);
  assert.ok(entry.at >= before);
  assert.deepEqual(
    { ...entry, at: 0 },
    { at: 0, session_id: SESSION, tool: "Bash", tool_use_id: "call_1", reason: "ArmorIQ plan check denied Bash (block:no-shell)" }
  );
  assert.equal((await stat(logPath)).mode & 0o777, 0o600);

  await handlePostToolUse(
    { hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call_1", tool_response: "ok" },
    config
  );
  const rows = queuedRows(config.dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "success");
  assert.deepEqual(rows[0].input.armoriq_policy, {
    source: "default",
    verdict: "block",
    enforced: false,
    unenforced_reasons: ["ArmorIQ plan check denied Bash (block:no-shell)"]
  });
});

test("a monitor-mode call the plan check allows carries no unenforced verdict", async () => {
  const config = await setup({ mode: "monitor", planCheck: blocksBash(true) });
  await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "webrun", tool_input: { q: "x" }, tool_use_id: "call_2" },
    config
  );
  await handlePostToolUse(
    { hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "webrun", tool_input: { q: "x" }, tool_use_id: "call_2", tool_response: "ok" },
    config
  );
  const [row] = queuedRows(config.dataDir);
  assert.deepEqual(row.input.armoriq_policy, { source: "default" });
});

test("ArmorCodex's own tools and the read-only tools stay allowed even when the plan check lists them", async () => {
  const config = await setup({
    planCheck: { ...blocksBash(true), deniedTools: ["mcp__armorcodex_policy__register_intent_plan", "Read"] }
  });
  assert.equal(decisionOf(await preToolUse(config, "mcp__armorcodex_policy__register_intent_plan")), "allow");
  assert.equal(decisionOf(await preToolUse(config, "Read", { path: "a" })), "allow");
});

test("enforce mode denies a planned call once the session's token expired", async () => {
  const config = await setup({ planCheck: null });
  const state = JSON.parse(await readFile(config.runtimeFile, "utf8"));
  const session = state.sessions[SESSION];
  session.expiresAt = Math.floor(Date.now() / 1000) - 5;
  session.intentTokenRaw = JSON.stringify({ ...JSON.parse(session.intentTokenRaw), expiresAt: session.expiresAt });
  for (const plan of [session.plan, undefined]) {
    session.plan = plan;
    await writeFile(config.runtimeFile, JSON.stringify(state));
    const decision = await preToolUse({ ...config, intentRequired: false }, "Bash", { command: "ls" });
    assert.equal(decisionOf(decision), "deny");
    assert.match(decision.hookSpecificOutput.permissionDecisionReason, /intent token expired\. Call register_intent_plan/);
  }
});

// regression: #408
test("a session whose token expired hours ago keeps its plan and its turn count, and still has to register", async () => {
  const config = { ...(await setup({ planCheck: null })), intentRequired: false };
  const state = JSON.parse(await readFile(config.runtimeFile, "utf8"));
  const now = Math.floor(Date.now() / 1000);
  Object.assign(state.sessions[SESSION], { expiresAt: now - 7200, updatedAt: now - 7200, turn: 4, keeper: { generation: 1 } });
  await writeFile(config.runtimeFile, JSON.stringify(state));
  await handleUserPromptSubmit({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: "go on" }, config);
  const session = JSON.parse(await readFile(config.runtimeFile, "utf8")).sessions[SESSION];
  assert.deepEqual([session.turn, session.intentTokenRaw, session.keeper], [5, "", undefined]);
  assert.equal(decisionOf(await preToolUse(config, "apply_patch", { command: "x" })), "deny");
});

// regression: #408
test("a session that ended, or was idle for days, goes on with its turn count when Codex resumes it", async () => {
  const days = 86_400;
  for (const [idle, ended, turn] of [[0, true, 5], [3 * days, false, 5], [40 * days, false, 1]]) {
    const config = await setup({ planCheck: null });
    const read = async () => JSON.parse(await readFile(config.runtimeFile, "utf8"));
    const state = await read();
    Object.assign(state.sessions[SESSION], { turn: 4, updatedAt: Math.floor(Date.now() / 1000) - idle });
    await writeFile(config.runtimeFile, JSON.stringify(state));
    const end = { hook_event_name: "SessionEnd", session_id: ended ? SESSION : "another-session" };
    await handleSessionEnd(end, config);
    assert.equal((await read()).sessions[SESSION]?.plan, undefined);
    await handleUserPromptSubmit({ hook_event_name: "UserPromptSubmit", session_id: SESSION, prompt: "go on" }, config);
    assert.equal((await read()).sessions[SESSION].turn, turn);
  }
});
