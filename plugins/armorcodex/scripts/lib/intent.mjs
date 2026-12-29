import { isPlainObject, isSubsetValue, normalizeToolName } from "./common.mjs";

function stepAction(step) {
  if (typeof step.action === "string") return step.action;
  return typeof step.tool === "string" ? step.tool : "";
}

function stepMatchesTool(step, normalizedTool) {
  return isPlainObject(step) && normalizeToolName(stepAction(step)) === normalizedTool;
}

function getStepInputCandidates(step) {
  const candidates = [];
  if (isPlainObject(step.metadata) && isPlainObject(step.metadata.inputs)) {
    candidates.push(step.metadata.inputs);
  }
  if (isPlainObject(step.params)) {
    candidates.push(step.params);
  }
  if (isPlainObject(step.arguments)) {
    candidates.push(step.arguments);
  }
  return candidates;
}

export function findPlanStepIndices(plan, toolName, toolParams) {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  const normalizedTool = normalizeToolName(toolName);
  const matches = [];
  const paramMatches = [];
  for (let idx = 0; idx < steps.length; idx += 1) {
    const step = steps[idx];
    if (!stepMatchesTool(step, normalizedTool)) {
      continue;
    }
    matches.push(idx);
    if (toolParams) {
      const inputCandidates = getStepInputCandidates(step);
      if (inputCandidates.some((inputs) => isSubsetValue(inputs, toolParams))) {
        paramMatches.push(idx);
      }
    }
  }
  return { matches, paramMatches };
}

export function checkToolAgainstPlan({ plan, toolName, toolInput }) {
  const normalizedTool = normalizeToolName(toolName);
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  if (!steps.length) {
    return { allowed: false, reason: "ArmorCodex intent plan is empty" };
  }
  const matches = steps.filter((step) => stepMatchesTool(step, normalizedTool));
  if (!matches.length) {
    return { allowed: false, reason: `ArmorCodex intent drift: tool not in plan (${toolName})` };
  }
  if (!isPlainObject(toolInput)) {
    return { allowed: true };
  }
  let sawConstrainedMatch = false;
  for (const step of matches) {
    const inputCandidates = getStepInputCandidates(step);
    if (inputCandidates.length === 0) {
      return { allowed: true };
    }
    sawConstrainedMatch = true;
    for (const candidate of inputCandidates) {
      if (isSubsetValue(candidate, toolInput)) {
        return { allowed: true };
      }
      if (isPlainObject(candidate) && isPlainObject(toolInput)) {
        const declaredKeys = Object.keys(candidate);
        if (declaredKeys.length > 0) {
          const overlappingKeys = declaredKeys.filter((k) => k in toolInput);
          if (overlappingKeys.length === 0) {
            return { allowed: true };
          }
        }
      }
    }
  }
  if (sawConstrainedMatch) {
    return {
      allowed: false,
      reason: `ArmorCodex intent mismatch: parameters not allowed for ${toolName}`
    };
  }
  return { allowed: true };
}

/**
 * The policy CSRG signs into the token. CSRG reads it as an allow/deny list and
 * refuses every plan step when it has no allow list, so a held call could never
 * pass the backend's step check. Local rules are already enforced in PreToolUse.
 */
export function csrgIntentPolicy(policyHash) {
  return { allow: ["*"], deny: [], metadata: { source: "codex", policyHash: policyHash ?? "" } };
}
