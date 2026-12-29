import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { CLIENT } from "./client-identity.mjs";

const require = createRequire(import.meta.url);
let pluginModule;

export function plugin() {
  pluginModule ??= require("@armoriq/sdk-next/plugin");
  return pluginModule;
}

export function keyRejectedError() {
  const exceptions = path.join(path.dirname(require.resolve("@armoriq/sdk-next/plugin")), "..", "exceptions.js");
  return new (require(exceptions).KeyRejectedError)();
}

const edges = new Map();

export function edgeFor(config, { inProcessHook }) {
  const key = JSON.stringify([config.backendEndpoint, config.apiKey, inProcessHook]);
  if (!edges.has(key)) {
    edges.set(
      key,
      plugin().createPluginEdge({
        loginOrigin: config.backendEndpoint,
        apiKey: config.apiKey || null,
        client: CLIENT,
        monitorAware: true,
        inProcessHook,
        ...(config.proxyEndpoint ? { proxyEndpoint: config.proxyEndpoint } : {}),
        ...(config.iapEndpoint ? { csrgEndpoint: config.iapEndpoint } : {})
      })
    );
  }
  return edges.get(key);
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
