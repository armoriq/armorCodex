import { readFileSync } from "node:fs";
import { plugin } from "./edge.mjs";
import { rolloutMeta } from "./rollout-session.mjs";

const nonNegative = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

function jsonLines(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw.split("\n").flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });
}

function codexTurnLatencies(transcript) {
  const samples = new Map();
  for (const line of jsonLines(transcript)) {
    const payload = line?.payload;
    if (line?.type !== "event_msg" || payload?.type !== "task_complete") continue;
    if (!nonNegative(payload.duration_ms) || typeof payload.turn_id !== "string") continue;
    const startedAtMs = nonNegative(payload.started_at)
      ? payload.started_at * 1000
      : Date.parse(line.timestamp) - payload.duration_ms;
    if (!Number.isFinite(startedAtMs)) continue;
    samples.set(payload.turn_id, { turnId: payload.turn_id, startedAtMs, durationMs: Math.round(payload.duration_ms) });
  }
  return [...samples.values()];
}

function firstOwnTurnMs(transcript, cutoff) {
  const meta = rolloutMeta(transcript);
  const forkedAt = meta?.forked_from_id ? Date.parse(meta.timestamp) : NaN;
  return Number.isNaN(forkedAt) ? cutoff : Math.max(cutoff, forkedAt);
}

export function sessionLatencyPayloads({ transcript, sessionId, cutoff, product, deviceId, deviceName }) {
  const from = firstOwnTurnMs(transcript, cutoff);
  const samples = codexTurnLatencies(transcript).filter((sample) => sample.startedAtMs >= from);
  return plugin().turnLatencyPayloads({ product, sessionId, deviceId, deviceName }, samples);
}
