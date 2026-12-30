import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CLIENT, clientIdentity } from "../plugins/armorcodex/scripts/lib/client-identity.mjs";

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
