import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { edgeFor } from "../plugins/armorcodex/scripts/lib/edge.mjs";

const PRODUCTION = {
  login: "https://api.armoriq.ai",
  csrg: "https://iap.armoriq.ai",
  proxy: "https://proxy.armoriq.ai",
};

const STAGING = {
  login: "https://staging-api.armoriq.ai",
  csrg: "https://iap-staging.armoriq.ai",
  proxy: "https://cloud-run-proxy.armoriq.io",
};

const LOCAL = {
  login: "http://127.0.0.1:3000",
  csrg: "http://127.0.0.1:8080",
  proxy: "http://127.0.0.1:3001",
};

function endpoints(config) {
  const edge = edgeFor({ ...config, apiKey: "ak_test_configdefaults0000000000" }, { inProcessHook: true });
  return { ...edge.endpoints };
}

test("production defaults match the SDK production endpoint table", () => {
  assert.deepEqual(endpoints(loadConfig({ ARMORIQ_ENV: "production" })), PRODUCTION);
});

test("no ARMORIQ_ENV means production", () => {
  const config = loadConfig({});
  assert.deepEqual(endpoints(config), PRODUCTION);
});

test("the use_production option selects the same production defaults", () => {
  const config = loadConfig({ ARMORIQ_ENV: "local", CODEX_PLUGIN_OPTION_USE_PRODUCTION: "true" });
  assert.deepEqual(endpoints(config), PRODUCTION);
});

test("ARMORIQ_ENV=staging selects the SDK staging endpoints (#102)", () => {
  for (const value of ["staging", " Staging ", "STAGING"]) {
    const config = loadConfig({ ARMORIQ_ENV: value });
    assert.deepEqual(endpoints(config), STAGING, value);
  }
});

test("ARMORIQ_ENV=local selects the SDK local endpoints, IAP on 8080 (#102)", () => {
  const config = loadConfig({ ARMORIQ_ENV: "local" });
  assert.deepEqual(endpoints(config), LOCAL);
});

test("ARMORIQ_ENV takes armorClaude's names and refuses anything else", () => {
  assert.deepEqual(endpoints(loadConfig({ ARMORIQ_ENV: " " })), PRODUCTION);
  assert.deepEqual(endpoints(loadConfig({ ARMORIQ_ENV: "prod" })), PRODUCTION);
  assert.deepEqual(endpoints(loadConfig({ ARMORIQ_ENV: "Stage" })), endpoints(loadConfig({ ARMORIQ_ENV: "staging" })));
  for (const value of ["dev", "development", "test"]) {
    assert.deepEqual(endpoints(loadConfig({ ARMORIQ_ENV: value })), LOCAL, value);
  }
  for (const value of ["prdo", "qa", "constructor"]) {
    assert.throws(() => loadConfig({ ARMORIQ_ENV: value }), new RegExp(`ARMORIQ_ENV=${value} is not one of production, prod, staging`));
  }
});

test("use_production=true wins over staging, and use_production=false only turns production into local", () => {
  assert.deepEqual(
    endpoints(loadConfig({ ARMORIQ_ENV: "staging", CODEX_PLUGIN_OPTION_USE_PRODUCTION: "true" })),
    PRODUCTION
  );
  assert.deepEqual(
    endpoints(loadConfig({ ARMORCODEX_USE_PRODUCTION: "false" })),
    LOCAL
  );
  assert.deepEqual(
    endpoints(loadConfig({ ARMORIQ_ENV: "staging", ARMORCODEX_USE_PRODUCTION: "false" })),
    STAGING
  );
});

test("per-endpoint overrides still win over the staging table", () => {
  const config = loadConfig({
    ARMORIQ_ENV: "staging",
    BACKEND_ENDPOINT: "http://127.0.0.1:3930",
    ARMORCODEX_PROXY_ENDPOINT: "http://127.0.0.1:3932",
  });
  assert.deepEqual(endpoints(config), {
    login: "http://127.0.0.1:3930",
    csrg: null,
    proxy: "http://127.0.0.1:3932",
  });
});

test("token validity is capped at the 3600 s CSRG accepts", () => {
  assert.equal(loadConfig({ ARMORCODEX_VALIDITY_SECONDS: "7200" }).validitySeconds, 3600);
  assert.equal(loadConfig({ ARMORCODEX_VALIDITY_SECONDS: "600" }).validitySeconds, 600);
  assert.equal(loadConfig({}).validitySeconds, 3600);
});
