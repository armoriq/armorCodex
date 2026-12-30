import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handlePostToolUse, handlePostToolUseFailure, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { fitAuditRow } from "../plugins/armorcodex/scripts/lib/audit-row.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { planOf } from "./helpers/plan.mjs";

const QUEUE_LINE_CAP = 4000;
const PLAN_ID = randomUUID();
const SESSION = "sess-audit";
const LONG_COMMAND = `echo ${"x".repeat(3000)}`;
const PLAN = planOf("inspect", [
  { action: "Bash", arguments: { command: "ls" } },
  { action: "Read", arguments: { file_path: "x" } },
  { action: "Bash", arguments: { command: LONG_COMMAND } }
]);

function sdkIntentToken() {
  return {
    planId: PLAN_ID,
    planHash: "plan-hash",
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    rawToken: { plan: PLAN, plan_id: PLAN_ID },
    jwtToken: `eyJhbGciOiJFUzI1NiJ9.${"a".repeat(16_200)}.sig`
  };
}

async function setup() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-audit-row-"));
  const config = {
    mode: "enforce",
    dataDir,
    policyFile: path.join(dataDir, "policy.json"),
    runtimeFile: path.join(dataDir, "runtime.json"),
    apiKey: "ak_test_auditrow0000000000000000000",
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
  await writeFile(
    config.runtimeFile,
    JSON.stringify({ sessions: { [SESSION]: { intentTokenRaw: JSON.stringify(sdkIntentToken()), plan: PLAN } } })
  );
  return config;
}

const post = (config, extra) =>
  handlePostToolUse(
    { hook_event_name: "PostToolUse", session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { ok: true }, ...extra },
    config
  );

test("audit rows reference the plan by id and carry no token, so a 16 KB token still ships", async () => {
  const config = await setup();
  assert.ok(JSON.stringify(sdkIntentToken()).length > 16_000);
  await post(config);
  await handlePostToolUseFailure(
    { hook_event_name: "PostToolUseFailure", session_id: SESSION, tool_name: "Read", tool_input: { file_path: "x" }, error: "missing" },
    config
  );
  const rows = queuedRows(config.dataDir);
  assert.deepEqual(rows.map((row) => [row.tool, row.status, row.step_index]), [["Bash", "success", 0], ["Read", "failed", 1]]);
  for (const row of rows) {
    assert.equal(row.token, undefined);
    assert.equal(row.plan_id, PLAN_ID);
    assert.equal(row.session_id, SESSION);
    assert.equal(row.user_id, "user-login");
    assert.equal(row.agent_id, "codex");
    assert.equal(row.client_id, "codex");
    assert.ok(Buffer.byteLength(JSON.stringify(row)) <= QUEUE_LINE_CAP);
  }
});

// regression: #403
test("a call whose arguments the plan does not cover is recorded with the step and the argument's name", async () => {
  const rows = [
    [{ command: "ls" }, 0, undefined],
    [{ command: LONG_COMMAND }, 2, undefined],
    [{ command: "ls", description: "list" }, 0, undefined],
    [{ command: "cat secret-plan" }, 0, { reason: "argument_mismatch", step: 0, argument: "command" }],
    [{ command: `cat ${"y".repeat(3000)}` }, 0, { reason: "argument_mismatch", step: 0, argument: "command" }, "x".repeat(3000)],
    [{ command: "ls", workdir: "/srv" }, 0, { reason: "argument_not_in_plan", step: 0, argument: "workdir" }],
    [{}, 0, { reason: "argument_missing", step: 0, argument: "command" }]
  ];
  for (const [tool_input, step, armoriq_plan, tool_response = "ok"] of rows) {
    const config = await setup();
    await post(config, { tool_input, tool_response: { stdout: tool_response } });
    const [row] = queuedRows(config.dataDir);
    assert.equal(row.input.truncated, tool_response === "ok" ? undefined : true);
    assert.deepEqual([row.status, row.step_index, row.input.armoriq_plan], ["success", step, armoriq_plan]);
  }
});

// regression: #403
test("a call that uses the plugin's own field name still leaves its row", async () => {
  const config = await setup();
  const x = "x".repeat(2000);
  await post(config, { tool_name: "mcp__a__b", tool_input: { armoriq_plan: { a: x, b: x, c: x } } });
  await post(config, { tool_name: "mcp__a__b", tool_input: { armoriq_plan: "mine", "arg:armoriq_policy": "mine" } });
  const [long, own] = queuedRows(config.dataDir);
  assert.equal(long.input.truncated, true);
  assert.deepEqual(own.input, { "arg:armoriq_plan": "mine", "arg:arg:armoriq_policy": "mine" });
});

// regression: #406
test("a cut input keeps the policy record and the plan record, and an oversized policy record does not lose the row", async () => {
  const config = await setup();
  const odd = "\u0001".repeat(200);
  const tool_input = { command: "ls", [odd]: "x", big: "é".repeat(5000) };
  for (const localOverrides of [["ARMORCODEX_MODE"], ["O".repeat(5000)]]) await post({ ...config, localOverrides }, { tool_input });
  const [kept, oversized] = queuedRows(config.dataDir);
  assert.deepEqual([kept.input.armoriq_policy, kept.input.armoriq_plan.argument], [{ local_overrides: ["ARMORCODEX_MODE"] }, odd.slice(0, 128)]);
  assert.ok(kept.input.preview.length > 500);
  assert.deepEqual([oversized.input.truncated, oversized.input.armoriq_policy], [true, undefined]);
});

// regression: #423
test("a failed call with a long error leaves its row, with the error cut", async () => {
  const config = await setup();
  await handlePostToolUseFailure({ session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" }, error: "é".repeat(10_000) }, config);
  const [row] = queuedRows(config.dataDir);
  assert.match(row.error_message, /^é{1000,} \[cut, 20000 bytes\]$/);
  assert.deepEqual([row.status, row.input.command], ["failed", "ls"]);
});

// regression: #423
test("a long reason from Monitor is cut by its bytes", () => {
  const row = fitAuditRow({ tool: "Bash", input: { a: "x".repeat(900) }, would_be_reason: "é".repeat(1000), error_message: "é".repeat(800) });
  assert.ok(Buffer.byteLength(JSON.stringify(row)) < QUEUE_LINE_CAP);
  assert.match(row.would_be_reason, / \[cut, 2000 bytes\]$/);
});

test("a cut never leaves half of an emoji", () => {
  for (const start of ["", "x", "xx", "xxx"]) {
    const row = fitAuditRow({ tool: "Bash", error_message: start + "😀".repeat(2000) });
    assert.ok(row.error_message.isWellFormed(), JSON.stringify(row.error_message.slice(-30)));
  }
});

test("an oversized tool output is cut to fit and marked truncated", async () => {
  const config = await setup();
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "x".repeat(1500)]));
  await post(config, { tool_response: big });
  const [row] = queuedRows(config.dataDir);
  assert.ok(row, "expected one audit row");
  assert.equal(row.output.truncated, true);
  assert.ok(row.output.originalBytes > 50_000);
  assert.ok(Buffer.byteLength(JSON.stringify(row)) <= QUEUE_LINE_CAP);
});

test("duration_ms carries the time between PreToolUse and PostToolUse for the same call", async (t) => {
  const config = await setup();
  const toolUseId = "call_duration_1";
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "Bash", tool_use_id: toolUseId, tool_input: { command: "ls" } },
    config
  );
  t.mock.timers.tick(150);
  await post(config, { tool_use_id: toolUseId });
  const [row] = queuedRows(config.dataDir);
  assert.equal(row.duration_ms, 150);
});

test("a row that cannot fit even after cutting is reported on stderr, not dropped silently", async () => {
  const config = await setup();
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    written.push(String(chunk));
    return original.call(process.stderr, chunk, ...rest);
  };
  try {
    await post(config, { tool_name: `tool_${"z".repeat(5000)}` });
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(queuedRows(config.dataDir), []);
  assert.ok(written.some((line) => /audit row rejected/.test(line)), written.join(""));
});
