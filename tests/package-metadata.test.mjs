import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

test("release metadata uses the registry SDK 0.8.24, SDK 1.1 as sdk-next, and one ArmorCodex version", () => {
  const pkg = readJson("../plugins/armorcodex/package.json");
  const lock = readJson("../plugins/armorcodex/package-lock.json");
  const plugin = readJson("../plugins/armorcodex/.codex-plugin/plugin.json");
  const codexMarketplace = readJson("../.codex-plugin/marketplace.json");
  const agentsMarketplace = readJson("../.agents/plugins/marketplace.json");
  const lockedSdk = lock.packages["node_modules/@armoriq/sdk"];

  assert.equal(pkg.dependencies["@armoriq/sdk-dev"], undefined);
  assert.equal(lock.packages["node_modules/@armoriq/sdk-dev"], undefined);
  assert.equal(pkg.dependencies["@armoriq/sdk"], "^0.8.24");
  assert.equal(lock.packages[""].dependencies["@armoriq/sdk"], "^0.8.24");
  assert.match(lockedSdk.version, /^0\.8\.\d+$/);
  assert.ok(Number(lockedSdk.version.split(".")[2]) >= 24, lockedSdk.version);
  assert.match(lockedSdk.resolved, /^https:\/\/registry\.npmjs\.org\//);
  assert.match(lockedSdk.integrity, /^sha512-/);
  assert.equal(lockedSdk.link, undefined);
  const lockedNext = lock.packages["node_modules/@armoriq/sdk-next"];
  assert.equal(pkg.dependencies["@armoriq/sdk-next"], "npm:@armoriq/sdk@^1.1.1");
  assert.equal(lockedNext.name, "@armoriq/sdk");
  assert.match(lockedNext.version, /^1\.(1\.([1-9]\d*)|([2-9]|\d{2,})\.\d+)$/);
  assert.match(lockedNext.resolved, /^https:\/\/registry\.npmjs\.org\/@armoriq\/sdk\//);
  assert.equal(
    Object.keys(lock.packages).some((key) => key.includes("armoriq-sdk-customer-ts")),
    false,
  );

  for (const version of [
    pkg.version,
    lock.version,
    lock.packages[""].version,
    plugin.version,
    codexMarketplace.metadata.version,
    codexMarketplace.plugins[0].version,
    agentsMarketplace.metadata.version,
    agentsMarketplace.plugins[0].version,
  ]) {
    assert.equal(version, pkg.version);
  }
});

test("release installer uses the production SDK CLI and its product-scoped login", () => {
  const installer = readFileSync(
    new URL("../install_armorcodex.sh", import.meta.url),
    "utf8",
  );

  assert.match(installer, /DASHBOARD_URL="\$\{ARMORCODEX_DASHBOARD_URL:-https:\/\/platform\.armoriq\.ai\}"/);
  assert.doesNotMatch(installer, /tools\.armoriq\.ai/);
  assert.match(installer, /npm install -g @armoriq\/sdk@latest/);
  assert.match(installer, /npx @armoriq\/sdk login --product armorcodex/);
  assert.match(installer, /armoriq login --product armorcodex/);
  assert.doesNotMatch(installer, /ARMORIQ_API_KEY/);
  assert.doesNotMatch(installer, /ARMORIQ_PRODUCT/);
  assert.doesNotMatch(installer, /sdk-dev|armoriq-dev/);
});

test("every locked @armoriq package has the integrity the registry serves", async () => {
  const lock = readJson("../plugins/armorcodex/package-lock.json");
  const locked = Object.entries(lock.packages).filter(([key]) => key.startsWith("node_modules/@armoriq/"));
  assert.notEqual(locked.length, 0);
  for (const [key, entry] of locked) {
    const name = entry.name ?? key.slice("node_modules/".length);
    const response = await fetch(`https://registry.npmjs.org/${name}/${entry.version}`, {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200, `${name}@${entry.version} on the registry`);
    const { dist } = await response.json();
    assert.equal(entry.integrity, dist.integrity, `${name}@${entry.version}`);
  }
});
