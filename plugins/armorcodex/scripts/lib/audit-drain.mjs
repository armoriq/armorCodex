import { edgeFor, plugin } from "./edge.mjs";

const MAX_ROUNDS = 20;
const ERROR_BACKOFF_MS = 30_000;

export function auditQueueFor(config) {
  const edge = edgeFor(config, { inProcessHook: false });
  if (edge.kind !== "ready") return null;
  return { config, tag: edge.loginTag, queue: plugin().auditQueue(edge, config.dataDir, { batchRows: 100 }) };
}

const POSTURE_BY_ERROR = { KeyRejectedError: "signed_out", EdgeUnavailableError: "unreachable" };

export function auditPosture(outcome) {
  if (outcome instanceof Error) return POSTURE_BY_ERROR[outcome.name] ?? null;
  return outcome.status === "sent" ? "ok" : null;
}

export function auditDrainer({ queueFor, noteOutcome = () => {}, onError = () => {}, clock = Date.now }) {
  let inFlight = null;
  let held = null;

  async function drain() {
    const login = queueFor();
    if (!login) return;
    if (held?.tag === login.tag && clock() < held.until) return;
    held = null;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const started = clock();
      let result;
      try {
        result = await login.queue.drainOnce();
      } catch (error) {
        held = { tag: login.tag, until: clock() + (error?.retryAfterMs ?? ERROR_BACKOFF_MS) };
        await noteOutcome(login, error, started);
        throw error;
      }
      await noteOutcome(login, result, started);
      if (result.status === "held") {
        held = { tag: login.tag, until: clock() + result.retryAfterMs };
        return;
      }
      if (result.status !== "sent" || result.written === 0) return;
    }
  }

  const run = () =>
    (inFlight ??= Promise.resolve()
      .then(drain)
      .catch(onError)
      .finally(() => {
        inFlight = null;
      }));

  return {
    tick: run,
    async stop() {
      await inFlight;
      await run();
    }
  };
}
