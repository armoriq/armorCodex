import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handlePermissionRequest, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { planOf } from "./helpers/plan.mjs";

const PLAN_ID = randomUUID();
const SESSION = "sess-blocked";
const PLAN = planOf("inspect", [{ action: "Bash", arguments: { command: "touch /etc/outside" } }]);

async function setup({ mode = "enforce", withPlan = true, rules = [] } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-blocked-"));
  const config = {
    mode,
    dataDir,
    policyFile: path.join(dataDir, "policy.json"),
    runtimeFile: path.join(dataDir, "runtime.json"),
    apiKey: "ak_test_blockedrow000000000000000000",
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
  const token = { planId: PLAN_ID, expiresAt: Math.floor(Date.now() / 1000) + 600, plan: PLAN };
  const sessions = withPlan ? { [SESSION]: { intentTokenRaw: JSON.stringify(token), plan: PLAN } } : {};
  await writeFile(config.runtimeFile, JSON.stringify({ sessions }));
  if (rules.length) {
    await writeFile(config.policyFile, JSON.stringify({ version: 1, policy: { rules }, history: [] }));
  }
  return config;
}

const preToolUse = (config, toolName, toolInput = {}) =>
  handlePreToolUse({ hook_event_name: "PreToolUse", session_id: SESSION, tool_name: toolName, tool_input: toolInput }, config);

test("a tool outside the plan is denied and leaves one blocked row linked to the plan", async () => {
  const config = await setup();
  const decision = await preToolUse(config, "mcp__serena__get_current_config");
  assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny");
  const rows = queuedRows(config.dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "blocked");
  assert.equal(rows[0].tool, "mcp__serena__get_current_config");
  assert.equal(rows[0].plan_id, PLAN_ID);
  assert.equal(rows[0].session_id, SESSION);
  assert.equal(rows[0].step_index, null);
  assert.match(rows[0].error_message, /not in plan/);
  assert.equal(rows[0].token, undefined);
});

test("a policy deny leaves a blocked row at the planned step", async () => {
  const config = await setup({ rules: [{ id: "no-bash", action: "deny", tool: "Bash" }] });
  const decision = await preToolUse(config, "Bash", { command: "ls" });
  assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny");
  const rows = queuedRows(config.dataDir);
  assert.deepEqual(rows.map((row) => [row.status, row.step_index]), [["blocked", 0]]);
});

test("a deny with no plan registered leaves a blocked row without a plan id", async () => {
  const config = await setup({ withPlan: false });
  await preToolUse(config, "Bash", { command: "ls" });
  const rows = queuedRows(config.dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "blocked");
  assert.equal(rows[0].plan_id, undefined);
  assert.match(rows[0].error_message, /intent plan missing/);
});

test("monitor mode denies nothing and writes no blocked row", async () => {
  const config = await setup({ mode: "monitor" });
  assert.equal(await preToolUse(config, "mcp__serena__get_current_config"), null);
  assert.deepEqual(queuedRows(config.dataDir), []);
});

test("a PermissionRequest the policy denies leaves one blocked row, like a PreToolUse deny", async () => {
  const config = await setup({ rules: [{ id: "no-bash", action: "deny", tool: "Bash" }] });
  const decision = await handlePermissionRequest(
    {
      hook_event_name: "PermissionRequest",
      session_id: SESSION,
      tool_name: "Bash",
      tool_input: { command: "touch /etc/outside", description: "May I run touch outside the workspace?" }
    },
    config
  );
  assert.equal(decision?.hookSpecificOutput?.decision?.behavior, "deny");
  const rows = queuedRows(config.dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "blocked");
  assert.equal(rows[0].tool, "Bash");
  assert.equal(rows[0].plan_id, PLAN_ID);
  assert.equal(rows[0].step_index, 0);
  assert.equal(rows[0].error_message, decision.hookSpecificOutput.decision.message);
  assert.equal(rows[0].input.command, "touch /etc/outside");
  assert.equal(rows[0].input.armoriq_plan, undefined);
  assert.equal(rows[0].input.armoriq_policy.source, "local");
  assert.equal(rows[0].input.armoriq_policy.rule_id, "no-bash");
});

test("a PermissionRequest the policy allows writes no row", async () => {
  const config = await setup();
  const decision = await handlePermissionRequest(
    { hook_event_name: "PermissionRequest", session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" } },
    config
  );
  assert.equal(decision, null);
  assert.deepEqual(queuedRows(config.dataDir), []);
});
