import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CLIENT, clientIdentity } from "../plugins/armorcodex/scripts/lib/client-identity.mjs";
import { getSdkClient } from "../plugins/armorcodex/scripts/lib/intent.mjs";

const manifest = JSON.parse(readFileSync(new URL("../plugins/armorcodex/package.json", import.meta.url), "utf8"));

test("the channel comes from the SDK package the plugin depends on", () => {
  assert.deepEqual(clientIdentity({ version: "1.2.3", dependencies: { "@armoriq/sdk": "^0.8.16" } }), {
    product: "armorcodex",
    version: "1.2.3",
  });
  assert.deepEqual(clientIdentity({ version: "1.2.3", dependencies: { "@armoriq/sdk": "^0.9.0" } }), {
    product: "armorcodex",
    version: "1.2.3",
  });
  assert.deepEqual(CLIENT, { product: "armorcodex", version: manifest.version });
});

test("the SDK client is built with ArmorCodex's client identity", () => {
  const client = getSdkClient({
    apiKey: "ak_test_client_header",
    userId: "user",
    agentId: "codex",
    contextId: "ctx",
    iapEndpoint: "http://127.0.0.1:1",
    proxyEndpoint: "http://127.0.0.1:1",
    backendEndpoint: "http://127.0.0.1:1",
    timeoutMs: 1000,
    maxRetries: 0,
    verifySsl: true,
  });
  assert.deepEqual(client._sessionInternals().client, CLIENT);
});
