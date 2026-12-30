import { createHash } from "node:crypto";
import { readFileSync, statSync, utimesSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { CLIENT } from "./client-identity.mjs";

const require = createRequire(import.meta.url);
let pluginModule;

export function plugin() {
  pluginModule ??= require("@armoriq/sdk/plugin");
  return pluginModule;
}

export function keyRejectedError() {
  const exceptions = path.join(path.dirname(require.resolve("@armoriq/sdk/plugin")), "..", "exceptions.js");
  return new (require(exceptions).KeyRejectedError)();
}

const edges = new Map();
const reported = new WeakSet();
let edgeErrorShown = false;

export const edgeErrorReported = (error) => typeof error === "object" && error !== null && reported.has(error);

function createEdge(config, inProcessHook) {
  try {
    return plugin().createPluginEdge({
      loginOrigin: config.backendEndpoint,
      apiKey: config.apiKey || null,
      client: CLIENT,
      monitorAware: true,
      inProcessHook,
      ...(config.proxyEndpoint ? { proxyEndpoint: config.proxyEndpoint } : {}),
      ...(config.csrgEndpoint ? { csrgEndpoint: config.csrgEndpoint } : {})
    });
  } catch (error) {
    if (!edgeErrorShown) {
      edgeErrorShown = true;
      process.stderr.write(
        `[armorcodex] ArmorIQ settings rejected: ${error?.message ?? error}. Enforce blocks every Bash, apply_patch and MCP call until this is fixed; Monitor lets them run\n`
      );
    }
    if (typeof error === "object" && error !== null) reported.add(error);
    throw error;
  }
}

export function edgeFor(config, { inProcessHook }) {
  const key = JSON.stringify([config.backendEndpoint, config.proxyEndpoint, config.csrgEndpoint, config.apiKey, inProcessHook]);
  if (!edges.has(key)) edges.set(key, createEdge(config, inProcessHook));
  return edges.get(key);
}

export function loginTagOf(config) {
  if (!config.apiKey || !config.backendEndpoint) return null;
  return createHash("sha256").update(`${config.backendEndpoint}\n${config.apiKey}`).digest("hex").slice(0, 16);
}

export function postureTagOf(config) {
  if (!config.apiKey || !config.backendEndpoint) return null;
  try {
    const edge = edgeFor(config, { inProcessHook: true });
    return edge.kind === "ready" ? edge.loginTag : null;
  } catch {
    return null;
  }
}

const postureFile = (config, tag) => path.join(config.dataDir, "posture", `${tag}.json`);

function recordedAt(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function postureRecordedAt(config) {
  const tag = postureTagOf(config);
  return tag ? recordedAt(postureFile(config, tag)) : null;
}

export function noteOutcome(config, outcome, startedAt = Date.now()) {
  const tag = postureTagOf(config);
  if (!tag) return;
  const file = postureFile(config, tag);
  try {
    const before = recordedAt(file);
    if (before !== null && before > startedAt && before <= Date.now()) return;
    const status = outcome?.status ?? outcome?.response?.status;
    plugin().notePosture(config.dataDir, tag, status === 401 ? keyRejectedError() : outcome);
    if (recordedAt(file) !== before) utimesSync(file, startedAt / 1000, startedAt / 1000);
  } catch (error) {
    process.stderr.write(`[armorcodex] backend posture not saved: ${error?.message ?? error}\n`);
  }
}

export async function requestRoute(config, name, budget, { inProcessHook, ...opts }) {
  try {
    const edge = edgeFor(config, { inProcessHook });
    if (edge.kind !== "ready") return { ok: false, reason: "not signed in to ArmorIQ" };
    const res = await edge.request(plugin().ROUTES[name], budget, { passRefusals: true, ...opts });
    noteOutcome(config, res);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data: res.data };
  } catch (error) {
    noteOutcome(config, error);
    return { ok: false, reason: String(error?.message || error), reported: edgeErrorReported(error) };
  }
}

export function appendAudit(config, row) {
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind === "ready") plugin().auditQueue(edge, config.dataDir).append(row);
}

function readBytes(file) {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

function rowsAfterOffset(bytes, offsetFile) {
  if (!bytes) return 0;
  let offset = 0;
  if (offsetFile) {
    try {
      offset = Number.parseInt(readFileSync(offsetFile, "utf8"), 10) || 0;
    } catch {}
  }
  let rows = 0;
  for (let at = bytes.indexOf(0x0a, offset); at !== -1; at = bytes.indexOf(0x0a, at + 1)) rows += 1;
  return rows;
}

export function queuedAuditRows(config) {
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return 0;
  const dir = path.join(config.dataDir, "audit", edge.loginTag);
  const sealed = readBytes(path.join(dir, "sealed.jsonl"));
  return (
    rowsAfterOffset(sealed, path.join(dir, "sealed.offset")) +
    rowsAfterOffset(readBytes(path.join(dir, "current.jsonl")), sealed ? null : path.join(dir, "shipped.offset"))
  );
}
