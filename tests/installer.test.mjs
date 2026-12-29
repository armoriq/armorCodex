import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import test from "node:test";

function stubTools(binDir, codexVersion = "codex-cli 0.162.0") {
  for (const [name, body] of [
    ["codex", `#!/bin/sh\necho '${codexVersion}'\n`],
    ["npm", "#!/bin/sh\nexit 0\n"],
  ]) {
    writeFileSync(join(binDir, name), body);
    chmodSync(join(binDir, name), 0o755);
  }
}

function saveCodexLogin(home, product = "armorcodex", backend = null) {
  const requireSdk = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
  const { saveLoginProfile } = requireSdk("@armoriq/sdk");
  const real = os.homedir;
  os.homedir = () => home;
  syncBuiltinESMExports();
  try {
    saveLoginProfile({
      backend: backend ?? "https://api.armoriq.ai",
      product,
      apiKey: "ak_test_update",
      email: "a@example.test",
      userId: "user-a",
      orgId: "org-a",
    });
  } finally {
    os.homedir = real;
    syncBuiltinESMExports();
  }
}

function runInstaller(root, home, binDir, flag = "--update", env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [new URL("../install_armorcodex.sh", import.meta.url).pathname, flag], {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: home,
        ARMORCODEX_INSTALL_HOME: join(home, ".armoriq", "armorCodex"),
        PATH: `${binDir}${delimiter}${process.env.PATH}`,
        NO_COLOR: "1",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("the installer finale prints the notice and claims it only when the ping is enabled", async (t) => {
  const notice = JSON.parse(readFileSync(new URL("./fixtures/install-ping-v1.json", import.meta.url))).notice;
  for (const [name, env, settings, enabled] of [
    ["missing settings", {}, undefined, true],
    ["DO_NOT_TRACK=1", { DO_NOT_TRACK: "1" }, undefined, false],
    ["DO_NOT_TRACK=true", { DO_NOT_TRACK: " TrUe " }, undefined, false],
    ["DO_NOT_TRACK=yes", { DO_NOT_TRACK: "yes" }, undefined, true],
    ["ARMORIQ_USAGE_PING_DISABLED=1", { ARMORIQ_USAGE_PING_DISABLED: "1" }, undefined, false],
    ["ARMORIQ_USAGE_PING_DISABLED=true", { ARMORIQ_USAGE_PING_DISABLED: " TRUE " }, undefined, false],
    ["ARMORIQ_USAGE_PING_DISABLED=yes", { ARMORIQ_USAGE_PING_DISABLED: " YeS " }, undefined, false],
    ["ARMORIQ_USAGE_PING_DISABLED=false", { ARMORIQ_USAGE_PING_DISABLED: "false" }, undefined, true],
    ["empty settings object", {}, "{}", true],
    ["usagePing=true", {}, '{"usagePing":true}', true],
    ["usagePing=false", {}, '{"usagePing":false}', false],
    ["non boolean usagePing", {}, '{"usagePing":"false"}', false],
    ["null settings", {}, "null", false],
    ["array settings", {}, "[]", false],
    ["primitive settings", {}, '"x"', false],
    ["malformed settings", {}, "{", false],
    ["unreadable settings", {}, "unreadable", false],
    ["backend outside the contract origins", { ARMORCODEX_BACKEND_ENDPOINT: "http://127.0.0.1:3000" }, undefined, false],
  ]) {
    await t.test(name, async () => {
      const root = mkdtempSync(join(tmpdir(), "armorcodex-install-notice-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const home = join(root, "home");
      const binDir = join(root, "bin");
      mkdirSync(home);
      mkdirSync(binDir);
      stubTools(binDir);
      writeFileSync(join(binDir, "git"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(binDir, "git"), 0o755);
      saveCodexLogin(home, "armorcodex", env.ARMORCODEX_BACKEND_ENDPOINT);
      if (settings !== undefined) {
        const file = join(home, ".armoriq/settings.json");
        writeFileSync(file, settings === "unreadable" ? "{}" : settings);
        if (settings === "unreadable") chmodSync(file, 0);
      }
      const result = await runInstaller(root, home, binDir, "--force-install", {
        DO_NOT_TRACK: "",
        ARMORIQ_USAGE_PING_DISABLED: "",
        ...env,
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(result.stdout.split("\n").filter((line) => line === notice).length, enabled ? 1 : 0);
      const marker = join(home, ".armoriq/reach/v1/armorcodex/notice-shown");
      assert.equal(existsSync(marker), enabled);
      if (enabled) assert.equal(lstatSync(marker).mode & 0o777, 0o600);
      const { hooks } = JSON.parse(readFileSync(join(home, ".codex/hooks.json"), "utf8"));
      const commands = Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command)));
      assert.deepEqual(commands, Array(8).fill(`node ${new URL("../plugins/armorcodex/scripts/bootstrap.mjs", import.meta.url).pathname} router`));
    });
  }
});

test("a normal update adds the Stop and SessionEnd hooks to an existing ArmorCodex hooks file and leaves its other hooks unchanged", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-installer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const codexDir = join(home, ".codex");
  const binDir = join(root, "bin");
  const hooksPath = join(codexDir, "hooks.json");
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const existingHooks = {
    hooks: {
      SessionStart: [
        {
          matcher: "startup|resume",
          hooks: [
            {
              type: "command",
              command: "node /existing/armorcodex/scripts/bootstrap.mjs router",
              statusMessage: "Starting ArmorCodex",
            },
          ],
        },
      ],
      Notification: [
        {
          hooks: [
            { type: "command", command: "notify-send Codex" },
          ],
        },
      ],
    },
  };
  writeFileSync(hooksPath, `${JSON.stringify(existingHooks, null, 2)}\n`);

  stubTools(binDir);
  saveCodexLogin(home);

  const result = await runInstaller(root, home, binDir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const updatedHooks = JSON.parse(readFileSync(hooksPath, "utf8"));
  assert.deepEqual(updatedHooks.hooks.Notification, existingHooks.hooks.Notification);
  assert.ok(updatedHooks.hooks.Stop, "expected update to install the Stop hook");
  assert.match(
    updatedHooks.hooks.Stop[0].hooks[0].command,
    /armorcodex\/scripts\/bootstrap\.mjs router/i,
  );
  assert.deepEqual(updatedHooks.hooks.SessionStart, existingHooks.hooks.SessionStart);
  assert.match(
    updatedHooks.hooks.SessionEnd[0].hooks[0].command,
    /armorcodex\/scripts\/bootstrap\.mjs router/i,
  );
  assert.match(
    result.stdout,
    /added missing ArmorCodex UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, PostToolUseFailure, Stop, SessionEnd hook\(s\)/,
  );
});

test("an existing hooks.json with only another tool's hooks keeps them and gains all eight ArmorCodex hooks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-other-hooks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const other = [{ hooks: [{ type: "command", command: "/opt/other-tool/bridge --source codex" }] }];
  writeFileSync(hooksPath, `${JSON.stringify({ hooks: { SessionStart: other, PostToolUse: other } }, null, 2)}\n`);
  stubTools(binDir);
  saveCodexLogin(home);

  const result = await runInstaller(root, home, binDir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { hooks } = JSON.parse(readFileSync(hooksPath, "utf8"));
  const ours = (event) => (hooks[event] ?? []).filter((group) =>
    group.hooks.some((hook) => /armorcodex\/scripts\/bootstrap\.mjs router$/i.test(hook.command)));
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"]) {
    assert.equal(ours(event).length, 1, `${event} should have one ArmorCodex hook`);
  }
  assert.deepEqual(hooks.SessionStart[0], other[0]);
  assert.deepEqual(hooks.PostToolUse[0], other[0]);
  assert.doesNotMatch(result.stdout, /unrelated|--force-hooks/);

  const uninstall = await runInstaller(root, home, binDir, "--uninstall");
  assert.equal(uninstall.status, 0, uninstall.stderr || uninstall.stdout);
  assert.deepEqual(JSON.parse(readFileSync(hooksPath, "utf8")), { hooks: { SessionStart: other, PostToolUse: other } });
});

test("install then uninstall leaves another tool's hooks.json byte-identical, whatever its indentation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-foreign-bytes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const superset = { type: "command", command: 'SUPERSET_AGENT_ID=codex "/opt/superset/hooks/notify.sh"' };
  const pstack = { type: "command", command: "$HOME/.agents/hooks/pstack-reminder.sh" };
  const foreign = JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [superset] }],
      UserPromptSubmit: [{ hooks: [superset] }, { hooks: [pstack] }],
      Stop: [{ hooks: [superset] }],
    },
  }, null, 4);
  writeFileSync(hooksPath, foreign);
  stubTools(binDir);
  saveCodexLogin(home);

  const install = await runInstaller(root, home, binDir);
  assert.equal(install.status, 0, install.stderr || install.stdout);
  const installed = readFileSync(hooksPath, "utf8");
  assert.equal((installed.match(/bootstrap\.mjs router/g) ?? []).length, 8);
  assert.match(installed, /^ {4}"hooks"/m);

  const uninstall = await runInstaller(root, home, binDir, "--uninstall");
  assert.equal(uninstall.status, 0, uninstall.stderr || uninstall.stdout);
  assert.equal(readFileSync(hooksPath, "utf8"), foreign);
});

test("a piped uninstall strips the ArmorCodex hooks even when the plugin folder is gone", (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-uninstall-gone-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  const other = { type: "command", command: "/opt/other-tool/on-end", timeout: 2 };
  const ours = (event) => ({ type: "command", command: `node ${home}/.armoriq/armorCodex/plugins/armorcodex/scripts/bootstrap.mjs router`, statusMessage: `ArmorCodex ${event}` });
  const foreign = { hooks: { SessionEnd: [{ hooks: [other] }] } };
  const withOurs = { hooks: { SessionStart: [{ hooks: [ours("start")] }], SessionEnd: [{ hooks: [other] }, { hooks: [ours("end")] }] } };
  writeFileSync(hooksPath, `${JSON.stringify(withOurs, null, 4)}\n`);
  assert.equal(existsSync(join(home, ".armoriq")), false);

  const result = spawnSync("bash", ["-s", "--", "--uninstall"], {
    cwd: root,
    input: readFileSync(new URL("../install_armorcodex.sh", import.meta.url)),
    encoding: "utf8",
    env: { ...process.env, HOME: home, NO_COLOR: "1" },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /couldn't safely remove/);
  assert.equal(readFileSync(hooksPath, "utf8"), `${JSON.stringify(foreign, null, 4)}\n`);
});

test("an update with an old-format credentials.json keeps using it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-update-v1-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(join(home, ".armoriq"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  writeFileSync(
    join(home, ".armoriq", "credentials.json"),
    JSON.stringify({ apiKey: "ak_test_flat", product: "armorcodex", backend: "https://api.armoriq.ai" }),
  );

  const result = await runInstaller(root, home, binDir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ArmorIQ login for ArmorCodex found/);
  assert.match(result.stdout, /ArmorCodex is up to date/);
});

test("an update with an armorcodex login the plugin loads does not prompt", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-update-v2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  saveCodexLogin(home);

  const result = await runInstaller(root, home, binDir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /ArmorIQ login for ArmorCodex found/);
  assert.doesNotMatch(result.stdout, /Connect your ArmorIQ account now|to authenticate/);
  assert.match(result.stdout, /ArmorCodex is up to date/);
});

test("an environment key cannot skip login or appear in installer instructions", (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-login-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installer = readFileSync(new URL("../install_armorcodex.sh", import.meta.url), "utf8");
  assert.match(connectStep(), /plugin_has_login\(\) \{[\s\S]*connect_to_armoriq\(\) \{/);
  const result = spawnSync("bash", ["-c", `
    section() { :; }
    err() { printf '%s\\n' "$1"; }
    ok() { printf '%s\\n' "$1"; }
    is_promptable() { return 1; }
    abort_install() { exit 17; }
    PLUGIN_PATH="${new URL("../plugins/armorcodex", import.meta.url).pathname}"
    ${connectStep()}
    connect_to_armoriq
  `], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: root, ARMORIQ_API_KEY: "ignored-test-key" },
  });
  assert.equal(result.status, 17, result.stderr || result.stdout);
  assert.match(result.stdout, /armoriq login --product armorcodex/);
  assert.doesNotMatch(result.stdout, /credentials already present|ARMORIQ_API_KEY/);
  assert.doesNotMatch(installer, /ARMORIQ_API_KEY/);
});

function connectStep() {
  const installer = readFileSync(new URL("../install_armorcodex.sh", import.meta.url), "utf8");
  const pick = (name) => installer.match(new RegExp(`${name}\\(\\) \\{[\\s\\S]*?\\n\\}\\n`))?.[0] ?? "";
  return [pick("stop_without_login"), pick("plugin_backend"), pick("plugin_has_login"), pick("connect_to_armoriq")].join("\n");
}

function runConnect(home, { prompts = "is_promptable() { return 1; }", env = {} } = {}) {
  return spawnSync("bash", ["-c", `
    section() { :; }
    err() { printf '%s\\n' "$1"; }
    ok() { printf '%s\\n' "$1"; }
    ${prompts}
    abort_install() { exit 17; }
    PLUGIN_PATH="${new URL("../plugins/armorcodex", import.meta.url).pathname}"
    ${connectStep()}
    connect_to_armoriq
  `], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ...env } });
}

test("the installer logs in to the backend the plugin resolves, production unless ARMORIQ_ENV says otherwise", (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-login-backend-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "armoriq"), "#!/bin/sh\necho \"login-args: $*\"\nexit 1\n");
  chmodSync(join(binDir, "armoriq"), 0o755);
  const prompts = "is_promptable() { return 0; }\nprompt_yes_no() { return 0; }";
  const PATH = `${binDir}${delimiter}${process.env.PATH}`;
  for (const [env, backend] of [
    [{}, "https://api.armoriq.ai"],
    [{ ARMORIQ_BACKEND_URL: "https://staging-api.armoriq.ai" }, "https://api.armoriq.ai"],
    [{ ARMORIQ_ENV: "staging" }, "https://staging-api.armoriq.ai"],
    [{ ARMORCODEX_BACKEND_ENDPOINT: "http://127.0.0.1:3000" }, "http://127.0.0.1:3000"],
  ]) {
    const result = runConnect(root, { prompts, env: { PATH, ...env } });
    assert.equal(result.status, 17, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`login-args: login --product armorcodex --backend ${backend}\\n`), JSON.stringify(env));
  }
});

test("only an armorcodex login the plugin loads skips the installer's login", (t) => {
  const requireSdk = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
  const { saveLoginProfile } = requireSdk("@armoriq/sdk");
  const backend = "https://api.armoriq.ai";
  const homes = {};
  for (const name of ["claudeOnly", "v1", "codex"]) {
    homes[name] = mkdtempSync(join(tmpdir(), `armorcodex-connect-${name}-`));
    t.after(() => rmSync(homes[name], { recursive: true, force: true }));
  }
  const save = (home, product) => {
    const real = os.homedir;
    os.homedir = () => home;
    syncBuiltinESMExports();
    try {
      saveLoginProfile({ backend, product, apiKey: "ak_test_connect", email: "a@example.test", userId: "user-a", orgId: "org-a" });
    } finally {
      os.homedir = real;
      syncBuiltinESMExports();
    }
  };
  save(homes.claudeOnly, "armorclaude");
  mkdirSync(join(homes.v1, ".armoriq"), { recursive: true });
  writeFileSync(join(homes.v1, ".armoriq", "credentials.json"), JSON.stringify({ apiKey: "ak_test_v1" }));
  save(homes.codex, "armorcodex");

  const claudeOnly = runConnect(homes.claudeOnly);
  assert.equal(claudeOnly.status, 17, claudeOnly.stdout + claudeOnly.stderr);
  assert.match(claudeOnly.stdout, /armoriq login --product armorcodex/);
  assert.doesNotMatch(claudeOnly.stdout, /already present|login for ArmorCodex found|connected/);
  for (const name of ["v1", "codex"]) {
    const result = runConnect(homes[name]);
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /login for ArmorCodex found/, name);
  }
});

for (const [version, message] of [
  ["codex-cli 0.161.0", /Codex 0\.162 or newer is required \(found codex-cli 0\.161\.0\)/],
  ["codex-cli dev-build", /could not read the Codex version \(got: codex-cli dev-build\)/],
]) {
  test(`the installer stops before changing anything when codex --version prints ${version}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "armorcodex-codex-min-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubTools(binDir, version);

    const result = await runInstaller(root, home, binDir);

    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout, /prerequisites OK/);
    assert.deepEqual(readdirSync(home), []);
  });
}

test("the installer accepts a Codex major version above 0", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-codex-min-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir, "codex-cli 1.0.0");

  const result = await runInstaller(root, home, binDir);

  assert.match(result.stdout, /prerequisites OK \(codex-cli 1\.0\.0/);
});

test("re-running the installer upgrades an SDK left behind in node_modules", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-stale-sdk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const checkout = join(root, "checkout");
  const plugin = join(checkout, "plugins", "armorcodex");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  const source = new URL("../plugins/armorcodex/", import.meta.url).pathname;
  cpSync(join(source, "scripts"), join(plugin, "scripts"), { recursive: true });
  for (const name of ["package.json", "package-lock.json"]) cpSync(join(source, name), join(plugin, name));
  cpSync(new URL("../install_armorcodex.sh", import.meta.url).pathname, join(checkout, "install_armorcodex.sh"));
  writeFileSync(join(binDir, "codex"), "#!/bin/sh\necho 'codex-cli 0.162.0'\n");
  chmodSync(join(binDir, "codex"), 0o755);

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${binDir}${delimiter}${process.env.PATH}`,
    NO_COLOR: "1",
    npm_config_cache: process.env.npm_config_cache || join(os.homedir(), ".npm"),
    npm_config_prefix: join(root, "npm-global"),
  };
  const sdkVersion = () =>
    JSON.parse(readFileSync(join(plugin, "node_modules", "@armoriq", "sdk", "package.json"), "utf8")).version;
  const locked = JSON.parse(readFileSync(join(plugin, "package-lock.json"), "utf8"))
    .packages["node_modules/@armoriq/sdk"].version;
  const stale = "0.8.23";
  assert.notEqual(locked, stale);

  const seed = spawnSync("npm", ["install", "--omit=dev", "--no-save", "--no-audit", "--no-fund", `@armoriq/sdk@${stale}`], {
    cwd: plugin,
    encoding: "utf8",
    env,
  });
  assert.equal(seed.status, 0, seed.stderr);
  assert.equal(sdkVersion(), stale);
  saveCodexLogin(home);

  const result = spawnSync("bash", [join(checkout, "install_armorcodex.sh"), "--force-install"], {
    cwd: root,
    encoding: "utf8",
    env,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /installing LOCAL checkout/);
  assert.match(result.stdout, /npm dependencies installed/);
  assert.equal(sdkVersion(), locked);
});

test("a curl re-run over an install left at an old commit moves it to the requested ref and its SDK", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-curl-rerun-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const upstream = join(root, "upstream");
  const upstreamPlugin = join(upstream, "plugins", "armorcodex");
  const installHome = join(home, ".armoriq", "armorCodex");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(upstreamPlugin, { recursive: true });
  const source = new URL("../plugins/armorcodex/", import.meta.url).pathname;
  const installer = new URL("../install_armorcodex.sh", import.meta.url).pathname;
  cpSync(join(source, "scripts"), join(upstreamPlugin, "scripts"), { recursive: true });
  cpSync(installer, join(upstream, "install_armorcodex.sh"));
  writeFileSync(join(binDir, "codex"), "#!/bin/sh\necho 'codex-cli 0.162.0'\n");
  chmodSync(join(binDir, "codex"), 0o755);

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${binDir}${delimiter}${process.env.PATH}`,
    NO_COLOR: "1",
    npm_config_cache: process.env.npm_config_cache || join(os.homedir(), ".npm"),
    npm_config_prefix: join(root, "npm-global"),
    ARMORCODEX_GIT_URL: upstream,
    ARMORCODEX_GIT_REF: "main",
  };
  const run = (cmd, args, cwd) => {
    const result = spawnSync(cmd, args, { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, `${cmd} ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const git = (args, cwd = upstream) =>
    run("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], cwd);
  const stale = "0.8.23";

  git(["init", "--quiet", "-b", "main"]);
  const oldPackage = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  oldPackage.dependencies["@armoriq/sdk"] = stale;
  writeFileSync(join(upstreamPlugin, "package.json"), JSON.stringify(oldPackage, null, 2));
  run("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], upstreamPlugin);
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "old"]);
  const oldCommit = git(["rev-parse", "HEAD"]);

  for (const name of ["package.json", "package-lock.json"]) cpSync(join(source, name), join(upstreamPlugin, name));
  git(["commit", "--quiet", "-am", "new"]);
  const newCommit = git(["rev-parse", "HEAD"]);

  mkdirSync(join(home, ".armoriq"), { recursive: true });
  git(["clone", "--quiet", upstream, installHome], root);
  git(["reset", "--hard", "--quiet", oldCommit], installHome);
  saveCodexLogin(home);

  const result = spawnSync("bash", ["-s", "--", "--force-install"], {
    cwd: root,
    encoding: "utf8",
    env,
    input: readFileSync(installer, "utf8"),
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout, /installing LOCAL checkout/);
  assert.equal(git(["rev-parse", "HEAD"], installHome), newCommit);
  const sdk = JSON.parse(
    readFileSync(join(installHome, "plugins", "armorcodex", "node_modules", "@armoriq", "sdk", "package.json"), "utf8"),
  );
  const locked = JSON.parse(readFileSync(join(source, "package-lock.json"), "utf8"))
    .packages["node_modules/@armoriq/sdk"].version;
  assert.notEqual(locked, stale);
  assert.equal(sdk.version, locked);
});

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function pluginRepo(root) {
  const work = join(root, "origin-work");
  mkdirSync(join(work, "plugins", "armorcodex", "scripts", "lib"), { recursive: true });
  git(root, "init", "--quiet", "--initial-branch=dev", work);
  git(work, "config", "user.email", "test@example.test");
  git(work, "config", "user.name", "test");
  git(work, "config", "commit.gpgsign", "false");
  writeFileSync(join(work, "plugins", "armorcodex", "scripts", "bootstrap.mjs"), "");
  for (const file of ["scripts/hooks-file.mjs", "scripts/lib/hooks-file.mjs"]) {
    cpSync(new URL(`../plugins/armorcodex/${file}`, import.meta.url).pathname, join(work, "plugins", "armorcodex", file));
  }
  writeFileSync(
    join(work, "plugins", "armorcodex", "scripts", "lib", "config.mjs"),
    'export const loadConfig = () => (process.env.TEST_NO_LOGIN ? {} : { apiKey: "ak_test_update" });\n'
  );
  const commit = (version) => {
    writeFileSync(join(work, "plugins", "armorcodex", "package.json"), JSON.stringify({ name: "armorcodex", version }));
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", version);
    return git(work, "rev-parse", "HEAD");
  };
  return { work, commit };
}

function runPipedInstaller(root, home, binDir, env) {
  const script = readFileSync(new URL("../install_armorcodex.sh", import.meta.url));
  return spawnSync("bash", ["-s", "--", "--update"], {
    cwd: root,
    input: script,
    encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${binDir}${delimiter}${process.env.PATH}`, NO_COLOR: "1", ...env },
  });
}


test("the dev command's downloaded installer moves an existing dev install to the branch's latest commit", (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-wrapper-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  saveCodexLogin(home);
  const origin = pluginRepo(root);
  origin.commit("0.3.4");
  const installHome = join(home, ".armoriq", "armorCodex");
  git(root, "clone", "--quiet", "--depth", "1", "--branch", "dev", `file://${origin.work}`, installHome);
  const latest = origin.commit("0.3.5");
  const download = mkdtempSync(join(root, "download-"));
  const installer = join(download, "install_armorcodex.sh");
  writeFileSync(installer, readFileSync(new URL("../install_armorcodex.sh", import.meta.url)));

  const result = spawnSync("bash", [installer], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      ARMORCODEX_GIT_URL: origin.work,
      ARMORCODEX_GIT_REF: "dev",
      ARMORCODEX_INSTALL_HOME: installHome,
    },
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(installHome, "rev-parse", "HEAD"), latest);
  assert.doesNotMatch(result.stdout, /installing LOCAL checkout/);
});

for (const [installed, requested, command] of [
  ["main", "dev", "install_armorcodex.sh"],
  ["dev", "main", "install_armorcodex_dev.sh"],
]) {
  test(`the ${requested === "main" ? "stable" : requested} update command refuses an install on ${installed} and changes nothing`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "armorcodex-channel-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubTools(binDir);
    saveCodexLogin(home);
    const origin = pluginRepo(root);
    origin.commit("0.3.4");
    git(origin.work, "branch", "main");
    const installHome = join(home, ".armoriq", "armorCodex");
    git(root, "clone", "--quiet", "--depth", "1", "--branch", installed, `file://${origin.work}`, installHome);
    const before = git(installHome, "rev-parse", "HEAD");
    origin.commit("0.3.5");
    git(origin.work, "branch", "-f", "main");

    const result = runPipedInstaller(root, home, binDir, {
      ARMORCODEX_GIT_URL: origin.work,
      ARMORCODEX_GIT_REF: requested,
      ARMORCODEX_INSTALL_HOME: installHome,
    });

    const out = (result.stdout + result.stderr).replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(result.status, 1, out);
    assert.match(out, new RegExp(`is on ${installed}, not ${requested}`));
    assert.match(out, new RegExp(command.replace(".", "\\.")));
    assert.equal(git(installHome, "rev-parse", "HEAD"), before);
    assert.deepEqual(readdirSync(join(home, ".codex")), []);
  });
}

function runInstallerWithPrompts(root, home, binDir, prompts, env) {
  const script = readFileSync(new URL("../install_armorcodex.sh", import.meta.url), "utf8")
    .replace(/\nmain "\$@"\n$/, `\n${prompts}\nmain "$@"\n`);
  const path = join(root, "install.sh");
  writeFileSync(path, script);
  return spawnSync("bash", [path], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${binDir}${delimiter}${process.env.PATH}`, NO_COLOR: "1", ...env },
  });
}

function installed(home, installHome) {
  const codex = join(home, ".codex");
  return {
    head: git(installHome, "rev-parse", "HEAD"),
    config: readFileSync(join(codex, "config.toml"), "utf8"),
    hooks: readFileSync(join(codex, "hooks.json"), "utf8"),
  };
}

for (const [name, prompts, failingLogin] of [
  ["there is no terminal", "is_promptable() { return 1; }", false],
  ["the user declines the login", "is_promptable() { return 0; }\nprompt_yes_no() { return 1; }", false],
  ["the login fails", "is_promptable() { return 0; }\nprompt_yes_no() { return 0; }", true],
]) {
  test(`an update without a usable login keeps the existing install when ${name}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "armorcodex-keep-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    stubTools(binDir);
    writeFileSync(join(binDir, "armoriq"), `#!/bin/sh\necho login-called\nexit ${failingLogin ? 1 : 0}\n`);
    chmodSync(join(binDir, "armoriq"), 0o755);
    const origin = pluginRepo(root);
    origin.commit("0.3.4");
    const installHome = join(home, ".armoriq", "armorCodex");
    const env = { ARMORCODEX_GIT_URL: origin.work, ARMORCODEX_GIT_REF: "dev", ARMORCODEX_INSTALL_HOME: installHome };

    const first = runInstallerWithPrompts(root, home, binDir, "", env);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const latest = origin.commit("0.3.5");

    const result = runInstallerWithPrompts(root, home, binDir, prompts, { ...env, TEST_NO_LOGIN: "1" });

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /rolling back|removed plugin source|removed managed block/);
    assert.match(result.stdout.replace(/\x1b\[[0-9;]*m/g, ""), /Run armoriq login --product armorcodex --backend https:\/\/api\.armoriq\.ai, then start a new Codex session/);
    assert.equal(result.stdout.includes("login-called"), failingLogin);
    const after = installed(home, installHome);
    assert.equal(after.head, latest);
    assert.match(after.config, /ArmorCodex managed block/);
    assert.equal(after.hooks.split(`${installHome}/plugins/armorcodex/scripts/bootstrap.mjs`).length - 1, 8);
  });
}

test("a fresh install without a usable login still rolls back", (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-fresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  const origin = pluginRepo(root);
  origin.commit("0.3.5");
  const installHome = join(home, ".armoriq", "armorCodex");

  const result = runInstallerWithPrompts(root, home, binDir, "is_promptable() { return 1; }", {
    ARMORCODEX_GIT_URL: origin.work,
    ARMORCODEX_GIT_REF: "dev",
    ARMORCODEX_INSTALL_HOME: installHome,
    TEST_NO_LOGIN: "1",
  });

  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /removed plugin source/);
  assert.equal(existsSync(installHome), false);
  assert.doesNotMatch(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /ArmorCodex managed block/);
});

test("a local checkout run without a login leaves ARMORCODEX_INSTALL_HOME alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-local-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const installHome = join(home, ".armoriq", "armorCodex");
  mkdirSync(installHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  writeFileSync(join(installHome, "keep.txt"), "not used by a local checkout run");

  const result = await runInstaller(root, home, binDir, "--force-install");

  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stdout, /rolling back/);
  assert.equal(readFileSync(join(installHome, "keep.txt"), "utf8"), "not used by a local checkout run");
});

test("an update moves an existing ArmorCodex SessionEnd hook to the 3s timeout Codex honours", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-session-end-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const hooksPath = join(home, ".codex", "hooks.json");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  stubTools(binDir);
  saveCodexLogin(home);

  const fresh = await runInstaller(root, home, binDir);
  assert.equal(fresh.status, 0, fresh.stderr || fresh.stdout);
  const installed = JSON.parse(readFileSync(hooksPath, "utf8"));
  assert.equal(installed.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(installed.hooks.Stop[0].hooks[0].timeout, 30);

  const other = { type: "command", command: "/opt/other-tool/on-end", timeout: 30 };
  installed.hooks.SessionEnd[0].hooks[0].timeout = 30;
  installed.hooks.SessionEnd.push({ hooks: [other] });
  writeFileSync(hooksPath, `${JSON.stringify(installed, null, 2)}\n`);
  const ourCommand = installed.hooks.SessionEnd[0].hooks[0].command;

  const update = await runInstaller(root, home, binDir);

  assert.equal(update.status, 0, update.stderr || update.stdout);
  assert.match(update.stdout, /updated ArmorCodex SessionEnd hook\(s\)/);
  assert.doesNotMatch(update.stdout, /added missing/);
  const { hooks } = JSON.parse(readFileSync(hooksPath, "utf8"));
  assert.deepEqual(hooks.SessionEnd[0].hooks, [{ type: "command", command: ourCommand, timeout: 3 }]);
  assert.deepEqual(hooks.SessionEnd[1].hooks, [other]);

  const again = await runInstaller(root, home, binDir);
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.match(again.stdout, /global hooks already reference ArmorCodex/);
});

test("a [features] header with a trailing comment still gets the hooks flag", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-features-comment-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), "[features] # mine\njs_repl = true\n");
  stubTools(binDir);
  saveCodexLogin(home);

  const result = await runInstaller(root, home, binDir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /hooks feature flag not set/);
  const config = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  assert.equal(config.match(/^\[features\]/gm)?.length, 1, config);
  assert.match(config, /^\[features\] # mine\nhooks = true\njs_repl = true$/m);
});

const OLD_MANAGED_BLOCK = '\n# >>> ArmorCodex managed block (do not edit manually) >>>\n[features]\ncodex_hooks = true\n\n[mcp_servers.armorcodex-policy]\ncommand = "node"\nargs = ["/old/bootstrap.mjs", "mcp"]\n# <<< ArmorCodex managed block <<<\n';

for (const { name, before, runs = 1, uninstall = false, features } of [
  { name: "an existing [features] table gets the hooks flag merged in", before: "[features]\njs_repl = true\n", features: ["hooks = true", "js_repl = true"] },
  { name: "a config with no [features] table gets one", before: 'model = "o3"\n', features: ["hooks = true"] },
  { name: "a config an old installer left with two [features] tables heals", before: `[features]\njs_repl = true\n${OLD_MANAGED_BLOCK}`, features: ["hooks = true", "js_repl = true"] },
  { name: "a hooks value the user set is kept", before: "[features]\nhooks = false\n", features: ["hooks = false"] },
  { name: "re-running does not add a second table or flag", before: "[features]\njs_repl = true\n", runs: 3, features: ["hooks = true", "js_repl = true"] },
  { name: "uninstall leaves a single [features] table", before: "[features]\njs_repl = true\n", uninstall: true, features: ["hooks = true", "js_repl = true"] },
]) {
  test(`config.toml: ${name}`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), "armorcodex-features-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const binDir = join(root, "bin");
    const configPath = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(configPath, before);
    stubTools(binDir);
    saveCodexLogin(home);

    for (let run = 0; run < runs; run++) {
      const result = await runInstaller(root, home, binDir);
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }
    if (uninstall) {
      const result = await runInstaller(root, home, binDir, "--uninstall");
      assert.equal(result.status, 0, result.stderr || result.stdout);
    }

    const config = readFileSync(configPath, "utf8");
    assert.equal(config.match(/^\s*\[features\]/gm)?.length, 1, config);
    const table = config.split(/^\s*\[features\][^\n]*\n/m)[1].split(/^\s*\[/m)[0];
    assert.deepEqual(table.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")).sort(), features, config);
    assert.equal(/ArmorCodex managed block/.test(config), !uninstall, config);
  });
}

function policyServerEnvNames() {
  const seen = new Set();
  const names = new Set();
  const queue = [
    new URL("../plugins/armorcodex/scripts/policy-mcp.mjs", import.meta.url),
    new URL("../plugins/armorcodex/node_modules/@armoriq/sdk/dist/debug.js", import.meta.url),
    new URL("../plugins/armorcodex/node_modules/@armoriq/sdk/dist/endpoints.js", import.meta.url)
  ];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file.href)) continue;
    seen.add(file.href);
    const source = readFileSync(file, "utf8");
    for (const [, spec] of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) queue.push(new URL(spec, file));
    for (const [, dotted, quoted] of source.matchAll(/env\.([A-Z][A-Z0-9_]*)|["'`]((?:ARMORIQ|ARMORCODEX)_[A-Z0-9_]+|BACKEND_ENDPOINT)["'`]/g)) {
      const name = dotted ?? quoted;
      if (/^(ARMORIQ|ARMORCODEX)_|^BACKEND_ENDPOINT$|^DO_NOT_TRACK$/.test(name)) names.add(name);
    }
  }
  return names;
}

test("the policy MCP server is allowed every ArmorIQ variable it reads and keeps the user's own env_vars entries across re-installs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "armorcodex-env-vars-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const configPath = join(home, ".codex", "config.toml");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const userEntries = ['"MY_TOKEN"', '{ name = "REMOTE_TOKEN", source = "remote" }'];
  writeFileSync(configPath, OLD_MANAGED_BLOCK.replace("# <<<", `env_vars = [${userEntries.join(", ")}, "ARMORIQ_ENV"]\n# <<<`));
  stubTools(binDir);
  saveCodexLogin(home);

  for (let run = 0; run < 2; run++) {
    const result = await runInstaller(root, home, binDir);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }

  const config = readFileSync(configPath, "utf8");
  const lines = config.match(/^env_vars = \[(.*)\]$/gm) ?? [];
  assert.equal(lines.length, 1, config);
  const entries = lines[0].slice("env_vars = [".length, -1).match(/"[^"]*"|\{[^}]*\}/g);
  const env = Object.fromEntries([...config.matchAll(/^env = \{(.*)\}$/gm)].flatMap(([, body]) => [...body.matchAll(/(\w+)\s*=/g)].map(([, key]) => [key, true])));
  const required = [...policyServerEnvNames()].filter((name) => !env[name]).map((name) => `"${name}"`);
  assert.ok(required.includes('"ARMORIQ_ENV"'));
  assert.equal(new Set(entries).size, entries.length, config);
  assert.deepEqual([...entries].sort(), [...new Set([...userEntries, ...required])].sort(), config);
  const manifest = JSON.parse(readFileSync(new URL("../plugins/armorcodex/.mcp.json", import.meta.url), "utf8"));
  assert.deepEqual([...manifest.mcpServers["armorcodex-policy"].env_vars].sort(), required.map((name) => JSON.parse(name)).sort());
});
