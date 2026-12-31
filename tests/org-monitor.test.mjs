import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signIn } from "./helpers/login.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { loginTagOf } from "../plugins/armorcodex/scripts/lib/edge.mjs";
import { planOf } from "./helpers/plan.mjs";

const HOOK_ROUTER = fileURLToPath(new URL("../plugins/armorcodex/scripts/hook-router.mjs", import.meta.url));
const KEY = "ak_test_orgmonitor000000000000000000";
const sdkRequire = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
const { startStandIn } = sdkRequire("@armoriq/sdk/plugin/testing");
const loginTag = (url, apiKey = KEY) => loginTagOf({ backendEndpoint: url, apiKey });

const BUNDLE = JSON.parse(fs.readFileSync(new URL("./fixtures/policy-bundle-armorcodex.json", import.meta.url), "utf8"));
const FLOOR_HOLD = JSON.parse(fs.readFileSync(new URL("./fixtures/policy-v2-floor-bash-hold.json", import.meta.url), "utf8"));
const HOLD_BASH_BUNDLE = { ...BUNDLE, agents: [{ ...BUNDLE.agents[0], policies: [FLOOR_HOLD] }] };

async function setup(t, answer, extraEnv = {}, { localRule = true, cachedMode = null, cachedLogin = null, bundle = null, keyRejected = false, profileStatus = 200 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-orgmonitor-"));
  const dataDir = path.join(home, "data");
  const proxy = await startStandIn();
  const backend = { profileStatus };
  proxy.answer("profilesActive", () => ({ status: backend.profileStatus, body: { version: 1, policy: null, ...answer } }));
  proxy.answer("policyBundle", () =>
    keyRejected ? { status: 401, body: { code: "key_rejected" } } : bundle ? { status: 200, body: bundle } : { status: 404 }
  );
  t.after(async () => {
    await proxy.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  signIn(home, { backend: proxy.url, apiKey: KEY });
  fs.mkdirSync(dataDir, { recursive: true });
  const rules = localRule ? [{ id: "no-bash", action: "deny", tool: "Bash" }] : [];
  fs.writeFileSync(path.join(dataDir, "policy.json"), JSON.stringify({ version: 1, policy: { rules }, history: [] }));
  if (cachedMode) {
    const login = cachedLogin === "none" ? undefined : (cachedLogin ?? loginTag(proxy.url));
    fs.writeFileSync(path.join(dataDir, "org-mode.json"), JSON.stringify({ mode: cachedMode, notices: false, login }));
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    ARMORCODEX_TEST_HOME: home,
    TMPDIR: os.tmpdir(),
    ARMORCODEX_DATA_DIR: dataDir,
    BACKEND_ENDPOINT: proxy.url,
    ARMORIQ_CSRG_URL: proxy.url,
    ARMORCODEX_PROXY_ENDPOINT: proxy.url,
    ARMORCODEX_NO_AUTO_UPDATE: "1",
    ...extraEnv
  };
  return { dataDir, backend, proxy, env };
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

const bash = { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call_bash_1" };

async function session(env) {
  const start = await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const prompt = await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "list the files" });
  const pre = await hook(env, { hook_event_name: "PreToolUse", ...bash });
  return { start, prompt, pre };
}

test("Quiet: the session shows nothing, a denied call runs, and its row says Enforce would have blocked it", async (t) => {
  const { dataDir, proxy, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false });
  const { start, prompt, pre } = await session(env);
  assert.equal(start, null);
  assert.equal(prompt, null);
  assert.equal(pre, null);
  assert.equal(await hook(env, { hook_event_name: "PermissionRequest", ...bash }), null);
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });

  const rows = queuedRows(dataDir);
  assert.deepEqual(
    rows.map((r) => [r.tool, r.status, r.would_be]),
    [["Bash", "success", "block"]]
  );
  // regression: #327
  assert.equal(typeof rows[0].duration_ms, "number");
  assert.match(rows[0].would_be_reason, /no-bash|denied|Bash/i);
  const [profile] = proxy.requests.filter((r) => r.route === "profilesActive");
  assert.equal(profile.headers["x-armoriq-monitor-aware"], "1");
  assert.match(profile.headers["x-armoriq-client"], /^armorcodex\//);
});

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
      queuedRows(dataDir).map((r) => [r.tool, r.status, r.would_be]),
      [["Bash", "blocked", undefined]]
    );
  });
}

// regression: #403
test("Show in chat: a call outside the plan runs, and the user's line does not carry the plan format", async (t) => {
  const { env, dataDir } = await setup(t, { enforcementMode: "shadow", monitorNotices: true }, {}, { localRule: false });
  await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "write a note" });
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8"));
  state.sessions["s-monitor"].plan = planOf("write a note", [{ action: "apply_patch", arguments: { command: { free: null } } }]);
  fs.writeFileSync(path.join(dataDir, "runtime.json"), JSON.stringify(state));
  const pre = await hook(env, { hook_event_name: "PreToolUse", ...bash });
  assert.deepEqual(pre, {
    systemMessage: "ArmorIQ would block this call in Enforce (ArmorCodex intent drift: tool not in plan (Bash)). Monitor let it run."
  });
});

test("a key the backend rejects blocks the call and names the login command, even in a Quiet workspace", async (t) => {
  const { env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { keyRejected: true });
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
  backend.profileStatus = 500;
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

for (const [name, extraEnv, decision, overrides] of [
  [
    "each local switch that turns enforcement down is reported",
    {
      ARMORCODEX_MODE: "monitor",
      ARMORCODEX_POLICY_V2: "false",
      ARMORCODEX_MCP_DENY_BY_DEFAULT: "false",
      ARMORCODEX_INTENT_REQUIRED: "false"
    },
    null,
    [
      "ARMORCODEX_MODE=monitor",
      "ARMORCODEX_POLICY_V2=false",
      "ARMORCODEX_MCP_DENY_BY_DEFAULT=false",
      "ARMORCODEX_INTENT_REQUIRED=false",
      "BACKEND_ENDPOINT"
    ]
  ],
  ["no enforcement switch set reports only the backend override", {}, "deny", ["BACKEND_ENDPOINT"]]
]) {
  test(`${name} on the call's audit row`, async (t) => {
    const { dataDir, env } = await setup(t, { enforcementMode: "enforce" }, extraEnv);
    fs.rmSync(path.join(dataDir, "policy.json"));
    await hook(env, { hook_event_name: "SessionStart", source: "startup" });
    const pre = await hook(env, { hook_event_name: "PreToolUse", ...bash });
    assert.equal(pre?.hookSpecificOutput?.permissionDecision ?? null, decision);
    await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });
    const [row] = queuedRows(dataDir);
    assert.deepEqual(row.input.armoriq_policy.local_overrides, overrides);
  });
}

test("a key the backend rejects denies a write when workspace mode was Quiet", async (t) => {
  const { env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { keyRejected: true });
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

for (const [name, answer, cachedMode, cachedLogin, profileStatus, decision, extraEnv = {}] of [
  ["a failed fetch keeps a cached Block", { enforcementMode: "shadow" }, "enforce", null, 500, "deny"],
  ["a failed fetch keeps a cached Quiet", { enforcementMode: "enforce" }, "shadow", null, 500, null],
  ["no cache and a failed fetch enforces", { enforcementMode: "enforce" }, null, null, 500, "deny"],
  ["another login's cached Quiet with a failed fetch enforces", { enforcementMode: "shadow" }, "shadow", "0123456789abcdef", 500, "deny"],
  ["a 0.3.11 cached Quiet with no login and a failed fetch keeps Quiet", { enforcementMode: "enforce" }, "shadow", "none", 500, null],
  ["a 0.3.11 cached Quiet with no login is replaced by the server's Block", { enforcementMode: "enforce" }, "shadow", "none", 200, "deny"],
  ["a cached Quiet with IAP_ENDPOINT still set keeps Quiet", { enforcementMode: "shadow" }, "shadow", null, 200, null, { IAP_ENDPOINT: "https://iap.example.invalid", ARMORIQ_CSRG_URL: "" }],
  ["a cached Quiet with PROXY_ENDPOINT still set keeps Quiet", { enforcementMode: "shadow" }, "shadow", null, 200, null, { PROXY_ENDPOINT: "https://proxy.example.invalid" }]
]) {
  test(`the workspace mode: ${name}`, async (t) => {
    const { env } = await setup(t, answer, extraEnv, { cachedMode, cachedLogin, profileStatus });
    const { pre } = await session(env);
    assert.equal(pre?.hookSpecificOutput?.permissionDecision ?? null, decision);
  });
}

for (const [name, answer, extraEnv, profileStatus, shown] of [
  ["Quiet", { enforcementMode: "shadow", monitorNotices: false }, {}, 200, "Quiet (rules are logged, not enforced)"],
  ["Show in chat", { enforcementMode: "shadow", monitorNotices: true }, {}, 200, "Show in chat (rules are logged, not enforced)"],
  ["Block", { enforcementMode: "enforce" }, {}, 200, "Block"],
  ["ARMORIQ_ORG_MODE=enforce over a Quiet workspace", { enforcementMode: "shadow" }, { ARMORIQ_ORG_MODE: "enforce" }, 200, "Block (ARMORIQ_ORG_MODE=enforce on this machine)"],
  ["a mode the server never confirmed", { enforcementMode: "shadow" }, {}, 500, "Block (ArmorIQ has not confirmed this workspace's mode yet)"]
]) {
  test(`armor status names the workspace mode: ${name}`, async (t) => {
    const { env } = await setup(t, answer, extraEnv, { profileStatus });
    await hook(env, { hook_event_name: "SessionStart", source: "startup" });
    const status = await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "armor status" });
    assert.ok(status.reason.split("\n").includes(`  Workspace mode: ${shown}`), status.reason);
  });
}

test("a call with IAP_ENDPOINT still set leaves other Block sessions on the same login running", async (t) => {
  const { env } = await setup(t, { enforcementMode: "enforce" }, { ARMORCODEX_INTENT_REQUIRED: "false" }, { localRule: false });
  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  const stale = { ...env, IAP_ENDPOINT: "https://iap.example.invalid", ARMORIQ_CSRG_URL: "" };
  await hook(stale, { hook_event_name: "SessionStart", source: "startup", session_id: "s-stale" });
  const denied = await hook(stale, { hook_event_name: "PreToolUse", ...bash, session_id: "s-stale" });
  assert.match(denied?.hookSpecificOutput?.permissionDecisionReason ?? "", /IAP_ENDPOINT was renamed/);
  assert.equal(await hook(env, { hook_event_name: "PreToolUse", ...bash }), null);
});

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
  const { dataDir, proxy, env } = await setup(t, { enforcementMode: "shadow", monitorNotices: false }, {}, { localRule: false, bundle: HOLD_BASH_BUNDLE });
  const { pre } = await session(env);
  assert.equal(pre, null);
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a.txt" } });

  assert.deepEqual(queuedRows(dataDir).map((r) => [r.tool, r.status, r.would_be]), [["Bash", "success", "hold"]]);
  assert.deepEqual(proxy.requests.filter((r) => r.route === "check"), []);
});
