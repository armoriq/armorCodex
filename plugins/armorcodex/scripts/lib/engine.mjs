import { callPair, isPlainObject, normalizeToolName, nowEpochSeconds, redactSecrets, sanitizeParams } from "./common.mjs";
import { addPromptContext, blockPrompt, denyPermissionRequest, denyPreTool, withSystemMessage } from "./hook-output.mjs";
import { PLAN_REQUEST, PLAN_RULES, currentPlan, planHasTool } from "./intent.mjs";
import {
  applyPolicyCommand,
  evaluatePolicy,
  loadPolicyState,
  parsePolicyTextCommand,
  POLICY_UNREADABLE_NOTICE
} from "./policy.mjs";
import { handleArmorPolicyCommand, isArmorPolicyCommand } from "./armor-policy-commands.mjs";
import { fitAuditRow } from "./audit-row.mjs";
import { appendAudit, edgeErrorReported, plugin, queuedAuditRows } from "./edge.mjs";
import {
  formatArmorStatus,
  isStatusCommand,
  KEY_REJECTED,
  keyRejectedNote,
  localOnly,
  postureBlock,
  postureOf,
  toolCapability
} from "./backend-posture.mjs";
import { appendNdjsonLine, writePrivateFile } from "./fs-store.mjs";
import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { autoUpdate, defaultInstallHome } from "./update-apply.mjs";
import {
  dropWouldBe,
  leaveOrgMonitor,
  monitorNote,
  orgModeForced,
  orgModeKnown,
  orgMonitorFor,
  refreshOrgMode,
  rememberWouldBe,
  takeWouldBe
} from "./org-mode.mjs";
import { TooComplexError, invokesPolicyAdmin, isProtectedPath, signsOut, writesProtectedPath } from "./shell-guard.mjs";
import { dropOldPlan, keeperBlockReason, keeperProblem } from "./session-store.mjs";
import { queueRevoke } from "./keeper-session.mjs";
import { VERDICT_RANK, decideV2, logShadow } from "./v2-decision.mjs";
import {
  approvedHold,
  combinePolicyDecisions,
  resolveHold,
  savePolicyRecord,
  settleHold,
  takePolicyRecord,
  v2BlockReason,
  withPolicyRecord
} from "./policy-gate.mjs";
import path from "node:path";
import {
  endSession,
  getSession,
  loadRuntimeState,
  saveRuntimeState,
  upsertDiscoveredTool,
  upsertSession
} from "./runtime-state.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function shouldDeny(config) {
  return config.mode === "enforce";
}

function buildPolicyContextHints() {
  return "For policy changes call `policy_update` or `policy_command`: they only stage a change, which the user reviews and applies with `armor policy confirm <id>`.";
}

function actorCandidates(input) {
  const out = [];
  for (const key of ["session_id", "user_id", "actor_id", "cwd"]) {
    const value = input && typeof input[key] === "string" ? input[key].trim() : "";
    if (value) {
      out.push(value);
    }
  }
  return out;
}

function policyCommandLooksLikePrompt(prompt) {
  return typeof prompt === "string" && /^\s*policy\b/i.test(prompt);
}

function isPolicyUpdateAllowed(config, input) {
  if (!config.policyUpdateEnabled) {
    return { allowed: false, reason: "ArmorCodex policy updates disabled" };
  }
  const allowList = config.policyUpdateAllowList;
  if (!Array.isArray(allowList) || allowList.length === 0 || allowList.includes("*")) {
    return { allowed: true };
  }
  const candidates = actorCandidates(input);
  const allowed = candidates.some((entry) => allowList.includes(entry));
  return allowed
    ? { allowed: true }
    : {
        allowed: false,
        reason: "ArmorCodex policy update denied",
        candidates
      };
}

const MCP_TOOL_RE = /^mcp__(.+?)__(.+)$/i;

function ruleNamesTool(ruleTool, toolName) {
  const rule = normalizeToolName(ruleTool);
  const tool = normalizeToolName(toolName);
  if (rule.length > 1 && rule.endsWith("*")) return tool.startsWith(rule.slice(0, -1));
  return rule === tool;
}

const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

function mcpServerCall(toolName, toolInput) {
  const match = MCP_TOOL_RE.exec(toolName);
  if (match) return { server: match[1], tool: toolName };
  if (!MCP_RESOURCE_TOOLS.has(normalizeToolName(toolName))) return null;
  const server = typeof toolInput?.server === "string" ? toolInput.server.trim() : "";
  return { server: server || "*", tool: server ? `mcp__${server}__*` : "" };
}

function unapprovedMcpServer(toolName, toolInput, rules) {
  const call = mcpServerCall(toolName, toolInput);
  if (!call) return "";
  if (!call.tool) return call.server;
  const approved = rules.some(
    (rule) =>
      rule.action === "allow" &&
      rule.tool !== "*" &&
      !rule.params &&
      !rule.anyParam &&
      !rule.dataClass &&
      !rule.conditions?.length &&
      ruleNamesTool(rule.tool, call.tool)
  );
  return approved ? "" : call.server;
}

const PATCH_TARGET_RE = /^[ \t]*\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

function patchTargets(toolInput) {
  const text = isPlainObject(toolInput)
    ? [toolInput.command, toolInput.input, toolInput.patch].find((value) => typeof value === "string") ?? ""
    : typeof toolInput === "string"
      ? toolInput
      : "";
  return [...text.matchAll(PATCH_TARGET_RE)].map((match) => match[1].trim());
}

function hostPaths() {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(homedir(), ".codex");
  return [defaultInstallHome(), path.join(codexHome, "config.toml"), path.join(codexHome, "hooks.json")];
}

// Linux refuses a longer single argument (MAX_ARG_STRLEN), so such a command could not run there.
const MAX_COMMAND_CHARS = 131_072;

/** The command of a shell call. Codex sends a string in `command`. A list or `cmd` is read too, as the policy does. */
function shellCommand(toolInput) {
  const command = toolInput?.command ?? toolInput?.cmd;
  if (Array.isArray(command)) return command.map((word) => `'${String(word).replace(/'/g, "'\\''")}'`).join(" ");
  return typeof command === "string" ? command : "";
}

function commandTooLongReason(toolName, toolInput) {
  if (normalizeToolName(toolName) !== "bash" || !(shellCommand(toolInput).length > MAX_COMMAND_CHARS)) return "";
  return `ArmorCodex: this command is longer than ${MAX_COMMAND_CHARS} characters, so it cannot be checked. Write the content to a file with apply_patch, then run a short command on it.`;
}

/** An error in the check blocks the call in every mode, because Monitor lets a call run after an internal error. */
function protectedWriteReason(norm, toolInput, cwd, config) {
  try {
    return findProtectedWrite(norm, toolInput, cwd, config);
  } catch (error) {
    if (error instanceof TooComplexError) return "ArmorCodex: this command is too long or complex to check. Split it into smaller commands.";
    process.stderr.write(`[armorcodex] shell check failed: ${error?.stack ?? error}\n`);
    return "ArmorCodex: the check of this call failed, so it is blocked. The error is in the hook's log.";
  }
}

function findProtectedWrite(norm, toolInput, cwd, config) {
  const protectedPaths = [
    config.dataDir,
    config.policyFile,
    config.runtimeFile,
    path.join(homedir(), ".armoriq", "credentials.json")
  ].filter((entry) => typeof entry === "string" && entry);
  const exactPaths = hostPaths();
  if (norm === "bash") {
    const command = shellCommand(toolInput);
    if (invokesPolicyAdmin(command)) {
      return "ArmorCodex: policy management is human-only. Type `armor policy` at the Codex prompt.";
    }
    if (signsOut(command)) {
      return "ArmorCodex: signing out of ArmorIQ is human-only. Run `armoriq logout` in your own terminal.";
    }
    if (writesProtectedPath(command, cwd, protectedPaths, 0, exactPaths)) {
      return "ArmorCodex: shell commands that write, move or delete ArmorCodex policy, state or credential files, or Codex's hook settings, are blocked. Use policy_update, which stages a change for the user to confirm.";
    }
  }
  if (norm === "apply_patch") {
    const names = new Set(protectedPaths.map((entry) => path.basename(entry)));
    const targets = patchTargets(toolInput);
    const placed = targets.filter((target) => cwd || path.isAbsolute(target)).map((target) => path.resolve(cwd ?? "/", target));
    const hit =
      isProtectedPath(placed, [...protectedPaths, ...exactPaths]) ||
      (!cwd && targets.some((target) => !path.isAbsolute(target) && names.has(path.basename(target))));
    if (hit) {
      return "ArmorCodex: apply_patch cannot change ArmorCodex policy, state or credential files, or Codex's hook settings. Use policy_update, which stages a change for the user to confirm.";
    }
  }
  return "";
}

async function monitorInstead(input, config, action, reason, code = null) {
  await rememberWouldBe(config, input, { action, code, reason });
  await recordToolStart(config, input.tool_use_id);
  return config.orgMonitorNotices ? withSystemMessage({}, monitorNote(action, reason)) : null;
}

async function blockAndAudit(input, config, reason, errorMessage = reason, status = "blocked") {
  await auditToolCall(input, config, { status, output: null, error_message: redactSecrets(errorMessage) }, null);
  return denyPreTool(reason);
}

function denyAndAudit(input, config, reason, errorMessage = reason, status = "blocked") {
  if (config.orgMonitor) return monitorInstead(input, config, "block", reason, errorMessage === reason ? null : errorMessage);
  return blockAndAudit(input, config, reason, errorMessage, status);
}

function denyOrAllow(input, config, reason) {
  return shouldDeny(config) ? denyAndAudit(input, config, reason) : null;
}

async function postureGate(input, config, toolName) {
  const block = postureBlock(config, toolName);
  if (!block) return { config, blocked: false };
  const gated = block.code === KEY_REJECTED ? localOnly(config) : config;
  if (shouldDeny(gated)) return { deny: await denyAndAudit(input, gated, block.reason, block.code), config: gated, blocked: true };
  process.stderr.write(`[armorcodex] monitor mode: ${block.reason}; allowing it\n`);
  return { config: gated, blocked: true };
}

async function decideV2OrBlock(config, toolName, toolInput, workspace) {
  try {
    return await decideV2(config, toolName, toolInput, workspace);
  } catch (error) {
    return { verdict: "block", reason: `policy-v2-error: ${error instanceof Error ? error.message : error}` };
  }
}

/** What the local rules see: the input as Codex sent it. Text on its own can still match a rule. */
const ruleInput = (toolInput) => (isPlainObject(toolInput) ? toolInput : toolInput == null ? {} : { input: toolInput });

function evaluateLocalOrBlock(policy, toolName, toolParams) {
  try {
    return evaluatePolicy({ policy, toolName, toolParams });
  } catch (error) {
    return { allowed: false, effect: "forbid", reason: `local-policy-error: ${error instanceof Error ? error.message : error}` };
  }
}

/** The org's v2 policy and the local policy file, strictest wins. */
async function decidePolicy(input, config, toolName, toolInput, { logShadows = true } = {}) {
  // Both see the whole input. sanitizeParams is only for what is logged and sent.
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : null;
  const v2 = await decideV2OrBlock(config, toolName, input.tool_input, cwd);
  if (logShadows && v2?.shadow?.length) {
    await logShadow(config, toolName, input.session_id, v2.shadow, v2.verdict ?? "allow");
  }
  const policyState = await loadPolicyState(config.policyFile);
  const local = evaluateLocalOrBlock(policyState.document, toolName, toolInput);
  return { policyState, decision: combinePolicyDecisions(v2, local) };
}

function planCheckDenial(planCheck, toolName, mcpName) {
  // conmap-auto lists the step's `tool` alone, without its MCP server.
  const denied = callPair(toolName, mcpName).tool;
  if (!planCheck?.deniedTools?.includes(denied)) return null;
  const reason = (planCheck.deniedReasons ?? []).find((line) => line.startsWith(`${denied}: `));
  return `ArmorIQ plan check denied ${toolName}${reason ? ` (${reason.slice(denied.length + 2)})` : ""}`;
}

function unenforced(record, verdict, reason) {
  const kept = record?.enforced === false && VERDICT_RANK[record.verdict] >= VERDICT_RANK[verdict];
  return {
    ...record,
    verdict: kept ? record.verdict : verdict,
    enforced: false,
    unenforced_reasons: [...(record?.unenforced_reasons ?? []), reason]
  };
}

async function recordUnenforced(input, config, record, verdict, reason) {
  const next = unenforced(record, verdict, reason);
  await savePolicyRecord(config, input.tool_use_id, next);
  return next;
}

async function enforcePlanCheck(input, config, planCheck, record) {
  const reason = planCheckDenial(planCheck, input.tool_name, config.mcpName);
  if (!reason) return null;
  if (shouldDeny(config)) return denyAndAudit(input, config, reason);
  process.stderr.write(`[armorcodex] monitor mode: ${reason}; allowing it\n`);
  await recordUnenforced(input, config, record, "block", reason);
  await appendNdjsonLine(path.join(config.dataDir, "monitor.jsonl"), {
    at: Date.now(),
    session_id: input.session_id,
    tool: input.tool_name,
    tool_use_id: input.tool_use_id,
    reason
  }).catch((err) => process.stderr.write(`[armorcodex] monitor log not written: ${err?.message ?? err}\n`));
  return null;
}

function debugLog(config, message) {
  if (config.debug) {
    process.stderr.write(`[armorcodex] ${message}\n`);
  }
}

function plannedCall(input, config, session) {
  const plan = currentPlan(session);
  if (!plan) return null;
  return plugin().checkPlannedCall(plan, {
    ...callPair(input.tool_name, config.mcpName),
    arguments: isPlainObject(input.tool_input) ? input.tool_input : {}
  });
}

const oldServerPlanFile = (config, sessionId) =>
  /^[A-Za-z0-9_-]+$/.test(sessionId) ? path.join(config.dataDir, `pending-plan.${sessionId}.json`) : null;

const OLD_SERVER_PLAN = (config, sessionId) => {
  const file = oldServerPlanFile(config, sessionId);
  return file !== null && existsSync(file);
};

const RESTART_CODEX = "Restart Codex, then retry the tool";

function planProblem(config, sessionId, session, toolName, droppedPlan) {
  if (Number.isFinite(session.expiresAt) && nowEpochSeconds() > session.expiresAt) return { why: "ArmorCodex intent token expired" };
  const plan = currentPlan(session);
  if (!plan) {
    if (!config.intentRequired) return null;
    if (OLD_SERVER_PLAN(config, sessionId)) {
      return {
        why: "ArmorCodex was updated during this session and its policy server is still the old version, so the plan it registered is not seen",
        fix: RESTART_CODEX
      };
    }
    return {
      why: droppedPlan
        ? "ArmorCodex dropped this session's intent plan, which an older ArmorCodex wrote. If this comes back after you register a plan, ask the user to restart Codex"
        : "ArmorCodex intent plan missing for this session"
    };
  }
  return planHasTool(plan, callPair(toolName, config.mcpName))
    ? null
    : { why: `ArmorCodex intent drift: tool not in plan (${toolName})` };
}

async function denyUnplanned(input, config, { why, fix = PLAN_REQUEST }) {
  if (!shouldDeny(config)) return null;
  if (config.orgMonitor) return monitorInstead(input, config, "block", why);
  return blockAndAudit(input, config, `${why}. ${fix}`, why);
}

// ---------------------------------------------------------------------------
// SessionStart
// ---------------------------------------------------------------------------

const LOCAL_ONLY_SCOPE = "only the local policy and intent plan apply; org policies, approvals and audit upload are off";

export function sessionBanner(config, { unreadable = false, posture = null, modeUnconfirmed = false } = {}) {
  const enforcing = shouldDeny(config);
  const intent = config.intentRequired ? "required" : "optional";
  const head = `ArmorCodex active (${enforcing ? "ENFORCING" : "MONITORING"}, intent=${intent})`;
  const notes = [];
  if (unreadable) notes.push(POLICY_UNREADABLE_NOTICE);
  if (!enforcing) {
    notes.push(
      "Monitor mode: the local policy still blocks; intent drift, org policy blocks and holds, and backend outages are allowed, not blocked"
    );
  }
  if (config.keepsBlock) {
    notes.push("This machine was last signed in to a workspace in Block, so ArmorCodex keeps blocking. Sign in again, or set ARMORCODEX_MODE=monitor");
  }
  if (modeUnconfirmed) {
    notes.push("ArmorIQ has not confirmed this workspace's mode, so ArmorCodex enforces the policy until it answers");
  }
  if (posture === "unreachable" && enforcing) {
    notes.push("The ArmorIQ backend is not answering: Bash, apply_patch and MCP calls are blocked once the cached org policy is over a minute old");
  }
  if (config.keyRejected || posture === KEY_REJECTED) {
    notes.push(keyRejectedNote(config.backendEndpoint));
  } else if (!config.apiKey) {
    notes.push(`Not signed in to ArmorIQ: ${LOCAL_ONLY_SCOPE}`);
  } else if (config.policyV2Enabled === false) {
    notes.push("Org policies are off (ARMORCODEX_POLICY_V2=false): only the local policy and intent plan apply");
  }
  return notes.length ? `${head}. ${notes.join(". ")}.` : head;
}

export async function handleSessionStart(input, config, updateOptions = {}) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!sessionId) return null;

  const runtimeState = await loadRuntimeState(config.runtimeFile);
  upsertSession(runtimeState, sessionId, {
    startedAt: nowEpochSeconds(),
    discoveredTools: []
  });
  await saveRuntimeState(config.runtimeFile, runtimeState);
  const oldPlan = oldServerPlanFile(config, sessionId);
  if (oldPlan) await unlink(oldPlan).catch(() => {});

  debugLog(config, `session started: ${sessionId}, mode=${config.mode}`);

  await refreshOrgMode(config);
  if (config.apiKey && orgMonitorFor(config)) {
    await autoUpdate(config, updateOptions);
    return null;
  }
  if (config.orgMonitor) config = leaveOrgMonitor(config);

  // The update notice is for the person, not the model: handed to the model it
  // reads as an instruction to run the install command mid-session.
  const update = await autoUpdate(config, updateOptions);
  const { unreadable } = config.policyFile ? await loadPolicyState(config.policyFile) : {};
  const posture = postureOf(config)?.kind ?? null;
  const modeUnconfirmed =
    Boolean(config.apiKey) && posture !== KEY_REJECTED && !orgModeForced() && !orgModeKnown(config);
  const banner = sessionBanner(config, { unreadable, posture, modeUnconfirmed });
  return withSystemMessage(
    addPromptContext(banner, "SessionStart"),
    [unreadable && POLICY_UNREADABLE_NOTICE, update.notice].filter(Boolean).join("\n") || undefined
  );
}

// ---------------------------------------------------------------------------
// UserPromptSubmit
// ---------------------------------------------------------------------------

export async function handleUserPromptSubmit(input, config) {
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!prompt || !sessionId) {
    return null;
  }

  if (isStatusCommand(prompt)) {
    const keeper = getSession(await loadRuntimeState(config.runtimeFile), sessionId)?.keeper;
    return blockPrompt(formatArmorStatus(config, { queuedRows: queuedAuditRows(config), intentToken: keeperProblem(keeper) }));
  }

  if (isArmorPolicyCommand(prompt)) {
    const allowed = isPolicyUpdateAllowed(config, input);
    if (!allowed.allowed) {
      return blockPrompt(allowed.reason || "ArmorCodex policy update denied");
    }
    const actor = actorCandidates(input)[0] || "unknown";
    const response = await handleArmorPolicyCommand(prompt, config, actor);
    if (response !== null) {
      return blockPrompt(response);
    }
  }

  // --- Natural-language `Policy ...` commands (immediate; back-compat) ---
  if (policyCommandLooksLikePrompt(prompt)) {
    const allowed = isPolicyUpdateAllowed(config, input);
    if (!allowed.allowed) {
      return blockPrompt(allowed.reason || "ArmorCodex policy update denied");
    }
    const policyState = await loadPolicyState(config.policyFile);
    const command = parsePolicyTextCommand(prompt, policyState);
    const actor = actorCandidates(input)[0] || "unknown";
    const result = await applyPolicyCommand({
      policyFilePath: config.policyFile,
      state: policyState,
      command,
      actor
    });
    return blockPrompt(result.message);
  }

  // --- Store prompt in session ---
  const runtimeState = await loadRuntimeState(config.runtimeFile);
  upsertSession(runtimeState, sessionId, {
    turn: (getSession(runtimeState, sessionId)?.turn ?? 0) + 1,
    lastPrompt: prompt,
    lastPromptAt: nowEpochSeconds()
  });
  await saveRuntimeState(config.runtimeFile, runtimeState);

  // --- Inject directive: tell Codex to register its intent plan ---
  // Codex will call the `register_intent_plan` MCP tool as its first action.
  const parts = [];
  if (config.planningEnabled) {
    parts.push(
      "ArmorCodex active. Before using any tool, call `register_intent_plan` once, " +
        `with every tool call you expect to make as a step. ${PLAN_RULES}`
    );
  }
  if (config.contextHintsEnabled && config.policyUpdateEnabled) {
    parts.push(buildPolicyContextHints());
  }
  if (parts.length > 0) {
    return addPromptContext(parts.join("\n\n"));
  }
  return null;
}

// ---------------------------------------------------------------------------
// PreToolUse
// ---------------------------------------------------------------------------

export async function handlePreToolUse(input, config) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
  const toolInput = ruleInput(input.tool_input);
  if (!toolName) {
    // Missing tool_name on a PreToolUse event means the payload shape is
    // unexpected. Fail-closed in enforce mode instead of silently allowing.
    return denyOrAllow(input, config, "ArmorCodex: missing tool_name on PreToolUse");
  }

  // --- Whitelist: ArmorCodex's own MCP tools must never be blocked,
  //     otherwise the agent can't register a plan or read/update policy.
  //     Match the exact MCP prefix from .mcp.json (armorcodex-policy),
  //     not any suffix — an evil server called evil__policy_update would
  //     previously have been whitelisted. ---
  const norm = normalizeToolName(toolName);
  const armorTools = ["register_intent_plan", "policy_read", "policy_update", "policy_command"];
  // Codex MCP namespace is `mcp__<server>__` and the underlying MCP server name
  // can carry hyphens (`armorcodex-policy`) or be sanitized to underscores
  // (`armorcodex_policy`). Codex's TUI display also surfaces `<server>.<tool>`
  // in user-facing strings. Match all reasonable forms — but only accept names
  // anchored to our own server identifier so this can't whitelist a malicious
  // MCP server that happens to expose a same-named tool.
  const ARMOR_SERVER_RE = /(mcp__armorcodex[-_]policy__|armorcodex[-_]policy[._])/;
  if (
    armorTools.some(
      (t) =>
        norm === t ||
        (norm.endsWith(t) && ARMOR_SERVER_RE.test(norm))
    )
  ) {
    await savePolicyRecord(config, input.tool_use_id, { source: "builtin" });
    return null;
  }

  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : null;
  const protectedWrite = commandTooLongReason(toolName, input.tool_input) || protectedWriteReason(norm, input.tool_input, cwd, config);
  if (protectedWrite) return blockAndAudit(input, config, protectedWrite);

  const gate = await postureGate(input, config, toolName);
  if (gate.deny) return gate.deny;
  config = gate.config;

  // --- Whitelist: Codex introspection / coordination tools that have
  //     no side effects on user files or systems. Blocking these makes the
  //     agent fight itself (e.g. ToolSearch is needed to fetch deferred MCP
  //     tool schemas before they can be called). ---
  const safeInternalTools = new Set([
    "toolsearch",
    "todowrite",
    "listmcpresourcestool",
    "readmcpresourcetool",
    "read",
    "grep",
    "glob",
    "websearch",
    "webfetch"
  ]);
  if (safeInternalTools.has(norm)) {
    await savePolicyRecord(config, input.tool_use_id, { source: "builtin" });
    return null;
  }

  if (!config.apiKey && !shouldDeny(config)) {
    // An error further down lets the call run in this mode, and the local rules must still block.
    const { policyState, decision } = await decidePolicy(input, config, toolName, toolInput);
    if (decision.verdict === "block") {
      return denyAndAudit(input, config, policyState.unreadable ? POLICY_UNREADABLE_NOTICE : decision.reason || "ArmorCodex policy denied");
    }
  }

  let runtimeState = await loadRuntimeState(config.runtimeFile);
  const droppedPlan = await dropOldPlan(config, sessionId, getSession(runtimeState, sessionId));
  if (droppedPlan) runtimeState = await loadRuntimeState(config.runtimeFile);

  // --- Policy: org v2 bundle and local armor.policy.v1, strictest wins ---
  const { policyState, decision } = await decidePolicy(input, config, toolName, toolInput);
  if (!gate.blocked) {
    const late = await postureGate(input, config, toolName);
    if (late.deny) return late.deny;
    config = late.config;
  }
  if (decision.code && shouldDeny(config)) return denyAndAudit(input, config, decision.reason, decision.code);
  let policyRecord = decision.record;
  await savePolicyRecord(config, input.tool_use_id, policyRecord);

  const mcpServer = config.mcpDenyByDefault ? unapprovedMcpServer(toolName, input.tool_input, policyState.policy.rules) : "";
  if (mcpServer) {
    const deny = await denyOrAllow(
      input,
      config,
      mcpServer === "*"
        ? "ArmorCodex: listing MCP resources across every server is blocked while unapproved MCP servers are gated. Name an approved server."
        : `ArmorCodex: MCP server "${mcpServer}" is not approved. The user can approve it by typing \`armor mcp approve ${mcpServer}\`, then \`armor yes\``
    );
    if (deny) return deny;
  }

  if (decision.verdict === "block") {
    if (decision.record.source !== "v2") {
      const reason = policyState.unreadable ? POLICY_UNREADABLE_NOTICE : decision.reason;
      return denyAndAudit(input, config, reason || "ArmorCodex policy denied");
    }
    const reason = decision.code ? decision.reason : v2BlockReason(toolName, decision);
    if (shouldDeny(config) || decision.localBlocks) return denyAndAudit(input, config, reason, decision.code ?? reason);
    process.stderr.write(`[armorcodex] monitor mode: ${reason}; allowing it\n`);
    policyRecord = await recordUnenforced(input, config, policyRecord, "block", reason);
  }
  // --- Intent token verification ---
  // Reuse the runtimeState loaded above instead of re-reading from disk.
  const session = getSession(runtimeState, sessionId) || {};
  const keeperBlock = toolCapability(toolName) === "read" ? null : keeperBlockReason(session.keeper, toolName);
  if (keeperBlock && shouldDeny(config)) return denyAndAudit(input, config, keeperBlock);
  if (keeperBlock) process.stderr.write(`[armorcodex] monitor mode: ${keeperBlock}; allowing it\n`);

  if (decision.verdict === "hold" && config.orgMonitor) {
    const notice = await monitorInstead(input, config, "hold", v2BlockReason(toolName, decision, "holds"));
    if (notice) return notice;
  } else if (decision.verdict === "hold") {
    if (!shouldDeny(config)) {
      const reason = v2BlockReason(toolName, decision, "holds");
      process.stderr.write(`[armorcodex] monitor mode: ${reason}; allowing it\n`);
      policyRecord = await recordUnenforced(input, config, policyRecord, "hold", reason);
    } else {
      const denied = await askArmorIQ(config, input, decision);
      if (denied) return denied;
    }
  } else if (decision.unlisted && shouldDeny(config) && !config.orgMonitor) {
    const denied = await askArmorIQ(config, input, decision, { unlisted: true });
    if (denied) return denied;
  }

  const planCheckDeny = await enforcePlanCheck(input, config, session.planCheck, policyRecord);
  if (planCheckDeny) return planCheckDeny;
  const unplanned = planProblem(config, sessionId, session, toolName, droppedPlan);
  if (unplanned) {
    const deny = await denyUnplanned(input, config, unplanned);
    if (deny) return deny;
  }

  // --- Record tool for discovery ---
  upsertDiscoveredTool(runtimeState, toolName);
  await saveRuntimeState(config.runtimeFile, runtimeState);
  await recordToolStart(config, input.tool_use_id);
  return null;
}

async function askArmorIQ(config, input, decision, options) {
  const held = await resolveHold(config, input, decision, options);
  if (held.delegationId) {
    await savePolicyRecord(config, input.tool_use_id, { ...decision.record, delegation_id: held.delegationId });
  }
  if (held.action === "allow") return null;
  return denyAndAudit(input, config, held.reason, held.reason, held.action === "hold" ? "held" : "blocked");
}

// ---------------------------------------------------------------------------
// PermissionRequest
// ---------------------------------------------------------------------------

export async function handlePermissionRequest(input, config) {
  const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
  const toolInput = ruleInput(input.tool_input);
  if (!toolName || config.orgMonitor) {
    return null;
  }
  const tooLong = commandTooLongReason(toolName, input.tool_input);
  if (tooLong) return denyPermissionRequest(tooLong);

  const { decision } = await decidePolicy(input, config, toolName, toolInput, { logShadows: false });
  if (decision.verdict === "hold") {
    if (await approvedHold(config, input)) {
      return withSystemMessage({}, `ArmorIQ: a workspace member approved this ${toolName} call.`);
    }
  }
  const localBlock = decision.verdict === "block" && (decision.record.source !== "v2" || decision.localBlocks);
  if (localBlock || (decision.verdict !== "allow" && shouldDeny(config))) {
    const reason =
      decision.record.source === "v2"
        ? v2BlockReason(toolName, decision)
        : decision.reason || "ArmorCodex policy denied approval request";
    await auditToolCall(input, config, { status: "blocked", output: null, error_message: reason }, null, undefined, decision.record);
    return denyPermissionRequest(reason);
  }

  return null;
}

// ---------------------------------------------------------------------------
// PostToolUse — audit logging
// ---------------------------------------------------------------------------

function auditLink(config, sessionId, intentTokenRaw) {
  let planId;
  try {
    planId = JSON.parse(intentTokenRaw).planId;
  } catch {
    planId = undefined;
  }
  return {
    plan_id: planId,
    session_id: sessionId,
    user_id: config.userId,
    agent_id: config.agentId,
    client_id: config.mcpName || config.llmId
  };
}

const toolStartPath = (config, toolUseId) =>
  typeof toolUseId === "string" && /^[A-Za-z0-9_-]+$/.test(toolUseId)
    ? path.join(config.dataDir, "tool-starts", toolUseId)
    : null;

async function recordToolStart(config, toolUseId) {
  const startPath = toolStartPath(config, toolUseId);
  if (startPath && config.auditEnabled && config.apiKey) {
    await writePrivateFile(startPath, String(Date.now())).catch(() => {});
  }
}

async function takeToolDuration(config, toolUseId) {
  const startPath = toolStartPath(config, toolUseId);
  if (!startPath) return undefined;
  const started = Number(await readFile(startPath, "utf8").catch(() => ""));
  await unlink(startPath).catch(() => {});
  return started > 0 ? Date.now() - started : undefined;
}

// `armoriq_plan` and `armoriq_policy` are ArmorCodex's; a call's own argument with such a name is kept as "arg:<name>".
const withOwnNames = (inputs) =>
  Object.fromEntries(
    Object.entries(inputs).map(([name, value]) => [/^(arg:)*armoriq_(plan|policy)$/.test(name) ? `arg:${name}` : name, value])
  );

async function buildAuditRow(input, config, outcome, unknownStep, hold, record) {
  const toolName = input.tool_name;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  const session = getSession(await loadRuntimeState(config.runtimeFile), sessionId) || {};
  const inputs = sanitizeParams(input.tool_input, config.sanitize);
  const planned = plannedCall(input, config, session);
  const wouldBe = await takeWouldBe(config, input);
  return fitAuditRow({
    ...auditLink(config, sessionId, session.intentTokenRaw || ""),
    step_index: planned?.step ?? unknownStep,
    action: toolName,
    tool: toolName,
    capability: toolCapability(toolName),
    input: {
      ...withPolicyRecord(
        withOwnNames(redactSecrets(inputs)),
        record ?? (await takePolicyRecord(config, input.tool_use_id)),
        hold,
        config.localOverrides
      ),
      ...(planned?.argument !== undefined && {
        armoriq_plan: { reason: planned.reason, step: planned.step, argument: planned.argument.slice(0, 128) }
      })
    },
    executed_at: new Date().toISOString(),
    duration_ms: await takeToolDuration(config, input.tool_use_id),
    ...outcome,
    ...(wouldBe && {
      would_be: wouldBe.action,
      would_be_code: wouldBe.code ?? null,
      would_be_reason: redactSecrets(String(wouldBe.reason ?? "")).slice(0, 1000)
    })
  });
}

async function auditToolCall(input, config, outcome, unknownStep = 0, hold = undefined, record = undefined) {
  if (!config.auditEnabled || !config.apiKey || typeof input.tool_name !== "string" || !input.tool_name) return;
  try {
    appendAudit(config, await buildAuditRow(input, config, outcome, unknownStep, hold, record));
  } catch (error) {
    if (edgeErrorReported(error)) return;
    process.stderr.write(`[armorcodex] audit row rejected: ${error instanceof Error ? error.message : error}\n`);
  }
}

export async function handlePostToolUse(input, config) {
  const hold = await settleHold(config, input);
  await auditToolCall(
    input,
    config,
    { status: "success", output: redactSecrets(sanitizeParams(input.tool_response, config.sanitize)) },
    0,
    hold
  );
  return null;
}

// ---------------------------------------------------------------------------
// PostToolUseFailure — audit logging for failed tool calls
// ---------------------------------------------------------------------------

export async function handlePostToolUseFailure(input, config) {
  const hold = await settleHold(config, input);
  await auditToolCall(
    input,
    config,
    {
      status: "failed",
      output: null,
      error_message: typeof input.error === "string" ? redactSecrets(input.error) : "Unknown error"
    },
    0,
    hold
  );
  return null;
}

// ---------------------------------------------------------------------------
// Stop — end of turn
// ---------------------------------------------------------------------------

export async function handleStop(input, config) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!sessionId) return null;

  const runtimeState = await loadRuntimeState(config.runtimeFile);
  const session = getSession(runtimeState, sessionId);
  if (!session) return null;

  // Check if token expired mid-turn
  if (Number.isFinite(session.expiresAt) && nowEpochSeconds() > session.expiresAt) {
    debugLog(config, "intent token expired during turn");
  }

  upsertSession(runtimeState, sessionId, { lastStopAt: nowEpochSeconds() });
  await saveRuntimeState(config.runtimeFile, runtimeState);
  return null;
}

// ---------------------------------------------------------------------------
// SessionEnd — cleanup
// ---------------------------------------------------------------------------

export async function handleSessionEnd(input, config) {
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (!sessionId) return null;
  await dropWouldBe(config, sessionId).catch(() => {});

  const runtimeState = await loadRuntimeState(config.runtimeFile);
  const keeper = runtimeState.sessions[sessionId]?.keeper;
  if (Number(keeper?.state?.token?.expiresAt) > nowEpochSeconds()) {
    await queueRevoke(config, keeper.state.token, "armorcodex:session-ended", keeper.login);
  }
  endSession(runtimeState, sessionId);
  await saveRuntimeState(config.runtimeFile, runtimeState);

  debugLog(config, `session ended: ${sessionId}`);
  return null;
}
