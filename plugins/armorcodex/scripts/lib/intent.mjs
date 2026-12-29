import {
  buildAuthHeaders,
  isPlainObject,
  isSubsetValue,
  normalizeToolName,
  postJson
} from "./common.mjs";
import { CLIENT } from "./client-identity.mjs";
import { requireEndpoint } from "./config.mjs";
import { sdkModule } from "./sdk.mjs";

const sdkClientCache = new Map();

function buildSdkClientKey(config) {
  return [
    config.apiKey,
    config.userId,
    config.agentId,
    config.contextId,
    config.iapEndpoint,
    config.proxyEndpoint,
    config.backendEndpoint
  ].join("|");
}

export function getSdkClient(config) {
  const key = buildSdkClientKey(config);
  const cached = sdkClientCache.get(key);
  if (cached) {
    return cached;
  }
  const client = new (sdkModule("client").ArmorIQClient)({
    apiKey: config.apiKey,
    userId: config.userId,
    agentId: config.agentId,
    contextId: config.contextId,
    iapEndpoint: requireEndpoint(config, "iapEndpoint"),
    proxyEndpoint: requireEndpoint(config, "proxyEndpoint"),
    backendEndpoint: config.backendEndpoint,
    timeout: config.timeoutMs,
    maxRetries: config.maxRetries,
    verifySsl: config.verifySsl,
    client: CLIENT
  });
  sdkClientCache.set(key, client);
  return client;
}

export function extractPlanFromIntentToken(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) {
    return null;
  }
  const rawToken = isPlainObject(parsed.rawToken) ? parsed.rawToken : undefined;
  const planCandidate =
    (rawToken && isPlainObject(rawToken.plan) ? rawToken.plan : undefined) ||
    (isPlainObject(parsed.plan) ? parsed.plan : undefined) ||
    (isPlainObject(parsed.token) && isPlainObject(parsed.token.plan) ? parsed.token.plan : undefined);
  if (!planCandidate) {
    return null;
  }
  const expiresAt =
    Number.isFinite(parsed.expiresAt)
      ? parsed.expiresAt
      : isPlainObject(parsed.token) && Number.isFinite(parsed.token.expires_at)
        ? parsed.token.expires_at
        : undefined;
  return { plan: planCandidate, expiresAt };
}

function stepAction(step) {
  if (typeof step.action === "string") return step.action;
  return typeof step.tool === "string" ? step.tool : "";
}

function stepMatchesTool(step, normalizedTool) {
  return isPlainObject(step) && normalizeToolName(stepAction(step)) === normalizedTool;
}

export function extractAllowedActions(plan) {
  const allowed = new Set();
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  for (const step of steps) {
    if (isPlainObject(step) && stepAction(step).trim()) {
      allowed.add(normalizeToolName(stepAction(step)));
    }
  }
  return allowed;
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

export function checkIntentTokenPlan({ intentTokenRaw, toolName, toolParams }) {
  const parsed = extractPlanFromIntentToken(intentTokenRaw);
  if (!parsed) {
    return { matched: false };
  }
  if (parsed.expiresAt && Date.now() / 1000 > parsed.expiresAt) {
    return {
      matched: true,
      blockReason:
        "ArmorIQ intent token expired — call register_intent_plan to refresh, then retry",
      plan: parsed.plan
    };
  }
  const allowedActions = extractAllowedActions(parsed.plan);
  if (!allowedActions.has(normalizeToolName(toolName))) {
    return {
      matched: true,
      blockReason: `ArmorIQ intent drift: tool not in plan (${toolName})`,
      plan: parsed.plan
    };
  }

  if (isPlainObject(toolParams)) {
    const paramCheck = checkToolAgainstPlan({
      plan: parsed.plan,
      toolName,
      toolInput: toolParams
    });
    if (!paramCheck.allowed) {
      return {
        matched: true,
        blockReason: paramCheck.reason,
        plan: parsed.plan
      };
    }
  }

  return {
    matched: true,
    params: isPlainObject(toolParams) ? toolParams : undefined,
    plan: parsed.plan
  };
}

/**
 * The policy CSRG signs into the token. CSRG reads it as an allow/deny list and
 * refuses every plan step when it has no allow list, so a held call could never
 * pass the backend's step check. Local rules are already enforced in PreToolUse.
 */
export function csrgIntentPolicy(policyHash) {
  return { allow: ["*"], deny: [], metadata: { source: "codex", policyHash: policyHash ?? "" } };
}

export async function requestIntent(config, payload) {
  if (!isPlainObject(payload.plan)) {
    throw new Error("ArmorCodex requests an intent token only for a registered plan");
  }
  if (config.intentEndpoint) {
    const response = await postJson(
      config.intentEndpoint,
      payload,
      buildAuthHeaders(config),
      config.timeoutMs
    );
    if (!response.ok) {
      throw new Error(response.text || `Intent request failed: ${response.status}`);
    }
    const data = isPlainObject(response.data) ? response.data : {};
    const tokenRaw =
      typeof data.intentTokenRaw === "string"
        ? data.intentTokenRaw
        : typeof data.tokenRaw === "string"
          ? data.tokenRaw
          : isPlainObject(data.token)
            ? JSON.stringify(data.token)
            : undefined;
    const parsedFromToken = tokenRaw ? extractPlanFromIntentToken(tokenRaw) : null;
    const plan = isPlainObject(data.plan) ? data.plan : parsedFromToken?.plan;
    const expiresAt =
      Number.isFinite(data.expiresAt)
        ? data.expiresAt
        : Number.isFinite(data.expires_at)
          ? data.expires_at
          : parsedFromToken?.expiresAt;
    return {
      skipped: false,
      source: "custom-endpoint",
      tokenRaw,
      plan,
      expiresAt
    };
  }

  if (!config.useSdkIntent || !config.apiKey) {
    return { skipped: true };
  }
  const client = getSdkClient(config);
  const plan = payload.plan;
  const metadata = {
    source: "codex",
    session_id: payload.session_id,
    policy_hash: payload.policy_hash,
    ...payload.metadata
  };
  const capture = client.capturePlan(config.llmId, payload.prompt || "", plan, metadata);
  const token = await client.getIntentToken(capture, csrgIntentPolicy(payload.policy_hash), payload.validitySeconds, {
    contextId: payload.session_id
  });
  const tokenRaw = JSON.stringify(token);
  const parsedFromToken = extractPlanFromIntentToken(tokenRaw);
  return {
    skipped: false,
    source: "armoriq-sdk",
    tokenRaw,
    plan: parsedFromToken?.plan || plan,
    expiresAt: Number.isFinite(token.expiresAt) ? token.expiresAt : parsedFromToken?.expiresAt,
    planCheck: token.planCheck
  };
}
