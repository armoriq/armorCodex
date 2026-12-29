import { statSync, utimesSync } from "node:fs";
import path from "node:path";
import { normalizeToolName } from "./common.mjs";
import { edgeFor, keyRejectedError, plugin } from "./edge.mjs";
import { loginCommand } from "./reach.mjs";
import { leaveOrgMonitor } from "./org-mode.mjs";

export const BACKEND_UNREACHABLE = "backend_unreachable";
export const KEY_REJECTED = "key_rejected";
const STATUS_COMMAND = "/armor status";
export const COVERAGE_LINE =
  "Codex hooks only Bash, apply_patch and MCP calls, so ArmorCodex sees no read calls.";

const CAPABILITY_TOOLS = {
  read: ["read", "glob", "grep", "ls", "notebookread"],
  write: ["write", "edit", "multiedit", "notebookedit", "apply_patch"],
  shell: ["bash"],
  web: ["webfetch", "websearch"]
};

export function toolCapability(toolName) {
  if (typeof toolName !== "string") return "other";
  if (/^mcp__/i.test(toolName.trim())) return "mcp";
  const norm = normalizeToolName(toolName);
  for (const [capability, tools] of Object.entries(CAPABILITY_TOOLS)) {
    if (tools.includes(norm)) return capability;
  }
  return "other";
}

function loginTagOf(config) {
  if (!config.apiKey || !config.backendEndpoint) return null;
  try {
    const edge = edgeFor(config, { inProcessHook: true });
    return edge.kind === "ready" ? edge.loginTag : null;
  } catch {
    return null;
  }
}

export function postureOf(config) {
  const tag = loginTagOf(config);
  return tag ? plugin().readPosture(config.dataDir, tag) : null;
}

const postureFile = (config, tag) => path.join(config.dataDir, "posture", `${tag}.json`);

function recordedAt(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function postureRecordedAt(config) {
  const tag = loginTagOf(config);
  return tag ? recordedAt(postureFile(config, tag)) : null;
}

export function noteOutcome(config, outcome, startedAt = Date.now()) {
  const tag = loginTagOf(config);
  if (!tag) return;
  const file = postureFile(config, tag);
  try {
    const before = recordedAt(file);
    if (before !== null && before > startedAt && before <= Date.now()) return;
    const status = outcome?.status ?? outcome?.response?.status;
    plugin().notePosture(config.dataDir, tag, status === 401 ? keyRejectedError() : outcome);
    if (recordedAt(file) !== before) utimesSync(file, startedAt / 1000, startedAt / 1000);
  } catch (error) {
    process.stderr.write(`[armorcodex] backend posture not saved: ${error?.message ?? error}\n`);
  }
}

export function localOnly(config) {
  // Signed out means no workspace, so the workspace Monitor cannot turn off the local policy.
  return {
    ...leaveOrgMonitor(config),
    apiKey: "",
    keyRejected: true,
    auditEnabled: false,
    observabilityEnabled: false,
    usageSyncEnabled: false
  };
}

export function unreachableReason(toolName) {
  return (
    `ArmorCodex blocked ${toolName} (${BACKEND_UNREACHABLE}): the ArmorIQ backend did not answer and no recent org policy is cached, ` +
    `so it is blocked until ArmorIQ answers; it is rechecked every 30 seconds. Run ${STATUS_COMMAND} for details.`
  );
}

function signInHint(backendEndpoint) {
  try {
    return `sign in again with \`${loginCommand(backendEndpoint)}\``;
  } catch {
    return "sign in to ArmorIQ again";
  }
}

export const keyRejectedNote = (backendEndpoint) =>
  `ArmorIQ rejected the stored key: Bash, apply_patch and MCP calls are blocked until you ${signInHint(backendEndpoint)}`;

export const keyRejectedReason = (toolName, backendEndpoint) =>
  `ArmorCodex blocked ${toolName} (${KEY_REJECTED}): ArmorIQ rejected the stored key, so the workspace policy cannot be checked. To run it, ${signInHint(backendEndpoint)}.`;

export function isStatusCommand(prompt) {
  return typeof prompt === "string" && /^\s*\/?armor(?:codex:armor)?\s+status\s*$/i.test(prompt);
}

const BLOCKED = "Bash, apply_patch and MCP calls are blocked";

export function postureBlock(config, toolName) {
  if (toolCapability(toolName) === "read") return null;
  const posture = config.keyRejected ? { kind: KEY_REJECTED } : postureOf(config);
  if (posture?.kind === KEY_REJECTED) {
    return { code: KEY_REJECTED, reason: keyRejectedReason(toolName, config.backendEndpoint) };
  }
  if (posture?.kind === "outdated") {
    return {
      code: "client_outdated",
      reason: `ArmorCodex blocked ${toolName} (client_outdated): this ArmorCodex is too old for ArmorIQ, so ${BLOCKED} until you update it.${posture.update ? ` ${posture.update}` : ""}`
    };
  }
  if (posture?.kind === "misconfigured") {
    return { code: "misconfigured", reason: `ArmorCodex blocked ${toolName} (misconfigured): ${posture.message}` };
  }
  return null;
}

const POSTURE_LINES = {
  ok: () => "no failed call recorded",
  unreachable: (p) =>
    `unreachable (${BACKEND_UNREACHABLE}) since ${new Date(p.since).toISOString()}: ${BLOCKED} once the cached org policy is over a minute old`,
  key_rejected: () => `rejected the stored key (401): ${BLOCKED} until you sign in again`,
  outdated: (p) => `this ArmorCodex is too old for ArmorIQ: ${BLOCKED} until you update it${p.update ? ` (${p.update})` : ""}`,
  misconfigured: (p) => `misconfigured (${p.message}): ${BLOCKED}`
};

export function formatArmorStatus(config, { queuedRows, intentToken }) {
  const lines = ["ArmorCodex status"];
  if (!config.apiKey) {
    lines.push(`  Signed in: no (local only mode, ${config.backendEndpoint})`);
  } else {
    lines.push(`  Signed in: yes (${config.backendEndpoint})`);
    const posture = postureOf(config) ?? { kind: "ok" };
    lines.push(`  Backend: ${POSTURE_LINES[posture.kind]?.(posture) ?? posture.kind} (from the last ArmorIQ call)`);
  }
  if (intentToken) lines.push(`  Intent token: ${intentToken}`);
  lines.push(`  Audit rows waiting to upload: ${queuedRows}`);
  lines.push(`  Coverage: ${COVERAGE_LINE}`);
  return lines.join("\n");
}
