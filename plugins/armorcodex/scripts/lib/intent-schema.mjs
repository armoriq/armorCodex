import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { callPair, isPlainObject, normalizeToolName, redactSecrets } from "./common.mjs";
import { plugin } from "./edge.mjs";

const PLAN_STEP_TARGET = z.object({
  action: z.string().trim().min(1).describe("Tool name: Bash, apply_patch, or an MCP tool's full name (mcp__server__tool)"),
  description: z.string().optional().describe("Why this step is needed"),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Every argument the call will pass, by name: its exact value, {"free": null} or {"deferred": "step 1"}. {} only for a tool that takes none'
    )
});

export const PLAN_STEP_SCHEMA = z.preprocess(
  (step) => (isPlainObject(step) && step.action == null ? { ...step, action: step.tool } : step),
  PLAN_STEP_TARGET
);

export const INTENT_PLAN_ZOD = z.object({
  goal: z.string().trim().min(1).describe("One-line summary of what the plan accomplishes"),
  steps: z
    .array(PLAN_STEP_SCHEMA)
    .min(1)
    .max(200)
    .describe("Ordered list of tool calls the agent intends to make")
});

const NEEDS_ARGUMENTS = new Set([
  "bash",
  "apply_patch",
  "read",
  "write",
  "edit",
  "multiedit",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "web_search",
  "view_image",
  "list_dir",
  "spawn_agent",
  "agent",
  "skill"
]);

const isDeferred = (value) => isPlainObject(value) && "deferred" in value && Object.keys(value).length === 1;

// The plan is signed and sent, so a value that holds a secret is left open. A file path has to stay exact.
function withoutSecrets(stated) {
  const clean = redactSecrets(stated);
  const kept = ([name, value]) =>
    isDeferred(value) || plugin().FILE_PATH_ARGUMENTS.has(name) || isDeepStrictEqual(clean[name], value);
  return Object.fromEntries(Object.entries(stated).map((entry) => (kept(entry) ? entry : [entry[0], { free: null }])));
}

function statedArguments(action, stated) {
  if (!stated) return stated;
  const tool = normalizeToolName(action);
  if (NEEDS_ARGUMENTS.has(tool) && !Object.keys(stated).length) return undefined;
  // Codex adds `description` to a shell call's PermissionRequest.
  return withoutSecrets(tool === "bash" ? { description: { free: null }, ...stated } : stated);
}

export function planFromRegistration({ goal, steps }, mcpName) {
  return plugin().planFromStated(
    goal,
    steps.map(({ action, arguments: stated }) => ({
      ...callPair(action, mcpName),
      arguments: statedArguments(action, stated)
    }))
  );
}
