import test from "node:test";
import assert from "node:assert/strict";
import { callPair, normalizeToolName } from "../plugins/armorcodex/scripts/lib/common.mjs";
import { planHasTool } from "../plugins/armorcodex/scripts/lib/intent.mjs";
import { evaluatePolicy } from "../plugins/armorcodex/scripts/lib/policy.mjs";
import { planOf } from "./helpers/plan.mjs";

test("normalizeToolName aliases Codex shell tool names to bash", () => {
  for (const name of ["exec_command", "shell", "local_shell", "unified_exec", "container.exec", "Bash", "BASH"]) {
    assert.equal(normalizeToolName(name), "bash", `${name} should normalize to bash`);
  }
  assert.equal(normalizeToolName("apply_patch"), "apply_patch");
  assert.equal(normalizeToolName("WebFetch"), "webfetch");
});

// regression: #403
test("a planned name matches the name Codex's hook sends for the same tool and no other", () => {
  for (const [planned, hookName, matches] of [
    ["exec_command", "Bash", true],
    ["Bash", "apply_patch", false],
    ["clock__curr_time", "clockcurr_time", true],
    ["clock__curr_time", "clockcurr_timeX", false],
    ["mcp__a__bc", "mcp__a__bc", true],
    ["mcp__a__bc", "mcp__b__bc", false],
    ["mcp__a__bc", "bc", false],
    ["mcp__fs__Bash", "Bash", false]
  ]) {
    const plan = planOf("g", [{ action: planned, arguments: { command: "ls" } }]);
    assert.equal(planHasTool(plan, callPair(hookName, "codex")), matches, `${planned} / ${hookName}`);
  }
});

test("policy rules written with the model's namespaced name match the hook name", () => {
  const policy = {
    rules: [
      { id: "p1", action: "deny", tool: "clock__curr_time" },
      { id: "p2", action: "deny", tool: "web__*" }
    ]
  };
  const allowed = (tool) => evaluatePolicy({ policy, toolName: tool, toolParams: {} }).allowed;
  assert.equal(allowed("clockcurr_time"), false);
  assert.equal(allowed("webrun"), false);
  assert.equal(allowed("mcp__web__run"), true);
});
