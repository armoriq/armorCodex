import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signIn } from "./helpers/login.mjs";

const PLUGIN = new URL("../plugins/armorcodex/", import.meta.url);
const HOOK_ROUTER = fileURLToPath(new URL("scripts/hook-router.mjs", PLUGIN));
const SERVER = fileURLToPath(new URL("scripts/policy-mcp.mjs", PLUGIN));
const CONNECT_LOG = new URL("./helpers/connect-log.mjs", import.meta.url).href;
const requirePlugin = createRequire(new URL("package.json", PLUGIN));
const { startStandIn } = requirePlugin("@armoriq/sdk/plugin/testing");
const { Client } = requirePlugin("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requirePlugin("@modelcontextprotocol/sdk/client/stdio.js");
const SAFETY_MS = 15_000;
const SESSION = "s-request-scope";
const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

function within(promise, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), SAFETY_MS);
    })
  ]).finally(() => clearTimeout(timer));
}

function arrival(standIn, route, body = {}) {
  return new Promise((resolve) =>
    standIn.answer(route, (request) => {
      resolve(request);
      return { status: 200, body: typeof body === "function" ? body(request) : body };
    })
  );
}

function hook(env, payload) {
  const child = spawn(process.execPath, [HOOK_ROUTER], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: env.HOME, ...payload }));
  return within(new Promise((resolve) => child.once("close", resolve)), payload.hook_event_name).then((code) =>
    assert.equal(code, 0, `${payload.hook_event_name}: ${stderr}`)
  );
}

test("a whole session reaches only the stand-in, and only through the SDK transport", async (t) => {
  const standIn = await startStandIn();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-request-scope-"));
  t.after(async () => {
    await standIn.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  signIn(home, { backend: standIn.url, apiKey: "ak_test_requestscope00000000000000" });
  const connectLog = path.join(home, "connects.jsonl");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: os.tmpdir(),
    ARMORCODEX_DATA_DIR: path.join(home, "data"),
    BACKEND_ENDPOINT: standIn.url,
    ARMORCODEX_PROXY_ENDPOINT: standIn.url,
    ARMORIQ_CSRG_URL: standIn.url,
    ARMORCODEX_NO_AUTO_UPDATE: "1",
    ARMORCODEX_CONNECT_LOG: connectLog,
    NODE_OPTIONS: `--import=${CONNECT_LOG}`
  };
  const minted = arrival(standIn, "mint", (request) => ({
    success: true,
    jwt_token: "jwt-scope",
    plan_id: "plan-scope",
    plan_hash: "hash-scope",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    policy_validation: { validated: true, allowed_tools: request.body.plan.steps.map((step) => step.tool) }
  }));
  const revoked = arrival(standIn, "revoke");
  const audited = arrival(standIn, "audit");
  standIn.answer("telemetryLease", () => ({
    status: 200,
    body: { captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
  }));
  const traced = arrival(standIn, "traces");

  await hook(env, { hook_event_name: "SessionStart", source: "startup" });
  await hook(env, { hook_event_name: "UserPromptSubmit", prompt: "list the files and add a note" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env, stderr: "pipe" });
  const client = new Client({ name: "request-scope-test", version: "0.0.0" });
  await client.connect(transport);
  const server = transport._process;
  const serverExit = new Promise((resolve) => server.once("close", resolve));
  t.after(() => server.kill("SIGKILL"));
  await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "list files and add a note", steps: [{ action: "Bash", arguments: { command: "ls" } }, { action: "apply_patch", arguments: { command: { free: null } } }] },
    _meta: { sessionId: SESSION }
  });
  await within(minted, "the keeper's mint");
  const bash = { tool_name: "Bash", tool_input: { command: "ls" } };
  await hook(env, { hook_event_name: "PreToolUse", ...bash });
  await hook(env, {
    hook_event_name: "PreToolUse",
    tool_name: "apply_patch",
    tool_input: { command: "*** Begin Patch\n*** Add File: note.txt\n+hi\n*** End Patch\n" }
  });
  await hook(env, { hook_event_name: "PostToolUse", ...bash, tool_response: { stdout: "a" } });
  await hook(env, { hook_event_name: "Stop", stop_hook_active: false });
  await hook(env, { hook_event_name: "SessionEnd", reason: "other" });
  await within(revoked, "the SessionEnd revoke");
  await client.close();
  await within(serverExit, "the policy server to exit");
  await within(audited, "the audit drain");
  await within(traced, "the turn's spans through the SDK transport");

  assert.deepEqual(
    standIn.requests.filter((request) => !request.route || !request.headers["x-armoriq-transport"]).map((r) => `${r.method} ${r.path}`),
    []
  );
  const port = new URL(standIn.url).port;
  const connects = fs.readFileSync(connectLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(connects.filter((c) => !c.path && !(LOOPBACK.has(c.host) && String(c.port) === port)), []);
  assert.ok(new Set(connects.filter((c) => !c.path).map((c) => c.pid)).size >= 2);
  assert.deepEqual([...new Set(standIn.requests.map((request) => request.route))].sort(), ["audit", "mint", "policyBundle", "profilesActive", "revoke", "telemetryLease", "traces"]);
});
