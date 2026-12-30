import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { edgeFor } from "../plugins/armorcodex/scripts/lib/edge.mjs";
import { signIn } from "./helpers/login.mjs";

const ROWS = {
  production: ["https://api.armoriq.ai", "https://proxy.armoriq.ai", "https://iap.armoriq.ai"],
  staging: ["https://staging-api.armoriq.ai", "https://cloud-run-proxy.armoriq.io", "https://iap-staging.armoriq.ai"],
  local: ["http://127.0.0.1:3000", "http://127.0.0.1:3001", "http://127.0.0.1:8080"],
};
const CUSTOM = "http://127.0.0.1:3930";
const HOOK_ROUTER = fileURLToPath(new URL("../plugins/armorcodex/scripts/hook-router.mjs", import.meta.url));

const paired = (config) => {
  const { endpoints } = edgeFor({ ...config, apiKey: "ak_test_endpointpairing000000000" }, { inProcessHook: true });
  return [endpoints.login, endpoints.proxy, endpoints.csrg];
};

test("a backend override from a known env pairs that env's proxy and IAP under every ARMORIQ_ENV (R4-3)", () => {
  for (const [row, [backend, proxy, iap]] of Object.entries(ROWS)) {
    for (const armoriqEnv of [undefined, "production", "staging", "local"]) {
      for (const variable of ["BACKEND_ENDPOINT", "ARMORCODEX_BACKEND_ENDPOINT"]) {
        const config = loadConfig({ ARMORIQ_ENV: armoriqEnv, [variable]: `${backend}/` });
        assert.deepEqual(paired(config), [backend, proxy, iap], `${row} ${variable} ARMORIQ_ENV=${armoriqEnv}`);
      }
    }
  }
});

test("a custom backend gets no proxy or IAP from any env", () => {
  for (const armoriqEnv of [undefined, "production", "staging", "local"]) {
    const config = loadConfig({ ARMORIQ_ENV: armoriqEnv, BACKEND_ENDPOINT: CUSTOM });
    assert.deepEqual(paired(config), [CUSTOM, null, null], `ARMORIQ_ENV=${armoriqEnv}`);
  }
  for (const spelling of ["HTTPS://API.ARMORIQ.AI", "https://api.armoriq.ai:443", "http://localhost:3000"]) {
    assert.deepEqual(paired(loadConfig({ BACKEND_ENDPOINT: spelling })), [spelling, null, null], spelling);
  }
});

test("explicit proxy and IAP variables win over the pairing, and a bare legacy name blocks tool calls with one stderr line", (t) => {
  const config = loadConfig({
    BACKEND_ENDPOINT: CUSTOM,
    ARMORCODEX_PROXY_ENDPOINT: "http://127.0.0.1:3931",
    ARMORCODEX_IAP_ENDPOINT: "http://127.0.0.1:3932",
  });
  assert.deepEqual(paired(config), [CUSTOM, "http://127.0.0.1:3931", "http://127.0.0.1:3932"]);

  const staging = loadConfig({
    BACKEND_ENDPOINT: ROWS.staging[0],
    ARMORCODEX_PROXY_ENDPOINT: "http://127.0.0.1:3933",
  });
  assert.deepEqual(paired(staging), [ROWS.staging[0], "http://127.0.0.1:3933", ROWS.staging[2]]);

  for (const armoriqEnv of [undefined, "staging", "local"]) {
    const iapOnly = loadConfig({ ARMORIQ_ENV: armoriqEnv, ARMORCODEX_IAP_ENDPOINT: "http://127.0.0.1:9999" });
    const [backend, proxy] = ROWS[armoriqEnv ?? "production"];
    assert.deepEqual(paired(iapOnly), [backend, proxy, "http://127.0.0.1:9999"], `ARMORIQ_ENV=${armoriqEnv}`);
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-legacy-endpoint-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  signIn(home, { backend: "http://127.0.0.1:3934", apiKey: "ak_test_endpointpairing000000000" });
  const run = spawnSync(process.execPath, [HOOK_ROUTER], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: os.tmpdir(),
      ARMORCODEX_DATA_DIR: path.join(home, "data"),
      ARMORCODEX_MODE: "enforce",
      BACKEND_ENDPOINT: "http://127.0.0.1:3934",
      IAP_ENDPOINT: "http://127.0.0.1:9998",
      ARMORCODEX_IAP_ENDPOINT: "http://127.0.0.1:9998"
    },
    input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s-legacy", cwd: home, tool_name: "Bash", tool_input: { command: "ls" } }),
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stderr);
  const { hookSpecificOutput } = JSON.parse(run.stdout);
  assert.equal(hookSpecificOutput.permissionDecision, "deny");
  assert.match(hookSpecificOutput.permissionDecisionReason, /IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL/);
  const lines = run.stderr.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, run.stderr);
  assert.match(lines[0], /^\[armorcodex\] ArmorIQ settings rejected: IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL.*Monitor lets them run$/);
});
