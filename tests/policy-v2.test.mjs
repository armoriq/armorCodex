import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { handlePermissionRequest, handlePostToolUse, handlePreToolUse } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { decideV2, revalidateBundle } from "../plugins/armorcodex/scripts/lib/v2-decision.mjs";
import { combinePolicyDecisions, settleHold } from "../plugins/armorcodex/scripts/lib/policy-gate.mjs";
import { queuedRows } from "./helpers/audit-queue.mjs";

const { startStandIn } = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url))(
  "@armoriq/sdk-next/plugin/testing"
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
  t.after(async () => {
    server.close();
    await standIn.close();
  });
  return { url: server.url, proxy: standIn.url, requests: standIn.requests };
}

function withPolicies(policies, extra = {}) {
  const agent = { ...LIVE.agents[0], policies, ...extra };
  return { ...LIVE, agents: [agent] };
}

const [FLOOR] = LIVE.agents[0].policies;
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
    iapEndpoint: server.proxy,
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

function holdBackend(answers, bundle = withPolicies([FLOOR_HOLD])) {
  const calls = [];
  const handler = (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const route = req.url.split("?")[0];
      calls.push({ route, body: body ? JSON.parse(body) : undefined, email: req.headers["x-user-email"] });
      const reply =
        route === "/iap/sdk/enforce" ? answers["/iap/sdk/enforce"] :
        route === "/delegation/my-role" ? answers["/delegation/my-role"] :
        route === "/delegation/request" ? answers["/delegation/request"] :
        route === "/delegation/d-1/status" ? answers["/delegation/d-1/status"] :
        undefined;
      const [status, payload] = reply?.(calls) ?? [404, {}];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    });
  };
  return { handler, calls, bundle };
}

const jwtFor = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

async function withPlan(cfg, sessionId, planId = "plan-1") {
  const token = { jwtToken: jwtFor({ type: "iap_token", plan_id: planId, agent_id: "codex-minted" }), planId };
  await writeFile(cfg.runtimeFile, JSON.stringify({ sessions: { [sessionId]: { intentTokenRaw: JSON.stringify(token) } } }));
}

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
  qualifiedName: "mcp__claims__lookup_claim",
  capabilities: [],
  reviewRequired: true
};

// regression: armoriq/conmap-auto#2914
test("a review-required MCP tool files an approval even when the active policy allows it", async (t) => {
  let approved = false;
  const { handler, calls, bundle } = holdBackend({
    "/iap/sdk/enforce": () => approved
      ? [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation", metadata: { delegationId: "d-review" } }]
      : [200, { allowed: false, enforcementAction: "hold", reason: "hold:mcp_server.review_required" }],
    "/delegation/my-role": () => [200, { role: "member", limit: 5 }],
    "/delegation/request": () => [201, { delegationId: "d-review", status: "pending" }]
  }, withPolicies(LIVE.agents[0].policies, { tools: [REVIEWED_MCP] }));
  const server = await edges(t, bundle, handler);
  const cfg = await config(server, { userEmail: "dev@acme.test", agentId: "codex", mcpName: "codex" });
  await withPlan(cfg, "review");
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
  assert.equal(calls.filter((call) => call.route === "/delegation/request").length, 1);

  approved = true;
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

test("a held call without a signed plan is stopped with the way to attach one", async (t) => {
  const { handler, calls, bundle } = holdBackend({});
  const server = await edges(t, bundle, handler);
  const out = await handlePreToolUse(heldBash("s-noplan"), await config(server, { userEmail: "dev@acme.test" }));
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /holds Bash for approval.*register_intent_plan/);
  assert.equal(calls.length, 0);
});

test("a held call files one approval request, and its retry runs once the workspace approved it", async (t) => {
  let approved = false;
  const { handler, calls, bundle } = holdBackend({
    "/iap/sdk/enforce": () =>
      approved
        ? [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation", metadata: { delegationId: "d-1" } }]
        : [200, { allowed: false, enforcementAction: "hold", reason: "hold:Bash#0" }],
    "/delegation/my-role": () => [200, { role: "member", limit: 5 }],
    "/delegation/request": () => [201, { delegationId: "d-1", status: "pending" }]
  });
  const server = await edges(t, bundle, handler);
  const cfg = await config(server, { userEmail: "dev@acme.test", agentId: "codex", mcpName: "codex", auditEnabled: true });
  await withPlan(cfg, "s-hold");

  const first = await handlePreToolUse(heldBash("s-hold"), cfg);
  assert.equal(first.hookSpecificOutput.permissionDecision, "deny");
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /"codex-floor" holds Bash for approval.*Approval request d-1 is waiting/);
  const wal = queuedRows(cfg.dataDir);
  assert.deepEqual(wal.map((r) => r.status), ["held"], "a held row keeps the plan open on the backend");
  const enforce = calls.find((c) => c.route === "/iap/sdk/enforce").body;
  assert.equal(enforce.agent_id, "codex-minted", "the agent the token was minted for, not the configured one");
  assert.deepEqual(enforce.intent_token, { jwt_token: jwtFor({ type: "iap_token", plan_id: "plan-1", agent_id: "codex-minted" }), plan_id: "plan-1" });
  assert.equal(enforce.user_email, "dev@acme.test");
  assert.equal(enforce.mcp, "codex");
  const request = calls.find((c) => c.route === "/delegation/request");
  assert.deepEqual(
    { ...request.body, email: request.email },
    { tool: "Bash", action: "execute", arguments: { command: "date -u" }, requesterEmail: "dev@acme.test", requesterRole: "member", requesterLimit: 5, domain: "codex", planId: "plan-1", reason: "hold:Bash#0", email: "dev@acme.test" }
  );

  await handlePreToolUse(heldBash("s-hold"), cfg);
  assert.equal(calls.filter((c) => c.route === "/delegation/request").length, 1, "a still-held retry reuses its request");

  approved = true;
  assert.equal(await handlePreToolUse(heldBash("s-hold"), cfg), null);
  const prompt = await handlePermissionRequest({ ...heldBash("s-hold"), hook_event_name: "PermissionRequest" }, cfg);
  assert.equal(prompt.hookSpecificOutput, undefined, "Codex's own sandbox prompt is left to the person");
  assert.match(prompt.systemMessage, /approved this Bash call \(request d-1\)/);
  assert.equal(await settleHold(cfg, { ...heldBash("s-hold"), hook_event_name: "PostToolUse" }), "approved");
  assert.equal(await settleHold(cfg, { ...heldBash("s-hold"), hook_event_name: "PostToolUse" }), undefined);
});

test("an approval spent by a call that never finished does not carry over to a later run of the same call", async (t) => {
  let approved = true;
  const { handler, bundle } = holdBackend({
    "/iap/sdk/enforce": () =>
      approved
        ? [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation", metadata: { delegationId: "d-1" } }]
        : [200, { allowed: false, enforcementAction: "hold", reason: "hold:Bash#0" }],
    "/delegation/my-role": () => [200, { role: "member", limit: 5 }],
    "/delegation/request": () => [201, { delegationId: "d-2", status: "pending" }]
  });
  const server = await edges(t, bundle, handler);
  const cfg = await config(server, { userEmail: "dev@acme.test", agentId: "codex", mcpName: "codex" });
  await withPlan(cfg, "s-failed");
  assert.equal(await handlePreToolUse(heldBash("s-failed"), cfg), null);

  approved = false;
  await withPlan(cfg, "s-failed");
  const later = { ...heldBash("s-failed"), tool_use_id: "tu2" };
  const retry = await handlePreToolUse(later, cfg);
  assert.match(retry.hookSpecificOutput.permissionDecisionReason, /Approval request d-2 is waiting/);
  const prompt = await handlePermissionRequest({ ...later, hook_event_name: "PermissionRequest" }, cfg);
  assert.equal(prompt.hookSpecificOutput.decision.behavior, "deny");
  assert.equal(await settleHold(cfg, { ...later, hook_event_name: "PostToolUse" }), undefined);
});

test("a retry under the next turn's plan spends the approval filed under the earlier plan", async (t) => {
  let status = "pending";
  const { handler, calls, bundle } = holdBackend({
    "/iap/sdk/enforce": (all) =>
      all.at(-1).body.intent_token.plan_id === "plan-1" && status === "approved"
        ? [200, { allowed: true, enforcementAction: "allow", reason: "approved_delegation", metadata: { delegationId: "d-1" } }]
        : [200, { allowed: false, enforcementAction: "hold", reason: "hold:Bash#0" }],
    "/delegation/my-role": () => [200, { role: "member", limit: 5 }],
    "/delegation/request": () => [201, { delegationId: "d-1", status: "pending" }],
    "/delegation/d-1/status": () => [200, { status, delegationId: "d-1" }]
  });
  const server = await edges(t, bundle, handler);
  const cfg = await config(server, { userEmail: "dev@acme.test", agentId: "codex", mcpName: "codex" });
  await withPlan(cfg, "s-turns");
  await handlePreToolUse(heldBash("s-turns"), cfg);

  await withPlan(cfg, "s-turns", "plan-2");
  const pending = await handlePreToolUse(heldBash("s-turns"), cfg);
  assert.match(pending.hookSpecificOutput.permissionDecisionReason, /Approval request d-1 is waiting/);
  assert.equal(calls.filter((c) => c.route === "/delegation/request").length, 1, "no second request for the same call");

  status = "approved";
  await withPlan(cfg, "s-turns", "plan-3");
  assert.equal(await handlePreToolUse(heldBash("s-turns"), cfg), null);
  const plans = calls.filter((c) => c.route === "/iap/sdk/enforce").map((c) => c.body.intent_token.plan_id);
  assert.deepEqual(plans, ["plan-1", "plan-2", "plan-3", "plan-1"]);
  assert.equal(await settleHold(cfg, { ...heldBash("s-turns"), hook_event_name: "PostToolUse" }), "approved");
});

test("a held call is stopped when the approval check fails or the backend blocks it", async (t) => {
  for (const [answer, expected] of [
    [() => [500, {}], /approval check failed \(HTTP 500\)/],
    [() => [200, { allowed: false, enforcementAction: "block", message: "The intent token was issued to another agent." }], /issued to another agent/]
  ]) {
    const { handler, calls, bundle } = holdBackend({ "/iap/sdk/enforce": answer });
    const server = await edges(t, bundle, handler);
    const cfg = await config(server, { userEmail: "dev@acme.test" });
    await withPlan(cfg, "s-fail");
    const out = await handlePreToolUse(heldBash("s-fail"), cfg);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, expected);
    assert.equal(calls.filter((c) => c.route === "/delegation/request").length, 0);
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
