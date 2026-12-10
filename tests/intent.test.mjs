import test from "node:test";
import assert from "node:assert/strict";
import { checkIntentTokenPlan } from "../plugins/armorcodex/scripts/lib/intent.mjs";

test("checkIntentTokenPlan detects intent drift", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Bash",
    toolParams: {}
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /intent drift/i);
});

test("checkIntentTokenPlan allows tool in plan", () => {
  const token = {
    plan: { steps: [{ action: "Read" }, { action: "Write" }] },
    expiresAt: Math.floor(Date.now() / 1000) + 600
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {}
  });
  assert.equal(result.matched, true);
  assert.equal(result.blockReason, undefined);
});

test("checkIntentTokenPlan detects expired token", () => {
  const token = {
    plan: { steps: [{ action: "Read" }] },
    expiresAt: Math.floor(Date.now() / 1000) - 100
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Read",
    toolParams: {}
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /expired/i);
});

test("checkIntentTokenPlan enforces parameter constraints", () => {
  const token = {
    plan: {
      steps: [{ action: "Write", metadata: { inputs: { file_path: "allowed.txt" } } }]
    },
    expiresAt: Math.floor(Date.now() / 1000) + 600
  };
  const result = checkIntentTokenPlan({
    intentTokenRaw: JSON.stringify(token),
    toolName: "Write",
    toolParams: { file_path: "forbidden.txt" }
  });
  assert.equal(result.matched, true);
  assert.match(result.blockReason, /parameters not allowed/i);
});
