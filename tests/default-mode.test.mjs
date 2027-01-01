import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { localOnly } from "../plugins/armorcodex/scripts/lib/backend-posture.mjs";
import { signIn, withHome } from "./helpers/login.mjs";

const BACKEND = "http://127.0.0.1:3941";
const HOOK_ROUTER = fileURLToPath(new URL("../plugins/armorcodex/scripts/hook-router.mjs", import.meta.url));

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-default-mode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const configIn = (home, env = {}) =>
  withHome(home, () => loadConfig({ BACKEND_ENDPOINT: BACKEND, ARMORCODEX_DATA_DIR: path.join(home, "data"), ...env }));

test("signed out, the mode is monitor unless this machine asks for enforce", (t) => {
  const home = tempHome(t);
  const mode = (env) => configIn(home, env).mode;
  assert.equal(mode({}), "monitor");
  assert.equal(mode({ ARMORCODEX_MODE: " " }), "monitor");
  assert.equal(mode({ ARMORCODEX_MODE: "enforce" }), "enforce");
  assert.equal(mode({ CODEX_PLUGIN_OPTION_MODE: "enforce" }), "enforce");
  assert.equal(mode({ ARMORCODEX_MODE: "typo" }), "enforce");
  assert.equal(mode({ ARMORIQ_ORG_MODE: "enforce" }), "enforce");
  assert.deepEqual(configIn(home).localOverrides, configIn(home, { ARMORCODEX_MODE: "enforce" }).localOverrides);
});

test("signed in, the default stays enforce so a workspace in Block blocks, also after its key is rejected", (t) => {
  const home = tempHome(t);
  signIn(home, { backend: BACKEND, apiKey: "ak_test_defaultmode000000000000" });
  const config = configIn(home);
  assert.equal(config.mode, "enforce");
  assert.equal(config.orgMonitor, false);
  assert.equal(localOnly(config).mode, "enforce");
});

test("losing the login does not leave Block; a machine last in Monitor or never signed in goes to monitor", (t) => {
  const home = tempHome(t);
  const modeFile = path.join(home, "data", "org-mode.json");
  fs.mkdirSync(path.dirname(modeFile), { recursive: true });
  for (const [content, mode] of [
    ['{"mode":"enforce","login":"gone"}', "enforce"],
    ["{ damaged", "enforce"],
    ['{"mode":"shadow","login":"gone"}', "monitor"]
  ]) {
    fs.writeFileSync(modeFile, content);
    assert.equal(configIn(home).mode, mode, content);
    assert.equal(configIn(home).keepsBlock, mode === "enforce", content);
  }
  fs.writeFileSync(modeFile, '{"mode":"enforce"}');
  assert.equal(configIn(home, { ARMORCODEX_MODE: "monitor" }).mode, "monitor");
});

test("a login file that cannot be read is not taken for signed out", (t) => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, ".armoriq"), { mode: 0o700 });
  for (const content of ["{ not json", "", "null", "{}", '{"version":2}', '{"version":2,"profiles":null}', '{"version":2,"profiles":[]}']) {
    fs.writeFileSync(path.join(home, ".armoriq", "credentials.json"), content, { mode: 0o600 });
    assert.equal(configIn(home).mode, "enforce", JSON.stringify(content));
  }
});

test("a damaged profile for this backend enforces; another backend's login is signed out here", (t) => {
  const home = tempHome(t);
  signIn(home, { backend: BACKEND, apiKey: "ak_test_defaultmode000000000000" });
  assert.equal(configIn(home, { BACKEND_ENDPOINT: "http://127.0.0.1:3942" }).mode, "monitor");
  const file = path.join(home, ".armoriq", "credentials.json");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  delete Object.values(doc.profiles)[0].userId;
  fs.writeFileSync(file, JSON.stringify(doc));
  const config = configIn(home);
  assert.equal(config.apiKey, "");
  assert.equal(config.mode, "enforce");
});

test("signed out, a command without a plan runs by default, and the local policy still blocks", (t) => {
  const home = tempHome(t);
  const hook = (env, event = "PreToolUse") => {
    const run = spawnSync(process.execPath, [HOOK_ROUTER], {
      env: { PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(), BACKEND_ENDPOINT: BACKEND, ARMORCODEX_DATA_DIR: path.join(home, "data"), ...env },
      input: JSON.stringify({ hook_event_name: event, session_id: "s1", cwd: home, tool_name: "Bash", tool_input: { command: "ls" } }),
      encoding: "utf8"
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  assert.doesNotMatch(hook({}), /deny/);
  assert.match(hook({ ARMORCODEX_MODE: "enforce" }), /"permissionDecision":"deny"/);

  assert.doesNotMatch(hook({}, "PermissionRequest"), /deny/);
  const rules = [{ id: "no-bash", action: "deny", tool: "Bash" }];
  fs.writeFileSync(path.join(home, "data", "policy.json"), JSON.stringify({ version: 1, policy: { rules }, history: [] }));
  assert.match(hook({}), /"permissionDecision":"deny"/);
  assert.match(hook({}, "PermissionRequest"), /"behavior":"deny"/);

  fs.rmSync(path.join(home, "data", "policy.json"));
  fs.mkdirSync(path.join(home, "data", "policy.json"));
  assert.match(hook({}), /"permissionDecision":"deny"/, "a policy file that cannot be opened");
  fs.rmdirSync(path.join(home, "data", "policy.json"));
  fs.writeFileSync(path.join(home, "data", "policy.json"), JSON.stringify({ version: 1, policy: { rules }, history: [] }));

  fs.rmSync(path.join(home, "data", "runtime.json"), { force: true });
  fs.mkdirSync(path.join(home, "data", "runtime.json"));
  assert.match(hook({}), /"permissionDecision":"deny"/, "a state file that cannot be read");
});
