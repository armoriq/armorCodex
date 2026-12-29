import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signIn } from "./helpers/login.mjs";
import { noteOutcome, postureOf, toolCapability } from "../plugins/armorcodex/scripts/lib/backend-posture.mjs";
import { revalidateBundle } from "../plugins/armorcodex/scripts/lib/v2-decision.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";

const HOOK_ROUTER = fileURLToPath(new URL("../plugins/armorcodex/scripts/hook-router.mjs", import.meta.url));
const KEY = "ak_test_unreachable00000000000000000";
const { startStandIn } = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url))(
  "@armoriq/sdk-next/plugin/testing"
);
const BUNDLE_ANSWERS = {
  hang: { hang: true },
  503: { status: 503 },
  401: { status: 401, body: { code: "key_rejected" } },
  "bare 401": { status: 401 },
  "401 with a reason": { status: 401, body: { reason: "token expired" } },
  outdated: { status: 403, body: { code: "client_outdated", update: "Run the ArmorCodex installer again." } },
  ok: { status: 200, body: { orgId: "org-1", agents: [] } }
};

function startBackend() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }))
  );
}

async function setup(t, behavior) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-unreachable-"));
  const dataDir = path.join(home, "data");
  const backend = await startBackend();
  const proxy = await startStandIn();
  const state = { behavior };
  proxy.answer("policyBundle", () => BUNDLE_ANSWERS[state.behavior]);
  t.after(async () => {
    backend.server.closeAllConnections();
    backend.server.close();
    await proxy.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  signIn(home, { backend: backend.url, apiKey: KEY });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    ARMORCODEX_TEST_HOME: home,
    TMPDIR: os.tmpdir(),
    ARMORCODEX_DATA_DIR: dataDir,
    BACKEND_ENDPOINT: backend.url,
    ARMORCODEX_IAP_ENDPOINT: backend.url,
    ARMORCODEX_PROXY_ENDPOINT: proxy.url,
    ARMORIQ_ORG_MODE: "enforce"
  };
  const bundleFetches = () => proxy.requests.filter((r) => r.route === "policyBundle").length;
  const mcpConfig = (apiKey = KEY) => ({
    dataDir,
    apiKey,
    backendEndpoint: backend.url,
    iapEndpoint: backend.url,
    proxyEndpoint: proxy.url,
    policyAgentId: "armorcodex"
  });
  return { home, dataDir, backend, state, env, bundleFetches, mcpConfig };
}

async function hook(env, payload) {
  const child = spawn(process.execPath, [HOOK_ROUTER], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  child.stdin.end(JSON.stringify({ session_id: "s-down", ...payload }));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, stderr);
  return { decision: stdout.trim() ? JSON.parse(stdout) : null, stderr };
}

const preTool = (env, tool_name, tool_input = {}) => hook(env, { hook_event_name: "PreToolUse", tool_name, tool_input });

const status = async (env) => (await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "/armor status" })).decision.reason;

function assertUnreachableDeny({ decision }) {
  assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /backend_unreachable/);
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /\/armor status/);
}

test("tools map to the spec's capabilities", () => {
  assert.equal(toolCapability("Bash"), "shell");
  assert.equal(toolCapability("apply_patch"), "write");
  assert.equal(toolCapability("mcp__github__get_issue"), "mcp");
  assert.equal(toolCapability("WebFetch"), "web");
  assert.equal(toolCapability("Read"), "read");
  assert.equal(toolCapability("update_plan"), "other");
});

test("a backend that does not answer within the hook budget blocks Bash, then apply_patch from the same failed fetch", async (t) => {
  const { env, dataDir, bundleFetches } = await setup(t, "hang");
  const bash = await preTool(env, "Bash", { command: "ls" });
  assertUnreachableDeny(bash);
  assert.match(await status(env), /Backend: unreachable \(backend_unreachable\) since \d{4}-/);

  const patch = await preTool(env, "apply_patch", { input: "*** Begin Patch\n*** End Patch" });
  assertUnreachableDeny(patch);
  assert.equal(bundleFetches(), 1);

  const rows = queuedRows(dataDir);
  assert.deepEqual(
    rows.map((row) => [row.tool, row.capability, row.status, row.error_message]),
    [
      ["Bash", "shell", "blocked", "backend_unreachable"],
      ["apply_patch", "write", "blocked", "backend_unreachable"]
    ]
  );
});

test("a 5xx blocks every MCP tool, read-only ones included", async (t) => {
  const { env, dataDir } = await setup(t, "503");
  assertUnreachableDeny(await preTool(env, "mcp__github__get_issue", { number: 1 }));
  const [row] = queuedRows(dataDir);
  assert.equal(row.capability, "mcp");
  assert.equal(row.error_message, "backend_unreachable");
});

test("a revalidation by the policy MCP server that reaches ArmorIQ again lifts the block", async (t) => {
  const { env, state, mcpConfig, bundleFetches } = await setup(t, "503");
  assertUnreachableDeny(await preTool(env, "Bash", { command: "ls" }));
  state.behavior = "ok";
  await revalidateBundle(mcpConfig());
  const { decision } = await preTool(env, "Bash", { command: "ls" });
  assert.doesNotMatch(decision?.hookSpecificOutput?.permissionDecisionReason ?? "", /backend_unreachable/);
  assert.match(await status(env), /Backend: no failed call recorded/);
  assert.equal(bundleFetches(), 2);
});

for (const answer of ["401", "bare 401", "401 with a reason"]) {
  test(`a ${answer} blocks Bash and apply_patch with the login command and sends nothing, for that login only`, async (t) => {
    const { env, home, backend, dataDir, state, bundleFetches, mcpConfig } = await setup(t, answer);
    for (const [tool, input] of [["Bash", { command: "ls" }], ["apply_patch", { input: "*** Begin Patch\n*** End Patch" }]]) {
      const { decision } = await preTool(env, tool, input);
      assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny", tool);
      assert.match(decision.hookSpecificOutput.permissionDecisionReason, /ArmorIQ rejected the stored key.*login --product armorcodex --backend /);
    }
    assert.deepEqual(queuedRows(dataDir), [], "a rejected key sends and queues nothing");
    assert.equal(bundleFetches(), 1);

    state.behavior = "ok";
    signIn(home, { backend: backend.url, apiKey: `${KEY}2` });
    const { decision } = await preTool(env, "Bash", { command: "ls" });
    assert.doesNotMatch(decision?.hookSpecificOutput?.permissionDecisionReason ?? "", /rejected the stored key/);
    assert.equal(bundleFetches(), 2);

    signIn(home, { backend: backend.url, apiKey: KEY });
    const again = await preTool(env, "Bash", { command: "ls" });
    assert.match(again.decision?.hookSpecificOutput?.permissionDecisionReason ?? "", /rejected the stored key/);
    await revalidateBundle({ ...mcpConfig(), policyV2Enabled: false });
    const lifted = await preTool(env, "Bash", { command: "ls" });
    assert.doesNotMatch(lifted.decision?.hookSpecificOutput?.permissionDecisionReason ?? "", /rejected the stored key/);
    assert.equal(bundleFetches(), 3);
  });
}

test("with ARMORCODEX_POLICY_V2=false an outage lets Bash run but a rejected key blocks it", async (t) => {
  const v2Off = async (behavior) => {
    const { env } = await setup(t, behavior);
    return preTool({ ...env, ARMORCODEX_POLICY_V2: "false", ARMORCODEX_INTENT_REQUIRED: "false" }, "Bash", { command: "ls" });
  };
  assert.equal((await v2Off("503")).decision, null);
  const { decision } = await v2Off("401");
  assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /\(key_rejected\).*login --product armorcodex/);
});

function datePosture(dataDir, at) {
  const dir = path.join(dataDir, "posture");
  for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), at / 1000, at / 1000);
}

test("a slow call that finishes late does not replace a newer verdict", async (t) => {
  const { mcpConfig } = await setup(t, "ok");
  const config = mcpConfig();
  const now = Date.now();
  noteOutcome(config, { status: 401 }, now);
  noteOutcome(config, { status: 503 }, now - 2000);
  assert.equal(postureOf(config).kind, "key_rejected");
  noteOutcome(config, { status: 503 }, now + 1);
  assert.equal(postureOf(config).kind, "unreachable");

  datePosture(config.dataDir, now + 365 * 86_400_000);
  noteOutcome(config, { status: 200 }, now + 2);
  assert.equal(postureOf(config).kind, "ok", "a verdict dated in the future does not hold off newer ones");
});

test("a rejected key is rechecked by a hook 30 seconds later and stays blocked until ArmorIQ accepts it", async (t) => {
  const { env, dataDir, state, bundleFetches } = await setup(t, "401 with a reason");
  const rejected = async () =>
    (await preTool(env, "Bash", { command: "ls" })).decision?.hookSpecificOutput?.permissionDecisionReason ?? "";
  assert.match(await rejected(), /rejected the stored key/);
  state.behavior = "ok";
  assert.match(await rejected(), /rejected the stored key/);
  assert.equal(bundleFetches(), 1);

  state.behavior = "503";
  datePosture(dataDir, Date.now() - 31_000);
  assert.match(await rejected(), /rejected the stored key/);
  assert.equal(bundleFetches(), 2);
  assert.match(await rejected(), /rejected the stored key/);
  assert.equal(bundleFetches(), 2);

  state.behavior = "ok";
  datePosture(dataDir, Date.now() - 31_000);
  assert.doesNotMatch(await rejected(), /rejected the stored key/);
  assert.equal(bundleFetches(), 3);
});

test("a client ArmorIQ calls outdated blocks Bash with the update hint", async (t) => {
  const { env } = await setup(t, "outdated");
  const { decision } = await preTool(env, "Bash", { command: "ls" });
  assert.equal(decision?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(decision.hookSpecificOutput.permissionDecisionReason, /\(client_outdated\).*Run the ArmorCodex installer again\./);
  assert.match(await status(env), /Backend: this ArmorCodex is too old for ArmorIQ/);
});

test("a reachable backend keeps the plain session banner", async (t) => {
  const { env } = await setup(t, "ok");
  await preTool(env, "Bash", { command: "ls" });
  const { decision } = await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  assert.match(decision.hookSpecificOutput.additionalContext, /^ArmorCodex active \(ENFORCING, intent=\w+\)$/);
});
