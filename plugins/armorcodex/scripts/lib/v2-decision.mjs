import { realpathSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { shellPathOperands } from "./shell-guard.mjs";
import { isPlainObject, mcpCall, normalizeToolName } from "./common.mjs";
import {
  BACKEND_UNREACHABLE,
  KEY_REJECTED,
  noteOutcome,
  postureOf,
  postureRecordedAt,
  unreachableReason
} from "./backend-posture.mjs";
import { edgeFor, keyRejectedError, plugin } from "./edge.mjs";
import { appendNdjsonLine, readJson, writeJson } from "./fs-store.mjs";

export const VERDICT_RANK = { allow: 0, hold: 1, block: 2 };
const NO_BUNDLE_STATUSES = new Set([401, 403, 404]);
const REVIEW_RULE = "mcp_server.review_required";
const HOOK_REFETCH_MS = 30_000;

const refusalFile = (config, edge, agentId) =>
  path.join(config.dataDir, "bundle-refusals", edge.loginTag, `${encodeURIComponent(agentId)}.json`);

function statusOf(error) {
  if (error?.name === "KeyRejectedError") return 401;
  return error?.status ?? error?.response?.status;
}

async function revalidate(config, edge, store, agentId, budget) {
  const started = Date.now();
  try {
    await store.revalidate(agentId, budget);
  } catch (error) {
    const status = statusOf(error);
    if (NO_BUNDLE_STATUSES.has(status)) {
      const failureAt = store.read(agentId).lastFailureAt;
      await writeJson(refusalFile(config, edge, agentId), { status, failureAt }).catch(() => {});
    }
    if (!NO_BUNDLE_STATUSES.has(status) || status === 401) noteOutcome(config, error, started);
    throw error;
  }
  noteOutcome(config, { status: 200 }, started);
}

export async function recheckRejectedKey(config) {
  if (postureOf(config)?.kind !== KEY_REJECTED) return;
  const at = postureRecordedAt(config);
  if (at !== null && at <= Date.now() && Date.now() - at < HOOK_REFETCH_MS) return;
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return;
  const started = Date.now();
  try {
    await plugin().bundleStore(edge, config.dataDir).revalidate(config.policyAgentId, "hook");
    noteOutcome(config, { status: 200 }, started);
  } catch {
    noteOutcome(config, keyRejectedError(), started);
  }
}

export async function revalidateBundle(config) {
  if (config.policyV2Enabled === false && postureOf(config)?.kind !== KEY_REJECTED) return;
  const edge = edgeFor(config, { inProcessHook: false });
  if (edge.kind !== "ready") return;
  await revalidate(config, edge, plugin().bundleStore(edge, config.dataDir), config.policyAgentId, "background");
}

function fetchInHook(store, read) {
  if (store.shouldFetchInHook(read)) return true;
  const failedRecently = read.lastFailureAt !== null && Date.now() - read.lastFailureAt < plugin().BUNDLE_TIMING.unreachableHold;
  return (read.ageMs > HOOK_REFETCH_MS || read.ageMs < 0) && !failedRecently;
}

async function refusedNow(config, edge, store, agentId, read) {
  if (read.lastFailureAt === null || (read.status === "cached" && !store.writesBlocked(read))) return false;
  const refused = await readJson(refusalFile(config, edge, agentId), null);
  return refused?.failureAt === read.lastFailureAt;
}

export function bundlePolicies(agent) {
  if (!agent) return [];
  if (Array.isArray(agent.policies)) return agent.policies.filter((entry) => isPlainObject(entry?.document));
  return agent.policy ? [{ ...agent.policy, targetType: "agent", status: "active" }] : [];
}

function asVerdict({ action, reason, source, shadow, fallback, unlisted }) {
  const listing = unlisted ? { unlisted } : {};
  if (fallback) return shadow.length || unlisted ? { verdict: null, shadow, ...listing } : null;
  const rule = source?.rule ?? (action === "hold" ? REVIEW_RULE : undefined);
  const credited = source && rule !== REVIEW_RULE && !(action === "allow" && rule === "tools.default");
  return {
    verdict: action,
    reason,
    ...(rule && { ruleId: rule }),
    ...(credited && {
      policyId: source.policy_id,
      policyName: source.policy_name,
      policyHash: source.policy_hash ?? undefined
    }),
    shadow,
    ...listing
  };
}

export async function decideV2(config, toolName, toolArgs, workspace) {
  if (!config.apiKey || !config.backendEndpoint) return null;
  const edge = edgeFor(config, { inProcessHook: true });
  if (edge.kind !== "ready") return null;
  const store = plugin().bundleStore(edge, config.dataDir);
  const agentId = config.policyAgentId;
  let read = store.read(agentId);
  if (fetchInHook(store, read)) {
    await revalidate(config, edge, store, agentId, "hook").catch(() => {});
    read = store.read(agentId);
  }
  if (config.policyV2Enabled === false) return null;
  if (await refusedNow(config, edge, store, agentId, read)) return null;
  if (read.status === "missing" || store.writesBlocked(read)) {
    if (postureOf(config)?.kind === "unreachable") {
      return { verdict: "block", code: BACKEND_UNREACHABLE, reason: unreachableReason(toolName) };
    }
    return {
      verdict: "block",
      reason: "policy-bundle-unavailable: the ArmorIQ policy bundle could not be loaded"
    };
  }
  if (!read.agent) return null;
  const call = {
    ...mcpCall(toolName),
    arguments: isPlainObject(toolArgs) ? toolArgs : {},
    userEmail: config.userEmail || undefined,
    workspace
  };
  return asVerdict(decideFromBundle(await import("@armoriq/policy-ir"), read.agent, call));
}

export function decideFromBundle(ir, agent, call) {
  const policies = bundlePolicies(agent);
  const floor = policies.find((p) => p.targetType === "org" && p.status === "active");
  const own = policies.find((p) => p.targetType !== "org" && p.status === "active");
  const reviewRequired = requiresServerReview(agent, call);
  const unlisted = Boolean(call.mcpServer) && !(agent?.tools ?? []).some((t) => t.server === call.mcpServer && named(t, call.tool));
  const shadow = policies
    .filter((p) => p.status === "shadow")
    .flatMap((p) => {
      const layer = p.targetType === "org" ? "floor" : "agent";
      try {
        const evaluation = evaluateCall(ir, agent, call, { ...bound(floor, own), [layer]: p.document });
        const held = reviewRequired && evaluation.verdict === "allow";
        return [{
          policy_id: p.policyId,
          policy_name: p.name,
          verdict: held ? "hold" : evaluation.verdict,
          rule_id: held ? REVIEW_RULE : ruleOf(evaluation.provenance)
        }];
      } catch (error) {
        process.stderr.write(`[armorcodex] shadow policy "${p.name}" not evaluated: ${error?.message ?? error}\n`);
        return [];
      }
    });
  const active = [floor, own].filter(Boolean);
  if (!active.length) {
    if (agent?.inactive) return { ...block("agent_inactive"), shadow, active };
    if (reviewRequired) {
      return { allowed: false, action: "hold", reason: `hold:${REVIEW_RULE}`, shadow, active };
    }
    return { allowed: true, action: "allow", reason: "no_v2_policy", fallback: true, shadow, active, unlisted };
  }
  const { verdict, provenance } = evaluateCall(ir, agent, call, bound(floor, own));
  const decider =
    active.find((p) => p.document?.policyId && p.document.policyId === provenance.policyId) ??
    (provenance.layer === "floor" ? floor : (own ?? floor));
  const reviewHold = reviewRequired && verdict === "allow";
  const action = reviewHold ? "hold" : verdict;
  const matchedRule = reviewHold ? REVIEW_RULE : ruleOf(provenance);
  return {
    allowed: action === "allow",
    action,
    reason: `${action}:${matchedRule}`,
    matchedPolicy: decider.name,
    source: {
      source: "v2",
      policy_id: decider.policyId,
      policy_name: decider.name,
      policy_hash: decider.policyHash ?? null,
      rule: matchedRule
    },
    shadow,
    active,
    unlisted
  };
}

function ruleOf(provenance) {
  return provenance?.statementId ? `${provenance.ruleKey}#${provenance.variant}` : "tools.default";
}

function bound(floor, own) {
  return { ...(floor && { floor: floor.document }), ...(own && { agent: own.document }) };
}

function evaluateCall(ir, agent, call, documents) {
  const strictest = (evaluations) =>
    evaluations.reduce((best, next) =>
      ir.VERDICT_RANK[next.verdict] > ir.VERDICT_RANK[best.verdict] ? next : best
    );
  const decide = (rows) => strictest(callInputs(agent, call, rows).map((input) => ir.evaluate(input, documents)));
  const tools = agent?.tools ?? [];
  const known = candidateTools(tools, call);
  const evaluation = decide(known);
  if (!call.mcpServer || known.some((t) => t.server === call.mcpServer)) return evaluation;
  const elsewhere = tools.filter((t) => t.server && named(t, call.tool));
  if (!elsewhere.length || evaluation.verdict !== "allow") return evaluation;
  const other = decide(elsewhere);
  if (other.verdict === "allow") return evaluation;
  return { ...other, verdict: "hold", approval: other.verdict === "hold" ? other.approval : null };
}

function callInputs(agent, call, known) {
  const base = {
    tool: call.tool,
    arguments: call.arguments,
    schemaHash: null,
    capabilities: [],
    timestamp: new Date().toISOString()
  };
  if (call.userEmail) {
    const member = (agent?.members ?? []).find((m) => m.email === call.userEmail.trim().toLowerCase());
    base.member = { email: call.userEmail, ...(member && { membershipId: member.membershipId }) };
  }
  if (call.mcpServer) base.qualifiedName = `mcp__${call.mcpServer}__${call.tool}`;
  const inputs = known.length
    ? known.map((t) => ({
        ...base,
        schemaHash: t.schemaHash,
        capabilities: t.capabilities,
        ...(t.qualifiedName && (!call.mcpServer || t.server === call.mcpServer) && { qualifiedName: t.qualifiedName })
      }))
    : [base];
  return inputs.flatMap((input) => fileInputs(input, call.mcpServer, call.workspace));
}

function filesystemPath(absolute) {
  try {
    return realpathSync.native(absolute);
  } catch {
    return null;
  }
}

function workspaceRelative(workspace, absolute) {
  if (!workspace) return null;
  const relative = path.relative(workspace, absolute);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? null : relative;
}

function fileFacts(file, cwd, workspace, filesystemWorkspace) {
  const home = homedir();
  const expanded = file === "~" || file.startsWith("~/") ? home + file.slice(1) : file;
  const absolute = path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : cwd
      ? path.resolve(cwd, expanded)
      : null;
  if (!absolute) return [{ path: path.normalize(file) }];
  const resolved = filesystemPath(absolute);
  const lexicalRelative = workspaceRelative(workspace, absolute);
  const relative =
    resolved && filesystemWorkspace ? workspaceRelative(filesystemWorkspace, resolved) : lexicalRelative;
  const names = new Set([absolute]);
  if (resolved) names.add(resolved);
  if (relative) names.add(relative);
  if (lexicalRelative) names.add(lexicalRelative);
  if (absolute === home || absolute.startsWith(home + path.sep)) names.add(`~${absolute.slice(home.length)}`);
  return [...names].map((name) => ({
    path: name,
    ...(workspace ? { withinWorkspace: relative !== null } : {})
  }));
}

function requiresServerReview(agent, call) {
  return Boolean(
    call?.mcpServer &&
      candidateTools(agent?.tools ?? [], call).some(
        (tool) => tool.server === call.mcpServer && tool.reviewRequired === true
      )
  );
}

function commandText(args) {
  const command = args.command ?? args.cmd;
  return Array.isArray(command) ? command.join(" ") : command;
}

function fileInputs(input, mcpServer, workspace) {
  if (mcpServer) return [input];
  const args = input.arguments;
  const direct = [args.file_path, args.filePath, args.path, args.notebook_path].find(
    (value) => typeof value === "string" && value.length > 0
  );
  const shell = normalizeToolName(input.tool) === "bash";
  const cwd =
    shell && typeof args.workdir === "string"
      ? workspace
        ? path.resolve(workspace, args.workdir)
        : path.isAbsolute(args.workdir)
          ? args.workdir
          : undefined
      : workspace;
  const paths = direct
    ? [direct]
    : shell
      ? shellPathOperands(commandText(args)).filter(
          (value) => value.includes("/") && !value.includes("://") && !value.includes("$")
        )
      : [];
  if (!paths.length) return [input];
  const filesystemWorkspace = workspace ? filesystemPath(workspace) : null;
  const capabilities = [...new Set([...(input.capabilities ?? []), "files"])];
  return [
    input,
    ...paths.flatMap((file) =>
      fileFacts(file, cwd, workspace, filesystemWorkspace).map((derived) => ({ ...input, derived, capabilities }))
    )
  ];
}

function named(tool, name) {
  return tool.name === name || tool.qualifiedName === name;
}

function candidateTools(tools, call) {
  const rows = tools.filter((t) => named(t, call.tool));
  const owned = call.mcpServer ? rows.filter((t) => t.server === call.mcpServer) : [];
  return owned.length ? owned : rows.filter((t) => !t.server);
}

function block(reason) {
  return { allowed: false, action: "block", reason };
}

export async function logShadow(config, toolName, sessionId, shadow, activeVerdict) {
  for (const s of shadow.filter((entry) => entry.verdict !== activeVerdict)) {
    process.stderr.write(
      `[armorcodex] shadow policy "${s.policy_name}" would ${s.verdict} ${toolName} (${s.rule_id}); not enforced\n`
    );
  }
  await appendNdjsonLine(path.join(config.dataDir, "policy-shadow.jsonl"), {
    at: new Date().toISOString(),
    session_id: sessionId,
    tool: toolName,
    active: activeVerdict,
    shadow
  }).catch((error) => process.stderr.write(`[armorcodex] shadow log not written: ${error?.message ?? error}\n`));
}
