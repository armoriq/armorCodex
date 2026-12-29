import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { loadSettings, withLogin } from "./lib/config.mjs";
import { ensurePrivateDir, writeJson } from "./lib/fs-store.mjs";
import { extractAllowedActions, requestIntent } from "./lib/intent.mjs";
import { INTENT_PLAN_ZOD, PLAN_STEP_SCHEMA, normalizeIntentPlan } from "./lib/intent-schema.mjs";
import {
  applyPolicyCommand,
  computePolicyHash,
  loadPolicyState,
  mergeRules,
  normalizeRule,
  parsePolicyTextCommand
} from "./lib/policy.mjs";
import { handleArmorPolicyCommand, stageAndFormat } from "./lib/armor-policy-commands.mjs";
import { adoptLegacyAudit, auditDrainer, auditPosture, auditQueueFor } from "./lib/audit-drain.mjs";
import { revalidateBundle } from "./lib/v2-decision.mjs";
import { BACKEND_UNREACHABLE, STATUS_COMMAND, backendPosture, recordBackendOutcome } from "./lib/backend-posture.mjs";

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
      return ["description", "rationale", "reason", "why", "action", "tool"]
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

const INTENT_DEADLINE_MS = 30_000;
const registrations = new Map();

function serializeRegistration(sessionId, task) {
  const run = (registrations.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(task);
  registrations.set(sessionId, run);
  return run;
}

function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no token within ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function storeLocalPlan(pendingPath, plan) {
  return writeJson(pendingPath, {
    plan,
    tokenRaw: "",
    allowedActions: Array.from(extractAllowedActions(plan)),
    registeredAt: Date.now()
  });
}

async function issueAndStore(config, pendingPath, request) {
  const startedAt = Date.now();
  await writeJson(pendingPath, { status: "issuing", startedAt, deadlineAt: startedAt + INTENT_DEADLINE_MS });
  try {
    const result = await withDeadline(requestIntent(config, request), INTENT_DEADLINE_MS);
    if (!result?.tokenRaw) {
      throw new Error("the backend returned no token");
    }
    const plan = result.plan || request.plan;
    await writeJson(pendingPath, {
      plan,
      tokenRaw: result.tokenRaw,
      allowedActions: Array.from(extractAllowedActions(plan)),
      expiresAt: result.expiresAt,
      planCheck: result.planCheck ?? null,
      registeredAt: Date.now()
    });
  } catch (err) {
    await unlink(pendingPath).catch(() => {});
    throw err;
  }
}

const AUDIT_DRAIN_MS = 5000;
const BUNDLE_REVALIDATE_MS = 30_000;
const SHUTDOWN_DRAIN_MS = 3000;

function noteAuditOutcome({ config }, outcome, started) {
  const posture = auditPosture(outcome);
  if (posture) return recordBackendOutcome(config, posture, started);
}

async function run() {
  const settings = loadSettings();
  const currentConfig = () => withLogin(settings);
  const loadStateAndConfig = async () => {
    const config = currentConfig();
    return { config, state: await loadPolicyState(config.policyFile) };
  };
  await ensurePrivateDir(settings.dataDir);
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

  server.registerTool(
    "register_intent_plan",
    {
      title: "Register Intent Plan",
      description:
        "Declare the tools you intend to use for this task. " +
        "Required by ArmorCodex before any other tool call. " +
        "Without a registered plan, all tool calls will be blocked.",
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
      const plan = normalizeIntentPlan(parsed.data);
      const pendingPath = path.join(config.dataDir, `pending-plan.${sessionId}.json`);
      const summary = { steps: plan.steps.length, goal: parsed.data.goal };

      if (!config.intentEndpoint && !(config.useSdkIntent && config.apiKey)) {
        await storeLocalPlan(pendingPath, plan);
        return toTextResult(
          `Intent registered: ${plan.steps.length} steps. Plan stored locally (no ArmorIQ backend configured).`,
          summary
        );
      }

      const posture = await backendPosture(config);
      if (posture === "unreachable") {
        return toTextResult(
          `Plan rejected (${BACKEND_UNREACHABLE}): the ArmorIQ backend did not answer, so no token was issued. ` +
            `Run ${STATUS_COMMAND} for details.`
        );
      }
      if (posture === "signed_out") {
        await storeLocalPlan(pendingPath, plan);
        return toTextResult(
          `Intent registered: ${plan.steps.length} steps. Plan stored locally (the ArmorIQ backend rejected the stored key, local only mode).`,
          summary
        );
      }

      try {
        await serializeRegistration(sessionId, async () => {
          const policyState = await loadPolicyState(config.policyFile);
          await issueAndStore(config, pendingPath, {
            prompt: parsed.data.goal,
            plan,
            session_id: sessionId,
            policy_hash: computePolicyHash(policyState.document),
            policy: policyState.policy,
            validitySeconds: config.validitySeconds,
            metadata: { source: "codex", planning: "codex-registered" }
          });
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return toTextResult(
          `Plan rejected: the ArmorIQ token request failed (${msg}). Nothing was stored; register the plan again.`
        );
      }
      return toTextResult(`Intent registered: ${plan.steps.length} steps. ArmorIQ token issued.`, summary);
    }
  );

  try {
    const login = auditQueueFor(currentConfig());
    const adopted = login ? adoptLegacyAudit(login) : 0;
    if (adopted) process.stderr.write(`[armorcodex-policy] queued ${adopted} audit rows left by an earlier version\n`);
  } catch (err) {
    process.stderr.write(`[armorcodex-policy] earlier audit rows: ${err instanceof Error ? err.message : err}\n`);
  }

  const drainer = auditDrainer({
    queueFor: () => auditQueueFor(currentConfig()),
    noteOutcome: noteAuditOutcome,
    onError: (err) => {
      process.stderr.write(`[armorcodex-policy] audit drain: ${err instanceof Error ? err.message : err}\n`);
    }
  });
  setInterval(drainer.tick, AUDIT_DRAIN_MS).unref();

  let bundleRun = null;
  const revalidateBundles = () =>
    (bundleRun ??= revalidateBundle(currentConfig())
      .catch((err) => {
        process.stderr.write(`[armorcodex-policy] policy bundle: ${err instanceof Error ? err.message : err}\n`);
      })
      .finally(() => {
        bundleRun = null;
      }));
  setInterval(revalidateBundles, BUNDLE_REVALIDATE_MS).unref();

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
