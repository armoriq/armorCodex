import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadSettings, withLogin } from "./lib/config.mjs";
import { ensurePrivateDir } from "./lib/fs-store.mjs";
import { PLAN_EXAMPLE, PLAN_RULES } from "./lib/intent.mjs";
import { INTENT_PLAN_ZOD, PLAN_STEP_SCHEMA, planFromRegistration } from "./lib/intent-schema.mjs";
import {
  applyPolicyCommand,
  loadPolicyState,
  mergeRules,
  normalizeRule,
  parsePolicyTextCommand
} from "./lib/policy.mjs";
import { handleArmorPolicyCommand, stageAndFormat } from "./lib/armor-policy-commands.mjs";
import { adoptLegacyAudit, auditDrainer, auditQueueFor, noteAuditOutcome } from "./lib/audit-drain.mjs";
import { revalidateBundle } from "./lib/v2-decision.mjs";
import { edgeErrorReported } from "./lib/edge.mjs";
import { KEY_REJECTED, noteOutcome, postureOf } from "./lib/backend-posture.mjs";
import { PENDING_DEADLINE_MS, keepSessions, keeperLogin, recordPlan } from "./lib/session-store.mjs";

const MATCHER_OPERATORS = z
  .object({
    $equals: z.string().optional(),
    $contains: z.string().optional(),
    $startsWith: z.string().optional(),
    $endsWith: z.string().optional(),
    $matches: z.string().optional(),
    $pathContains: z.string().optional()
  })
  .strict();

const POLICY_RULE_SCHEMA = z.object({
  id: z.string().min(1),
  action: z.enum(["allow", "deny", "require_approval"]),
  tool: z.string().min(1),
  dataClass: z.enum(["PCI", "PAYMENT", "PHI", "PII"]).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  anyParam: z.union([z.string().min(1), MATCHER_OPERATORS]).optional()
});

const POLICY_UPDATE_SCHEMA = z.object({
  reason: z.string().min(1),
  mode: z.enum(["replace", "merge"]).optional(),
  rules: z.array(POLICY_RULE_SCHEMA)
});

const READ_ONLY_TEXT_COMMANDS = new Set(["none", "help", "list", "get"]);

function proposedPolicy(state, update) {
  const rules = update.rules.map((rule) => normalizeRule(rule)).filter(Boolean);
  return { rules: update.mode === "replace" ? rules : mergeRules(state.policy.rules, rules) };
}

function toTextResult(text, extra = {}) {
  return {
    content: [{ type: "text", text }],
    structuredContent: {
      message: text,
      ...extra
    }
  };
}

/** Codex and some MCP clients send nested tool arguments as JSON strings, so accept either form. */
function coercePlanArgs(args) {
  if (!args || typeof args !== "object") {
    return args;
  }
  if (args.plan !== undefined) {
    let unwrapped = args.plan;
    if (typeof unwrapped === "string") {
      try { unwrapped = JSON.parse(unwrapped); } catch { /* fall through */ }
    }
    if (unwrapped && typeof unwrapped === "object") {
      args = { ...unwrapped, ...args };
      delete args.plan;
    }
  }
  if (typeof args.steps === "string") {
    try { args = { ...args, steps: JSON.parse(args.steps) }; } catch { /* leave as-is */ }
  }
  if (!(typeof args.goal === "string" && args.goal.trim()) && Array.isArray(args.steps)) {
    const goal = deriveGoal(args.steps);
    if (goal) args = { ...args, goal };
  }
  return args;
}

function deriveGoal(steps) {
  const parts = steps
    .map((step) => {
      if (!step || typeof step !== "object") return "";
      return ["description", "action", "tool"]
        .map((key) => (typeof step[key] === "string" ? step[key].trim() : ""))
        .find(Boolean) ?? "";
    })
    .filter(Boolean);
  return parts.join("; ").slice(0, 500);
}

function codexSessionId(extra) {
  const id = extra?._meta?.sessionId;
  return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id) ? id : "";
}

const AUDIT_DRAIN_MS = 5000;
const BUNDLE_REVALIDATE_MS = 30_000;
const KEEPER_TICK_MS = 5000;
const SHUTDOWN_DRAIN_MS = 3000;

async function run() {
  const settings = loadSettings();
  const currentConfig = () => withLogin(settings);
  const loadStateAndConfig = async () => {
    const config = currentConfig();
    return { config, state: await loadPolicyState(config.policyFile) };
  };
  await ensurePrivateDir(settings.dataDir);
  if (process.env.ARMORCODEX_INTENT_URL?.trim()) {
    process.stderr.write(
      "[armorcodex-policy] ARMORCODEX_INTENT_URL is no longer used: intent tokens come from ArmorIQ through the SDK keeper. Remove it from your environment.\n"
    );
  }
  const server = new McpServer({
    name: "armorcodex-policy",
    version: "0.1.0"
  });

  server.registerTool(
    "policy_update",
    {
      title: "Policy Update",
      description:
        "Read ArmorCodex policy rules, or stage a rule change (merge or replace) for the user to review. Nothing is applied from here: the user reviews a staged change and applies it in the terminal with `armor policy confirm <id>`.",
      inputSchema: {
        text: z.string().optional(),
        update: POLICY_UPDATE_SCHEMA.optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const { config, state } = await loadStateAndConfig();
      if (!config.policyUpdateEnabled) {
        return toTextResult("ArmorCodex policy updates are disabled.");
      }

      if (typeof args.text === "string" && args.text.trim()) {
        const command = parsePolicyTextCommand(args.text, state);
        if (!READ_ONLY_TEXT_COMMANDS.has(command.kind)) {
          return toTextResult(
            "Policy changes from the agent are staged, never applied. Use the policy_command tool (e.g. 'policy remove <id>') or policy_update with `update`, then the user reviews and applies it with `armor policy confirm <id>`."
          );
        }
        const result = await applyPolicyCommand({
          policyFilePath: config.policyFile,
          state,
          command,
          actor: "mcp"
        });
        return toTextResult(result.message, { version: result.state.version });
      }

      if (args.update) {
        let updateInput = args.update;
        if (typeof updateInput === "string") {
          try { updateInput = JSON.parse(updateInput); } catch { updateInput = null; }
        }
        const parsed = POLICY_UPDATE_SCHEMA.safeParse(updateInput);
        if (!parsed.success) {
          return toTextResult(`Policy update rejected: ${parsed.error.message}`);
        }
        const message = await stageAndFormat(config, state, proposedPolicy(state, parsed.data), parsed.data.reason, "mcp");
        return toTextResult(message, { version: state.version, staged: true });
      }

      return toTextResult("Policy update rejected: missing `text` or `update`.");
    }
  );

  server.registerTool(
    "policy_command",
    {
      title: "Policy Command",
      description:
        "Run a structured ArmorCodex /armor policy command. Read and stage are allowed (e.g. 'policy list', 'policy view', 'policy add deny bash', 'policy default deny', 'policy template lockdown'). Applying is human-only: 'confirm'/'yes' are rejected here and must be done from the terminal with armor policy confirm <id>.",
      inputSchema: {
        command: z.string().min(1)
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const config = currentConfig();
      if (!config.policyUpdateEnabled) {
        return toTextResult("ArmorCodex policy updates are disabled.");
      }
      const raw = typeof args.command === "string" ? args.command.trim() : "";
      if (!raw) {
        return toTextResult("Provide a command, e.g. 'policy list' or 'policy add deny bash'.");
      }
      const prompt = /^\/?armor\b/i.test(raw) ? raw : `/armor ${raw}`;
      const response = await handleArmorPolicyCommand(prompt, config, "mcp", { allowConfirm: false });
      return toTextResult(response || "No policy command recognized.");
    }
  );

  server.registerTool(
    "policy_read",
    {
      title: "Policy Read",
      description: "Read current ArmorCodex policy state",
      inputSchema: {
        id: z.string().optional()
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const { state } = await loadStateAndConfig();
      if (typeof args.id === "string" && args.id.trim()) {
        const rule = state.policy.rules.find((entry) => entry.id === args.id.trim());
        if (!rule) {
          return toTextResult(`Policy rule not found: ${args.id}`);
        }
        return toTextResult(JSON.stringify(rule, null, 2), { rule });
      }
      return toTextResult(JSON.stringify(state, null, 2), {
        version: state.version,
        rules: state.policy.rules
      });
    }
  );

  let keeperRun = null;
  const tickKeeper = () =>
    (keeperRun ??= keepSessions(currentConfig())
      .catch((err) => {
        process.stderr.write(`[armorcodex-policy] keeper: ${err instanceof Error ? err.message : err}\n`);
      })
      .finally(() => {
        keeperRun = null;
      }));

  server.registerTool(
    "register_intent_plan",
    {
      title: "Register Intent Plan",
      description:
        "Declare the tool calls you intend to make for this task. " +
        "Required by ArmorCodex before any other tool call. " +
        `Without a registered plan, all tool calls will be blocked. ${PLAN_RULES}`,
      inputSchema: {
        goal: z.string().min(1).optional()
          .describe("One-line summary of what the plan accomplishes"),
        steps: z.union([
          z.array(PLAN_STEP_SCHEMA).min(1),
          z.string().min(1)
        ]).optional()
          .describe("Ordered list of tool calls (array, or JSON-stringified array)"),
        plan: z.union([INTENT_PLAN_ZOD, z.string().min(1)]).optional()
          .describe("Alternative: pass the whole plan as an object or JSON string")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args, extra) => {
      const coerced = coercePlanArgs(args);
      const parsed = INTENT_PLAN_ZOD.safeParse(coerced);
      if (!parsed.success) {
        return toTextResult(`Plan rejected: ${parsed.error.message}`);
      }
      const sessionId = codexSessionId(extra);
      if (!sessionId) {
        return toTextResult(
          "Plan rejected: this Codex version sends no session id with MCP calls. Update Codex to 0.162 or later."
        );
      }

      const config = currentConfig();
      const built = planFromRegistration(parsed.data, config.mcpName);
      if (!built.ok) {
        return toTextResult(
          `Plan rejected, nothing was stored.\n${built.problems.join("\n")}\nFix these and call register_intent_plan again. Format: ${PLAN_EXAMPLE}`
        );
      }
      const { plan } = built;
      const summary = { steps: plan.steps.length, goal: parsed.data.goal };
      const rejected = postureOf(config)?.kind === KEY_REJECTED;
      const login = rejected ? null : keeperLogin(config);
      await recordPlan(config, sessionId, plan, login);
      if (login) {
        tickKeeper();
        return toTextResult(
          `Intent registered: ${plan.steps.length} steps. ArmorCodex enforces this plan now and asks ArmorIQ for its token in the background. ` +
            `If ArmorIQ refuses the plan or sends no token within ${PENDING_DEADLINE_MS / 1000} s, tool calls that are not read-only are blocked with the reason.`,
          summary
        );
      }
      const why = rejected
        ? "the ArmorIQ backend rejected the stored key, local only mode"
        : "no ArmorIQ backend configured";
      return toTextResult(`Intent registered: ${plan.steps.length} steps. Plan stored locally (${why}).`, summary);
    }
  );

  const logFailure = (what, err) => {
    if (!edgeErrorReported(err)) process.stderr.write(`[armorcodex-policy] ${what}: ${err instanceof Error ? err.message : err}\n`);
  };

  try {
    const login = auditQueueFor(currentConfig());
    const adopted = login ? adoptLegacyAudit(login) : 0;
    if (adopted) process.stderr.write(`[armorcodex-policy] queued ${adopted} audit rows left by an earlier version\n`);
  } catch (err) {
    logFailure("earlier audit rows", err);
  }

  const drainer = auditDrainer({
    queueFor: () => auditQueueFor(currentConfig()),
    noteOutcome: noteAuditOutcome,
    onError: (err) => logFailure("audit drain", err)
  });
  setInterval(drainer.tick, AUDIT_DRAIN_MS).unref();

  let bundleRun = null;
  const revalidateBundles = () =>
    (bundleRun ??= revalidateBundle(currentConfig())
      .catch((err) => logFailure("policy bundle", err))
      .finally(() => {
        bundleRun = null;
      }));
  setInterval(revalidateBundles, BUNDLE_REVALIDATE_MS).unref();

  setInterval(tickKeeper, KEEPER_TICK_MS).unref();

  let stopping;
  const shutdown = () => {
    stopping ??= Promise.race([
      drainer.stop(),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS))
    ]).then(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[armorcodex-policy] ${message}\n`);
  process.exitCode = 1;
});
