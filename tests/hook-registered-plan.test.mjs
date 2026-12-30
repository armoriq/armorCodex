import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { handlePreToolUse, handleSessionEnd, handleUserPromptSubmit } from "../plugins/armorcodex/scripts/lib/engine.mjs";
import { queueRevoke } from "../plugins/armorcodex/scripts/lib/keeper-session.mjs";
import {
  keepSessions,
  keeperLogin,
  recordPlan,
  runtimeSessionStore
} from "../plugins/armorcodex/scripts/lib/session-store.mjs";

import { signIn } from "./helpers/login.mjs";
import { planOf } from "./helpers/plan.mjs";

const requirePlugin = createRequire(new URL("../plugins/armorcodex/package.json", import.meta.url));
const { startStandIn } = requirePlugin("@armoriq/sdk/plugin/testing");
const { Client } = requirePlugin("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = requirePlugin("@modelcontextprotocol/sdk/client/stdio.js");
const SERVER = fileURLToPath(new URL("../plugins/armorcodex/scripts/policy-mcp.mjs", import.meta.url));

const LS = { action: "Bash", arguments: { command: "ls" } };
const PLAN = planOf("edit a file and list the folder", [LS, { action: "apply_patch", arguments: { command: { free: null } } }]);
const OTHER_PLAN = planOf("list files", [LS]);
const THIRD_PLAN = planOf("run the tests", [LS]);
const issued = () => ({
  status: 200,
  body: { success: true, jwt_token: "jwt-1", plan_id: "plan-1", expires_at: new Date(Date.now() + 3_600_000).toISOString() }
});

async function setup(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "armorcodex-hook-plan-"));
  const standIn = await startStandIn();
  t.after(() => standIn.close());
  const csrg = process.env.ARMORIQ_CSRG_URL;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  t.after(() => (csrg === undefined ? delete process.env.ARMORIQ_CSRG_URL : (process.env.ARMORIQ_CSRG_URL = csrg)));
  standIn.answer("policyBundle", () => ({ status: 200, body: { orgId: "org-1", agents: [] } }));
  const config = {
    mode: "enforce",
    dataDir,
    policyFile: path.join(dataDir, "policy.json"),
    runtimeFile: path.join(dataDir, "runtime.json"),
    backendEndpoint: standIn.url,
    proxyEndpoint: standIn.url,
    apiKey: "ak_test_hookplan000000000000000000",
    useSdkIntent: true,
    validitySeconds: 3600,
    timeoutMs: 2000,
    maxRetries: 0,
    verifySsl: true,
    llmId: "codex",
    mcpName: "codex",
    userId: "test-user",
    agentId: "test-agent",
    contextId: "default",
    intentRequired: true,
    auditEnabled: false,
    debug: false,
    sanitize: { maxChars: 2000, maxDepth: 4, maxKeys: 50, maxItems: 50 }
  };
  return { config, standIn, login: keeperLogin(config) };
}

const preToolUse = (config, sessionId, toolName = "Bash") =>
  handlePreToolUse(
    { hook_event_name: "PreToolUse", session_id: sessionId, tool_name: toolName, tool_input: { command: "ls" } },
    config
  );
const tokenRequests = (standIn) =>
  standIn.requests.filter((request) => request.route === "mint" || request.path === "/iap/sdk/token");
const sessionsOf = async (config) => JSON.parse(await readFile(config.runtimeFile, "utf8")).sessions;
const tokenFor = (plan, login, expiresAt) => ({
  generation: 4,
  lastActivityAt: Date.now(),
  login,
  state: {
    kind: "active",
    plan,
    token: { jwtToken: "jwt-old", planId: "plan-old", planHash: "h", expiresAt, plan },
    receivedAt: Date.now(),
    validitySeconds: 3600
  }
});

test("PreToolUse decides on the recorded plan while its token is pending and denies once the keeper refused it", async (t) => {
  const seed = (state) => async ({ config, login }) => {
    const store = runtimeSessionStore(config, login);
    const { generation } = await store.read("s1");
    assert.equal(await store.update("s1", generation, (record) => ({ ...record, state: state(record.state) })), true);
  };
  const minted = (answer) => async ({ config, standIn }) => {
    standIn.answer("mint", () => answer);
    await keepSessions(config);
    await keepSessions(config);
  };
  const overdue = seed((state) => ({ ...state, since: Date.now() - 61_000 }));
  const reanchorFails = (answer, ageFirst) => async (ctx) => {
    await minted(issued())(ctx);
    assert.equal(await recordPlan(ctx.config, "s1", OTHER_PLAN, ctx.login), "pending_reanchor");
    ctx.standIn.answer("reanchor", () => answer);
    if (ageFirst) await overdue(ctx);
    await keepSessions(ctx.config);
    assert.equal(ctx.standIn.requests.filter((request) => request.route === "reanchor").length, 1);
    if (ageFirst) return;
    await overdue(ctx);
    assert.match(await reason(ctx), notMoved);
    assert.equal(await recordPlan(ctx.config, "s1", THIRD_PLAN, ctx.login), "pending_reanchor");
    assert.match(await reason(ctx), notMoved);
    assert.equal(await recordPlan(ctx.config, "s1", PLAN, ctx.login), "pending_reanchor");
  };
  const reason = async ({ config }) => (await preToolUse(config, "s1"))?.hookSpecificOutput?.permissionDecisionReason ?? null;
  const notIssued = /has not issued this session's token within 60 s/;
  const notMoved = /has not moved this session's token to the new plan within 60 s/;
  const replanned = async (ctx) => {
    const register = (plan) => recordPlan(ctx.config, "s1", plan, ctx.login);
    ctx.standIn.answer("mint", () => ({ status: 503 }));
    await keepSessions(ctx.config);
    assert.equal(await reason(ctx), null);
    await overdue(ctx);
    assert.match(await reason(ctx), notIssued);
    assert.equal(await register(OTHER_PLAN), "pending");
    assert.match(await reason(ctx), notIssued);
    assert.equal(await register(PLAN), "pending");
    assert.match(await reason(ctx), notIssued);
    ctx.standIn.answer("mint", issued);
    await keepSessions(ctx.config);
    assert.equal(await reason(ctx), null);
    assert.equal(await register(THIRD_PLAN), "pending_reanchor");
  };
  const replannedAfterRefusal = async (ctx) => {
    await overdue(ctx);
    await minted({ status: 400, body: { message: "plan has no steps" } })(ctx);
    assert.equal(await recordPlan(ctx.config, "s1", OTHER_PLAN, ctx.login), "pending");
  };
  const PLAN_FORMAT = { status: 400, body: { error: "plan_format", path: "/steps", message: "steps must be an array" } };
  const register = /Register a new plan with register_intent_plan/;
  const ok = /Backend: no failed call recorded/;
  const rows = [
    ["pending", null, "pending", null, 0, ok],
    ["pending past the deadline", overdue, "pending", /has not issued this session's token within 60 s\..* or run `armor status`$/, 0, /Intent token: ArmorIQ has not issued/],
    ["a 400", minted({ status: 400, body: { message: "plan has no steps" } }), "refused", /refused to issue this session's token \(HTTP 400: plan has no steps\)\. Register/, 1, /no failed call recorded[^]*Intent token: ArmorIQ refused .*HTTP 400/],
    ["a plan the server refuses", minted(PLAN_FORMAT), "plan_refused", /refused this session's plan \(\/steps: steps must be an array\)\. Register/, 1, /no failed call recorded[^]*Intent token: ArmorIQ refused this session's plan/],
    ["a 401 with a reason", minted({ status: 401, body: { reason: "expired" } }), "refused", /key_rejected/, 1, /Backend: rejected the stored key \(401\)/],
    ["a 403 with no reason", minted({ status: 403, body: { message: "policy forbids" } }), "pending", null, 1, /Backend: unreachable/],
    ["a re-anchor that fails past the deadline", reanchorFails({ status: 503 }), "pending_reanchor", notMoved, 1, /Intent token: ArmorIQ has not moved/],
    ["a re-anchor refused past the deadline", reanchorFails({ status: 400, body: { reason: "plan_rejected" } }, true), "pending", notIssued, 1, /Intent token: ArmorIQ has not issued/],
    ["new plans while the mint is down, then a token", replanned, "pending_reanchor", null, 2, ok],
    ["a new plan after a refusal past the deadline", replannedAfterRefusal, "pending", notIssued, 1, /Intent token: ArmorIQ has not issued/],
    ["a 422", minted({ status: 422, body: { message: "unknown tool" } }), "refused", /\(HTTP 422: unknown tool\)/, 1, /no failed call recorded[^]*Intent token: ArmorIQ refused .*HTTP 422/],
    ["too large to sign", seed(() => ({ kind: "too_large", plan: PLAN, planHash: "h" })), "too_large", /plan because it is too large\. Register/, 0, /Intent token: ArmorIQ cannot sign/],
    ["revoked", seed(() => ({ kind: "revoked", at: 1 })), "revoked", /token was revoked\. Register/, 0, /Intent token: this session's ArmorIQ token was revoked/],
    ["an active token 5 s from expiry", seed(() => tokenFor(PLAN, "", Math.floor(Date.now() / 1000) + 5).state), "active", null, 0, ok]
  ];
  for (const [name, prepare, kind, denied, mints, status] of rows) {
    const ctx = await setup(t);
    assert.equal(await recordPlan(ctx.config, "s1", PLAN, ctx.login), "pending", name);
    await prepare?.(ctx);
    assert.equal((await runtimeSessionStore(ctx.config, ctx.login).read("s1")).state.kind, kind, name);
    const shown = await handleUserPromptSubmit({ session_id: "s1", prompt: "/armor status" }, ctx.config);
    assert.match(shown.reason, status, name);
    const output = await preToolUse(ctx.config, "s1");
    const reason = output?.hookSpecificOutput?.permissionDecisionReason ?? null;
    if (denied) assert.match(reason, denied, name);
    else assert.equal(reason, null, name);
    if (kind === "refused" && !/key_rejected/.test(reason)) assert.match(reason, register, name);
    assert.equal(tokenRequests(ctx.standIn).length, mints, name);
    assert.equal(await preToolUse({ ...ctx.config, mode: "monitor" }, "s1"), null, name);
  }
});

test("PreToolUse with no registered plan denies without asking for a token", async (t) => {
  const { config, standIn } = await setup(t);
  const output = await preToolUse(config, "s2");
  assert.deepEqual(tokenRequests(standIn), []);
  assert.equal(output?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /register_intent_plan/);
});

const minted = () => ({
  status: 200,
  body: {
    success: true,
    jwt_token: "jwt-1",
    plan_id: "plan-1",
    plan_hash: "hash-1",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    policy_validation: {
      validated: true,
      allowed_tools: ["Bash"],
      denied_tools: ["apply_patch"],
      denied_reasons: ["apply_patch: block:no-edits"],
      default_enforcement_action: "block"
    }
  }
});

test("the keeper mints a recorded plan once and PreToolUse enforces the token's plan check", async (t) => {
  const { config, standIn, login } = await setup(t);
  standIn.answer("mint", minted);
  await recordPlan(config, "s3", PLAN, login);
  await keepSessions(config);
  await keepSessions(config);
  assert.deepEqual(
    standIn.requests.filter((request) => request.route === "mint").map(({ body }) => [body.context_id, body.plan]),
    [["s3", PLAN]]
  );
  assert.equal(JSON.parse((await sessionsOf(config)).s3.intentTokenRaw).planId, "plan-1");
  assert.equal(await preToolUse(config, "s3"), null);
  const denied = await preToolUse(config, "s3", "apply_patch");
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /plan check denied apply_patch \(block:no-edits\)/);
});

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// regression: #403
test("a plan is minted and re-anchored with the prompt and turn it was registered in", async (t) => {
  const { config, standIn, login } = await setup(t);
  standIn.answer("mint", issued);
  standIn.answer("reanchor", ({ body }) => {
    const claims = { change: { class: ["SCOPE"] }, trigger: { turn: body.trigger.turn, req: body.trigger.request_sha256 } };
    return { status: 200, body: { delta: `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` } };
  });
  const turn = async (prompt, plan) => {
    await handleUserPromptSubmit({ session_id: "s-turns", prompt }, config);
    for (let registrations = 0; registrations < 2; registrations++) {
      await recordPlan(config, "s-turns", plan, login);
      await keepSessions(config);
    }
  };
  await turn("list the files", PLAN);
  await handleUserPromptSubmit({ session_id: "s-turns", prompt: "/armor status" }, config);
  await turn("now run the tests", OTHER_PLAN);
  await turn("again", OTHER_PLAN);
  const sent = standIn.requests.filter(({ route }) => route === "mint" || route === "reanchor");
  assert.deepEqual(sent.map(({ route, body }) => [route, body.plan ?? body.newPlan, body.trigger]), [
    ["mint", PLAN, { turn: 1, request_sha256: sha256("list the files") }],
    ["reanchor", OTHER_PLAN, { turn: 2, request_sha256: sha256("now run the tests") }],
    ["reanchor", OTHER_PLAN, { turn: 3, request_sha256: sha256("again") }]
  ]);
});

// regression: #403
test("a session with a plan from an older version drops it and its token on the first call", async (t) => {
  const { config, login } = await setup(t);
  const old = { steps: [{ action: "Bash", tool: "Bash", mcp: "codex", metadata: {} }], metadata: { goal: "list" } };
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const session = { turn: 4, plan: old, intentTokenRaw: "{}", expiresAt, planCheck: null, keeper: tokenFor(old, login, expiresAt) };
  await writeFile(config.runtimeFile, JSON.stringify({ sessions: { "s-old": { ...session, updatedAt: expiresAt - 3600 } } }));
  const denied = await preToolUse(config, "s-old");
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /older ArmorCodex wrote.*Call register_intent_plan/);
  assert.deepEqual(Object.keys((await sessionsOf(config))["s-old"]).sort(), ["turn", "updatedAt"]);
  assert.deepEqual((await queuedRevokes(config)).map((line) => line.token.jwtToken), ["jwt-old"]);
  await recordPlan(config, "s-old", PLAN, login);
  assert.equal(await preToolUse(config, "s-old"), null);
});

// regression: #403
test("a plan registered in a session that still holds an older version's token is minted, not re-anchored onto it", async (t) => {
  const { config, login } = await setup(t);
  const old = { steps: [{ action: "Bash", tool: "Bash", mcp: "codex", metadata: {} }], metadata: { goal: "list" } };
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  await writeFile(config.runtimeFile, JSON.stringify({ sessions: { "s-old": { plan: old, expiresAt, keeper: tokenFor(old, login, expiresAt), updatedAt: expiresAt - 3600 } } }));
  assert.equal(await recordPlan(config, "s-old", PLAN, login), "pending");
  assert.deepEqual((await queuedRevokes(config)).map((line) => line.token.jwtToken), ["jwt-old"]);
});

test("a mint that outlasts the request timeout is cut off and the next session still gets its token", async (t) => {
  const { config, standIn, login } = await setup(t);
  config.timeoutMs = 200;
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  standIn.answer("mint", ({ body }) => {
    if (body.context_id === "s-hung") mock.timers.tick(config.timeoutMs);
    return issued();
  });
  await recordPlan(config, "s-hung", PLAN, login);
  await recordPlan(config, "s-next", PLAN, login);
  await keepSessions(config);
  const sessions = await sessionsOf(config);
  assert.deepEqual([sessions["s-hung"].keeper.state.kind, sessions["s-next"].keeper.state.kind], ["pending", "active"]);
  assert.deepEqual(tokenRequests(standIn).map(({ body }) => body.context_id), ["s-hung", "s-next"]);
});

test("registering a plan settles the session's keeper record", async (t) => {
  const hour = Math.floor(Date.now() / 1000) + 3600;
  const rows = [
    ["no record yet", () => undefined, "pending", "", 0],
    ["the same plan active and idle past a token lifetime", (login) => ({ ...tokenFor(PLAN, login, hour), lastActivityAt: 0 }), "active", "jwt-old", 0],
    ["an active token on another plan", (login) => tokenFor(OTHER_PLAN, login, hour), "pending_reanchor", "", 0],
    ["a revoked session on the same plan", (login) => ({ generation: 3, lastActivityAt: 0, login, state: { kind: "revoked", at: 1 } }), "revoked", "", 0],
    ["a revoked session on another plan", (login) => ({ generation: 3, lastActivityAt: 0, login, state: { kind: "revoked", at: 1 }, plan: OTHER_PLAN }), "pending", "", 0],
    ["a live token from another login", () => tokenFor(OTHER_PLAN, "other-login", hour), "pending", "", 1],
    ["an expired token from another login", () => tokenFor(OTHER_PLAN, "other-login", 1), "pending", "", 0]
  ];
  for (const [name, seed, kind, tokenRaw, revokes] of rows) {
    const { config, login } = await setup(t);
    const keeper = seed(login);
    if (keeper) {
      const { plan = keeper.state.plan ?? PLAN, ...record } = keeper;
      const session = { plan, intentTokenRaw: "x", updatedAt: Math.floor(Date.now() / 1000), keeper: record };
      await writeFile(config.runtimeFile, JSON.stringify({ sessions: { s4: session } }));
    }
    assert.equal(await recordPlan(config, "s4", PLAN, login), kind, name);
    const session = (await sessionsOf(config)).s4;
    assert.deepEqual(
      [session.plan, session.intentTokenRaw && JSON.parse(session.intentTokenRaw).jwtToken, session.keeper.login, session.keeper.state.kind],
      [PLAN, tokenRaw, login, kind],
      name
    );
    const queued = await readFile(path.join(config.dataDir, "revoke-requests.jsonl"), "utf8").catch(() => "");
    const lines = queued.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => [line.login, line.token.jwtToken]), revokes ? [["other-login", "jwt-old"]] : [], name);
    const since = Date.now() - config.validitySeconds * 1000;
    assert.deepEqual(await runtimeSessionStore(config, login).activeSessions(since), ["s4"], name);
  }
});

test("the session store writes at the generation it read and serves only its own login", async (t) => {
  const { config, login } = await setup(t);
  await recordPlan(config, "s5", PLAN, login);
  const store = runtimeSessionStore(config, login);
  const { generation } = await store.read("s5");
  assert.equal(await store.update("s5", generation, (record) => record), true);
  assert.equal(await store.update("s5", generation, (record) => record), false);
  assert.deepEqual(await store.activeSessions(0), ["s5"]);
  const other = runtimeSessionStore(config, "other-login");
  assert.equal(await other.read("s5"), null);
  assert.deepEqual(await other.activeSessions(0), []);
  assert.equal(await other.update("s5", generation + 1, (record) => record), false);
});

test("one live process holds the keeper lease and a dead holder's lease is taken over", async (t) => {
  const { config, login } = await setup(t);
  const store = runtimeSessionStore(config, login);
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.equal(await store.keeperLease(deadPid, 60_000), true);
  const taken = await Promise.all([store.keeperLease(process.pid, 60_000), store.keeperLease(process.ppid, 60_000)]);
  assert.equal(taken.filter(Boolean).length, 1);
});

const queuedRevokes = async (config) =>
  (await readFile(path.join(config.dataDir, "revoke-requests.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("SessionEnd queues its live token's revoke under the token's login and the keeper sends only its own", async (t) => {
  const { config, standIn, login } = await setup(t);
  const hour = Math.floor(Date.now() / 1000) + 3600;
  const updatedAt = Math.floor(Date.now() / 1000);
  const sessions = {
    ours: { plan: PLAN, updatedAt, keeper: tokenFor(PLAN, login, hour) },
    theirs: { plan: PLAN, updatedAt, keeper: tokenFor(PLAN, "other-login", hour) },
    expired: { plan: PLAN, updatedAt, keeper: tokenFor(PLAN, login, updatedAt - 1) }
  };
  await writeFile(config.runtimeFile, JSON.stringify({ sessions }));
  for (const id of Object.keys(sessions)) {
    assert.equal(await handleSessionEnd({ hook_event_name: "SessionEnd", session_id: id }, config), null);
  }
  assert.deepEqual(await sessionsOf(config), {});
  assert.deepEqual((await queuedRevokes(config)).map((line) => line.login), [login, "other-login"]);
  assert.deepEqual(standIn.requests, []);
  await keepSessions(config);
  assert.deepEqual(
    standIn.requests.filter((request) => request.route === "revoke").map(({ body }) => [body.token, body.planId, body.reason, body.cascade]),
    [["jwt-old", "plan-old", "armorcodex:session-ended", false]]
  );
  assert.deepEqual((await queuedRevokes(config)).map((line) => line.login), ["other-login"]);
});

test("the keeper leaves a live process's revoke claim alone and takes over a dead one's", async (t) => {
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const [owner, pid, revokes, queue, claimLeft] of [
    ["live", process.ppid, 0, [], true],
    ["dead", deadPid, 1, ["other-login"], false]
  ]) {
    const { config, standIn, login } = await setup(t);
    const token = { jwtToken: "jwt-old", planId: "plan-old", expiresAt: Math.floor(Date.now() / 1000) + 3600 };
    await queueRevoke(config, token, "armorcodex:session-ended", login);
    await queueRevoke(config, token, "armorcodex:session-ended", "other-login");
    const claim = path.join(config.dataDir, `revoke-requests.jsonl.taken-${pid}-1`);
    await rename(path.join(config.dataDir, "revoke-requests.jsonl"), claim);
    await keepSessions(config);
    assert.equal(standIn.requests.filter((request) => request.route === "revoke").length, revokes, owner);
    assert.deepEqual((await queuedRevokes(config)).map((line) => line.login), queue, owner);
    assert.equal(await stat(claim).then(() => true, () => false), claimLeft, owner);
  }
});

test("the policy server asks the keeper for a token as soon as a plan is registered", async (t) => {
  const standIn = await startStandIn();
  const home = await mkdtemp(path.join(os.tmpdir(), "armorcodex-register-tick-"));
  t.after(() => standIn.close());
  signIn(home, { backend: standIn.url, apiKey: "ak_test_registertick00000000000000" });
  const mint = new Promise((resolve) => standIn.answer("mint", (request) => (resolve(request), minted())));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      HOME: home,
      TMPDIR: os.tmpdir(),
      ARMORCODEX_DATA_DIR: path.join(home, "data"),
      BACKEND_ENDPOINT: standIn.url,
      ARMORCODEX_PROXY_ENDPOINT: standIn.url,
      ARMORIQ_CSRG_URL: standIn.url
    },
    stderr: "pipe"
  });
  const client = new Client({ name: "register-tick-test", version: "0.0.0" });
  await client.connect(transport);
  t.after(() => client.close());
  const result = await client.callTool({
    name: "register_intent_plan",
    arguments: { goal: "list files", steps: [LS] },
    _meta: { sessionId: "s-tick" }
  });
  assert.match(result.content[0].text, /asks ArmorIQ for its token in the background/);
  assert.equal((await mint).body.context_id, "s-tick");
});
