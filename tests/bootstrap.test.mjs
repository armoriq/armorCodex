import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "armorcodex", "scripts");
const PACKAGES = ["@armoriq/sdk", "@armoriq/sdk-next", "zod", "@modelcontextprotocol/sdk"];
const LOCK = '{"lockfileVersion":3}\n';
const lockHash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function pluginRoot(t, { marker, lock = LOCK, packages = PACKAGES }) {
  const dir = mkdtempSync(path.join(tmpdir(), "armorcodex-bootstrap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "armorcodex");
  mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  copyFileSync(path.join(scripts, "bootstrap.mjs"), path.join(root, "scripts", "bootstrap.mjs"));
  copyFileSync(path.join(scripts, "lib", "stdio.mjs"), path.join(root, "scripts", "lib", "stdio.mjs"));
  writeFileSync(path.join(root, "scripts", "hook-router.mjs"), "");
  writeFileSync(path.join(root, "package.json"), '{"version":"9.9.9"}');
  writeFileSync(path.join(root, "package-lock.json"), lock);
  for (const name of packages) {
    mkdirSync(path.join(root, "node_modules", name), { recursive: true });
    writeFileSync(path.join(root, "node_modules", name, "package.json"), "{}");
  }
  if (marker !== undefined) writeFileSync(path.join(root, "node_modules", ".armorcodex-installed"), marker);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), `#!/bin/sh\necho "$@" > "${path.join(dir, "npm-args")}"\n`);
  chmodSync(path.join(bin, "npm"), 0o755);
  return { dir, root, bin };
}

test("bootstrap reinstalls when the lockfile or a dependency changed under the same version", { skip: process.platform === "win32" }, async (t) => {
  const current = `9.9.9+${lockHash(LOCK)}`;
  for (const [name, setup, reinstalls] of [
    ["marker matches version and lockfile", { marker: current }, false],
    ["marker from before the lockfile hash", { marker: "9.9.9" }, true],
    ["lockfile changed in place", { marker: current, lock: '{"lockfileVersion":3,"changed":true}\n' }, true],
    ["sdk-next missing", { marker: current, packages: PACKAGES.filter((p) => p !== "@armoriq/sdk-next") }, true],
  ]) {
    await t.test(name, (tt) => {
      const { dir, root, bin } = pluginRoot(tt, setup);
      const run = spawnSync(process.execPath, [path.join(root, "scripts", "bootstrap.mjs"), "router"], {
        env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
        encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(existsSync(path.join(dir, "npm-args")), reinstalls);
      if (reinstalls) {
        assert.match(readFileSync(path.join(dir, "npm-args"), "utf8"), /^install --omit=dev --ignore-scripts /);
        assert.equal(
          readFileSync(path.join(root, "node_modules", ".armorcodex-installed"), "utf8"),
          `9.9.9+${lockHash(setup.lock ?? LOCK)}`,
        );
      }
    });
  }
});
