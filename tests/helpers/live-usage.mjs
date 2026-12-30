import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signIn } from "./login.mjs";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "armorcodex", "scripts");
export const ROUTER = path.join(SCRIPTS, "hook-router.mjs");
export const WORKER = path.join(SCRIPTS, "usage-worker.mjs");
export const KEY = "ak_test_codex_live_0001";
export const USER = `user-of-${KEY}`;
export const GENERATION = randomUUID();
export const isoAgo = (ms) => new Date(Date.now() - ms).toISOString();
const { startStandIn } = createRequire(path.join(SCRIPTS, "..", "package.json"))("@armoriq/sdk/plugin/testing");

export async function backend() {
  const proxy = await startStandIn();
  const b = { batches: [], generation: GENERATION, onBatch: null, latency: [], onLatency: null, proxy, url: proxy.url };
  Object.assign(b, { requestId: null, reports: [], runs: new Map(), acked: new Map() });
  const stale = (run) => run?.mode === "history" && run.requestId !== b.requestId;
  proxy.answer("accountKey", () => ({ status: 200, body: { userId: USER } }));
  proxy.answer("accountDeviceHistory", () => ({
    status: 200,
    body: { requestId: b.requestId, requestedAt: b.requestId && isoAgo(0) },
  }));
  proxy.answer("policyBundle", () => ({ status: 404 }));
  proxy.answer("usageStream", () => ({ status: 200, body: { generation: b.generation } }));
  proxy.answer("usageRun", ({ path: url, body }) => {
    const runId = url.split("/").at(-1);
    b.reports.push({ runId, ...body });
    if (stale(body)) return { status: 409, body: { message: "History request is no longer current" } };
    if (body.phase === "complete" && !((b.acked.get(runId)?.size ?? 0) >= body.total))
      return { status: 409, body: { message: "Run has unacknowledged session-hours" } };
    b.runs.set(runId, body);
    const historyCompleted = body.mode === "history" && body.phase === "complete";
    if (historyCompleted) b.requestId = null;
    return { status: 200, body: { applied: true, historyCompleted, run: { runId } } };
  });
  proxy.answer("usageBatch", ({ body }) => {
    if (body.generation !== b.generation) return { status: 409, body: { message: "Usage stream generation changed" } };
    if (body.runId && !b.runs.has(body.runId)) return { status: 409, body: { message: "Unknown usage sync run" } };
    if (stale(b.runs.get(body.runId))) return { status: 409, body: { message: "History request is no longer current" } };
    b.batches.push(body);
    const override = b.onBatch?.(body);
    if (override) return override;
    if (body.runId) {
      const hours = b.acked.get(body.runId) ?? new Set();
      for (const s of body.snapshots) hours.add(`${s.sessionId}|${s.usageDate}|${s.usageHour}`);
      b.acked.set(body.runId, hours);
    }
    const keys = (b.callKeys ??= new Set());
    const calls = { stored: 0, duplicates: 0 };
    for (const c of body.calls ?? [])
      for (const r of c.records) {
        const k = `${c.sessionId}\u0000${r.key}`;
        if (keys.has(k)) calls.duplicates += 1;
        else (keys.add(k), (calls.stored += 1));
      }
    const results = body.snapshots.map(({ sessionId, usageDate, usageHour }) => ({
      sessionId,
      usageDate,
      usageHour,
      status: "applied",
    }));
    return { status: 200, body: { results, ...(body.calls ? { calls } : {}) } };
  });
  proxy.answer("usageLatency", ({ body }) => {
    const override = b.onLatency?.(body);
    if (override) return override;
    b.latency.push(body);
    return { status: 201, body: { ok: true } };
  });
  return b;
}

export const refuse = (status, message, headers) => ({ status, body: { message }, ...(headers ? { headers } : {}) });
export const HANG = { status: 0, hang: true };

export function home(url, loggedInAt) {
  const dir = mkdtempSync(path.join(tmpdir(), "acx-live-usage-"));
  mkdirSync(path.join(dir, ".codex", "sessions"), { recursive: true });
  return signIn(dir, { backend: url, apiKey: KEY, userId: USER, at: loggedInAt });
}

export const env = (h, url, extra = {}) => ({
  PATH: process.env.PATH,
  HOME: h,
  CODEX_HOME: path.join(h, ".codex"),
  ARMORCODEX_DATA_DIR: path.join(h, "data"),
  ARMORIQ_DEVICE_ID_PATH: path.join(h, "device-id"),
  ARMORIQ_ENV: "local",
  ARMORCODEX_USE_PRODUCTION: "false",
  ARMORCODEX_BACKEND_ENDPOINT: url,
  ARMORIQ_CSRG_URL: url,
  ARMORCODEX_PROXY_ENDPOINT: url,
  ARMORCODEX_NO_AUTO_UPDATE: "1",
  ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
  ...extra,
});

export const meta = (timestamp, payload) => ({ timestamp, type: "session_meta", payload: { timestamp, ...payload } });
export const model = (timestamp, name) => ({ timestamp, type: "turn_context", payload: { model: name } });
export const count = (timestamp, input, output = 0, cached = 0, reasoning = 0) => ({
  timestamp,
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
      },
    },
  },
});

export function rolloutPath(h, iso, id) {
  const day = iso.slice(0, 10);
  return path.join(h, ".codex", "sessions", ...day.split("-"), `rollout-${day}T${iso.slice(11, 19).replaceAll(":", "-")}-${id}.jsonl`);
}

export function writeRollout(file, lines) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

export function run(script, environment, stdin = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: environment, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stderr }));
    child.stdin.end(stdin);
  });
}

export const stop = (h, url, sessionId, transcript, extra = {}) =>
  run(ROUTER, env(h, url, extra), JSON.stringify({ hook_event_name: "Stop", session_id: sessionId, transcript_path: transcript }));

export async function until(check, what, timeoutMs = 20_000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export function liveFiles(h, sessionId) {
  const root = path.join(h, "data", "usage-live");
  const dir = path.join(root, readdirSync(root)[0]);
  const queue = path.join(dir, `${sessionId}.queue`);
  const list = (d) => (existsSync(d) ? readdirSync(d).filter((n) => n.endsWith(".json")) : []);
  return {
    dir,
    lock: path.join(dir, `${sessionId}.lock`),
    queued: () => list(queue),
    refused: () => list(path.join(queue, "refused")).map((n) => JSON.parse(readFileSync(path.join(queue, "refused", n), "utf8"))),
  };
}

export async function settled(h, sessionId) {
  const files = liveFiles(h, sessionId);
  await until(() => !existsSync(files.lock), "the upload to finish");
  return files;
}

export async function idle(h) {
  const root = path.join(h, "data", "usage-live");
  const dirs = () => (existsSync(root) ? readdirSync(root).map((d) => path.join(root, d)) : []);
  const busy = (name) => name.includes(".lock") || name.endsWith(".pending");
  await until(() => !dirs().some((d) => readdirSync(d).some(busy)), "the detached uploads to finish");
}

export const total = (s) =>
  s.entries.reduce((n, e) => n + e.inputTokens + e.outputTokens + e.cacheReadTokens + e.cacheWriteTokens, 0);
export const sessionBatches = (b, sessionId) =>
  b.batches.flatMap((x) => x.snapshots).filter((s) => s.sessionId === sessionId);

export const closeBackend = (b) => b.proxy.close();
