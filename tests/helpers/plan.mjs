import assert from "node:assert/strict";
import { planFromRegistration } from "../../plugins/armorcodex/scripts/lib/intent-schema.mjs";

export function planOf(goal, steps) {
  const built = planFromRegistration({ goal, steps }, "codex");
  assert.deepEqual(built.problems, undefined);
  return JSON.parse(JSON.stringify(built.plan));
}
