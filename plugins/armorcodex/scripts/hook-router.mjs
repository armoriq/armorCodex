import { emitJson } from "./lib/hook-stdout.mjs";
import { KEY_REJECTED, localOnly, postureOf } from "./lib/backend-posture.mjs";
import { loadConfig } from "./lib/config.mjs";
import { recheckRejectedKey } from "./lib/v2-decision.mjs";
import { denyPermissionRequest, denyPreTool } from "./lib/hook-output.mjs";
import {
  handlePermissionRequest,
  handlePreToolUse,
  handlePostToolUse,
  handlePostToolUseFailure,
  handleSessionEnd,
  handleSessionStart,
  handleStop,
  handleUserPromptSubmit
} from "./lib/engine.mjs";
import { ensurePrivateDir } from "./lib/fs-store.mjs";
import { observeHook } from "./lib/observability.mjs";
import { orgModeForced, orgModeKnown, refreshOrgMode } from "./lib/org-mode.mjs";
import { withReach } from "./lib/reach.mjs";
import { launchLiveUsage, trackUsageSession } from "./lib/usage-sync-launch.mjs";

let currentEvent = "";
const MODE_EVENTS = new Set(["UserPromptSubmit", "PreToolUse", "PermissionRequest"]);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function debugLog(config, message) {
  if (!config.debug) {
    return;
  }
  process.stderr.write(`[armorcodex] ${message}\n`);
}

async function main() {
  let config = loadConfig();
  await ensurePrivateDir(config.dataDir);
  const rawInput = await readStdin();
  if (!rawInput.trim()) {
    return;
  }
  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    // Fail closed: in enforce mode a malformed PreToolUse payload is denied, not silently allowed.
    if (config.mode === "enforce" && !config.orgMonitor) {
      emitJson(denyPreTool("ArmorCodex hook payload invalid JSON"));
    }
    return;
  }
  const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "";
  currentEvent = event;
  debugLog(config, `hook=${event}`);
  if (event === "PreToolUse") await recheckRejectedKey(config);
  const posture = postureOf(config)?.kind;
  if (posture === KEY_REJECTED) config = localOnly(config);
  if (MODE_EVENTS.has(event) && config.apiKey && posture !== "unreachable" && !orgModeForced() && !orgModeKnown(config.dataDir)) {
    await refreshOrgMode(config);
    config = loadConfig();
  }
  await trackUsageSession(event, input, config);

  let output;

  switch (event) {
    case "SessionStart":
      output = await handleSessionStart(input, config);
      break;
    case "UserPromptSubmit":
      output = await handleUserPromptSubmit(input, config);
      break;
    case "PreToolUse":
      output = await handlePreToolUse(input, config);
      break;
    case "PermissionRequest":
      output = await handlePermissionRequest(input, config);
      break;
    case "PostToolUse":
      output = await handlePostToolUse(input, config);
      break;
    case "PostToolUseFailure":
      output = await handlePostToolUseFailure(input, config);
      break;
    case "Stop":
      output = await handleStop(input, config);
      break;
    case "SessionEnd":
      output = await handleSessionEnd(input, config);
      break;
    default:
      debugLog(config, `unhandled hook event: ${event}`);
      return;
  }

  output = withReach(event, input, config, output);
  if (output) {
    emitJson(output);
  }
  if (event === "Stop") launchLiveUsage(config, input);

  await observeHook(event, input, output, config);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  let mode = "enforce";
  let debug = false;
  try {
    const config = loadConfig();
    mode = config.orgMonitor ? "monitor" : config.mode;
    debug = config.debug;
  } catch {
    // loadConfig itself threw (e.g. malformed credentials file). Stay
    // fail-closed: default to enforce rather than a silent allow.
  }
  if (debug) {
    process.stderr.write(`[armorcodex] error=${message}\n`);
  }
  if (mode === "enforce") {
    if (currentEvent === "PermissionRequest") {
      emitJson(denyPermissionRequest(`ArmorCodex internal error: ${message}`));
    } else {
      emitJson(denyPreTool(`ArmorCodex internal error: ${message}`));
    }
  }
});
