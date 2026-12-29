import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendNdjsonLine, tryFileLock, writeJson, writePrivateFile } from "../plugins/armorcodex/scripts/lib/fs-store.mjs";
import { createAuditWal } from "../plugins/armorcodex/scripts/lib/audit-wal.mjs";
import { handleUserPromptSubmit } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { loadRuntimeState, saveRuntimeState, updateRuntimeLocked, upsertSession } from "../plugins/armorcodex/scripts/lib/runtime-state.mjs";

process.umask(0o022);

const HOOK_ROUTER = path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins/armorcodex/scripts/hook-router.mjs");
const FS_STORE = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins/armorcodex/scripts/lib/fs-store.mjs")).href;

const LOCKED_INCREMENTS = `
const [fsStore, lock, counter, rounds] = process.argv.slice(1);
const { withFileLock } = await import(fsStore);
const { readFile, writeFile } = await import("node:fs/promises");
for (let i = 0; i < Number(rounds); i++) {
  await withFileLock(lock, async () => {
    await writeFile(counter, String(Number(await readFile(counter, "utf8")) + 1));
  }, 600_000);
}
`;

const exited = (child) => new Promise((resolve) => child.once("exit", (code) => resolve(code)));

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await exited(child);
  return child.pid;
}

async function modeOf(file) {
  return (await stat(file)).mode & 0o777;
}

async function openDataDir() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const dataDir = path.join(tmp, "armorcodex");
  await mkdir(dataDir, { mode: 0o755 });
  await chmod(dataDir, 0o755);
  return dataDir;
}

test("runtime.json holding the prompt is owner-only", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const runtimeFile = path.join(tmp, "runtime.json");
  await handleUserPromptSubmit(
    { hook_event_name: "UserPromptSubmit", session_id: "s-mode", prompt: "deploy with token abc123" },
    {
      mode: "enforce",
      dataDir: tmp,
      policyFile: path.join(tmp, "policy.json"),
      runtimeFile,
      apiKey: "",
      planningEnabled: false,
      contextHintsEnabled: false,
      policyUpdateEnabled: true,
      policyUpdateAllowList: ["*"],
      debug: false
    }
  );
  const saved = JSON.parse(await readFile(runtimeFile, "utf8"));
  assert.equal(saved.sessions["s-mode"].lastPrompt, "deploy with token abc123");
  assert.equal(await modeOf(runtimeFile), 0o600);
});

// regression: #371
test("two copies of runtime.json saved one after the other keep both copies' changes", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const runtimeFile = path.join(tmp, "runtime.json");
  const now = Math.floor(Date.now() / 1000);
  await writeJson(runtimeFile, {
    sessions: { a: { updatedAt: now }, b: { updatedAt: now }, c: { updatedAt: now } },
    discoveredTools: []
  });
  const first = await loadRuntimeState(runtimeFile);
  const second = await loadRuntimeState(runtimeFile);
  upsertSession(first, "a", { lastPrompt: "from the first" });
  first.discoveredTools.push("Read");
  upsertSession(second, "b", { lastPrompt: "from the second" });
  upsertSession(first, "new", { lastPrompt: "from the first" });
  upsertSession(second, "new", { startedAt: now });
  delete second.sessions.c;
  await saveRuntimeState(runtimeFile, first);
  await saveRuntimeState(runtimeFile, second);
  const saved = JSON.parse(await readFile(runtimeFile, "utf8"));
  assert.equal(saved.sessions.a.lastPrompt, "from the first");
  assert.equal(saved.sessions.b.lastPrompt, "from the second");
  assert.equal(saved.sessions.c, undefined);
  assert.equal(saved.sessions.new.lastPrompt, "from the first");
  assert.equal(saved.sessions.new.startedAt, now);
  assert.deepEqual(saved.discoveredTools, ["Read"]);
});

// regression: #371
test("a save keeps a session field another writer set after this copy was loaded", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const runtimeFile = path.join(tmp, "runtime.json");
  await writeJson(runtimeFile, { sessions: { s: { updatedAt: Math.floor(Date.now() / 1000) } }, discoveredTools: [] });
  const hook = await loadRuntimeState(runtimeFile);
  await updateRuntimeLocked(runtimeFile, (state) => {
    state.sessions.s.keeper = { status: "minted" };
  });
  upsertSession(hook, "s", { lastPrompt: "from the hook" });
  await saveRuntimeState(runtimeFile, hook);
  const saved = JSON.parse(await readFile(runtimeFile, "utf8"));
  assert.deepEqual(saved.sessions.s.keeper, { status: "minted" });
  assert.equal(saved.sessions.s.lastPrompt, "from the hook");
});

test("writeJson replaces a world-readable file with an owner-only one", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const file = path.join(tmp, "state.json");
  await writeFile(file, "{}");
  await chmod(file, 0o644);
  await writeJson(file, { secret: "x" });
  assert.equal(await modeOf(file), 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { secret: "x" });
});

test("writeJson creates a missing dir 0700 and leaves an existing one alone", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "armorcodex-mode-"));
  const fresh = path.join(tmp, "fresh", "armorcodex");
  await writeJson(path.join(fresh, "runtime.json"), {});
  assert.equal(await modeOf(fresh), 0o700);

  const projectDir = await openDataDir();
  await writeJson(path.join(projectDir, "runtime.json"), {});
  assert.equal(await modeOf(projectDir), 0o755);
});

test("the hook router makes an existing data dir 0700", async () => {
  const dataDir = await openDataDir();
  const child = spawn(process.execPath, [HOOK_ROUTER], {
    stdio: ["pipe", "ignore", "ignore"],
    env: { PATH: process.env.PATH, HOME: dataDir, ARMORCODEX_DATA_DIR: dataDir, ARMORIQ_API_KEY: "", DO_NOT_TRACK: "1" }
  });
  child.stdin.end("");
  await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(await modeOf(dataDir), 0o700);
});

test("the audit WAL holding tool inputs is owner-only", async () => {
  const dataDir = await openDataDir();
  const wal = createAuditWal({ dataDir });
  await wal.appendLine({ tool: "Bash", input: { command: "curl -H 'Authorization: Bearer abc123'" } });
  const { currentPath, offsetPath, archiveDir } = wal._paths;
  assert.match(await readFile(currentPath, "utf8"), /Bearer abc123/);
  assert.equal(await modeOf(currentPath), 0o600);
  assert.equal(await modeOf(path.dirname(currentPath)), 0o700);
  assert.equal(await modeOf(archiveDir), 0o700);

  const { endOffset } = await wal.readBatch();
  await wal.advanceOffset(endOffset);
  assert.equal(await modeOf(offsetPath), 0o600);
});

test("the audit WAL closes an existing 0644 log in a 0755 dir", async () => {
  const dataDir = await openDataDir();
  const auditDir = path.join(dataDir, "audit");
  await mkdir(path.join(auditDir, "archive"), { recursive: true, mode: 0o755 });
  await chmod(auditDir, 0o755);
  await chmod(path.join(auditDir, "archive"), 0o755);
  const currentPath = path.join(auditDir, "current.jsonl");
  await writeFile(currentPath, `${JSON.stringify({ tool: "Bash" })}\n`);
  await chmod(currentPath, 0o644);

  const wal = createAuditWal({ dataDir });
  await wal.appendLine({ tool: "Read" });
  assert.equal(await modeOf(currentPath), 0o600);
  assert.equal(await modeOf(auditDir), 0o700);
  assert.equal(await modeOf(path.join(auditDir, "archive")), 0o700);
  assert.equal((await readFile(currentPath, "utf8")).trim().split("\n").length, 2);
});

test("appendNdjsonLine creates an owner-only turn log in an owner-only dir", async () => {
  const dataDir = path.join(await openDataDir(), "turns");
  const file = path.join(dataDir, "obs-turn.x.ndjson");
  await appendNdjsonLine(file, { prompt: "deploy with token abc123" });
  await appendNdjsonLine(file, { prompt: "second" });
  assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 2);
  assert.equal(await modeOf(file), 0o600);
  assert.equal(await modeOf(dataDir), 0o700);
});

test("tightening keeps owner-only bits and concurrent writes never share a temp file", async () => {
  const dataDir = await openDataDir();
  const archiveDir = path.join(dataDir, "audit", "archive");
  await mkdir(archiveDir, { recursive: true });
  const readOnly = path.join(archiveDir, "old.jsonl");
  await writeFile(readOnly, "{}\n", { mode: 0o400 });
  await chmod(readOnly, 0o400);
  const shared = path.join(archiveDir, "older.jsonl");
  await writeFile(shared, "{}\n");
  await chmod(shared, 0o644);
  await createAuditWal({ dataDir }).appendLine({ tool: "Read" });
  assert.equal(await modeOf(readOnly), 0o400);
  assert.equal(await modeOf(shared), 0o600);

  const target = path.join(dataDir, "state.json");
  await Promise.all(Array.from({ length: 20 }, (_, i) => writePrivateFile(target, String(i))));
  assert.match(await readFile(target, "utf8"), /^\d+$/);
  assert.deepEqual((await readdir(dataDir)).filter((f) => f.includes(".tmp.")), []);
});

// regression: #371
test("processes incrementing a counter under withFileLock lose no increment", async () => {
  const dir = await openDataDir();
  const counter = path.join(dir, "counter");
  await writeFile(counter, "0");
  const children = Array.from({ length: 8 }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", LOCKED_INCREMENTS, FS_STORE, path.join(dir, "counter.lock"), counter, "50"], {
      stdio: "ignore"
    })
  );
  assert.deepEqual(await Promise.all(children.map(exited)), Array(8).fill(0));
  assert.equal(await readFile(counter, "utf8"), "400");
});

for (const { name, owner, ageSeconds, maxHoldMs, taken } of [
  { name: "a lock held by a live process is not taken", owner: () => String(process.ppid), ageSeconds: 0, taken: false },
  { name: "a long-held lock of a live process is not taken without a hold limit", owner: () => String(process.ppid), ageSeconds: 60, taken: false },
  { name: "a live process's lock held past the hold limit is taken", owner: () => String(process.ppid), ageSeconds: 60, maxHoldMs: 30_000, taken: true },
  { name: "a lock held by a dead process is taken", owner: async () => String(await deadPid()), ageSeconds: 0, taken: true },
  { name: "an empty lock written just now is not taken", owner: () => "", ageSeconds: 0, taken: false },
  { name: "an empty lock older than a second is taken", owner: () => "", ageSeconds: 60, taken: true }
]) {
  test(name, async () => {
    const lock = path.join(await openDataDir(), "state.lock");
    await writeFile(lock, await owner());
    const past = new Date(Date.now() - ageSeconds * 1000);
    await utimes(lock, past, past);
    const release = await tryFileLock(lock, { maxHoldMs });
    assert.equal(Boolean(release), taken);
    if (taken) assert.equal(await readFile(lock, "utf8"), String(process.pid));
  });
}

test("a runtime.json lock left by a reused pid does not wedge the next save", async () => {
  const runtimeFile = path.join(await openDataDir(), "runtime.json");
  await writeFile(`${runtimeFile}.lock`, String(process.ppid));
  const past = new Date(Date.now() - 60_000);
  await utimes(`${runtimeFile}.lock`, past, past);
  const state = await loadRuntimeState(runtimeFile);
  upsertSession(state, "s", { lastPrompt: "after the crash" });
  await saveRuntimeState(runtimeFile, state);
  assert.equal(JSON.parse(await readFile(runtimeFile, "utf8")).sessions.s.lastPrompt, "after the crash");
  assert.deepEqual((await readdir(path.dirname(runtimeFile))).sort(), ["runtime.json"]);
});

test("releasing a lock removes it only while it still holds our pid", async () => {
  const lock = path.join(await openDataDir(), "state.lock");
  const release = await tryFileLock(lock);
  await release();
  assert.deepEqual(await readdir(path.dirname(lock)), []);

  const releaseTaken = await tryFileLock(lock);
  await writeFile(lock, String(process.ppid));
  await releaseTaken();
  assert.equal(await readFile(lock, "utf8"), String(process.ppid));
});
