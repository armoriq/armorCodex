import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { signIn } from "./helpers/login.mjs";

const HOOK_ROUTER = path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins/armorcodex/scripts/hook-router.mjs");

const { startStandIn } = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url))(
  "@armoriq/sdk-next/plugin/testing"
);

const REPORT_SDK_ROOT = `data:text/javascript,${encodeURIComponent(
  'import Module from "node:module";process.on("exit",()=>{for(const k of Object.keys(Module._cache))if(/@armoriq\\/sdk(-next)?\\/dist\\/index\\.js$|\\/node_modules\\/(axios|@opentelemetry)\\//.test(k))process.stderr.write("loaded "+k+"\\n")});'
)}`;

const PAYLOADS = [
  { hook_event_name: "PreToolUse", session_id: "s-cold", tool_name: "Read", tool_input: { file_path: "x.txt" } },
  { hook_event_name: "PostToolUse", session_id: "s-cold", tool_name: "Read", tool_input: { file_path: "x.txt" }, tool_response: {} },
  { hook_event_name: "UserPromptSubmit", session_id: "s-cold", prompt: "hi" }
];

// Port 9 refuses connections, so a signed-in hook that reaches the network fails fast.
const BACKEND = "http://127.0.0.1:9";

async function runHook(env, payload, args = []) {
  const child = spawn(process.execPath, [...args, HOOK_ROUTER], { env });
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));
  child.stdout.resume();
  child.stdin.end(JSON.stringify(payload));
  const code = await new Promise((resolve) => child.once("close", resolve));
  assert.equal(code, 0, stderr);
  return stderr;
}

async function runCold(payload, { signedIn, modeKnown = false, before }) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-cold-"));
  before?.(dataDir);
  const env = { PATH: process.env.PATH, HOME: dataDir, ARMORCODEX_DATA_DIR: dataDir };
  if (signedIn) {
    const standIn = modeKnown ? await startStandIn() : null;
    const backend = standIn?.url ?? BACKEND;
    signIn(dataDir, { backend, apiKey: "ak_test_coldstart0000000000000000000" });
    Object.assign(env, { BACKEND_ENDPOINT: backend, ARMORCODEX_IAP_ENDPOINT: backend, ARMORCODEX_PROXY_ENDPOINT: backend });
    if (standIn) {
      standIn.answer("profilesActive", () => ({ status: 200, body: { version: 1, policy: null, enforcementMode: "enforce" } }));
      try {
        await runHook(env, payload);
      } finally {
        await standIn.close();
      }
      assert.equal(JSON.parse(await readFile(path.join(dataDir, "org-mode.json"), "utf8")).mode, "enforce");
    }
  } else {
    env.ARMORIQ_API_KEY = "";
  }
  assert.doesNotMatch(await runHook(env, payload, ["--import", REPORT_SDK_ROOT]), /loaded /);
  return dataDir;
}

for (const payload of PAYLOADS) {
  test(`${payload.hook_event_name} loads neither the SDK root nor axios`, () => runCold(payload, { signedIn: false }));
}

// UserPromptSubmit needs the SDK client when signed in, by design.
test("PreToolUse signed in, with the workspace mode known, loads neither the SDK root nor axios", () =>
  runCold(PAYLOADS[0], { signedIn: true, modeKnown: true })
);

test("PostToolUse signed in writes its audit row without the SDK root or axios", async () => {
  const dataDir = await runCold(PAYLOADS[1], { signedIn: true });
  assert.equal(queuedRows(dataDir).length, 1);
});

test("Stop signed in hands the turn to the shipper without the SDK root, axios or OpenTelemetry", async () => {
  const turnLog = (dataDir) => path.join(dataDir, `obs-turn.${createHash("sha256").update("s-cold").digest("hex")}.ndjson`);
  const before = (dataDir) => writeFileSync(turnLog(dataDir), `${JSON.stringify({ recordType: "meta", at: Date.now(), attributes: {} })}\n`);
  const dataDir = await runCold({ hook_event_name: "Stop", session_id: "s-cold" }, { signedIn: true, before });
  assert.equal(existsSync(turnLog(dataDir)), false);
});
