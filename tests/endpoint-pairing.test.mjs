import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { edgeFor } from "../plugins/armorcodex/scripts/lib/edge.mjs";

const ROWS = {
  production: ["https://api.armoriq.ai", "https://proxy.armoriq.ai", "https://iap.armoriq.ai"],
  staging: ["https://staging-api.armoriq.ai", "https://cloud-run-proxy.armoriq.io", "https://iap-staging.armoriq.ai"],
  local: ["http://127.0.0.1:3000", "http://127.0.0.1:3001", "http://127.0.0.1:8080"],
};
const CUSTOM = "http://127.0.0.1:3930";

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

test("explicit proxy and IAP variables win over the pairing, and a bare legacy name says why the edge is off", (t) => {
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

  const saved = process.env.IAP_ENDPOINT;
  process.env.IAP_ENDPOINT = "http://127.0.0.1:9998";
  t.after(() => (saved === undefined ? delete process.env.IAP_ENDPOINT : (process.env.IAP_ENDPOINT = saved)));
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const legacy = loadConfig({ BACKEND_ENDPOINT: "http://127.0.0.1:3934" });
  assert.throws(() => paired(legacy), /IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL/);
  assert.throws(() => paired(legacy), /IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL/);
  assert.deepEqual(
    stderr.mock.calls.map(({ arguments: [line] }) => line),
    ["[armorcodex] ArmorIQ calls are off until this is fixed: IAP_ENDPOINT was renamed ARMORIQ_CSRG_URL in @armoriq/sdk 1.0\n"]
  );
});
