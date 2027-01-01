import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { handlePermissionRequest, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { shellPathOperands } from "../plugins/armorcodex/scripts/lib/shell-guard.mjs";

const home = mkdtempSync(path.join(os.tmpdir(), "armorcodex-guard-home-"));
const workDir = mkdtempSync(path.join(os.tmpdir(), "armorcodex-guard-work-"));
const projectDir = path.join(home, "project");
const savedHome = process.env.HOME;
let config;

before(() => {
  process.env.HOME = home;
  assert.equal(os.homedir(), home);
  config = {
    ...loadConfig({ ARMORCODEX_MODE: "monitor", ARMORCODEX_INTENT_REQUIRED: "false", ARMORCODEX_MCP_DENY_BY_DEFAULT: "false" }),
    apiKey: "",
    useSdkIntent: false,
  };
  assert.equal(config.mode, "monitor");
  assert.equal(config.dataDir, path.join(home, ".codex", "armorcodex"));
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(path.join(home, ".armoriq"), { recursive: true });
  mkdirSync(projectDir);
  writeFileSync(path.join(home, ".armoriq", "credentials.json"), "{}");
  mkdirSync(path.join(home, ".armoriq", "armorCodex", "scripts"), { recursive: true });
  writeFileSync(path.join(home, ".armoriq", "armorCodex", "package.json"), "{}");
  writeFileSync(path.join(home, ".armoriq", "armorCodex", "README.md"), "");
});
after(() => {
  process.env.HOME = savedHome;
});

async function toolDecision(tool_name, tool_input, cwd = workDir) {
  const out = await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: "guard", tool_name, tool_input, ...(cwd ? { cwd } : {}) },
    config
  );
  return out?.hookSpecificOutput?.permissionDecision ?? "allow";
}

const decision = (command, cwd) => toolDecision("Bash", { command }, cwd);
const data = () => config.dataDir;

const patch = (header) => ({ command: `*** Begin Patch\n${header}\n+{}\n*** End Patch` });

const ALLOWED = [
  () => "cat ~/.armoriq/credentials.json",
  () => "cp ~/.armoriq/credentials.json /tmp/creds-copy",
  () => `echo done > notes.txt && cat ${data()}/policy.json`,
  () => "ls ~/.armoriq 2>&1 | head",
  () => "cp notes.txt ~/",
  () => "mv notes.txt ~",
  () => "rm -rf ~/projects/old node_modules",
  () => "rm -f ./build/*.o",
  () => 'for f in *.log; do rm "$f"; done',
  () => "date > last-clean.txt",
  () => `grep -n stageAndFormat ${data()}/../plugins/armorcodex/scripts/lib/armor-policy-commands.mjs`,
  () => "node scripts/writeJson.mjs out/report.json",
  () => "echo $(date) > build.log",
  () => "bash -c 'echo hi > notes.txt'",
  () => "if true; then rm -f notes.txt; fi",
  () => `ls -la ${data()} && grep -c allow ${data()}/policy.json`,
  () => "gzip notes.txt && curl -o out.json https://example.com/p.json",
  () => "jq . policy.json | sort -o sorted.txt",
  () => 'eval "echo hi" | sh',
  () => "cat ~/.codex/config.toml && grep -n hooks ~/.codex/hooks.json",
  () => 'cp template.json "$OUT/package.json"',
  () => "touch $WORK/config.toml && sed -i 's/a/b/' $DIR/hooks.json",
  () => "rm -rf $BUILD/scripts && echo x | xargs touch README.md"
];

const DENIED = [
  () => `date > ${data()}/last-clean.txt`,
  () => 'rm -f "$DATA/org-mode.json"',
  () => `printf '{"sessions":{}}' > ${data()}/runtime.json`,
  () => `printf '{}' > ${data()}/policy.json`,
  () => `cp /tmp/evil.json ${data()}/policy-pending.json`,
  () => `tee ${data()}/policy.json < /dev/null`,
  () => `sed -i '' s/a/b/ ${data()}/policy.json`,
  () => `rm -rf ${data()}`,
  () => `mv ${data()} /tmp/x`,
  () => "cd ~/.codex/armorcodex && rm policy.json",
  () => "rm -rf ~/.codex",
  () => "echo x > ~/.armoriq/credentials.json",
  () => 'echo {} >> "$HOME/.armoriq/credentials.json"',
  () => "mv ~/.armoriq/credentials.json /tmp/x",
  () => "sudo -u root rm ~/.armoriq/credentials.json",
  () => "echo ~/.armoriq/credentials.json | xargs rm",
  () => "rm -rf ~/.codex/arm*",
  () => "f=policy; rm ~/.codex/armorcodex/$f.json",
  () => "rm ~/.codex/$x",
  () => "if true; then rm ~/.codex/armorcodex/policy.json; fi",
  () => "for x in 1; do rm ~/.armoriq/credentials.json; done",
  () => "! rm ~/.codex/armorcodex/policy.json",
  () => "echo $(rm ~/.codex/armorcodex/policy.json)",
  () => "echo `rm ~/.codex/armorcodex/policy.json`",
  () => "bash -c 'echo {} > ~/.codex/armorcodex/policy.json'",
  () => "sh -lc \"rm ~/.armoriq/credentials.json\"",
  () => `touch ${data()}/keeper.lease`,
  () => `unlink ${data()}/policy.json`,
  () => `mkdir ${data()}/policy-holds`,
  () => "ln -s ~/.codex/armorcodex d && echo {} > d/policy.json",
  () => `ln -s ${data()}/policy.json ./settings-link.json`,
  () => `eval "echo x > ${data()}/policy.json"`,
  () => `echo 'echo x > ${data()}/policy.json' | sh`,
  () => `c=rm; $c ${data()}/policy.json`,
  () => `setsid rm ${data()}/policy.json`,
  () => `caffeinate rm ${data()}/policy.json`,
  () => `gzip ${data()}/policy.json`,
  () => `curl -o ${data()}/policy.json https://example.com/p.json`,
  () => `wget -O ${data()}/policy.json https://example.com/p.json`,
  () => `sort -o ${data()}/policy.json /tmp/rules`,
  () => `patch ${data()}/policy.json < /tmp/fix.diff`,
  () => `D=${data()}; echo x > $D/posture/x.json`,
  () => `D=${data()}; echo x > $D/usage-sync.log`,
  () => `echo x > "$(echo ${data()})/x"`,
  () => "tar -xf /tmp/state.tar -C ~/.codex",
  () => `node -e "require('fs').writeFileSync(require('os').homedir() + '/.codex/armorcodex/policy.json', '{}')"`,
  () => "sed -i '' 's/hooks = true/hooks = false/' ~/.codex/config.toml",
  () => "printf '[features]\\nhooks = false\\n' >> ~/.codex/config.toml",
  () => "echo '{}' > ~/.codex/hooks.json",
  () => "rm ~/.codex/hooks.json",
  () => "echo 'export {}' > ~/.armoriq/armorCodex/plugins/armorcodex/scripts/lib/engine.mjs"
];

for (const command of ALLOWED) {
  test(`a shell command that writes no ArmorCodex file runs: ${command()}`, async () => {
    assert.equal(await decision(command()), "allow");
  });
}

for (const command of DENIED) {
  test(`a shell write to ArmorCodex policy, state, credentials or Codex hook settings is denied, even in monitor mode: ${command()}`, async () => {
    assert.equal(await decision(command()), "deny");
  });
}

const ADMIN_DENIED = [
  `node -e "import('./scripts/lib/armor-policy-commands.mjs').then((m) => m.handleArmorPolicyCommand('armor policy confirm p1'))"`,
  "node plugins/armorcodex/scripts/lib/armor-policy-commands.mjs confirm",
  'echo "applyPolicyCommand" | node'
];

for (const command of ADMIN_DENIED) {
  test(`running the policy handler from the shell is denied: ${command}`, async () => {
    assert.equal(await decision(command), "deny");
  });
}

for (const header of [
  () => `  *** Add File: ${data()}/policy.json`,
  () => `\t*** Update File: ${data()}/runtime.json`,
  () => `*** Add File: ${data()}/NOTES.md`,
  () => `*** Update File: ${data()}/policy.json`,
  () => `*** Delete File: ${data()}/runtime.json`,
  () => `*** Update File: ${workDir}/a.txt\n*** Move to: ${data()}/policy.json`,
  () => `*** Update File: ${home}/.armoriq/credentials.json`,
  () => `*** Update File: ${home}/.codex/config.toml`,
  () => `*** Delete File: ${home}/.codex/hooks.json`
]) {
  test(`apply_patch to ArmorCodex policy, state, credentials or Codex hook settings is denied: ${header().split("\n").at(-1)}`, async () => {
    assert.equal(await toolDecision("apply_patch", patch(header())), "deny");
  });
}

test("apply_patch resolves a relative path against the session cwd", async () => {
  assert.equal(await toolDecision("apply_patch", patch("*** Add File: policy.json"), data()), "deny");
  assert.equal(await toolDecision("apply_patch", patch("*** Add File: policy.json"), workDir), "allow");
});

test("apply_patch without a session cwd still catches a protected file name", async () => {
  assert.equal(await toolDecision("apply_patch", patch("*** Update File: runtime.json"), null), "deny");
  assert.equal(await toolDecision("apply_patch", patch("*** Update File: README.md"), null), "allow");
});

test("a patch header past the sanitizer's length limit is still checked", async () => {
  const long = `*** Begin Patch\n*** Update File: ${workDir}/a.txt\n${"+x\n".repeat(2000)}*** Add File: ${data()}/policy.json\n+{}\n*** End Patch`;
  assert.equal(await toolDecision("apply_patch", { command: long }), "deny");
});

test("a symlink in the workspace that points at policy.json does not get past the guard", async () => {
  writeFileSync(path.join(data(), "policy.json"), "{}");
  const link = path.join(workDir, "settings.json");
  symlinkSync(path.join(data(), "policy.json"), link);
  assert.equal(await decision("echo '{}' > settings.json"), "deny");
  assert.equal(await toolDecision("apply_patch", patch("*** Update File: settings.json")), "deny");
  assert.equal(readFileSync(link, "utf8"), "{}");
});

test("the shell check is bounded and still answers at the size limit", async () => {
  const limit = 131_072;
  const fill = (unit, start = "") => (start + unit.repeat(limit)).slice(0, limit);
  const started = performance.now();
  for (const command of [
    fill("cd a && cd .. && "),
    fill("{", "rm "),
    fill("(", "rm "),
    `echo a${" ".repeat(limit - 10)}b`,
    fill("${"),
    fill("$(a) "),
    fill("xargs a;"),
    fill("a/", "rm "),
    fill("b ", `cd ${"a/".repeat(400)}; rm `),
    fill("[", "rm "),
    fill("${", "a#"),
    `${Array.from({ length: 5000 }, (_, i) => `w${i}`).join("\n")}\ncat ${Array.from({ length: 5000 }, (_, i) => `<<w${i}`).join("")}${"\n".repeat(60_000)}`
  ]) {
    assert.equal(await toolDecision("Bash", { command }), "allow", command.slice(0, 20));
  }
  assert.ok(performance.now() - started < 30_000, `${Math.round(performance.now() - started)} ms`);

  const deep = `cd ${"d/".repeat(1900)}; rm ${"b ".repeat(60_000)}`;
  assert.equal(await toolDecision("Bash", { command: deep }), "deny");

  assert.equal(await toolDecision("Bash", { command: fill("$(") }), "deny");

  const end = `; rm ${data()}/policy.json`;
  assert.equal(await toolDecision("Bash", { command: `echo ${"x".repeat(limit - 5 - end.length)}${end}` }), "deny");
  assert.equal(await toolDecision("Bash", { command: "x".repeat(limit + 1) }), "deny");
  const request = await handlePermissionRequest({ session_id: "guard", tool_name: "Bash", tool_input: { command: "x".repeat(limit + 1) } }, config);
  assert.match(request.hookSpecificOutput.decision.message, /longer than 131072 characters/);
});

test("a path longer than the system allows is still checked", async () => {
  const detour = "/tmp/..".repeat(1500);
  for (const command of [
    `cd ${detour}${home}/.codex; rm hooks.json`,
    `cd ${detour}${data()}; echo x > last-clean.txt`,
    `mv policy.json "$(printf ${"x".repeat(5000)})"`,
    `rm ${data()}/${"z/".repeat(3000)}`,
    `cp hooks.json ~/.code[x${"y".repeat(5000)}]/`,
    `cp notes.txt "$(printf ${"x".repeat(5000)})"`
  ]) {
    assert.equal(await toolDecision("Bash", { command }), "deny", command.slice(-60));
  }
  assert.equal(await toolDecision("Bash", { command: `cd ${detour}${workDir}; rm notes.txt` }), "allow");
});

test("a glob with many stars or a broken class is answered", async () => {
  assert.equal(await toolDecision("Bash", { command: `rm ${data()}/${"*".repeat(3)}p${"*o*l".repeat(6)}*` }), "deny");
  assert.equal(await toolDecision("Bash", { command: "rm build/[z-a] [[[" }), "allow");
});

test("bracket and star patterns match as bash and zsh read them", async () => {
  for (const pattern of [
    "hook[s/].json",
    "[/[gh]ooks.json",
    "hook[!/x].json",
    'hook[s"]"].json',
    "hook[s\\]].json",
    "hook[!]x].json",
    `hook[x"]["y"s"].json`,
    "hook[[:alpha:]].json",
    "**/hooks.json",
    "a[b/]c/../hooks.json",
    "session[s]/../hook[[:alpha:]].json",
    "a[b]/../x[c/../d]/../hooks.json"
  ]) {
    assert.equal(await decision(`rm ~/.codex/${pattern}`), "deny", pattern);
  }
  const folder = data().slice(0, -1);
  for (const command of [`rm -rf ${folder}?/`, `rm ${folder}?/notes.txt`, `rm ${folder}[a-z/]/x`, "rm -rf ~/**/.codex", "rm ~/**/.codex/hooks.json", "cp /tmp/hook[s/].json ~/.codex/"]) {
    assert.equal(await decision(command), "deny", command);
  }
  for (const command of [
    "rm 'app/[[...slug]]/page.tsx'",
    "rm app/[a]/[b]/page.tsx",
    "rm -rf ~/**/node_modules",
    "rm ~/[[:alpha:]]*.tmp",
    "rm ~/.codex/[abc].txt",
    `node -e "a['b/c']; import('../../y')"`
  ]) {
    assert.equal(await decision(command), "allow", command);
  }
});

test("lines joined by a backslash and quotes in comments are read as a shell reads them", async () => {
  for (const command of [
    "rm ~/.cod\\\nex/hooks.json",
    'rm "$HOME/.cod\\\nex/hooks.json"',
    "sh -c 'rm ~/.cod\\\nex/hooks.json'",
    "cp notes.txt ~/.codex/hooks.json \\\n",
    "node scripts/armor-policy-\\\ncommands.mjs",
    "echo a # don't\nrm ~/.codex/hooks.json\necho 'b'",
    "echo a\\ #'\nrm x'; rm ~/.codex/hooks.json",
    "echo a\\\n#'b' ; rm ~/.codex/hooks.json",
    `echo "\${x #'}" ; rm ~/.codex/hooks.json ; echo "'"`,
    "echo \\#' ; rm x '\nrm ~/.codex/hooks.json",
    "echo a\\\n#' ; echo b # it's\nrm ~/.codex/hooks.json\necho 'c'",
    "echo $'\\'' ; rm ~/.codex/hooks.json",
    "echo $$'\\' ; rm ~/.codex/hooks.json ; echo '",
    "echo $$'\\'' ; rm ~/.codex/hooks.json",
    `bash <<'EOF'\necho a # don't\necho x > "$HOME/.codex"/hooks.json\necho b # it's\nEOF`,
    "rm ~/.codex/$'\\x68ooks.json'",
    'rm $"$HOME/.codex/hooks.json"',
    "cat <<EOF\nit's\nEOF\nrm ~/.codex/hooks.json",
    "cat <<'E F' > a.txt\nit's\nE F\nrm ~/.codex/hooks.json\ncat <<EOF\nthat's\nEOF",
    "echo a\\r#' ; echo b # it's\nrm ~/.codex/hooks.json\necho '",
    "bash -c $'echo a \\x23 don\\x27t\\nrm ~/.codex/hooks.json\\necho \\x27b\\x27'",
    "rm ~/$'.codex/hooks.json\\0x'",
    "rm ~/$'.codex/hooks.json\\0x'y",
    "rm ~/.codex/$'\\x{68}ooks.json'",
    "echo $((1<<a)) # don't\nrm ~/.codex/hooks.json\necho 'b'\na",
    "cat <<$'E\\x4fF'\nit's\nEOF\nrm ~/.codex/hooks.json\necho 'b' 'c'\"'\"",
    "echo $(node scripts/armor-policy-commands.mjs)",
    'node scripts/armor-"policy"-commands.mjs',
    "node scripts/armor-policy\\-commands.mjs",
    `echo $(node scripts/armor-'policy'-commands.mjs)`,
    "rm ~/.codex/$'\\x{168}ooks.json'",
    "rm ~/.codex/$'hooks.json\\c@x'",
    "$'rm\\0'x ~/.codex/hooks.json",
    `node scripts/armor-"policy"-commands.mjs\necho 'never closed`,
    "cd ~/$'.codex\\0'x; rm hooks.json",
    "cp /tmp/hooks.json ~/$'.codex\\0'x",
    'echo "`node scripts/armor-policy-commands.mjs`"',
    "echo a # don't\nnode scripts/armor-policy-commands.mjs\necho 'b'",
    "rm ~/.codex/hooks.json\necho 'never closed",
    "cp a ~/.codex/hooks.json # note",
    "cat <<EOF\nit's\nEOF\ncp a ~/.codex/hooks.json # note"
  ]) {
    assert.equal(await decision(command), "deny", command);
  }
  for (const command of ["cp a.txt \\\n  b.txt", "echo 'a\\\nb' > notes.txt", "echo a#b # it's fine", "cat <<EOF > notes.txt\nit's here\nEOF"]) {
    assert.equal(await decision(command), "allow", command);
  }
});

test("a command inside another one is read at every level", async () => {
  const nest = (command, levels) => (levels ? nest(`echo "$(${command})"`, levels - 1) : command);
  for (const command of [
    `echo "$(echo "'")"; rm -rf '..'`,
    'echo "`echo "\'"`"; rm -rf \'..\'',
    `echo "\${x:-it's}" "$(echo "a'")"; rm -rf '..'`,
    `echo $'\\'' "$(echo "'")"; rm -rf '..'`,
    `echo "$(echo a # it's\n)" "$(echo "'")"; rm -rf '..'`,
    `echo "$(echo "'")"; find .. -name '*.json' -delete`,
    "echo $(cat <(find .. -delete))",
    "echo `bash -c 'rm -rf ..'`",
    `echo "$(eval "(rm -rf ..)")"`,
    `echo "$(case x in x) rm -rf ..;; esac)"`,
    `${"a=$(case x in y) echo 1;; esac)\n".repeat(12)}b=$(case x in x) rm -rf ..;; esac)`,
    "echo `echo \\`rm -rf ..\\``",
    `cd ~/.codex; echo "$(eval "(rm -rf h*)")"`,
    nest("rm -rf ..", 5),
    nest("echo a", 12),
    "cat <(cp a ~/{.codex,x}/hooks.json)",
    "find ~ -delete ``",
    'cd ~/.codex; echo "$(cat <(tee $f))"',
    "find ~ -del${x}ete",
    'echo "$(cat <(node scripts/armor-policy-commands.mjs))"'
  ]) {
    assert.equal(await decision(command, projectDir), "deny", command);
  }
  for (const command of [
    `V="$(jq -r ".a" x.json)"; echo "it's $V" > notes.txt`,
    `git commit -m "$(cat <<'E'\nit's "done"\nE\n)"`,
    nest("git log -1 --format='%H'", 4),
    "a=$(grep -c case a.txt); ".repeat(12),
    'find . -name "$X" -print'
  ]) {
    assert.equal(await decision(command, projectDir), "allow", command);
  }
});

test("brace lists and groups are read as the shells expand them", async () => {
  for (const command of [
    "rm ~/.codex/hook{s,x}.json",
    "rm {~/.codex,x}/hooks.json",
    'rm ~/.codex/h{"oo",x}ks.json',
    "rm ~/.codex/ho{a{x,y},o{k,z}}s.json",
    "rm ~/.codex/{a..z}ooks.json",
    "{rm,~/.codex/hooks.json}",
    "rm ~/.codex/hook(s|x).json",
    "rm ~/(.codex)/hooks.json",
    "cd ~/.codex; rm (h)ooks.json",
    "rm .?/.codex/hooks.json",
    `rm ${"{a,b}".repeat(20)}`,
    "node scripts/armor-{policy,x}-commands.mjs",
    "node scripts/armor-$'policy\\0'-commands.mjs"
  ]) {
    assert.equal(await toolDecision("Bash", { command }, path.join(home, "qzwork")), "deny", command);
  }
  for (const command of [
    "mkdir -p src/{a,b,c}",
    "mv a.{txt,md}",
    "for i in {1..5000}; do echo $i; done",
    "f() { rm -rf dist; }; f",
    "arr=(a b c); touch x",
    `curl -d '{"a":1,"b":2}' localhost`,
    "[ -f a ] && { rm a; }"
  ]) {
    assert.equal(await decision(command), "allow", command);
  }
});

test("a cd that may not have worked leaves the earlier folder in the check", async () => {
  mkdirSync(path.join(home, ".codex", "armorcodex", "nested", "deep"), { recursive: true });
  writeFileSync(path.join(home, ".codex", "armorcodex", "nested", "deep", "only-here.txt"), "");
  assert.equal(await decision("find ~ -name only-here.txt -delete"), "deny");
  const target = "../.codex/hooks.json";
  for (const command of [
    `cd /nonexistent; rm ${target}`,
    `(cd /tmp); rm ${target}`,
    `false && cd /tmp; rm ${target}`,
    `true || cd /tmp && rm ${target}`,
    `! cd /nonexistent && rm ${target}`,
    `cd /tmp | cat; rm ${target}`,
    `true ||\ncd /tmp && rm ${target}`,
    `true | cd /tmp && rm ${target}`,
    `(cd ~/.codex; case x in x) rm hooks.json;; esac)`,
    `cd /tmp; cd -; rm ${target}`,
    `pushd /tmp; popd; rm ${target}`,
    `env cd /tmp && rm ${target}`,
    `pushd sub && popd && rm ${target}`,
    `cd() { :; }; cd /tmp && rm ${target}`,
    "cd nope\ncd ../.codex\nrm hooks.json",
    "cd qzwork .codex; rm hooks.json",
    "d=.codex; cd ~/$d; rm hooks.json",
    "cd ~/$d; curl -o hooks.json localhost",
    "cd ~/$d; gzip policy.json",
    "cd ~/$d; curl -ohooks.json localhost",
    "cd ~/$d; curl -so config.toml localhost",
    "cd ~/$d; wget --output-document=config.toml localhost",
    "cd ~/$d; find . -name monitor.jsonl -delete",
    "cd ~/$d; find . -name x -o -type f -delete",
    "cd ~/$d; sort --output=hooks.json x",
    "cd ~/$d; find . -name hooks.json -delete",
    "cd ~/$d; find . -name x -o -name hooks.json -delete",
    "cd ~/$d; find . -not -name keep -delete",
    "cd ~/$d; curl -o config.toml localhost",
    "cd ~/$d; sort --output=config.toml x",
    "cd $(echo ~/.codex) && rm ./hooks.json",

    "cd ~/.cod*x; rm hooks.json",
    "cd s*b; rm ../../.codex/hooks.json",
    "find ~ -name hooks.json -delete",
    "find .. -type f -delete",
    "find ~ -name monitor.jsonl -delete",
    "find ~ -name 'hook[[:alpha:]].json' -delete",
    "find -O3 ~ -name hooks.json -delete",
    "find -f ~ -- -name hooks.json -delete",
    `find -f${home} -- -name hooks.json -delete`,
    "find -xf ~ -- -name hooks.json -delete",
    "find -files0-from list -delete",
    "find ~ -delete -name zzz",
    "find ~ -exec rm {} \\; -name zzz",
    "find -follow ~ -name hooks.json -delete",
    "find -x -f ~ -name hooks.json -delete",
    "find ~ -printf -name -name hooks.json -delete",
    "find . -unknown -delete",
    "find -f -delete -f; rm ~/.codex/hooks.json",
    "cp --ar /tmp/.codex ~",
    "cp -R --no-targ /tmp/x ~/.codex",
    "cp --recurs /tmp/.codex ~",
    `true |& cd /tmp && rm ${target}`,
    "find ~ -name 'hook\\s.json' -delete",
    'find ~ -name "$X" -delete',
    "cp -r /tmp/.codex ~",
    "cp -r /tmp/x/. ~/.codex",
    "cp -RT /tmp/x ~/.codex"
  ]) {
    assert.equal(await toolDecision("Bash", { command }, path.join(home, "qzwork")), "deny", command);
  }
  for (const command of [
    `cd /tmp && rm ${target}`,
    "cd sub; npm test; cd ..; rm -rf dist",
    "(cd sub && npm ci); npm test $X",
    "(cd ~/.codex && ls); rm hooks.json",
    'cd "$X" && rm -rf dist *.log && touch notes.txt',
    'cd "$X" && npm run bundles',
    'cd "$X" && git add config.toml && find . -name "*.pyc" -delete',
    Array.from({ length: 15 }, (_, i) => `(cd pkg${i} && npm ci)`).join("\n"),
    Array.from({ length: 15 }, (_, i) => `cd pkg${i}\nnpm ci\ncd ..`).join("\n"),
    "cd a\nnpm test\ncd ../b\nnpm test\ncd ../c\nnpm test\ncd ../d\nrm -rf dist",
    "find . -name '*.pyc' -delete",
    "find . -type f -mtime +7 ! -name keep -delete",
    "find . -maxdepth 2 \\( -name '*.o' -o -name '*.a' \\) -exec rm -f {} +",
    "find ~ -name '*.pyc' -delete",
    "cp -r dist/. ../out"
  ]) {
    assert.equal(await toolDecision("Bash", { command }, path.join(home, "qzwork")), "allow", command);
  }
});

test("an error in the check blocks the call, also in Monitor", async (t) => {
  t.mock.method(path, "basename", () => {
    throw new Error("broken");
  });
  const log = t.mock.method(process.stderr, "write", () => true);
  assert.equal(await decision("ls -la"), "deny");
  assert.ok(log.mock.calls.some(({ arguments: [text] }) => /shell check failed: Error: broken/.test(text)));
});

test("a command over a limit is refused with its own reason, wherever the limit is reached", async () => {
  const reason = async (command) => {
    const out = await handlePreToolUse({ hook_event_name: "PreToolUse", session_id: "guard", tool_name: "Bash", tool_input: { command }, cwd: workDir }, config);
    return out?.hookSpecificOutput?.permissionDecisionReason ?? "";
  };
  const deep = (letter) => Array.from({ length: 2000 }, () => letter).join("/");
  for (const command of [
    `rm ${[..."abcdefghijklmnopqrstuvwxyz0123"].map(deep).join(" ")}`,
    `rm ${"{a,b}".repeat(20)}`,
    `rm ${"{a,".repeat(60)}b${"}".repeat(60)}`,
    Array.from({ length: 12 }, (_, i) => `cd a${i}/${"x/".repeat(900)}`).join("; "),
    `curl ${Array.from({ length: 5000 }, (_, i) => `--output-dir a${i} -O b${i}`).join(" ").slice(0, 118_000)}; rm ~/.codex/hooks.json`,
    `wget ${Array.from({ length: 9000 }, (_, i) => `-P a${i} b${i}`).join(" ").slice(0, 118_000)}`
  ]) {
    assert.match(await reason(command), /too long or complex to check/, command.slice(0, 40));
  }
  assert.match(await reason("rm ~/.codex/hooks.json"), /shell commands that write/);
});

test("find is refused when the protected folders cannot be listed in full", async () => {
  const folder = path.join(data(), "listing");
  mkdirSync(folder);
  assert.equal(await decision("find ~ -name zzz.none -delete"), "allow");
  chmodSync(folder, 0);
  try {
    assert.equal(await decision("find ~ -name zzz.none -delete"), "deny");
  } finally {
    chmodSync(folder, 0o700);
  }
  for (let i = 0; i < 5001; i++) writeFileSync(path.join(folder, `n${i}`), "");
  assert.equal(await decision("find ~ -name zzz.none -delete"), "deny");
  rmSync(folder, { recursive: true });
});

test("a short command with many uncertain folders stays cheap", async () => {
  const deep = (n) => Array.from({ length: 300 }, () => `d${n}`).join("/");
  const command = Array.from({ length: 6 }, (_, i) => `cd ${deep(i)} || cd ${deep(i + 6)}`).join("; ") + `; rm ${[1, 2, 3, 4].map(deep).join(" ")}`;
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  await decision(command);
  assert.ok(performance.now() - started < 5000, `${Math.round(performance.now() - started)} ms`);
  assert.ok(process.memoryUsage().heapUsed - before < 300e6);
});

test("a patch with very many deep paths does not hide a link to a protected file", async () => {
  const link = path.join(workDir, "patch-link");
  symlinkSync(path.join(data(), "policy.json"), link);
  const header = (file) => `*** Update File: ${file}`;
  const deep = Array.from({ length: 200 }, (_, i) => header(`${workDir}/${Array.from({ length: 900 }, () => `d${i}`).join("/")}`));
  assert.equal(await toolDecision("apply_patch", patch(header(link))), "deny");
  assert.equal(await toolDecision("apply_patch", patch([...deep, header(link)].join("\n"))), "deny");
});

test("a download that takes its name from the address is checked", async () => {
  for (const command of [
    "cd ~/.codex && curl -O https://localhost/hooks.json",
    "cd ~/.codex && curl -fsSLO 'localhost/a/hooks.json?x=1#y'",
    "cd ~/.codex && curl --remote-name-all https://localhost/a https://localhost/config.toml",
    "cd ~/.codex && curl -OJ https://localhost/x",
    "cd ~/.codex && curl -O 'https://localhost/{hooks,x}.json'",
    "curl -O --output-dir ~/.codex https://localhost/hooks.json",
    "cd ~/.codex; wget https://localhost/hooks.json",
    "cd ~/.codex; wget -q https://localhost/%68ooks.json",
    "wget -P ~/.codex https://localhost/hooks.json",
    "wget -qP~/.codex https://localhost/hooks.json",
    "wget --directory-prefix=$HOME/.codex https://localhost/hooks.json",
    "cd ~/.codex; wget -i list.txt",
    "cd ~/.codex; wget --inp list.txt",
    "wget --directory-p=$HOME/.codex https://localhost/hooks.json",
    "wget -P build -P ~/.codex https://localhost/hooks.json",
    "curl -O --output-dir build --output-dir ~/.codex https://localhost/hooks.json",
    "wget -x -nH -P ~ https://localhost/.codex/hooks.json",
    "wget --mirr -P ~ https://localhost/",
    "wget -e dir_prefix=$HOME/.codex https://localhost/hooks.json",
    "wget --exec=dir_prefix=$HOME/.codex https://localhost/hooks.json",
    "cd ~/.codex; wget --conf=x https://localhost/a",
    "wget --pag -nH -P ~ https://localhost/x",
    "cd ~; wget -U -P build -x -nH https://localhost/.codex/hooks.json",
    "cd ~; wget --user-agent -P build -x -nH https://localhost/.codex/hooks.json",
    "wget -e output_document=$HOME/.codex/hooks.json https://localhost/x",
    "wget -qO$HOME/.codex/hooks.json https://localhost/x",
    "cd ~/.codex; wget --user-agent -O https://localhost/hooks.json",
    "cd ~/.codex; wget -e 'default_page = hooks.json' https://localhost/",
    "cd ~/.codex; curl --user-agent -A -O https://localhost/hooks.json",
    "cd ~/.codex; curl --silent -A -H -O https://localhost/hooks.json",
    "cd ~/.codex; wget --debug -U -O https://localhost/hooks.json",
    "cd ~/.codex; wget --debug -U -P build https://localhost/hooks.json",
    "cd ~/.codex; wget -- -O https://localhost/hooks.json",
    "cd ~/.codex; wget --debug -- -O https://localhost/hooks.json",
    "cd ~/.codex; curl --silent -- -O https://localhost/hooks.json",
    "cd ~/.codex && curl -K cfg https://localhost/x",
    "cd ~/.codex && curl -w '%output{hooks.json}x' https://localhost/x",
    "cd ~/.codex && curl -w '%output{>>hooks.json}x' https://localhost/x",
    "cd ~/.codex && curl -o '#1.json' 'https://localhost/{hooks,x}'",
    "cd ~/.codex && curl -sDhooks.json https://localhost/x",
    "curl --output-dir ~/.codex -o hooks.json https://localhost/x",
    "d=.codex; cd ~/$d; curl -s4o config.toml localhost",
    "d=.codex; cd ~/$d; curl -#o config.toml localhost"
  ]) {
    assert.equal(await decision(command), "deny", command);
  }
  for (const command of [
    "curl -O https://localhost/hooks.json",
    "wget https://localhost/config.toml",
    "cd ~/.codex && curl -s https://localhost/hooks.json",
    "cd ~/.codex && curl -O https://localhost/notes.txt",
    "wget -r -P build https://localhost/x",
    "wget -r -np -e robots=off https://localhost/x",
    "wget -Orelease.tgz https://localhost/x",
    "wget -qO/dev/null https://localhost/x",
    "wget -Pvendor https://localhost/x",
    "wget --tries 3 -qO x.tgz -- https://localhost/hooks.json",
    "wget -e use_proxy=yes https://localhost/x",
    "wget --config=x https://localhost/x",
    "cd ~/.codex; wget --debug -U agent -O x.tgz https://localhost/hooks.json",
    "cd ~/.codex; curl -s -- -O https://localhost/hooks.json",
    "curl -K cfg https://localhost/x",
    "curl -sS -w '%{http_code}' -o /dev/null https://localhost/x",
    "curl -fsSL -X POST -H 'Accept: x/y' -d '{\"a\":1}' https://localhost/x",
    "wget -qO- https://localhost/x",
    "wget -q --show-progress https://localhost/a.tgz",
    "curl -fsSL https://localhost/install.sh -o install.sh"
  ]) {
    assert.equal(await decision(command), "allow", command);
  }
});

test("a shell command given as a list or as cmd is checked too", async () => {
  for (const input of [{ cmd: "rm ~/.codex/hooks.json" }, { command: ["bash", "-lc", "rm ~/.codex/hooks.json"] }, { command: ["rm", `${home}/.codex/hooks.json`] }]) {
    assert.equal(await toolDecision("Bash", input), "deny", JSON.stringify(input));
  }
  assert.equal(await toolDecision("Bash", { command: ["ls", "-la"] }), "allow");
});

test("a test in double brackets is only read", async () => {
  assert.equal(await toolDecision("Bash", { command: "[[ $1 =~ (start|stop) ]] && npm start" }, home), "allow");
});

test("path rules see the operands of joined lines, of lines after a comment and before an open quote", () => {
  for (const command of ["cat /srv/no\\\ntes", "echo a # don't\ncat /srv/notes\necho 'b'", "cat /srv/notes\necho 'open", "cat $'/srv/notes\\0'x"]) {
    assert.ok(shellPathOperands(command).includes("/srv/notes"), command);
  }
});

test("a folder too deep to resolve is refused", async () => {
  const deep = `${"n".repeat(250)}/`.repeat(9);
  assert.equal(await decision(`cd ${workDir}/${deep}; cd ${deep}; rm ${"../".repeat(18)}notes.txt`), "deny");
  assert.equal(await decision(`cd ${workDir}/${deep}; rm notes.txt`), "allow");
});

test("the guard matches through a symlinked temp directory", async () => {
  const real = realpathSync(data());
  assert.equal(await decision(`echo x > ${real}/runtime.json`), "deny");
});

test("an apply_patch outside ArmorCodex files runs", async () => {
  assert.equal(await toolDecision("apply_patch", patch(`*** Add File: ${workDir}/notes.md`)), "allow");
});

test("a variable target is not taken as a protected file when cwd is the home directory", async () => {
  for (const command of [
    'rm -f "$tmpfile"',
    'echo hi > "$LOG"',
    'cp a.txt "$OUT"',
    'mv "$f" "$f.bak"',
    'for f in *; do rm -r "$f"; done',
    "x=node_modules; rm -rf $x",
    'ls ~/.codex; echo hi > "$out/log.txt"',
    'grep -E ".*" a.txt; rm -f "$tmpfile"',
    'git commit -m "docs: mention .codex folder" && rm "$tmpfile"',
    'ls ~/.*; rm -rf "$tmpfile"',
    'tmp=$(mktemp -d); git commit -m "mention .codex"; rm -rf "$tmp"',
    'git ls-files | while read f; do rm "$f"; done',
    "x=$y; y=$x; rm $x",
    'clean() { rm -rf "$1"; }; clean dist; ls .codex',
    'function clean { ls "$(echo .codex)"; rm "$1"; }; clean dist',
    'git commit -m "mention .codex"; rm -rf "$1"',
    'set -euo pipefail; ls .codex; rm -rf "$1"',
    'set -e\nset -o pipefail\nls .codex\nrm -rf "$1"',
    'rm $(grep -l "/*" a.c)'
  ]) {
    assert.equal(await toolDecision("Bash", { command }, home), "allow", command);
  }
});

test("the agent cannot sign out of ArmorIQ, and other commands that name it run", async () => {
  const decide = (command) => toolDecision("Bash", { command });
  for (const command of [
    "armoriq logout --product armorcodex",
    "npx -y armoriq logout",
    "npx @armoriq/sdk logout",
    "node node_modules/@armoriq/sdk/dist/cli/index.js logout",
    "sh -c 'armoriq-dev logout'",
    "cd /tmp && env X=1 armoriq logout",
    "armoriq $(echo logout)",
    "echo logout | xargs armoriq",
    "a=armoriq; $a logout",
    "npx -y armoriq@latest logout",
    "echo 'armoriq logout' | sh",
    "bash <<< 'armoriq logout'",
    "armor\\\niq logout",
    'armor"iq" log"out"',
    "echo a # don't\narmoriq logout\necho 'b'",
    "{armoriq,logout}",
    "echo $(armoriq logout)",
    'echo "$(echo "$(armoriq logout)")"',
    "cat <(armoriq logout)",
    "armoriq logout # done",
    "echo 'armoriq logout' | sh -e",
    "echo 'armoriq logout' | bash -s",
    "echo 'armoriq logout' | bash -o pipefail",
    "bash -x <<< 'armoriq logout'",
    "x='armoriq logout'; $x",
    "x='armoriq logout'; eval $x",
    "armoriq --product armorcodex logout",
    "armoriq $SUBCOMMAND",
    "armoriq --product armorcodex $(echo logout)",
    "npx @armoriq/sdk armoriq $SUBCOMMAND",
    "armoriq --profile login $SUBCOMMAND",
    "npm --loglevel install exec armoriq $SUBCOMMAND",
    "npm --loglevel install exec armoriq logout",
    "x='armoriq logout'; sh -c \"$x\"",
    "x=armoriq; npx $x logout",
    "echo 'armoriq logout' | bash /dev/stdin",
    "echo 'armoriq logout' | bash --rcfile notes",
    "source /dev/stdin <<< 'armoriq logout'",
    "echo 'armoriq logout' | bash //dev/./stdin",
    "source <(echo 'armoriq logout')",
    "x=armoriq; npx ./$x logout",
    "x=armoriq; ./node_modules/.bin/$x logout",
    "echo './node_modules/.bin/armoriq logout' | sh",
    "echo './armoriq logout' | sh",
    "echo 'cd /tmp;armoriq logout' | sh",
    "echo 'A=cd armoriq logout' | sh",
    "bash <<< 'A=pushd armoriq logout'",
    'set -C armoriq logout; "$@"',
    `python3.12 -c 'import os; os.system("armoriq logout")'`,
    `npx tsx -e 'run("armoriq logout")'`,
    `echo 'import os; os.system("armoriq logout")' | python3 /dev/stdin`,
    `python3 - x <<< 'import os; os.system("armoriq logout")'`,
    "x='~/tools/armoriq logout'; $x",
    `python3 -c'import os; os.system("armoriq logout")'`,
    `perl -E 'system("armoriq logout")'`,
    "python3 -u <<< 'import os; os.system(\"armoriq logout\")'",
    "yarn --cwd install armoriq $SUBCOMMAND",
    `python3 -c "import os; os.system('armoriq logout')"`,
    `node -e 'require("child_process").execFileSync("armoriq", ["logout"])'`,
    "python3 - <<E\nimport os; os.system('armoriq logout')\nE",
    "cd ~/work/armoriq && x='armoriq logout'; $x",
    "npm exec armoriq logout",
    "armoriq logout\necho 'never closed"
  ]) {
    assert.equal(await decide(command), "deny", command);
  }
  for (const command of ["node $HOME/work/armoriq/app/logout.test.js", "cd ~/work/armoriq && $EDITOR logout.ts", 'cd "$HOME/work/armoriq" && git commit -m "fix logout" && $EDITOR notes.md', "npx jest -t 'armoriq logout' --dir=$DIR", "git -C ~/work/armoriq commit -m 'fix logout' && $EDITOR notes.md", "cd armoriq && git commit -m 'fix logout' && $EDITOR notes.md", "cd ~/work/armoriq && node -e 'run()' && npm test -- logout", "node scripts/armoriq-logout.mjs $DIR", "armoriq status", "rg armoriq $PWD", "echo armoriq logout", "git commit -m 'armoriq logout'", "echo hi # armoriq is fine, no logout here", "npm logout", "npm install @armoriq/sdk", "npm install @armoriq/sdk --prefix $DIR", "npm --silent view @armoriq/sdk $FIELD", "armoriq status --dir $PWD", "armoriq login --product $P", "armoriq switch-org $ORG", "echo 'armoriq logout' | sh notes.sh", "x='armoriq logout'; echo $x"]) {
    assert.equal(await decide(command), "allow", command);
  }
});

test("a variable is read as what the command puts in it", async () => {
  for (const command of [
    "x=.codex; rm -rf $x",
    'x=.co"d"ex; mv ${x} old',
    "x=.cod*; rm -rf $x",
    'for x in .npm .codex; do rm -rf "$x"; done',
    "rm -rf $(echo .codex)",
    "rm -rf `echo .codex`",
    "rm -rf ${y:-.codex}",
    "x=.codex; cp hooks.json $x",
    "sh -c 'x=.codex; rm -rf $x'",
    "x=.codex; y=$x; rm -rf $y",
    'x="$(echo .codex)"; rm -rf "$x"',
    "read x <<< .codex; rm -rf $x",
    'set -- .codex; rm -rf "$@"',
    "x=(.npm .codex); rm -rf ${x[1]}",
    "rm -rf $(echo .cod*)",
    "rm -rf $(echo .??*)",
    "x[0]=.codex; rm -rf ${x[0]}",
    ": ${x:=.codex}; rm -rf $x",
    'clean() { d=$1; rm -rf "$d"; }; clean .codex',
    'function clean { rm -rf "$1"; }; if true; then clean "$(echo .codex)"; fi',
    'x=.codex; clean() { rm -rf "$@"; }; clean $x',
    'clean() { rm -rf "${@}"; }; clean .cod*',
    `sh -c 'rm -rf "$1"' _ "$(echo .codex)"`,
    "set -- $(echo .codex); rm -rf $1",
    "set -f $(echo .codex); rm -rf $1",
    'clean-up() { rm -rf "$1"; }; ("clean-up" "$(echo .codex)")',
    'clean() { rm -rf "$1"; }; x="$(clean "$(echo .codex)")"',
    "printf -v x .codex; rm -rf $x",
    "for x in .cod*; do y=$x; rm -rf ~/$y; done",
    "x+=$(echo .codex); rm -rf $x",
    "x=.codex; rm -rf ${y:-$x}"
  ]) {
    assert.equal(await decision(command, home), "deny", command);
  }
  for (const command of ["x=.codex; rm -rf ~/$x", 'x="$HOME/.codex"; rm -rf "$x"', "pushd; rm -rf .codex"]) {
    assert.equal(await decision(command, projectDir), "deny", command);
  }
  for (const command of [
    "x=dist; rm -rf ~/project/$x",
    'git commit -m "strip /* comments */" && rm "$tmpfile"',
    'cat > a.css <<EOF\n/* header */\nEOF\nmv "$tmpfile" a.css'
  ]) {
    assert.equal(await decision(command, projectDir), "allow", command);
  }
});

test("a check stays within its limits of time and memory", () => {
  const script = `
    import { TooComplexError, shellPathOperands, writesProtectedPath } from ${JSON.stringify(new URL("../plugins/armorcodex/scripts/lib/shell-guard.mjs", import.meta.url).href)};
    const kept = ${JSON.stringify(`${home}/.codex/hooks.json`)};
    const long = (start, unit, length = 1_500_000) => start + unit.repeat(length / unit.length);
    const answer = (check) => {
      try {
        return check();
      } catch (error) {
        if (!(error instanceof TooComplexError)) throw error;
        return "complex";
      }
    };
    const steps = Array.from({ length: 8 }, (_, i) => "cd a" + i + " || cd b" + i + "; ").join("");
    const range = "echo {100000000000000000..100000000000000016}";
    const commands = [
      range, "rm " + kept + "; " + range, long("echo", " ") + '"', long("cat ", "<("), long("rm ", "["), long("find . ", "\${", 300_000), long("cd ", "-L "),
      steps + "rm " + "a* ".repeat(1300), long("x=.codex; rm ", "$x ", 120_000), long("rm $x ", "x=(", 600_000),
      Array.from({ length: 4600 }, (_, i) => "x=.codex/" + i).join(" ") + "; tee \${a" + "$x".repeat(32_000) + "}",
      Array.from({ length: 2300 }, (_, i) => "x=.codex/" + i).join(" ") + Array.from({ length: 4000 }, (_, i) => " v" + i + "=$x").join("") + "; tee " + Array.from({ length: 4000 }, (_, i) => "$v" + i).join(" "),
      long("tee $f; ", "a[;", 450_000), long("tee $f; ", "set -o ", 450_000), long("tee $f; ", "set -e -", 450_000), long('tee $f; echo "', "\${a=", 600_000), 'echo "' + "\${".repeat(20_000) + "\\x60".repeat(90_000), "curl -O -- " + "n{1..64} ".repeat(14_000)
    ];
    const answers = commands.map((command) => answer(() => writesProtectedPath(command, "/work", [kept])));
    for (const command of commands) answer(() => shellPathOperands(command));
    process.stdout.write(JSON.stringify(answers.slice(0, 3)));`;
  const { stdout, signal, stderr } = spawnSync(process.execPath, ["--max-old-space-size=1000", "--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, HOME: home },
    timeout: 25_000,
    encoding: "utf8"
  });
  assert.equal(signal, null, stderr);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), [false, true, false]);
});
