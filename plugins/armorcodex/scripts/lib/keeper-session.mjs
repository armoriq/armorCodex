import { appendFile } from "node:fs/promises";
import path from "node:path";
import { plugin } from "./edge.mjs";
import { PRIVATE_FILE_MODE, ensurePrivateDir } from "./fs-store.mjs";
import { csrgIntentPolicy } from "./intent.mjs";

export const REVOKE_QUEUE = "revoke-requests.jsonl";

const SETTLED = new Set(["pending", "active", "pending_reanchor", "too_large", "revoked"]);

export function keeperRequest(session, plan, { login, policyHash }) {
  const kept = session?.keeper?.login === login ? session.keeper : undefined;
  const state = kept?.state;
  const planHash = plugin().planHashOf(plan);
  const settledPlan = state?.kind === "revoked" ? session.plan : state?.plan;
  if (SETTLED.has(state?.kind) && settledPlan && plugin().planHashOf(settledPlan) === planHash) return null;
  const record = { ...kept, lastActivityAt: Date.now(), login };
  const since = state?.kind === "active" ? Date.now() : (state?.since ?? Date.now());
  if (state?.kind === "active" || state?.kind === "pending_reanchor") {
    return { ...record, state: { ...plugin().toPendingReanchor(state, plan), since } };
  }
  const mint = { policy: csrgIntentPolicy(policyHash) };
  return { ...record, state: { kind: "pending", plan, planHash, attempts: 0, nextAttemptAt: 0, since, mint } };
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
