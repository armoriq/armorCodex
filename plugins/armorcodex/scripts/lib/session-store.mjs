import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { noteOutcome } from "./backend-posture.mjs";
import { nowEpochSeconds } from "./common.mjs";
import { edgeFor, plugin } from "./edge.mjs";
import { isAlive, readJson, readNdjsonLines, renameIfExists, withFileLock, writeJson } from "./fs-store.mjs";
import { holdsOldPlan } from "./intent.mjs";
import { REVOKE_QUEUE, keeperRequest, queueRevoke } from "./keeper-session.mjs";
import { loadRuntimeState, updateRuntimeLocked } from "./runtime-state.mjs";

export const PENDING_DEADLINE_MS = 60_000;
const NOT_REFUSALS = new Set([402, 408, 429]);

export function keeperLogin(config) {
  if (!config.useSdkIntent || !config.apiKey) return null;
  const edge = edgeFor(config, { inProcessHook: false });
  return edge.kind === "ready" ? edge.loginTag : null;
}

const WAITING = new Set(["pending", "pending_reanchor"]);
function stamped(state, previous) {
  if (state.kind === "active" || state.since) return state;
  const since = previous?.since ?? (WAITING.has(state.kind) ? Date.now() : undefined);
  return since ? { ...state, since } : state;
}

function withKeeperState(session) {
  const state = session.keeper.state;
  if (state.kind === "active") {
    return {
      ...session,
      intentTokenRaw: JSON.stringify(state.token),
      plan: state.plan,
      expiresAt: state.token.expiresAt,
      planCheck: state.token.planCheck ?? null
    };
  }
  const { expiresAt: _expiresAt, planCheck: _planCheck, ...rest } = session;
  const plan = state.plan ?? session.plan;
  return { ...rest, intentTokenRaw: "", ...(plan ? { plan } : {}) };
}

export function runtimeSessionStore(config, login) {
  const file = config.runtimeFile;
  const leaseFile = path.join(config.dataDir, "keeper.lease");
  const ours = (session) => Boolean(login) && session?.keeper?.login === login;
  return {
    async read(sessionId) {
      const session = (await loadRuntimeState(file)).sessions[sessionId];
      return ours(session) ? structuredClone(session.keeper) : null;
    },

    async update(sessionId, expectedGeneration, next) {
      if (!login) return false;
      let applied = false;
      await updateRuntimeLocked(file, (state) => {
        const session = state.sessions[sessionId] ?? {};
        if ((ours(session) ? session.keeper.generation : 0) !== expectedGeneration) return;
        const moved = next(structuredClone(session.keeper));
        const keeper = { ...moved, state: stamped(moved.state, session.keeper?.state), login, generation: expectedGeneration + 1 };
        state.sessions[sessionId] = { ...withKeeperState({ ...session, keeper }), updatedAt: nowEpochSeconds() };
        applied = true;
      });
      return applied;
    },

    async activeSessions(since) {
      const { sessions } = await loadRuntimeState(file);
      return Object.keys(sessions).filter((id) => ours(sessions[id]) && sessions[id].keeper.lastActivityAt >= since);
    },

    keeperLease(pid, ttlMs) {
      return withFileLock(`${leaseFile}.lock`, async () => {
        const held = await readJson(leaseFile, null);
        if (held?.pid !== pid && held?.until > Date.now() && isAlive(held.pid)) return false;
        await writeJson(leaseFile, { pid, until: Date.now() + ttlMs });
        return true;
      });
    }
  };
}

const unexpired = (token) => Number(token?.expiresAt) > nowEpochSeconds();

async function recordLocalPlan(config, sessionId, plan) {
  let replaced;
  await updateRuntimeLocked(config.runtimeFile, (state) => {
    const { keeper, expiresAt: _expiresAt, planCheck: _planCheck, ...session } = state.sessions[sessionId] ?? {};
    replaced = keeper;
    state.sessions[sessionId] = { ...session, plan, intentTokenRaw: "", updatedAt: nowEpochSeconds() };
  });
  return replaced;
}

export async function dropOldPlan(config, sessionId, session) {
  if (!holdsOldPlan(session)) return false;
  let dropped;
  await updateRuntimeLocked(config.runtimeFile, (state) => {
    const current = state.sessions[sessionId];
    if (!holdsOldPlan(current)) return;
    const { plan: _plan, intentTokenRaw: _token, expiresAt: _expiresAt, planCheck: _planCheck, keeper, ...rest } = current;
    dropped = keeper;
    state.sessions[sessionId] = rest;
  });
  if (unexpired(dropped?.state?.token)) await queueRevoke(config, dropped.state.token, REPLACED, dropped.login);
  return true;
}

const REGISTER_ATTEMPTS = 3;
const REPLACED = "armorcodex:session-replaced";

export async function recordPlan(config, sessionId, plan, login) {
  if (!login) {
    const replaced = await recordLocalPlan(config, sessionId, plan);
    if (unexpired(replaced?.state?.token)) {
      await queueRevoke(config, replaced.state.token, REPLACED, replaced.login);
    }
    return null;
  }
  await dropOldPlan(config, sessionId, (await loadRuntimeState(config.runtimeFile)).sessions[sessionId]);
  const store = runtimeSessionStore(config, login);
  for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
    const session = (await loadRuntimeState(config.runtimeFile)).sessions[sessionId];
    const generation = session?.keeper?.login === login ? session.keeper.generation : 0;
    const request = keeperRequest(session, plan, login);
    let replaced;
    const applied = await store.update(sessionId, generation, (current) => {
      replaced = current?.login === login ? undefined : current;
      return request ?? { ...current, lastActivityAt: Date.now() };
    });
    if (!applied) continue;
    if (unexpired(replaced?.state?.token)) {
      await queueRevoke(config, replaced.state.token, REPLACED, replaced.login);
    }
    return (request ?? session.keeper).state.kind;
  }
  throw new Error("the session's keeper record kept changing; register the plan again");
}

async function takeRevokeClaims(config) {
  const prefix = `${REVOKE_QUEUE}.taken-`;
  const claimName = (suffix) => path.join(config.dataDir, `${prefix}${process.pid}-${Date.now()}-${suffix}`);
  const fresh = claimName("queue");
  const taken = (await renameIfExists(path.join(config.dataDir, REVOKE_QUEUE), fresh)) ? [fresh] : [];
  for (const name of await readdir(config.dataDir).catch(() => [])) {
    const owner = Number(name.slice(prefix.length).split("-")[0]);
    if (!name.startsWith(prefix) || owner === process.pid || isAlive(owner)) continue;
    const adopted = claimName(name.slice(prefix.length));
    if (await renameIfExists(path.join(config.dataDir, name), adopted)) taken.push(adopted);
  }
  return taken;
}

async function sendQueuedRevokes(config, login, edge) {
  const ctx = { transport: edge.backgroundTransport() };
  for (const claim of await takeRevokeClaims(config)) {
    const live = (await readNdjsonLines(claim)).filter((line) => unexpired(line.token));
    for (const line of live) {
      if (line.login === login) {
        await plugin().revoke(ctx, line.token, line.reason, { cascade: false }).catch(() => undefined);
      } else {
        await queueRevoke(config, line.token, line.reason, line.login);
      }
    }
    await rm(claim, { force: true });
  }
}

const REFUSALS = new Set(["InvalidTokenException", "IntentReanchorException"]);
const refusedStatus = (error) => {
  const status = REFUSALS.has(error?.name) ? error.statusCode : null;
  // A 401 or 403 with no code came from something in front of ArmorIQ.
  if ((status === 401 || status === 403) && !error.error) return null;
  return Number.isInteger(status) && status >= 400 && status < 500 && !NOT_REFUSALS.has(status) ? status : null;
};

const refusalReason = (error) => error.message.replace(/^Token issuance failed:\s*/, "");

async function settleRefusal(store, sessionId, before, errors) {
  const refusal = errors.find((error) => refusedStatus(error) && error.statusCode !== 413);
  if (!refusal || before?.state.kind !== "pending") return;
  const record = await store.read(sessionId);
  const state = record?.state;
  if (state?.kind !== "pending" || state.planHash !== before.state.planHash || state.attempts <= before.state.attempts) return;
  const refused = { kind: "refused", plan: state.plan, planHash: state.planHash, status: refusal.statusCode, reason: refusalReason(refusal) };
  await store.update(sessionId, record.generation, (current) => ({ ...current, state: refused }));
}

function boundedEdge(edge, timeoutMs) {
  const request = (route, opts = {}) => edge.request(route, "command", { ...opts, timeoutMs });
  return { ...edge, backgroundTransport: () => ({ request }) };
}

export async function keepSessions(config) {
  const login = keeperLogin(config);
  if (!login) return;
  const store = runtimeSessionStore(config, login);
  const edge = boundedEdge(edgeFor(config, { inProcessHook: false }), config.timeoutMs);
  for (const sessionId of await store.activeSessions(0)) {
    const before = await store.read(sessionId);
    const errors = await plugin()
      .tick({
        store: { ...store, activeSessions: async (since) => (await store.activeSessions(since)).filter((id) => id === sessionId) },
        edge,
        userId: config.userId,
        agentId: config.agentId,
        validitySeconds: config.validitySeconds
      })
      .catch((error) => [error]);
    for (const error of errors) {
      const status = refusedStatus(error);
      if (!status || status === 401) noteOutcome(config, status ? { status } : error);
    }
    await settleRefusal(store, sessionId, before, errors);
  }
  await sendQueuedRevokes(config, login, edge);
}

export function keeperProblem(keeper, now = Date.now()) {
  const state = keeper?.state;
  const register = "Register a new plan with register_intent_plan, then retry the tool";
  const background = "It is still requested in the background; retry the tool once it arrives, or run `armor status`";
  const overdue = (what) =>
    now - (state.since ?? keeper.lastActivityAt ?? 0) > PENDING_DEADLINE_MS
      ? `ArmorIQ has not ${what} within ${PENDING_DEADLINE_MS / 1000} s. ${background}`
      : null;
  const why = {
    refused: () => `ArmorIQ refused to issue this session's token (HTTP ${state.status}: ${state.reason}). ${register}`,
    plan_refused: () => `ArmorIQ refused this session's plan (${state.path}: ${state.message}). ${register}`,
    too_large: () => `ArmorIQ cannot sign this session's plan because it is too large. ${register}`,
    revoked: () => `this session's ArmorIQ token was revoked. ${register}`,
    pending: () => overdue("issued this session's token"),
    pending_reanchor: () => overdue("moved this session's token to the new plan")
  }[state?.kind]?.();
  return why ?? null;
}

export function keeperBlockReason(keeper, toolName) {
  const why = keeperProblem(keeper);
  return why ? `ArmorCodex blocked ${toolName}: ${why}` : null;
}
