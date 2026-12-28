#!/usr/bin/env node
import { loadConfig } from "./lib/config.mjs";
import { shipTurn } from "./lib/observability.mjs";

const HARD_STOP_MS = 60_000;
const [sessionId, claim, stoppedAt, transcriptPath] = process.argv.slice(2);

setTimeout(() => process.exit(0), HARD_STOP_MS).unref();
shipTurn(loadConfig(), {
  sessionId,
  claim,
  stoppedAt: Number(stoppedAt),
  transcriptPath: transcriptPath || undefined,
}).catch((err) => {
  process.stderr.write(`[obs-ship] ${new Date().toISOString()} ${sessionId} failed: ${err?.message ?? err}\n`);
  process.exitCode = 1;
});
