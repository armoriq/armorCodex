import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../plugins/armorcodex/scripts/lib/config.mjs";
import { handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { withHome } from "./helpers/login.mjs";

const requirePlugin = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
const { Client } = requirePlugin("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requirePlugin("@modelcontextprotocol/sdk/client/stdio.js");
const SERVER = fileURLToPath(new URL("../plugins/armorcodex/scripts/policy-mcp.mjs", import.meta.url));
const SANDBOX = fileURLToPath(new URL("./helpers/mcp-sandbox.mjs", import.meta.url));

async function withServer(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-plan-session-"));
  const dataDir = path.join(home, "data");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", SANDBOX, SERVER],
    env: { HOME: home, ARMORCODEX_TEST_HOME: home, TMPDIR: os.tmpdir(), ARMORCODEX_DATA_DIR: dataDir },
    stderr: "pipe"
  });
  const client = new Client({ name: "plan-session-test", version: "0.0.0" });
  await client.connect(transport);
  const register = async (meta, args = { goal: "list files", steps: [{ action: "Bash", arguments: { command: "ls" } }] }) => {
    const result = await client.callTool({
      name: "register_intent_plan",
      arguments: args,
      ...(meta ? { _meta: meta } : {})
    });
    return result.content[0].text;
  };
  const config = withHome(home, () => loadConfig({ ARMORCODEX_DATA_DIR: dataDir, ARMORCODEX_MODE: "enforce" }));
  const preToolUse = (sessionId) =>
    handlePreToolUse(
      { hook_event_name: "PreToolUse", session_id: sessionId, tool_name: "Bash", tool_input: { command: "ls" } },
      config
    );
  try {
    const recorded = (sessionId) =>
      JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8")).sessions[sessionId].plan;
    await fn({ register, preToolUse, dataDir, recorded });
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test("a plan registered in one Codex session is enforced only in that session", async () => {
  await withServer(async ({ register, preToolUse }) => {
    assert.match(await register({ sessionId: "sess-A", threadId: "sess-A" }), /Intent registered/);
    const other = await preToolUse("sess-B");
    assert.equal(other?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(other.hookSpecificOutput.permissionDecisionReason, /intent plan missing/);
    assert.equal(await preToolUse("sess-A"), null);
  });
});

test("a registration without Codex's session id is rejected and stores nothing", async () => {
  await withServer(async ({ register, dataDir }) => {
    assert.match(await register(null), /Plan rejected: .*session id/);
    assert.equal(fs.existsSync(path.join(dataDir, "runtime.json")), false);
  });
});

// regression: #403
test("a registration that leaves arguments out is rejected with what to state, and stores nothing", async () => {
  await withServer(async ({ register, dataDir }) => {
    const steps = [{ action: "Bash", arguments: { command: "ls" } }, { action: "mcp__claims__lookup" }];
    const text = await register({ sessionId: "sess-bare" }, { goal: "look up", steps });
    assert.match(text, /^Plan rejected, nothing was stored\.\nStep 2 \(lookup\) states no arguments\./);
    assert.equal(fs.existsSync(path.join(dataDir, "runtime.json")), false);
  });
});

test("a plan with steps and no goal registers, with the goal derived from the steps", async () => {
  const LS = { action: "Bash", arguments: { command: "ls" } };
  const rows = [
    [{ steps: [{ action: "apply_patch", description: "write notes.txt", arguments: { command: { free: null } } }, { ...LS, description: " " }] }, "write notes.txt; Bash", ["apply_patch", "Bash"]],
    [{ steps: JSON.stringify([{ tool: "Bash", description: "list files", arguments: LS.arguments }]) }, "list files", ["Bash"]]
  ];
  await withServer(async ({ register, recorded }) => {
    for (const [args, goal, tools] of rows) {
      assert.match(await register({ sessionId: "sess-goal" }, args), new RegExp(`Intent registered: ${tools.length} steps\\.`));
      assert.equal(recorded("sess-goal").goal, goal);
      assert.deepEqual(recorded("sess-goal").steps.map((step) => step.tool), tools);
    }
  });
});
