import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { loginTagOf, requestRoute } from "./edge.mjs";
import { writePrivateFile } from "./fs-store.mjs";

const ORG_MODES = new Set(["shadow", "enforce"]);

const modeFile = (dataDir) => path.join(dataDir, "org-mode.json");

const UNKNOWN = { mode: null, notices: false };

function cachedOrg(config) {
  const tag = loginTagOf(config);
  if (!tag) return UNKNOWN;
  try {
    const { mode, notices, login } = JSON.parse(readFileSync(modeFile(config.dataDir), "utf8"));
    if (login !== undefined && login !== tag) return UNKNOWN;
    return { mode: ORG_MODES.has(mode) ? mode : null, notices: notices === true, confirmed: login === tag };
  } catch {
    return UNKNOWN;
  }
}

/** The last workspace mode saved here was Block, or can no longer be read. Any login counts. */
export function lastModeWasBlock(dataDir) {
  try {
    return JSON.parse(readFileSync(modeFile(dataDir), "utf8")).mode !== "shadow";
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

export const orgModeForced = (env = process.env) => env.ARMORIQ_ORG_MODE?.trim() === "enforce";

export const orgModeKnown = (config) => {
  const { mode, confirmed } = cachedOrg(config);
  return mode !== null && confirmed;
};

export function orgMonitorFor(config, env = process.env) {
  if (orgModeForced(env)) return false;
  return cachedOrg(config).mode === "shadow";
}

export const orgMonitorNoticesFor = (config, env = process.env) =>
  orgMonitorFor(config, env) && cachedOrg(config).notices;

const LOGGED_ONLY = "rules are logged, not enforced";

export function workspaceModeLabel(config, env = process.env) {
  if (config.orgMonitor) return `${config.orgMonitorNotices ? "Show in chat" : "Quiet"} (${LOGGED_ONLY})`;
  if (orgModeForced(env)) return "Block (ARMORIQ_ORG_MODE=enforce on this machine)";
  return orgModeKnown(config) ? "Block" : "Block (ArmorIQ has not confirmed this workspace's mode yet)";
}

const modeNotRead = (why) => process.stderr.write(`[armorcodex] workspace mode not read: ${why}\n`);

export async function refreshOrgMode(config) {
  if (!config.apiKey) return;
  const res = await requestRoute(config, "profilesActive", "hook", { inProcessHook: true });
  if (!res.ok) {
    if (res.reason && !res.reported) modeNotRead(res.reason);
    return;
  }
  const mode = res.data?.enforcementMode;
  if (!ORG_MODES.has(mode)) return;
  const saved = { mode, notices: res.data.monitorNotices === true, login: loginTagOf(config), at: new Date().toISOString() };
  await writePrivateFile(modeFile(config.dataDir), JSON.stringify(saved)).catch((error) => modeNotRead(error?.message ?? error));
}

export const leaveOrgMonitor = (config) => ({
  ...config,
  orgMonitor: false,
  orgMonitorNotices: false,
  ...config.beforeOrgMonitor
});

const sessionWouldBeDir = (config, sessionId) =>
  path.join(config.dataDir, "would-be", createHash("sha256").update(String(sessionId ?? "")).digest("hex").slice(0, 32));

const wouldBePath = (config, { session_id: sessionId, tool_use_id: toolUseId }) =>
  typeof toolUseId === "string" && /^[A-Za-z0-9_-]+$/.test(toolUseId)
    ? path.join(sessionWouldBeDir(config, sessionId), toolUseId)
    : null;

const lostVerdict = (why) => process.stderr.write(`[armorcodex] would-be verdict not recorded: ${why}\n`);

export async function rememberWouldBe(config, input, verdict) {
  if (!config.apiKey) return;
  const file = wouldBePath(config, input);
  if (!file) return lostVerdict("no tool_use_id");
  await writePrivateFile(file, JSON.stringify(verdict)).catch((error) =>
    lostVerdict(error instanceof Error ? error.message : String(error))
  );
}

export async function dropWouldBe(config, sessionId) {
  await rm(sessionWouldBeDir(config, sessionId), { recursive: true, force: true });
}

export async function takeWouldBe(config, input) {
  const file = wouldBePath(config, input);
  if (!file) return null;
  const text = await readFile(file, "utf8").catch(() => "");
  await unlink(file).catch(() => {});
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const MONITOR_NOTE = { block: "ArmorIQ would block this call in Enforce", hold: "ArmorIQ would ask for approval here in Enforce" };

export function monitorNote(action, reason) {
  const why = String(reason ?? "").split("\n")[0].slice(0, 200);
  return `${MONITOR_NOTE[action]}${why ? ` (${why})` : ""}. Monitor let it run.`;
}
