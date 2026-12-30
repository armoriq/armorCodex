import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handlePermissionRequest, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";

const LIMITS = { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 };
const nested = (value, levels) => {
  let out = value;
  for (let i = 0; i < levels; i++) out = { a: out };
  return out;
};
const manyKeys = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, "x"]));

test("local rules read the full tool input", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "armorcodex-rule-input-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const policyFile = path.join(dataDir, "policy.json");
  const rules = [{ id: "p1", action: "deny", tool: "*", anyParam: { $contains: "blocked-word" } }];
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, policy: { rules }, history: [] }));
  const config = {
    mode: "enforce", dataDir, policyFile, runtimeFile: path.join(dataDir, "runtime.json"), apiKey: "", sanitize: LIMITS,
    intentRequired: false
  };
  const input = (tool_input) => ({ session_id: "s1", tool_name: "Bash", tool_use_id: "t1", tool_input });

  assert.equal(await handlePreToolUse(input({ command: "x".repeat(3000) }), config), null);
  for (const [name, toolInput] of Object.entries({
    long: { command: `${"x".repeat(3000)} blocked-word` },
    wide: { ...manyKeys, command: "blocked-word" },
    list: { command: [...Array(60).fill("x"), "blocked-word"] },
    deep: nested("blocked-word", 8),
    text: "blocked-word",
    tooDeep: nested("x", 50_000)
  })) {
    const call = await handlePreToolUse(input(toolInput), config);
    assert.equal(call?.hookSpecificOutput?.permissionDecision, "deny", name);
    const request = await handlePermissionRequest(input(toolInput), config);
    assert.equal(request?.hookSpecificOutput?.decision?.behavior, "deny", name);
  }
});

test("a data class is found at any depth", async () => {
  const { evaluatePolicy } = await import("../plugins/armorcodex/scripts/lib/policy.mjs");
  const policy = { rules: [{ id: "p1", action: "deny", tool: "*", dataClass: "PCI" }] };
  const allowed = (value) => evaluatePolicy({ policy, toolName: "Bash", toolParams: nested(value, 8) }).allowed;
  assert.deepEqual([allowed("4111 1111 1111 1111"), allowed("hello")], [false, true]);
});
