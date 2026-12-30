import { appendFile } from "node:fs/promises";
import path from "node:path";
import { plugin } from "./edge.mjs";
import { PRIVATE_FILE_MODE, ensurePrivateDir } from "./fs-store.mjs";

export const REVOKE_QUEUE = "revoke-requests.jsonl";

const TOKEN_ON_ITS_WAY = new Set(["pending", "active", "pending_reanchor"]);
const NEEDS_ANOTHER_PLAN = new Set(["too_large", "plan_refused", "revoked"]);

function settled(session, state, planHash, trigger) {
  const plan = state?.kind === "revoked" ? session.plan : state?.plan;
  if (!plan || plugin().planHashOf(plan) !== planHash) return false;
  if (NEEDS_ANOTHER_PLAN.has(state.kind)) return true;
  const sent = state.mint?.trigger;
  return (
    TOKEN_ON_ITS_WAY.has(state.kind) && sent?.turn === trigger?.turn && sent?.request_sha256 === trigger?.request_sha256
  );
}

export function keeperRequest(session, plan, login) {
  const kept = session?.keeper?.login === login ? session.keeper : undefined;
  const state = kept?.state;
  const planHash = plugin().planHashOf(plan);
  const trigger = plugin().messageTrigger({ userMessage: session?.lastPrompt, turn: session?.turn });
  if (settled(session, state, planHash, trigger)) return null;
  const record = { ...kept, lastActivityAt: Date.now(), login };
  const since = state?.kind === "active" ? Date.now() : (state?.since ?? Date.now());
  const mint = trigger ? { mint: { trigger } } : {};
  if (state?.kind === "active" || state?.kind === "pending_reanchor") {
    return { ...record, state: { ...plugin().toPendingReanchor(state, plan), ...mint, since } };
  }
  return { ...record, state: { kind: "pending", plan, planHash, attempts: 0, nextAttemptAt: 0, since, ...mint } };
}

export async function queueRevoke(config, token, reason, login) {
  const line = {
    token: { jwtToken: token.jwtToken, planId: token.planId, expiresAt: token.expiresAt },
    reason,
    ...(login ? { login } : {})
  };
  await ensurePrivateDir(config.dataDir);
  await appendFile(path.join(config.dataDir, REVOKE_QUEUE), `${JSON.stringify(line)}\n`, { mode: PRIVATE_FILE_MODE });
}
