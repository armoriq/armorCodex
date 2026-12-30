import { nowEpochSeconds } from "./common.mjs";
import { readJson, withFileLock, writeJson } from "./fs-store.mjs";

const MAX_SESSION_AGE_SECONDS = 60 * 60 * 24;
const TURN_KEPT_SECONDS = 60 * 60 * 24 * 30;
const loaded = new WeakMap();

export async function loadRuntimeState(runtimeFilePath) {
  const initial = { sessions: {}, discoveredTools: [] };
  const raw = await readJson(runtimeFilePath, initial);
  const sessions = raw && typeof raw === "object" && raw.sessions && typeof raw.sessions === "object"
    ? raw.sessions
    : {};
  const discoveredTools = Array.isArray(raw?.discoveredTools)
    ? raw.discoveredTools
    : [];
  return remember({ sessions, discoveredTools });
}

function remember(state) {
  loaded.set(state, structuredClone({ sessions: state.sessions, discoveredTools: getDiscoveredTools(state) }));
  return state;
}

export function getSession(runtimeState, sessionId) {
  if (!sessionId) {
    return undefined;
  }
  return runtimeState.sessions[sessionId];
}

export function upsertSession(runtimeState, sessionId, patch) {
  const prev = getSession(runtimeState, sessionId) || {};
  runtimeState.sessions[sessionId] = {
    ...prev,
    ...patch,
    updatedAt: nowEpochSeconds()
  };
  return runtimeState.sessions[sessionId];
}

const POST_EXPIRY_GRACE_SECONDS = 60 * 60;

// A resumed Codex session keeps its id, so its turn count has to outlive the rest of the record.
export function endSession(runtimeState, sessionId) {
  const { turn, updatedAt } = runtimeState.sessions[sessionId] ?? {};
  if (turn) runtimeState.sessions[sessionId] = { turn, updatedAt };
  else delete runtimeState.sessions[sessionId];
}

export function pruneSessions(runtimeState) {
  const now = nowEpochSeconds();
  for (const [sessionId, session] of Object.entries(runtimeState.sessions)) {
    const updatedAt = Number.isFinite(session.updatedAt) ? session.updatedAt : 0;
    if (now - updatedAt > TURN_KEPT_SECONDS) {
      delete runtimeState.sessions[sessionId];
      continue;
    }
    if (now - updatedAt > MAX_SESSION_AGE_SECONDS) {
      endSession(runtimeState, sessionId);
      continue;
    }
    const expiresAt = Number.isFinite(session.expiresAt) ? session.expiresAt : 0;
    if (expiresAt > 0 && now - expiresAt > POST_EXPIRY_GRACE_SECONDS) {
      // The token is of no use any more. The plan, its expiry and the turn count still decide.
      const { keeper: _keeper, planCheck: _planCheck, ...rest } = session;
      runtimeState.sessions[sessionId] = { ...rest, intentTokenRaw: "" };
    }
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function mergedFields(base = {}, ours, disk) {
  if (disk === undefined) return ours;
  const out = { ...disk };
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours)])) {
    if (same(ours[key], base[key])) continue;
    if (ours[key] === undefined) delete out[key];
    else out[key] = ours[key];
  }
  return out;
}

function merged(ours, disk) {
  const base = loaded.get(ours);
  if (!base) return ours;
  const sessions = { ...disk.sessions };
  for (const id of new Set([...Object.keys(base.sessions), ...Object.keys(ours.sessions)])) {
    if (same(ours.sessions[id], base.sessions[id])) continue;
    if (ours.sessions[id] === undefined) delete sessions[id];
    else sessions[id] = mergedFields(base.sessions[id], ours.sessions[id], disk.sessions[id]);
  }
  const known = new Set([...base.discoveredTools, ...disk.discoveredTools].map((t) => t.toLowerCase()));
  const added = getDiscoveredTools(ours).filter((t) => !known.has(t.toLowerCase()));
  return { sessions, discoveredTools: [...disk.discoveredTools, ...added] };
}

export async function saveRuntimeState(runtimeFilePath, runtimeState) {
  await updateRuntimeLocked(runtimeFilePath, (state) => merged(runtimeState, state));
  remember(runtimeState);
}

export async function updateRuntimeLocked(runtimeFilePath, change) {
  await withFileLock(`${runtimeFilePath}.lock`, async () => {
    const current = await loadRuntimeState(runtimeFilePath);
    const state = (await change(current)) ?? current;
    pruneSessions(state);
    await writeJson(runtimeFilePath, state);
  });
}

export function upsertDiscoveredTool(runtimeState, toolName) {
  if (!toolName || typeof toolName !== "string") return;
  const name = toolName.trim();
  if (!name) return;
  if (!Array.isArray(runtimeState.discoveredTools)) {
    runtimeState.discoveredTools = [];
  }
  const normalized = name.toLowerCase();
  const existing = runtimeState.discoveredTools.map((t) => t.toLowerCase());
  if (!existing.includes(normalized)) {
    runtimeState.discoveredTools.push(name);
  }
}

export function getDiscoveredTools(runtimeState) {
  return Array.isArray(runtimeState?.discoveredTools)
    ? runtimeState.discoveredTools
    : [];
}

