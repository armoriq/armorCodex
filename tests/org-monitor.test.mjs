import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createAuditWal } from "../plugins/armorcodex/scripts/lib/audit-wal.mjs";
import { auditRows } from "./helpers/audit-rows.mjs";
import { signIn } from "./helpers/login.mjs";

const requirePlugin = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
const { Client } = requirePlugin("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requirePlugin("@modelcontextprotocol/sdk/client/stdio.js");
const HOOK_ROUTER = fileURLToPath(new URL("../plugins/armorcodex/scripts/hook-router.mjs", import.meta.url));
const POLICY_MCP = fileURLToPath(new URL("../plugins/armorcodex/scripts/policy-mcp.mjs", import.meta.url));
const KEY = "ak_test_orgmonitor000000000000000000";
const PLAN_ID = "11111111-1111-4111-8111-111111111111";

function reply(req, raw, answer, keyStatus, state) {
  if (req.url === "/policies/profiles/active") return [200, { version: 1, policy: null, ...answer }];
  if (req.url === "/iap/validate-key") return [keyStatus, { userId: "user-login" }];
  if (req.url !== "/intent") return [200, { written: 1, failures: [] }];
  const { plan } = JSON.parse(raw);
  state.intents.push(req.headers);
  return state.planStatus === 200
    ? [200, { plan_id: PLAN_ID, kind: req.headers["x-armoriq-plan-kind"], intentTokenRaw: JSON.stringify({ plan, expiresAt: Math.floor(Date.now() / 1000) + 600 }) }]
    : [state.planStatus, { message: "plan refused" }];
}

const BUNDLE = JSON.parse(fs.readFileSync(new URL("./fixtures/policy-bundle-armorcodex.json", import.meta.url), "utf8"));
const FLOOR_HOLD = JSON.parse(fs.readFileSync(new URL("./fixtures/policy-v2-floor-bash-hold.json", import.meta.url), "utf8"));
const HOLD_BASH_BUNDLE = { ...BUNDLE, agents: [{ ...BUNDLE.agents[0], policies: [FLOOR_HOLD] }] };

function startBackend(answer, { keyStatus = 200, profileStatus = 200, bundle = null } = {}) {
  const state = { profileHeaders: [], paths: [], profileStatus, intents: [], planStatus: 200 };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const route = req.url.split("?")[0];
      state.paths.push(route);
      if (route === "/policies/profiles/active") state.profileHeaders.push(req.headers);
      const [status, body] =
        route === "/policies/profiles/active"
          ? [state.profileStatus, { version: 1, policy: null, ...answer }]
          : route === "/iap/validate-key"
            ? [keyStatus, { userId: "user-login" }]
            : route === "/policy/bundles/current"
              ? bundle ? [200, bundle] : [404, {}]
              : reply(req, raw, answer, keyStatus, state);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

async function setup(t, answer, extraEnv = {}, { localRule = true, cachedMode = null, ...backendOptions } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-orgmonitor-"));
  const dataDir = path.join(home, "data");
  const backend = await startBackend(answer, backendOptions);
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    backend.server.closeAllConnections();
    backend.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  signIn(home, { backend: backend.url, apiKey: KEY });
  fs.mkdirSync(dataDir, { recursive: true });
  const rules = localRule ? [{ id: "no-bash", action: "deny", tool: "Bash" }] : [];
  fs.writeFileSync(path.join(dataDir, "policy.json"), JSON.stringify({ version: 1, policy: { rules }, history: [] }));
  if (cachedMode) fs.writeFileSync(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: cachedMode, notices: false }));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    ARMORCODEX_TEST_HOME: home,
    TMPDIR: os.tmpdir(),
    ARMORCODEX_DATA_DIR: dataDir,
    BACKEND_ENDPOINT: backend.url,
    IAP_ENDPOINT: backend.url,
    PROXY_ENDPOINT: backend.url,
    ARMORCODEX_INTENT_URL: `${backend.url}/intent`,
    ARMORCODEX_NO_AUTO_UPDATE: "1",
    ...extraEnv
  };
  const register = async () => {
    const client = new Client({ name: "org-monitor", version: "0.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [POLICY_MCP], env, stderr: "pipe" }));
    return client.callTool({ name: "register_intent_plan", arguments: { goal: "list the files", steps: [{ action: "Bash" }] }, _meta: { sessionId: "s-monitor" } });
  };
  return { dataDir, backend, env, register };
}

async function run(env, stdin) {
  const child = spawn(process.execPath, [HOOK_ROUTER], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  child.stdin.end(stdin);
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, stderr);
  return { output: stdout.trim() ? JSON.parse(stdout) : null, stderr };
}

const hook = async (env, payload) => (await run(env, JSON.stringify({ session_id: "s-monitor", ...payload }))).output;

function walRows(dataDir) {
  return auditRows(dataDir);
}

const bash = { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call_bash_1" };

async function session(env) {
  const start = await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const prompt = await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "list the files" });
  const pre = await hook(env, { hook_event_name: "PreToolUse", ...bash });
  return { start, prompt, pre };
}

test("Quiet: the model is asked for a plan that is sent, and a denied call runs with a row saying Enforce would have blocked it under that plan", async (t) => {
  const { dataDir, backend, env, register } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  const start = await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const prompt = await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "list the files" });
  assert.equal(start, null);
  assert.equal(prompt.systemMessage, undefined);
  assert.match(prompt.hookSpecificOutput.additionalContext, /call `register_intent_plan` before the first tool/);
  const registered = await register();
  assert.match(registered.content[0].text, new RegExp(`^Intent registered: plan ${PLAN_ID} \\(new\\)`));
  const { promptId } = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8")).sessions["s-monitor"];
  assert.deepEqual(
    backend.state.intents.map((headers) => [headers["x-armoriq-plan-kind"], headers["x-armoriq-prompt-id"], /^pcc1:/.test(headers["idempotency-key"])]),
    [["new", promptId, true]]
  );
  assert.equal(await hook(env, { hook_event_name: "PreToolUse", ...bash }), null);
  assert.equal(await hook(env, { hook_event_name: "PermissionRequest", ...bash }), null);
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });

  const rows = walRows(dataDir);
  assert.deepEqual(
    rows.map((r) => [r.tool, r.status, r.would_be, r.plan_id, r.prompt_id]),
    [["Bash", "success", "block", PLAN_ID, promptId]]
  );
  // regression: #327
  assert.equal(typeof rows[0].duration_ms, "number");
  assert.match(rows[0].would_be_reason, /no-bash|denied|Bash/i);
  assert.equal(backend.state.profileHeaders[0]["x-armoriq-monitor-aware"], "1");
});

for (const [name, answer, extraEnv] of [
  ["Quiet", { enforcementMode: "shadow" }, {}],
  ["ARMORCODEX_MODE=monitor", { enforcementMode: "enforce" }, { ARMORCODEX_MODE: "monitor" }]
]) {
  test(`${name}: a failed plan request is recorded and the call still runs`, async (t) => {
    const { dataDir, backend, env, register } = await setup(t, answer, extraEnv);
    fs.writeFileSync(path.join(dataDir, "policy.json"), JSON.stringify({ version: 1, policy: { rules: [] }, history: [] }));
    backend.state.planStatus = 422;
    await hook(env, { hook_event_name: "SessionStart", source: "startup" });
    await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "list the files" });
    const result = await register();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Plan not registered: plan refused.");
    assert.equal(backend.state.intents.length, 1);
    const events = await createAuditWal({ dataDir, stream: "health", login: null }).readPending();
    assert.deepEqual(events.map(({ row }) => [row.type, row.reason_code]), [["plan_request_failed", "rejected"]]);
    assert.equal(await hook(env, { hook_event_name: "PreToolUse", ...bash }), null);
  });
}

test("Show in chat: the denied call runs with one line for the user and no permission decision", async (t) => {
  const { env } = await setup(t, { enforcementMode: "shadow", monitorNotices: true });
  const { pre } = await session(env);
  assert.equal(pre?.hookSpecificOutput, undefined);
  assert.match(pre?.systemMessage ?? "", /^ArmorIQ would block this call in Enforce \(.+\)\. Monitor let it run\.$/);
});

for (const [name, answer, extraEnv] of [
  ["Block", { enforcementMode: "enforce" }, {}],
  ["ARMORIQ_ORG_MODE=enforce over a Quiet workspace", { enforcementMode: "shadow" }, { ARMORIQ_ORG_MODE: "enforce" }]
]) {
  test(`${name}: the denied call is blocked and recorded as blocked`, async (t) => {
    const { dataDir, env } = await setup(t, answer, extraEnv);
    const { start, pre } = await session(env);
    // regression: #327
    assert.equal(start?.hookSpecificOutput?.additionalContext, "ArmorCodex active (ENFORCING, intent=required)");
    assert.equal(pre?.hookSpecificOutput?.permissionDecision, "deny");
    assert.deepEqual(
      walRows(dataDir).map((r) => [r.tool, r.status, r.would_be]),
      [["Bash", "blocked", undefined]]
    );
  });
}

test("a key the backend rejects blocks the call and names the login command, even in a Quiet workspace", async (t) => {
  const { env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { keyStatus: 401 });
  const { pre } = await session(env);
  assert.equal(pre?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(pre.hookSpecificOutput.permissionDecisionReason, /rejected the stored key.* login --product armorcodex --backend /);
});

const modeFile = (dataDir) => path.join(dataDir, "org-mode.json");

for (const [name, saved] of [
  ["never confirmed", null],
  ["a corrupt mode file", "{not json"],
  ["an unknown mode value", JSON.stringify({ mode: "relaxed" })]
]) {
  test(`a workspace mode the server cannot confirm, with ${name}, enforces the policy`, async (t) => {
    const { dataDir, env } = await setup(t, { enforcementMode: "shadow" }, {}, { profileStatus: 500 });
    if (saved !== null) fs.writeFileSync(modeFile(dataDir), saved);
    const { start, pre } = await session(env);
    assert.equal(pre?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(start?.hookSpecificOutput?.additionalContext ?? "", /has not confirmed this workspace's mode, so ArmorCodex enforces the policy/);
  });
}

test("when the server cannot answer, the last mode it confirmed still applies", async (t) => {
  const { dataDir, backend, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  backend.state.profileStatus = 500;
  const { start, pre } = await session(env);
  assert.equal(start, null);
  assert.equal(pre, null);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(dataDir), "utf8")).mode, "shadow");
});

test("a deleted mode file is read again from the server on the next call", async (t) => {
  const { dataDir, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  fs.rmSync(modeFile(dataDir));
  assert.equal(await hook(env, { hook_event_name: "PreToolUse", ...bash }), null);
  assert.equal(JSON.parse(fs.readFileSync(modeFile(dataDir), "utf8")).mode, "shadow");
});

test("in a Quiet workspace the guard still stops a shell command that deletes ArmorCodex's policy file", async (t) => {
  const { dataDir, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const pre = await hook(env, {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: `rm ${path.join(dataDir, "policy.json")}` },
    tool_use_id: "call_rm_1"
  });
  assert.equal(pre?.hookSpecificOutput?.permissionDecision, "deny");
  assert.ok(fs.existsSync(path.join(dataDir, "policy.json")));
});

test("each local switch that turns enforcement down is reported on the call's audit row", async (t) => {
  const { dataDir, env } = await setup(
    t,
    { enforcementMode: "enforce" },
    {
      ARMORCODEX_MODE: "monitor",
      ARMORCODEX_POLICY_V2: "false",
      ARMORCODEX_MCP_DENY_BY_DEFAULT: "false",
      ARMORCODEX_INTENT_REQUIRED: "false",
      ARMORCODEX_VERIFY_SSL: "false"
    }
  );
  fs.rmSync(path.join(dataDir, "policy.json"));
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  assert.equal(await hook(env, { hook_event_name: "PreToolUse", ...bash }), null);
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });
  const [row] = walRows(dataDir);
  assert.deepEqual(row.input.armoriq_policy.local_overrides, [
    "ARMORCODEX_MODE=monitor",
    "ARMORCODEX_POLICY_V2=false",
    "ARMORCODEX_MCP_DENY_BY_DEFAULT=false",
    "ARMORCODEX_INTENT_REQUIRED=false",
    "ARMORCODEX_VERIFY_SSL=false",
    "BACKEND_ENDPOINT"
  ]);
});

test("a key the backend rejects denies a write when workspace mode was Quiet", async (t) => {
  const { env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { keyStatus: 401 });
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const pre = await hook(env, {
    hook_event_name: "PreToolUse",
    tool_name: "apply_patch",
    tool_input: { input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch" },
    tool_use_id: "call_patch_1"
  });
  assert.equal(pre?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(pre.hookSpecificOutput.permissionDecisionReason, /rejected the stored key/);
});

// regression: #327
test("SessionEnd removes the would-be verdicts of calls Codex's own prompt refused", async (t) => {
  const { dataDir, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  await session(env);
  await hook(env, { hook_event_name: "SessionEnd" });
  const left = fs.existsSync(path.join(dataDir, "would-be"))
    ? fs.readdirSync(path.join(dataDir, "would-be"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    : [];
  assert.deepEqual(left, []);
});

// regression: #327
for (const [name, call, broken, logged] of [
  ["a call with no tool_use_id", { ...bash, tool_use_id: undefined }, false, /would-be verdict not recorded: no tool_use_id/],
  ["a verdict that cannot be written", bash, true, /would-be verdict not recorded: /]
]) {
  test(`Quiet: ${name} still runs and the lost verdict is logged`, async (t) => {
    const { dataDir, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
    if (broken) fs.writeFileSync(path.join(dataDir, "would-be"), "");
    await hook(env, { hook_event_name: "SessionStart", source: "startup" });
    const { output, stderr } = await run(env, JSON.stringify({ session_id: "s-monitor", hook_event_name: "PreToolUse", ...call }));
    assert.equal(output, null);
    assert.match(stderr, logged);
  });
}

for (const [name, answer, cachedMode, profileStatus, decision] of [
  ["a failed fetch keeps a cached Block", { enforcementMode: "shadow" }, "enforce", 500, "deny"],
  ["no cache and a failed fetch enforces", { enforcementMode: "enforce" }, null, 500, "deny"]
]) {
  test(`the workspace mode: ${name}`, async (t) => {
    const { env } = await setup(t, answer, {}, { cachedMode, profileStatus });
    const { pre } = await session(env);
    assert.equal(pre?.hookSpecificOutput?.permissionDecision, decision);
  });
}

for (const [name, answer, expected] of [
  ["Quiet lets it through", { enforcementMode: "shadow" }, null],
  ["Block denies it", { enforcementMode: "enforce" }, "deny"]
]) {
  test(`a PreToolUse payload that is not JSON: ${name}`, async (t) => {
    const { env } = await setup(t, answer);
    await hook(env, { hook_event_name: "SessionStart", source: "startup" });
    const { output } = await run(env, "{not json");
    assert.equal(output?.hookSpecificOutput?.permissionDecision ?? null, expected);
  });
}

test("Quiet: a v2 hold runs, is recorded as a would-be hold, and files no approval request", async (t) => {
  const { dataDir, backend, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { localRule: false, bundle: HOLD_BASH_BUNDLE });
  const { pre } = await session(env);
  assert.equal(pre, null);
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });

  assert.deepEqual(walRows(dataDir).map((r) => [r.tool, r.status, r.would_be]), [["Bash", "success", "hold"]]);
  assert.equal(backend.state.paths.includes("/iap/sdk/enforce"), false);
});
