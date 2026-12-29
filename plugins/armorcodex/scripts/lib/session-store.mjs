import { appendFile } from "node:fs/promises";
import path from "node:path";
import { noteOutcome } from "./backend-posture.mjs";
import { nowEpochSeconds } from "./common.mjs";
import { edgeFor, plugin } from "./edge.mjs";
import { PRIVATE_FILE_MODE, ensurePrivateDir, isAlive, readJson, withFileLock, writeJson } from "./fs-store.mjs";
import { csrgIntentPolicy, extractAllowedActions } from "./intent.mjs";
import { loadRuntimeState, updateRuntimeLocked } from "./runtime-state.mjs";

const SETTLED = new Set(["pending", "active", "pending_reanchor", "too_large"]);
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

function withKeeperToken(session) {
  const state = session.keeper.state;
  if (state.kind !== "active") return session;
  return {
    ...session,
    intentTokenRaw: JSON.stringify(state.token),
    plan: state.plan,
    allowedActions: [...extractAllowedActions(state.plan)],
    expiresAt: state.token.expiresAt,
    planCheck: state.token.planCheck ?? null
  };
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
      let applied = false;
      await updateRuntimeLocked(file, (state) => {
        const session = state.sessions[sessionId];
        if (!ours(session) || session.keeper.generation !== expectedGeneration) return;
        const moved = next(structuredClone(session.keeper));
        const keeper = { ...moved, state: stamped(moved.state, session.keeper.state), login, generation: expectedGeneration + 1 };
        state.sessions[sessionId] = withKeeperToken({ ...session, keeper });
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

const settledOn = (current, plan, login) =>
  current?.login === login &&
  SETTLED.has(current.state?.kind) &&
  plugin().planHashOf(current.state.plan) === plugin().planHashOf(plan);

function keeperFor(current, plan, login, policyHash) {
  const kept = current?.login === login ? current : undefined;
  const state = kept?.state;
  const planHash = plugin().planHashOf(plan);
  const record = { ...kept, generation: (current?.generation ?? 0) + 1, lastActivityAt: Date.now(), login };
  const since = state?.kind === "active" ? Date.now() : (state?.since ?? Date.now());
  if (state?.kind === "active" || state?.kind === "pending_reanchor") {
    return { ...record, state: { ...plugin().toPendingReanchor(state, plan), since } };
  }
  const mint = { policy: csrgIntentPolicy(policyHash) };
  return { ...record, state: { kind: "pending", plan, planHash, attempts: 0, nextAttemptAt: 0, since, mint } };
}

async function queueRevoke(config, token, login) {
  await ensurePrivateDir(config.dataDir);
  const line = { token, reason: "the session was registered under another login", ...(login ? { login } : {}) };
  await appendFile(path.join(config.dataDir, "revoke-requests.jsonl"), `${JSON.stringify(line)}\n`, {
    mode: PRIVATE_FILE_MODE
  });
}

const unexpired = (state) => Number(state?.token?.expiresAt) > nowEpochSeconds();

export async function recordPlan(config, sessionId, plan, { login, policyHash }) {
  let kind = null;
  await updateRuntimeLocked(config.runtimeFile, async (state) => {
    const session = state.sessions[sessionId] ?? {};
    const current = session.keeper;
    if (login && settledOn(current, plan, login)) {
      kind = current.state.kind;
      const keeper = { ...current, lastActivityAt: Date.now() };
      state.sessions[sessionId] = { ...session, updatedAt: nowEpochSeconds(), keeper };
      return;
    }
    const keeper = login ? keeperFor(current, plan, login, policyHash) : undefined;
    kind = keeper?.state.kind ?? null;
    if (current && current.login !== login && unexpired(current.state)) {
      await queueRevoke(config, current.state.token, current.login);
    }
    const next = { ...session, plan, allowedActions: [...extractAllowedActions(plan)], intentTokenRaw: "" };
    delete next.expiresAt;
    delete next.planCheck;
    delete next.keeper;
    state.sessions[sessionId] = { ...next, updatedAt: nowEpochSeconds(), ...(keeper ? { keeper } : {}) };
  });
  return kind;
}

const refusedStatus = (error) => {
  const status = error?.name === "InvalidTokenException" ? error.status : null;
  return Number.isInteger(status) && status >= 400 && status < 500 && !NOT_REFUSALS.has(status) ? status : null;
};

const refusalReason = (error) => error.message.replace(/^Token issuance failed:\s*/, "");

async function settleRefusal(store, sessionId, before, errors) {
  const refusal = errors.find((error) => refusedStatus(error) && error.status !== 413);
  if (!refusal || before?.state.kind !== "pending") return;
  const record = await store.read(sessionId);
  const state = record?.state;
  if (state?.kind !== "pending" || state.planHash !== before.state.planHash || state.attempts <= before.state.attempts) return;
  const refused = { kind: "refused", plan: state.plan, planHash: state.planHash, status: refusal.status, reason: refusalReason(refusal) };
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
      if (!refusedStatus(error) || error.status === 401) noteOutcome(config, error);
    }
    await settleRefusal(store, sessionId, before, errors);
  }
}

export function keeperProblem(keeper, now = Date.now()) {
  const state = keeper?.state;
  const register = "Register a new plan with register_intent_plan, then retry the tool";
  const background = "It is still requested in the background; retry the tool once it arrives, or run /armor status";
  const overdue = (what) =>
    now - (state.since ?? keeper.lastActivityAt ?? 0) > PENDING_DEADLINE_MS
      ? `ArmorIQ has not ${what} within ${PENDING_DEADLINE_MS / 1000} s. ${background}`
      : null;
  const why = {
    refused: () => `ArmorIQ refused to issue this session's token (HTTP ${state.status}: ${state.reason}). ${register}`,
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
