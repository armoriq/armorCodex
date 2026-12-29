const PLAN_VERSION = "2";

export const PLAN_EXAMPLE = JSON.stringify({
  goal: "Fix the failing test and report it",
  steps: [
    { action: "Bash", arguments: { command: "npm test" } },
    { action: "apply_patch", arguments: { command: { free: null } } },
    { action: "mcp__github__add_comment", arguments: { issue: 12, body: { deferred: "step 1" } } }
  ]
});

export const PLAN_RULES =
  "Each step is one tool call: `action` is the tool's name and `arguments` names every argument the call will pass. " +
  'Give an argument its exact value, {"free": null} for text you will write when you make the call, or ' +
  '{"deferred": "step 1"} for a value an earlier step returns. A file path is always its exact value. ' +
  "Use {} only for a tool that takes no arguments. " +
  "A shell command is `Bash` (not `exec_command`) and a file edit is `apply_patch`. Each takes one argument, `command`: " +
  "the whole command line, or the patch text, as one string. Leave out `workdir` and the other shell options, " +
  "which Codex does not send to ArmorCodex. For an MCP tool use its full name, such as `mcp__github__add_comment`. " +
  `Example: ${PLAN_EXAMPLE}`;

export const PLAN_REQUEST =
  "Call register_intent_plan with a plan of the whole task that names every argument of each step, then retry the tool. " +
  `Format: ${PLAN_EXAMPLE}`;

export const currentPlan = (session) => (session?.plan?.version === PLAN_VERSION ? session.plan : null);

export const holdsOldPlan = (session) =>
  [session?.plan, session?.keeper?.state?.plan].some((plan) => plan && plan.version !== PLAN_VERSION);

export const planHasTool = (plan, { mcp, tool }) => plan.steps.some((step) => step.mcp === mcp && step.tool === tool);
