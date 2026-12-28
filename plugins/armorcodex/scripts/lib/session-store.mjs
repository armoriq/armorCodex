import { appendFile } from "node:fs/promises";
import path from "node:path";
import { noteOutcome } from "./backend-posture.mjs";
import { nowEpochSeconds } from "./common.mjs";
import { edgeFor, plugin } from "./edge.mjs";
import { PRIVATE_FILE_MODE, ensurePrivateDir, isAlive, readJson, withFileLock, writeJson } from "./fs-store.mjs";
import { csrgIntentPolicy, extractAllowedActions } from "./intent.mjs";
import { loadRuntimeState, updateRuntimeLocked } from "./runtime-state.mjs";

const SETTLED = new Set(["pending", "active", "pending_reanchor", "too_large"]);

export function keeperLogin(config) {
  if (!config.useSdkIntent || !config.apiKey) return null;
  const edge = edgeFor(config, { inProcessHook: false });
  return edge.kind === "ready" ? edge.loginTag : null;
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
        const keeper = { ...next(structuredClone(session.keeper)), login, generation: expectedGeneration + 1 };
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
  if (state?.kind === "active" || state?.kind === "pending_reanchor") {
    return { ...record, state: plugin().toPendingReanchor(state, plan) };
  }
  const mint = { policy: csrgIntentPolicy(policyHash) };
  return { ...record, state: { kind: "pending", plan, planHash, attempts: 0, nextAttemptAt: 0, mint } };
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

export async function keepSessions(config) {
  const login = keeperLogin(config);
  if (!login) return;
  const errors = await plugin()
    .tick({
      store: runtimeSessionStore(config, login),
      edge: edgeFor(config, { inProcessHook: false }),
      userId: config.userId,
      agentId: config.agentId,
      validitySeconds: config.validitySeconds
    })
    .catch((error) => [error]);
  for (const error of errors) noteOutcome(config, error);
}
