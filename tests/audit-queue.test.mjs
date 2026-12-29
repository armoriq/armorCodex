import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditDrainer, auditQueueFor, noteAuditOutcome } from "../plugins/armorcodex/scripts/lib/audit-drain.mjs";
import { postureOf } from "../plugins/armorcodex/scripts/lib/backend-posture.mjs";
import { appendAudit, queuedAuditRows } from "../plugins/armorcodex/scripts/lib/edge.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { signIn } from "./helpers/login.mjs";

const PLUGIN = new URL("../plugins/armorcodex/", import.meta.url);
const HOOK_ROUTER = fileURLToPath(new URL("scripts/hook-router.mjs", PLUGIN));
const SERVER = fileURLToPath(new URL("scripts/policy-mcp.mjs", PLUGIN));
const { startStandIn } = createRequire(new URL("package.json", PLUGIN))("@armoriq/sdk-next/plugin/testing");
const { version } = JSON.parse(fs.readFileSync(new URL("package.json", PLUGIN), "utf8"));
const KEY = "ak_test_auditqueue000000000000000000";
const SAFETY_MS = 15_000;

async function setup(t) {
  const standIn = await startStandIn();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-audit-queue-"));
  const dataDir = path.join(home, "data");
  t.after(async () => {
    await standIn.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  signIn(home, { backend: standIn.url, apiKey: KEY });
  const config = {
    dataDir,
    apiKey: KEY,
    backendEndpoint: standIn.url,
    proxyEndpoint: standIn.url,
    iapEndpoint: standIn.url
  };
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: os.tmpdir(),
    ARMORCODEX_DATA_DIR: dataDir,
    BACKEND_ENDPOINT: standIn.url,
    ARMORCODEX_PROXY_ENDPOINT: standIn.url,
    ARMORCODEX_IAP_ENDPOINT: standIn.url
  };
  return { standIn, dataDir, config, env };
}

function start(t, script, env) {
  const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  let timer;
  const exited = Promise.race([
    new Promise((resolve) => child.once("close", (code) => resolve(code))),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${path.basename(script)} did not exit: ${stderr}`)), SAFETY_MS);
    })
  ]).finally(() => clearTimeout(timer));
  return { child, exited, output: () => ({ stdout, stderr }) };
}

const auditRequests = (standIn) => standIn.requests.filter((request) => request.route === "audit");
const rowIds = (request) => request.body.rows.map((row) => row.client_row_id);

test("a PostToolUse hook queues its row owner-only and sends nothing", async (t) => {
  const { standIn, dataDir, env } = await setup(t);
  const hook = start(t, HOOK_ROUTER, env);
  hook.child.stdin.end(
    JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: "s-queue",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      tool_response: { ok: true }
    })
  );
  assert.equal(await hook.exited, 0, hook.output().stderr);
  const rows = queuedRows(dataDir);
  assert.deepEqual(rows.map((row) => [row.tool, row.status, row.session_id]), [["Bash", "success", "s-queue"]]);
  const [tag] = fs.readdirSync(path.join(dataDir, "audit"));
  assert.equal(fs.statSync(path.join(dataDir, "audit", tag, "current.jsonl")).mode & 0o777, 0o600);
  assert.deepEqual(standIn.requests, []);
});

test("a row keeps its client_row_id from a failed drain to the drain that sends it", async (t) => {
  const { standIn, config } = await setup(t);
  let down = true;
  standIn.answer("audit", () => (down ? { status: 500, headers: { "retry-after": "0" }, body: {} } : { status: 200, body: {} }));
  appendAudit(config, { tool: "Bash", status: "success" });
  appendAudit(config, { tool: "Read", status: "success" });
  const outcomes = [];
  const drainer = auditDrainer({
    queueFor: () => auditQueueFor(config),
    noteOutcome: (_login, outcome) => outcomes.push(outcome.status)
  });
  await drainer.tick();
  down = false;
  await drainer.tick();
  assert.deepEqual(outcomes, ["held", "sent", "idle"]);
  const requests = auditRequests(standIn);
  const [failed, sent] = [requests[0], requests.at(-1)];
  assert.equal(rowIds(failed).length, 2);
  assert.notEqual(rowIds(failed)[0], rowIds(failed)[1]);
  assert.deepEqual(rowIds(sent), rowIds(failed));
  assert.equal(queuedAuditRows(config), 0);
});

test("a backend that defers every row gets one request per tick, not a busy loop", async (t) => {
  const { standIn, config } = await setup(t);
  standIn.answer("audit", ({ body }) => ({
    status: 200,
    body: { written: 0, failures: body.rows.map((_row, index) => ({ index, error: "deferred" })) }
  }));
  for (const tool of ["Bash", "Read", "apply_patch"]) appendAudit(config, { tool, status: "success" });
  const drainer = auditDrainer({ queueFor: () => auditQueueFor(config) });
  await Promise.all([drainer.tick(), drainer.tick()]);
  assert.equal(auditRequests(standIn).length, 1);
  assert.equal(queuedAuditRows(config), 3);
});

for (const [name, answer, posture] of [
  ["a sent batch", { status: 200, body: {} }, "ok"],
  ["a rejected key", { status: 401, body: { code: "key_rejected" } }, "key_rejected"],
  ["a 401 without a code", { status: 401, body: {} }, "key_rejected"],
  ["an exhausted quota", { status: 402, body: {} }, "quota_exhausted"],
  ["an outdated client", { status: 403, body: { code: "client_outdated" } }, "outdated"],
  ["a gateway that is down", { status: 503, body: {} }, "unreachable"]
]) {
  test(`the drain records ${posture} posture for ${name}`, async (t) => {
    const { standIn, config } = await setup(t);
    standIn.answer("audit", () => answer);
    appendAudit(config, { tool: "Bash", status: "success" });
    const drainer = auditDrainer({ queueFor: () => auditQueueFor(config), noteOutcome: noteAuditOutcome });
    await drainer.tick();
    assert.equal(postureOf(config)?.kind, posture);
  });
}

test("the backlog counts rows written after the queue set a full file aside", async (t) => {
  const { standIn, config } = await setup(t);
  const detail = "x".repeat(3500);
  for (let i = 0; i < 2900; i++) appendAudit(config, { tool: "Bash", status: "success", detail });
  await auditDrainer({ queueFor: () => auditQueueFor(config) }).tick();
  const sent = auditRequests(standIn).reduce((total, request) => total + request.body.rows.length, 0);
  standIn.answer("audit", () => ({ status: 500, headers: { "retry-after": "0" }, body: {} }));
  for (let i = 0; i < 50; i++) appendAudit(config, { tool: "Read", status: "success" });
  assert.ok(sent > 0 && sent < 2900);
  assert.equal(queuedAuditRows(config), 2950 - sent);
});

test("the policy server sends the rows an earlier version left unsent, once, and removes its files", async (t) => {
  const { standIn, dataDir, env } = await setup(t);
  const legacy = path.join(dataDir, "audit");
  fs.mkdirSync(path.join(legacy, "archive"), { recursive: true });
  const lines = ["Bash", "Read", "apply_patch"].map((tool, i) => `${JSON.stringify({ tool, status: "success", _seq: i })}\n`);
  fs.writeFileSync(path.join(legacy, "current.jsonl"), lines.join(""));
  fs.writeFileSync(path.join(legacy, "shipped.offset"), String(Buffer.byteLength(lines[0])));
  fs.writeFileSync(path.join(legacy, "archive", "2026-12-01-001.jsonl"), lines[0]);
  const server = start(t, SERVER, env);
  server.child.stdin.end();
  assert.equal(await server.exited, 0, server.output().stderr);
  const sent = auditRequests(standIn).flatMap((request) => request.body.rows);
  assert.deepEqual(sent.map((row) => row.tool), ["Read", "apply_patch"]);
  assert.equal(sent.some((row) => "_seq" in row), false);
  assert.deepEqual(fs.readdirSync(legacy).filter((name) => !fs.statSync(path.join(legacy, name)).isDirectory() || name === "archive"), []);
});

test("closing the policy server's stdin sends the queued rows once through the SDK transport, then exits", async (t) => {
  const { standIn, config, env } = await setup(t);
  appendAudit(config, { tool: "Bash", status: "blocked" });
  const server = start(t, SERVER, env);
  server.child.stdin.end();
  assert.equal(await server.exited, 0, server.output().stderr);
  const [request, ...rest] = auditRequests(standIn);
  assert.deepEqual(rest, []);
  assert.deepEqual(request.body.rows.map((row) => [row.tool, row.status]), [["Bash", "blocked"]]);
  assert.match(request.headers["x-armoriq-transport"], /^sdk\//);
  assert.equal(request.headers["x-armoriq-client"], `armorcodex/${version}`);
  assert.equal(queuedAuditRows(config), 0);
});
