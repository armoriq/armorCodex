import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { networkFence } from "../.github/scripts/network-fence.mjs";

const PLUGIN = fileURLToPath(new URL("../plugins/armorcodex/", import.meta.url));
const OXLINT = path.join(PLUGIN, "node_modules", ".bin", "oxlint");

const FENCED = [
  'fetch("https://example.com");',
  'globalThis.fetch("https://example.com");',
  'globalThis["fetch"]("https://example.com");',
  "const { fetch: send } = globalThis; send();",
  "const send = global.fetch; send();",
  'new WebSocket("wss://example.com");',
  'new EventSource("https://example.com");',
  "new XMLHttpRequest();",
  ...["http", "https", "http2", "tls", "net", "dgram"].flatMap((name) => [
    `import m from "${name}"; m;`,
    `import m from "node:${name}"; m;`
  ]),
  'import axios from "axios"; axios;',
  'import { request } from "undici"; request;',
  'import env from "@armoriq/sdk/dist/_build_env.js"; env;',
  'import p from "@armoriq/sdk-dev/dist/plugin/index.js"; p;',
  'export * from "node:https";',
  'export { request } from "http";',
  'await import("node:https");',
  'await import("undici");',
  'require("https");',
  'require("@armoriq/sdk/dist/_build_env.js");',
  'import { createRequire } from "node:module"; createRequire(import.meta.url)("node:tls");',
  'import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load("net");',
  'const name = "dgram"; await import(name);'
];

const ALLOWED = [
  'import { createRequire } from "node:module"; createRequire(import.meta.url)("@armoriq/sdk/plugin");',
  "const edge = {}; edge.fetch?.();",
  'const secure = new URL("https://example.com").protocol === "https:"; secure;',
  'import { spawn } from "node:child_process"; spawn;'
];

function flagged(t, sources) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "armorcodex-fence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = sources.map((source, i) => {
    const file = path.join(dir, `probe-${i}.mjs`);
    writeFileSync(file, `${source}\n`);
    return file;
  });
  const lint = spawnSync(OXLINT, ["-c", path.join(PLUGIN, ".oxlintrc.json"), "-f", "json", "."], { cwd: dir, encoding: "utf8" });
  const hits = new Set(JSON.parse(lint.stdout).diagnostics.map((d) => path.resolve(dir, d.filename)));
  for (const hit of networkFence([dir])) hits.add(hit.slice(0, hit.indexOf(":")));
  return files.filter((file) => hits.has(file)).map((file) => sources[files.indexOf(file)]);
}

test("the network fence trips on every way a script can reach the network outside the SDK", (t) => {
  assert.deepEqual(flagged(t, FENCED), FENCED);
});

test("the network fence lets the SDK plugin entry and look-alike names through", (t) => {
  assert.deepEqual(flagged(t, ALLOWED), []);
});
