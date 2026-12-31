import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { handlePermissionRequest, handlePostToolUse, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { decideV2, revalidateBundle } from "../plugins/armorcodex/scripts/lib/v2-decision.mjs";
import { combinePolicyDecisions, resolveHold, settleHold } from "../plugins/armorcodex/scripts/lib/policy-gate.mjs";
import { keepSessions, keeperLogin, recordPlan } from "../plugins/armorcodex/scripts/lib/session-store.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";
import { planOf } from "./helpers/plan.mjs";

const { startStandIn } = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url))(
  "@armoriq/sdk/plugin/testing"
);

// Captured from conmap-auto's GET /policy/bundles/current?agent=armorcodex: an
// active org-wide policy blocking apply_patch and an agent shadow blocking Bash.
const LIVE = JSON.parse(
  await readFile(new URL("./fixtures/policy-bundle-armorcodex.json", import.meta.url), "utf8")
);
const ETAG = '"sha256:fixture"';

async function backend(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

function serveBundle(bundle) {
  return (req) =>
    req.headers["if-none-match"] === ETAG
      ? { status: 304, headers: { etag: ETAG } }
      : { status: 200, body: bundle, headers: { etag: ETAG } };
}

const notFound = (req, res) => res.writeHead(404).end();

async function edges(t, answer, handler = notFound) {
  const standIn = await startStandIn();
  standIn.answer("policyBundle", typeof answer === "function" ? answer : serveBundle(answer));
  const server = await backend(handler);
  const csrg = process.env.ARMORIQ_CSRG_URL;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  t.after(async () => {
    if (csrg === undefined) delete process.env.ARMORIQ_CSRG_URL;
    else process.env.ARMORIQ_CSRG_URL = csrg;
    server.close();
    await standIn.close();
  });
  return { url: server.url, proxy: standIn.url, requests: standIn.requests, answer: standIn.answer };
}

function withPolicies(policies, extra = {}) {
  const agent = { ...LIVE.agents[0], policies, ...extra };
  return { ...LIVE, agents: [agent] };
}

const [FLOOR] = LIVE.agents[0].policies;
const REVIEWED_TOOL = "mcp__claims__lookup_claim";
// The same org policy after an edit to `Bash: hold`, as the backend compiled it.
const FLOOR_HOLD = JSON.parse(
  await readFile(new URL("./fixtures/policy-v2-floor-bash-hold.json", import.meta.url), "utf8")
);

async function config(server, overrides = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-v2-"));
  await writeFile(path.join(dataDir, "runtime.json"), JSON.stringify({ sessions: {} }));
  return {
    mode: "enforce",
    dataDir,
    policyFile: path.join(dataDir, "policy.json"),
    runtimeFile: path.join(dataDir, "runtime.json"),
    apiKey: "ak_test_policyv2000000000000000000000",
    backendEndpoint: server.url,
    proxyEndpoint: server.proxy,
    policyAgentId: "armorcodex",
    auditEnabled: false,
    intentRequired: false,
    planningEnabled: false,
    sanitize: { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 },
    ...overrides
  };
}

test("the org floor blocks with the policy name; the shadow is reported, not enforced", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server);

  const patch = await decideV2(cfg, "apply_patch", { input: "*** Add File: a" });
  assert.equal(patch.verdict, "block");
  assert.equal(patch.policyName, "codex-floor");
  assert.equal(patch.ruleId, "apply_patch#0");
  assert.equal(patch.policyHash, FLOOR.policyHash);

  const bash = await decideV2(cfg, "Bash", { command: "ls" });
  assert.equal(bash.verdict, "allow");
  assert.deepEqual(
    bash.shadow.map((s) => [s.policy_name, s.verdict, s.rule_id]),
    [["codex-shadow-bash", "block", "Bash#0"]]
  );
  assert.deepEqual(
    server.requests.map((r) => [r.route, r.query.agent]),
    [["policyBundle", "armorcodex"]],
    "the second hook reads the bundle from disk"
  );
});

async function ageBundle(dataDir, ms) {
  const [tag] = await readdir(path.join(dataDir, "bundles"));
  const file = path.join(dataDir, "bundles", tag, "armorcodex.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...saved, confirmedAt: saved.confirmedAt - ms }));
}

test("a hook refetches the bundle with its ETag only once it is over 30 seconds old or dated in the future", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server);

  await decideV2(cfg, "Bash", { command: "ls" });
  await ageBundle(cfg.dataDir, 29_000);
  await decideV2(cfg, "Bash", { command: "ls" });
  assert.equal(server.requests.length, 1);

  await ageBundle(cfg.dataDir, 2_000);
  const decision = await decideV2(cfg, "apply_patch", {});
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[1].headers["if-none-match"], ETAG);
  assert.equal(decision.verdict, "block", "a 304 keeps the cached policy");

  await ageBundle(cfg.dataDir, -365 * 86_400_000);
  await decideV2(cfg, "apply_patch", {});
  assert.equal(server.requests.length, 3, "a bundle confirmed in the future is not trusted as fresh");
});

test("a bundle the policy server revalidated is read by hooks without a request of their own", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server);
  await revalidateBundle(cfg);
  await ageBundle(cfg.dataDir, 400_000);
  await revalidateBundle(cfg);
  assert.equal((await decideV2(cfg, "apply_patch", {})).verdict, "block");
  assert.deepEqual(
    server.requests.map((r) => r.headers["if-none-match"]),
    [undefined, ETAG]
  );
});

test("a bundle cached for one login is not used by another", async (t) => {
  const server = await edges(t, LIVE);
  const first = await config(server);
  const second = { ...first, apiKey: "ak_test_policyv2otherlogin00000000000" };

  await decideV2(first, "apply_patch", {});
  assert.equal((await decideV2(second, "apply_patch", {})).verdict, "block");
  assert.deepEqual(
    server.requests.map((r) => r.headers["x-api-key"]),
    [first.apiKey, second.apiKey]
  );

  const refusing = await edges(t, () => ({ status: 404 }));
  const a = await config(refusing);
  const b = { ...a, apiKey: second.apiKey };
  for (const login of [a, b, a, b]) assert.equal(await decideV2(login, "apply_patch", {}), null);
  assert.equal(refusing.requests.length, 2);
});

test("no applicable v2 policy falls back to the local file, also between refetches", async (t) => {
  for (const answer of [withPolicies([]), () => ({ status: 404 }), () => ({ status: 403, body: {} })]) {
    const server = await edges(t, answer);
    const cfg = await config(server);
    assert.equal(await decideV2(cfg, "apply_patch", {}), null);
    assert.equal(await decideV2(cfg, "apply_patch", {}), null);
    assert.equal(server.requests.length, 1);
  }
  for (const status of [403, 404]) {
    let served = false;
    const server = await edges(t, (req) => {
      if (served) return { status, body: {} };
      served = true;
      return serveBundle(LIVE)(req);
    });
    const cfg = await config(server);
    assert.equal((await decideV2(cfg, "apply_patch", {})).verdict, "block");
    await assert.rejects(revalidateBundle(cfg));
    const decision = await decideV2(cfg, "apply_patch", {});
    assert.equal(decision?.verdict, "block", `a cached floor still blocks after a ${status}`);
    assert.equal(decision.policyName, "codex-floor");
    await ageBundle(cfg.dataDir, 61_000);
    assert.equal(await decideV2(cfg, "apply_patch", {}), null, `a ${status} over a minute old falls back like a missing bundle`);
  }
});

test("a backend error with no cached bundle blocks, and the next hook does not wait on it again", async (t) => {
  const server = await edges(t, () => ({ status: 503 }));
  const cfg = await config(server);
  for (let call = 0; call < 2; call++) {
    const decision = await decideV2(cfg, "apply_patch", {});
    assert.equal(decision.verdict, "block");
    assert.match(decision.reason, /backend_unreachable/);
  }
  assert.equal(server.requests.length, 1);
});

test("a backend without policies[] is read from the legacy agent.policy", async (t) => {
  const legacy = { ...LIVE.agents[0], policy: FLOOR, policies: undefined };
  const server = await edges(t, { ...LIVE, agents: [legacy] });
  const decision = await decideV2(await config(server), "apply_patch", {});
  assert.equal(decision.verdict, "block");
  assert.equal(decision.policyName, "codex-floor");
});

test("PreToolUse blocks a v2-denied tool with the policy name and records the source", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server);

  const out = await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "apply_patch", tool_input: { input: "x" } },
    cfg
  );
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /ArmorIQ policy "codex-floor" blocked apply_patch/);

  assert.equal(
    await handlePreToolUse(
      { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
      cfg
    ),
    null,
    "the shadow policy does not block"
  );
  const shadowLog = (await readFile(path.join(cfg.dataDir, "policy-shadow.jsonl"), "utf8")).trim().split("\n");
  assert.equal(JSON.parse(shadowLog.at(-1)).shadow[0].policy_name, "codex-shadow-bash");
});

test("the local policy still blocks when v2 allows: strictest wins", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server);
  await writeFile(cfg.policyFile, JSON.stringify({ version: 1, policy: { rules: [{ id: "p1", action: "deny", tool: "bash" }] } }));
  const out = await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
    cfg
  );
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /ArmorCodex policy deny: p1/);
});

const DATE = { action: "Bash", arguments: { command: "date -u" } };
const PLAN = planOf("run a held command and a reviewed lookup", [DATE, { action: REVIEWED_TOOL, arguments: {} }]);
const NEXT_PLAN = planOf("run the held command again", [DATE]);

async function holdEdges(t, bundle = withPolicies([FLOOR_HOLD])) {
  const server = await edges(t, bundle);
  let minted = 0;
  server.answer("mint", () => {
    minted += 1;
    return {
      status: 200,
      body: { success: true, jwt_token: `jwt-${minted}`, plan_id: `plan-${minted}`, plan_hash: `hash-${minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }
    };
  });
  return server;
}

const holdConfig = (server, overrides = {}) =>
  config(server, { useSdkIntent: true, userEmail: "dev@acme.test", userId: "u-1", agentId: "codex", mcpName: "codex", validitySeconds: 3600, ...overrides });

async function withToken(cfg, sessionId, { plan = PLAN, mint = true } = {}) {
  await recordPlan(cfg, sessionId, plan, keeperLogin(cfg));
  if (mint) await keepSessions(cfg);
}

const checks = (server) => server.requests.filter((r) => r.route === "check").map((r) => r.body);
const held = (delegationId) => ({
  status: 200,
  body: { allowed: false, enforcementAction: "hold", reason: "hold:Bash#0", ...(delegationId && { approval: { delegationId } }) }
});
const ALLOWED = { status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } };

const heldBash = (sessionId, command = "date -u") => ({
  hook_event_name: "PreToolUse",
  session_id: sessionId,
  tool_use_id: "tu1",
  tool_name: "Bash",
  tool_input: { command }
});

const REVIEWED_MCP = {
  name: "lookup_claim",
  server: "claims",
  qualifiedName: REVIEWED_TOOL,
  capabilities: [],
  reviewRequired: true
};

// regression: armoriq/conmap-auto#2914
test("a review-required MCP tool files an approval even when the active policy allows it", async (t) => {
  const server = await holdEdges(t, withPolicies(LIVE.agents[0].policies, { tools: [REVIEWED_MCP] }));
  let answer = held("d-review");
  server.answer("check", () => answer);
  const cfg = await holdConfig(server);
  await withToken(cfg, "review");
  const call = {
    hook_event_name: "PreToolUse",
    session_id: "review",
    tool_use_id: "lookup",
    tool_name: REVIEWED_MCP.qualifiedName,
    tool_input: {}
  };
  const result = await handlePreToolUse(call, cfg);
  assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
  assert.match(result.hookSpecificOutput.permissionDecisionReason, /Approval request d-review is waiting/);
  assert.deepEqual(checks(server).map((c) => [c.mcp, c.tool]), [["claims", "lookup_claim"]]);

  answer = ALLOWED;
  assert.equal(await handlePreToolUse(call, cfg), null);
  assert.equal((await decideV2(cfg, REVIEWED_MCP.qualifiedName, {})).shadow[0].verdict, "hold");
  assert.equal((await decideV2(cfg, "mcp__other__lookup_claim", {})).verdict, "allow");
  assert.equal((await decideV2(cfg, "apply_patch", {})).verdict, "block");
});

// regression: armoriq/conmap-auto#2914
test("a review-required MCP tool stays held without an active policy", async (t) => {
  const server = await edges(t, withPolicies([], { tools: [REVIEWED_MCP] }));
  const cfg = await config(server);
  assert.deepEqual(await decideV2(cfg, REVIEWED_MCP.qualifiedName, {}), {
    verdict: "hold",
    reason: "hold:mcp_server.review_required",
    ruleId: "mcp_server.review_required",
    shadow: []
  });
});

const NOTE_PLAN = planOf("read a team note", [{ action: "mcp__team_notes__read_note", arguments: { id: "n1" } }]);
const readNote = (sessionId) => ({
  hook_event_name: "PreToolUse",
  session_id: sessionId,
  tool_use_id: "note",
  tool_name: "mcp__team_notes__read_note",
  tool_input: { id: "n1" }
});
const reviewHeld = (delegationId) => ({
  status: 200,
  body: { allowed: false, enforcementAction: "hold", reason: "hold:mcp_server.review_required", approval: { delegationId } }
});

for (const [name, policies] of [
  ["without an active policy, where the bundle lists no tools", []],
  ["with an active policy whose bundle does not list the tool yet", LIVE.agents[0].policies]
]) {
  test(`Block mode asks ArmorIQ about an MCP tool the bundle does not list, ${name}`, async (t) => {
    const server = await holdEdges(t, withPolicies(policies, { tools: [] }));
    let answer = reviewHeld("d-unlisted");
    server.answer("check", () => answer);
    const cfg = await holdConfig(server);
    await withToken(cfg, "unlisted", { plan: NOTE_PLAN });

    const held = await handlePreToolUse(readNote("unlisted"), cfg);
    assert.equal(held.hookSpecificOutput.permissionDecision, "deny");
    assert.match(held.hookSpecificOutput.permissionDecisionReason, /does not list.*Approval request d-unlisted is waiting/);
    assert.deepEqual(checks(server).map((c) => [c.mcp, c.tool, c.delegation_id]), [["team_notes", "read_note", undefined]]);

    answer = ALLOWED;
    assert.equal(await handlePreToolUse(readNote("unlisted"), cfg), null);
    assert.equal(checks(server).at(-1).delegation_id, "d-unlisted");
    assert.equal(await settleHold(cfg, readNote("unlisted")), "approved");
  });
}

test("an MCP tool the bundle does not list runs on ArmorIQ's plain allow, without a recorded approval", async (t) => {
  const server = await holdEdges(t, withPolicies([], { tools: [] }));
  server.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } }));
  const cfg = await holdConfig(server);
  await withToken(cfg, "plain", { plan: NOTE_PLAN });
  assert.equal(await handlePreToolUse(readNote("plain"), cfg), null);
  assert.equal(checks(server).length, 1);
  assert.equal(await settleHold(cfg, readNote("plain")), undefined);
});

test("an MCP tool the bundle does not list runs as before when ArmorIQ cannot be asked about it", async (t) => {
  const server = await holdEdges(t, withPolicies([], { tools: [] }));
  server.answer("check", () => ({ status: 503, body: {} }));
  const cfg = await holdConfig(server);
  assert.equal(await handlePreToolUse(readNote("unplanned"), cfg), null);
  assert.equal(checks(server).length, 0);
  await withToken(cfg, "down", { plan: NOTE_PLAN });
  assert.equal(await handlePreToolUse(readNote("down"), cfg), null);
  assert.equal(await settleHold(cfg, readNote("down")), undefined);
});

test("outside Block mode an MCP tool the bundle does not list runs without asking ArmorIQ", async (t) => {
  const server = await holdEdges(t, withPolicies([], { tools: [] }));
  server.answer("check", () => reviewHeld("d-monitor"));
  const cfg = await holdConfig(server, { mode: "monitor" });
  await withToken(cfg, "monitor", { plan: NOTE_PLAN });
  assert.equal(await handlePreToolUse(readNote("monitor"), cfg), null);
  assert.equal(await handlePreToolUse(readNote("monitor"), { ...cfg, mode: "enforce", orgMonitor: true }), null);
  assert.equal(checks(server).length, 0);
});

test("a built-in call is not decided by an MCP tool row of the same name (armorClaude #519)", async (t) => {
  const qualified = { name: "Bash", server: "fs", qualifiedName: "mcp__fs__Bash", schemaHash: null, capabilities: [] };
  const statement = {
    ...FLOOR.document.statements[0],
    id: "st-fs-bash-0",
    match: { tool: "mcp__fs__Bash", order: 0, keyTier: "exact" },
    provenance: { layer: "floor", source: "yaml", ruleKey: "mcp__fs__Bash", variant: 0 }
  };
  const entry = { ...FLOOR, document: { ...FLOOR.document, statements: [statement] } };
  const cfg = await config(await edges(t, withPolicies([entry], { tools: [qualified] })));
  assert.equal((await decideV2(cfg, "mcp__fs__Bash", { command: "ls" })).verdict, "block");
  assert.equal((await decideV2(cfg, "Bash", { command: "ls" })).verdict, "allow");
});

test("a held call with no token yet is stopped without a check: no plan blocks, a pending mint asks for a retry", async (t) => {
  for (const [name, setup, expected] of [
    ["no plan", async () => {}, /holds Bash for approval.*no signed intent plan.*register_intent_plan/],
    ["pending mint", (cfg) => withToken(cfg, "s-notoken", { mint: false }), /holds Bash for approval.*filed once this plan's token is ready.*retry the same call then/]
  ]) {
    const server = await holdEdges(t);
    const cfg = await holdConfig(server);
    await setup(cfg);
    const out = await handlePreToolUse(heldBash("s-notoken"), cfg);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny", name);
    assert.match(out.hookSpecificOutput.permissionDecisionReason, expected, name);
    assert.deepEqual(checks(server), [], name);
    assert.equal(server.requests.filter((r) => r.route === "mint").length, 0, name);
  }
});

// regression: #403
test("a held call whose plan ArmorIQ refused is blocked with the server's message", async (t) => {
  const server = await holdEdges(t);
  const cfg = await holdConfig(server);
  server.answer("mint", () => ({ status: 400, body: { error: "plan_format", path: "/goal", message: "goal is too long" } }));
  await withToken(cfg, "s-refused");
  const held = await resolveHold(cfg, heldBash("s-refused"), { reason: "hold:Bash#0", record: {} });
  assert.equal(held.action, "block");
  assert.match(held.reason, /refused this session's plan \(\/goal: goal is too long\): call register_intent_plan/);
});

test("a held call files one approval request, and its retry runs once the workspace approved it", async (t) => {
  const server = await holdEdges(t);
  let answer = held("d-1");
  server.answer("check", () => answer);
  const cfg = await holdConfig(server, { auditEnabled: true });
  await withToken(cfg, "s-hold");

  const first = await handlePreToolUse(heldBash("s-hold"), cfg);
  assert.equal(first.hookSpecificOutput.permissionDecision, "deny");
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /"codex-floor" holds Bash for approval.*Approval request d-1 is waiting/);
  assert.deepEqual(queuedRows(cfg.dataDir).map((r) => r.status), ["held"], "a held row keeps the plan open on the backend");
  assert.deepEqual(checks(server)[0], {
    token: "jwt-1",
    mcp: "codex",
    tool: "Bash",
    arguments: { command: "date -u" },
    session_id: "s-hold",
    user_email: "dev@acme.test",
    agent_id: "codex"
  });

  await handlePreToolUse(heldBash("s-hold"), cfg);
  assert.equal(checks(server)[1].delegation_id, "d-1", "a still-held retry sends the request it filed");

  answer = ALLOWED;
  assert.equal(await handlePreToolUse(heldBash("s-hold"), cfg), null);
  assert.equal(checks(server).length, 3, "one check per held call");
  const prompt = await handlePermissionRequest({ ...heldBash("s-hold"), hook_event_name: "PermissionRequest" }, cfg);
  assert.equal(prompt.hookSpecificOutput, undefined, "Codex's own sandbox prompt is left to the person");
  assert.match(prompt.systemMessage, /approved this Bash call/);
  assert.equal(await settleHold(cfg, { ...heldBash("s-hold"), hook_event_name: "PostToolUse" }), "approved");
  assert.equal(await settleHold(cfg, { ...heldBash("s-hold"), hook_event_name: "PostToolUse" }), undefined);
});

test("an approval spent by a call that never finished does not carry over to a later run of the same call", async (t) => {
  const server = await holdEdges(t);
  let answer = ALLOWED;
  server.answer("check", () => answer);
  const cfg = await holdConfig(server);
  await withToken(cfg, "s-failed");
  assert.equal(await handlePreToolUse(heldBash("s-failed"), cfg), null);

  answer = held("d-2");
  const later = { ...heldBash("s-failed"), tool_use_id: "tu2" };
  const retry = await handlePreToolUse(later, cfg);
  assert.match(retry.hookSpecificOutput.permissionDecisionReason, /Approval request d-2 is waiting/);
  const prompt = await handlePermissionRequest({ ...later, hook_event_name: "PermissionRequest" }, cfg);
  assert.equal(prompt.hookSpecificOutput.decision.behavior, "deny");
  assert.equal(await settleHold(cfg, { ...later, hook_event_name: "PostToolUse" }), undefined);
});

test("a retry after the next turn's plan is re-anchored still spends the approval it filed", async (t) => {
  const server = await holdEdges(t);
  server.answer("check", (request) => (request.body.delegation_id === "d-1" && request.body.token === "jwt-1" ? ALLOWED : held("d-1")));
  const cfg = await holdConfig(server);
  await withToken(cfg, "s-turns");
  await handlePreToolUse(heldBash("s-turns"), cfg);

  await withToken(cfg, "s-turns", { plan: NEXT_PLAN });
  assert.equal(await handlePreToolUse(heldBash("s-turns"), cfg), null);
  assert.deepEqual(checks(server).map((c) => [c.token, c.delegation_id]), [["jwt-1", undefined], ["jwt-1", "d-1"]]);
  assert.deepEqual(server.requests.filter((r) => r.route === "reanchor").map((r) => r.body.planId), ["plan-1"]);
});

test("a held call is stopped when the check fails, is rate-limited or the backend blocks it", async (t) => {
  for (const [answer, expected] of [
    [{ status: 500, body: {} }, /approval check failed \(ArmorIQ check answered 500\), so it is blocked/],
    [{ status: 429, body: {}, headers: { "retry-after": "7" } }, /ArmorIQ asked to wait 7 s; retry the same call then/],
    [{ status: 200, body: { allowed: false, enforcementAction: "block", message: "The intent token was issued to another agent." } }, /issued to another agent/]
  ]) {
    const server = await holdEdges(t);
    server.answer("check", () => answer);
    const cfg = await holdConfig(server);
    await withToken(cfg, "s-fail");
    const out = await handlePreToolUse(heldBash("s-fail"), cfg);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, expected);
    assert.equal(checks(server).length, 1);
  }
});

test("a call only the tools default allows is not credited to a policy", async (t) => {
  const server = await edges(t, withPolicies([FLOOR_HOLD]));
  const decision = await decideV2(await config(server), "Read", { file_path: "a" });
  assert.equal(decision.verdict, "allow");
  assert.equal(decision.policyName, undefined);
  assert.equal(combinePolicyDecisions(decision, { allowed: true, effect: "default" }).record.source, "default");
});

test("monitor mode still enforces a local block that v2 also makes", async (t) => {
  const server = await edges(t, LIVE);
  const cfg = await config(server, { mode: "monitor" });
  await writeFile(cfg.policyFile, JSON.stringify({ version: 1, policy: { rules: [{ id: "p1", action: "deny", tool: "apply_patch" }] } }));
  const out = await handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: "s1", tool_name: "apply_patch", tool_input: { input: "x" } },
    cfg
  );
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
});

test("in monitor mode a v2 block or hold runs, and its row records the verdict as not enforced", async (t) => {
  const server = await edges(t, withPolicies([FLOOR_HOLD]));
  const cfg = await config(server, { mode: "monitor", auditEnabled: true });
  for (const [tool, toolInput, id] of [["apply_patch", { input: "x" }, "call_patch"], ["Bash", { command: "date -u" }, "call_bash"]]) {
    const call = { session_id: "s-mon", tool_name: tool, tool_input: toolInput, tool_use_id: id };
    assert.equal(await handlePreToolUse({ ...call, hook_event_name: "PreToolUse" }, cfg), null);
    await handlePostToolUse({ ...call, hook_event_name: "PostToolUse", tool_response: "ok" }, cfg);
  }
  const rows = queuedRows(cfg.dataDir);
  assert.deepEqual(
    rows.map((r) => [r.tool, r.status, r.input.armoriq_policy.policy_name, r.input.armoriq_policy.verdict, r.input.armoriq_policy.enforced]),
    [
      ["apply_patch", "success", "codex-floor", "block", false],
      ["Bash", "success", "codex-floor", "hold", false]
    ]
  );
  assert.match(rows[0].input.armoriq_policy.unenforced_reasons[0], /^ArmorIQ policy "codex-floor" blocked apply_patch/);
  assert.match(rows[1].input.armoriq_policy.unenforced_reasons[0], /^ArmorIQ policy "codex-floor" holds Bash/);
});

test("a shadow document that fails to evaluate is skipped, not enforced", async (t) => {
  const broken = { ...FLOOR, policyId: "broken", name: "broken-shadow", targetType: "org", status: "shadow", document: { defaults: null, statements: [] } };
  const server = await edges(t, withPolicies([FLOOR, broken]));
  const decision = await decideV2(await config(server), "Bash", { command: "ls" });
  assert.equal(decision.verdict, "allow");
  assert.deepEqual(decision.shadow, []);
});

test("ARMORCODEX_POLICY_V2=false ignores the org policy it still fetches to check the key", async (t) => {
  const server = await edges(t, LIVE);
  assert.equal(await decideV2(await config(server, { policyV2Enabled: false }), "apply_patch", {}), null);
  assert.equal(server.requests.length, 1);
});

test("a workspace files floor applies to direct files and literal shell operands", async (t) => {
  const folder = {
    ...FLOOR.document.statements[0],
    id: "local-folder",
    match: { capability: "files" },
    conditions: [{ field: "path", op: "glob", value: "fixture/private/**" }],
    provenance: { layer: "floor", source: "yaml", ruleKey: "files", variant: 0 },
  };
  const entry = { ...FLOOR, document: { ...FLOOR.document, statements: [folder] } };
  const cfg = await config(await edges(t, withPolicies([entry])));
  const cwd = "/workspace";
  const pre = (tool_name, tool_input, configuration = cfg) =>
    handlePreToolUse({ hook_event_name: "PreToolUse", session_id: "s-folder", tool_name, tool_input, cwd }, configuration);
  const read = await decideV2(cfg, "Read", { file_path: path.join(cwd, "fixture/private/sample.txt") }, cwd);
  assert.equal(read.verdict, "block");
  assert.equal(read.ruleId, "files#0");
  const input = { command: 'cat "private/sample.txt"', workdir: "fixture" };
  const shell = await pre("Bash", input);
  assert.equal(shell.hookSpecificOutput.permissionDecision, "deny");
  assert.match(shell.hookSpecificOutput.permissionDecisionReason, /block:files#0/);
  assert.equal(await pre("Bash", { command: "cat fixture/public/sample.txt" }), null);
  assert.equal(await pre("Bash", input, { ...cfg, mode: "monitor" }), null);
});
