import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { noteOutcome } from "./backend-posture.mjs";
import { callPair, isPlainObject, normalizeToolName } from "./common.mjs";
import { edgeFor, plugin } from "./edge.mjs";
import { readJson, writeJson, writePrivateFile } from "./fs-store.mjs";
import { runtimeSessionStore } from "./session-store.mjs";
import { VERDICT_RANK } from "./v2-decision.mjs";

const HOLD_MEMORY_MS = 60 * 60 * 1000;

/**
 * The stricter of the org's v2 verdict and the local armor.policy.v1 decision.
 * A local require_approval stays a block, as it always has been on Codex.
 */
export function combinePolicyDecisions(v2, local) {
  const localVerdict = local.allowed ? "allow" : "block";
  const shadow = v2?.shadow?.length ? v2.shadow : undefined;
  const unlisted = (verdict) => (v2?.unlisted && verdict === "allow" ? { unlisted: true } : {});
  if (v2?.verdict && VERDICT_RANK[v2.verdict] >= VERDICT_RANK[localVerdict]) {
    return {
      ...unlisted(v2.verdict),
      verdict: v2.verdict,
      reason: v2.reason,
      ...(v2.code && { code: v2.code }),
      localBlocks: localVerdict === "block",
      record: {
        source: v2.verdict === "allow" && !v2.policyId ? "default" : "v2",
        policy_id: v2.policyId,
        policy_name: v2.policyName,
        policy_hash: v2.policyHash,
        rule_id: v2.ruleId,
        shadow
      }
    };
  }
  const matched = local.matchedRule?.id;
  return {
    ...unlisted(localVerdict),
    verdict: localVerdict,
    reason: local.reason,
    record: {
      source: matched || local.effect !== "default" ? "local" : "default",
      ...(matched ? { policy_name: matched, rule_id: matched } : {}),
      shadow
    }
  };
}

export function v2BlockReason(toolName, decision, verb = "blocked") {
  const name = decision.record.policy_name;
  return name
    ? `ArmorIQ policy "${name}" ${verb} ${toolName} (${decision.reason})`
    : `ArmorIQ policy ${verb} ${toolName} (${decision.reason})`;
}

function callShape(toolName, toolInput) {
  const input = isPlainObject(toolInput) ? toolInput : {};
  const { description: _description, ...rest } = input;
  const subject = normalizeToolName(toolName) === "bash" ? String(rest.command ?? "") : rest;
  return createHash("sha256")
    .update(JSON.stringify([normalizeToolName(toolName), subject]))
    .digest("hex")
    .slice(0, 32);
}

const holdsPath = (config, sessionId) =>
  path.join(config.dataDir, "policy-holds", `${createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.json`);

async function readHolds(config, sessionId) {
  const holds = await readJson(holdsPath(config, sessionId), {});
  const now = Date.now();
  return Object.fromEntries(
    Object.entries(isPlainObject(holds) ? holds : {}).filter(([, h]) => now - (h?.at ?? 0) < HOLD_MEMORY_MS)
  );
}

const NEEDS_NEW_PLAN = {
  too_large: () => "ArmorIQ cannot sign this session's plan because it is too large",
  plan_refused: ({ path, message }) => `ArmorIQ refused this session's plan (${path}: ${message})`,
  revoked: () => "this session's ArmorIQ token was revoked",
  no_plan: () => "this session has no signed intent plan to attach an approval request to"
};

async function checkHeld(config, sessionId, toolName, args) {
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") throw new Error("this device is not signed in to ArmorIQ");
  const store = runtimeSessionStore(config, config.useSdkIntent ? edge.loginTag : null);
  try {
    return await plugin().checkHeldCall(edge, store, sessionId, {
      ...callPair(toolName, config.mcpName),
      arguments: args,
      userEmail: config.userEmail || undefined,
      agentId: config.agentId
    });
  } catch (error) {
    noteOutcome(config, error);
    throw error;
  }
}

export async function resolveHold(config, input, decision, { unlisted = false } = {}) {
  const toolName = input.tool_name;
  const name = decision.record.policy_name ? `"${decision.record.policy_name}" ` : "";
  const head = unlisted
    ? `ArmorIQ checked ${toolName}, an MCP tool its policy bundle does not list`
    : `ArmorIQ policy ${name}holds ${toolName} for approval (${decision.reason})`;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  const holds = await readHolds(config, sessionId);
  const shape = callShape(toolName, input.tool_input);
  const before = holds[shape]?.state;
  if (holds[shape]) {
    delete holds[shape];
    await writeJson(holdsPath(config, sessionId), holds);
  }
  let answer;
  try {
    answer = await checkHeld(config, sessionId, toolName, isPlainObject(input.tool_input) ? input.tool_input : {});
  } catch (error) {
    if (unlisted) return { action: "allow" };
    return {
      action: "block",
      reason: `${head}. The approval check failed (${error instanceof Error ? error.message : error}), so it is blocked`
    };
  }
  if (answer.kind === "allow") {
    if (!unlisted || before === "held") {
      holds[shape] = { state: "approved", at: Date.now() };
      await writeJson(holdsPath(config, sessionId), holds);
    }
    return { action: "allow" };
  }
  if (answer.kind === "block") {
    return { action: "block", reason: `${head}. ${answer.reason || "The approval check blocked it"}` };
  }
  if (answer.kind === "no_token" && NEEDS_NEW_PLAN[answer.reason]) {
    if (unlisted) return { action: "allow" };
    return {
      action: "block",
      reason: `${head}. ${NEEDS_NEW_PLAN[answer.reason](answer)}: call register_intent_plan, then retry`
    };
  }
  if (answer.kind === "no_token") {
    return {
      action: "hold",
      reason: `${head}. The approval request is filed once this plan's token is ready, in a few seconds; retry the same call then`
    };
  }
  if (answer.kind === "retry_later") {
    return {
      action: "hold",
      reason: `${head}. ArmorIQ asked to wait ${Math.ceil(answer.retryAfterMs / 1000)} s; retry the same call then`
    };
  }
  if (unlisted) {
    holds[shape] = { state: "held", at: Date.now() };
    await writeJson(holdsPath(config, sessionId), holds);
  }
  return {
    action: "hold",
    delegationId: answer.delegationId,
    reason: answer.delegationId
      ? `${head}. Approval request ${answer.delegationId} is waiting for another member of the workspace; ` +
        "retry the same call unchanged after it is approved"
      : `${head}. ArmorIQ did not file an approval request`
  };
}

/** The workspace approval PreToolUse spent for this call, if any. */
export async function approvedHold(config, input) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  const holds = await readHolds(config, sessionId);
  const hold = holds[callShape(input.tool_name, input.tool_input)];
  return hold?.state === "approved" ? hold : undefined;
}

/** "approved" once a call that ran on a spent workspace approval finishes. */
export async function settleHold(config, input) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (typeof input.tool_name !== "string") return undefined;
  const shape = callShape(input.tool_name, input.tool_input);
  const holds = await readHolds(config, sessionId);
  if (holds[shape]?.state !== "approved") return undefined;
  delete holds[shape];
  await writeJson(holdsPath(config, sessionId), holds);
  return "approved";
}

const decisionPath = (config, toolUseId) =>
  typeof toolUseId === "string" && /^[A-Za-z0-9_-]+$/.test(toolUseId)
    ? path.join(config.dataDir, "policy-decisions", toolUseId)
    : null;

export async function savePolicyRecord(config, toolUseId, record) {
  const file = decisionPath(config, toolUseId);
  if (file && config.auditEnabled && config.apiKey) {
    await writePrivateFile(file, JSON.stringify(record)).catch(() => {});
  }
}

export async function takePolicyRecord(config, toolUseId) {
  const file = decisionPath(config, toolUseId);
  if (!file) return undefined;
  const text = await readFile(file, "utf8").catch(() => "");
  await unlink(file).catch(() => {});
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export function withPolicyRecord(input, record, hold, localOverrides = []) {
  const overrides = localOverrides.length ? localOverrides : undefined;
  if (!record && !hold && !overrides) return input;
  const clean = Object.fromEntries(
    Object.entries({ ...record, hold, local_overrides: overrides }).filter(([, v]) => v !== undefined)
  );
  return isPlainObject(input) ? { ...input, armoriq_policy: clean } : { value: input, armoriq_policy: clean };
}
