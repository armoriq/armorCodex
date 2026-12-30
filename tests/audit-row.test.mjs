import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handlePostToolUse, handlePostToolUseFailure, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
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
  const [row] = queuedRows(config.dataDir);
  assert.equal(row?.input.truncated, true);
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
