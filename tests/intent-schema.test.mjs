import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { callPair, redactSecrets } from "../plugins/armorcodex/scripts/lib/common.mjs";
import { PLAN_EXAMPLE } from "../plugins/armorcodex/scripts/lib/intent.mjs";
import { INTENT_PLAN_ZOD, planFromRegistration } from "../plugins/armorcodex/scripts/lib/intent-schema.mjs";

const { checkPlannedCall } = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url))("@armoriq/sdk/plugin");
const register = (goal, steps) => planFromRegistration(INTENT_PLAN_ZOD.parse({ goal, steps }), "codex");
const OPEN = { free: null };
const SECRET = "Authorization: Bearer abcdefghijklmnop";

test("INTENT_PLAN_ZOD rejects a plan the server would refuse for its shape", () => {
  const step = { action: "Bash", arguments: { command: "ls" } };
  for (const [name, plan] of [
    ["blank goal", { goal: " ", steps: [step] }],
    ["no steps", { goal: "g", steps: [] }],
    ["201 steps", { goal: "g", steps: Array(201).fill(step) }],
    ["no tool named", { goal: "g", steps: [{ description: "run it", arguments: {} }] }]
  ]) {
    assert.equal(INTENT_PLAN_ZOD.safeParse(plan).success, false, name);
  }
});

// regression: #403
test("a registration becomes a version 2 plan under the names the held-call check sends", () => {
  const rows = [
    [{ action: "exec_command", arguments: { command: "ls" } }, "codex", "Bash", { description: OPEN, command: { lit: "ls" } }],
    [{ tool: "ba__sh", arguments: { command: OPEN, description: "list" } }, "codex", "Bash", { description: { lit: "list" }, command: OPEN }],
    [{ action: "Apply_Patch", arguments: { command: OPEN } }, "codex", "apply_patch", { command: OPEN }],
    [{ action: "clock__curr_time", arguments: {} }, "codex", "clockcurr_time", {}],
    [{ action: "mcp__claims__look__up", arguments: { filter: { a: 1, b: 2 }, id: { deferred: "step 1" } } }, "claims", "look__up", { filter: { lit: { a: 1, b: 2 } }, id: { deferred: "step 1" } }],
    [{ action: "mcp__fs__read", arguments: {} }, "fs", "read", {}],
    [
      { action: "mcp__web__post", arguments: { path: SECRET, headers: [SECRET], note: { free: SECRET }, from: { deferred: SECRET } } },
      "web",
      "post",
      { path: { lit: SECRET }, headers: OPEN, note: OPEN, from: { deferred: SECRET } }
    ]
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(register("g", rows.map(([step]) => step)))), {
    ok: true,
    plan: { version: "2", goal: "g", steps: rows.map(([, mcp, tool, args]) => ({ tool, mcp, arguments: args })) }
  });
});

// regression: #403
test("a step that states nothing, or opens a file path, is refused with what to fix", () => {
  for (const [step, problem] of [
    [{ action: "Bash" }, /^Step 1 \(Bash\) states no arguments\. .*\{"free": null\}/],
    [{ action: "shell", arguments: {} }, /^Step 1 \(Bash\) states no arguments/],
    [{ action: "apply_patch", arguments: {} }, /^Step 1 \(apply_patch\) states no arguments/],
    [{ action: "mcp__claims__lookup", metadata: { inputs: { id: 7 } } }, /^Step 1 \(lookup\) states no arguments/],
    [{ action: "mcp__fs__read", arguments: { path: OPEN } }, /"path" is a file path and must be its exact value/]
  ]) {
    const built = register("g", [step]);
    assert.equal(built.ok, false, JSON.stringify(step));
    assert.match(built.problems.join("\n"), problem);
  }
});

// regression: #403
test("the example the agent is shown registers, and the calls it describes pass", () => {
  const { goal, steps } = JSON.parse(PLAN_EXAMPLE);
  const { plan } = register(goal, steps);
  const calls = [
    ["Bash", { command: "npm test" }],
    ["apply_patch", { command: "*** Begin Patch\n*** End Patch" }],
    ["mcp__github__add_comment", { issue: 12, body: "3 tests failed" }]
  ];
  assert.deepEqual(
    calls.map(([tool, args]) => checkPlannedCall(plan, { ...callPair(tool, "codex"), arguments: args })),
    calls.map((_, step) => ({ admitted: true, step }))
  );
});

// regression: #403
test("a redacted secret leaves only the marker", () => {
  assert.equal(redactSecrets(`export K=AKIA${"A".repeat(16)}`), "export K=<redacted>");
});
