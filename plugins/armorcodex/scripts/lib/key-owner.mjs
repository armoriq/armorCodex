import { requestRoute } from "./edge.mjs";

const account = (config, route, opts) =>
  config.apiKey && config.backendEndpoint
    ? requestRoute(config, route, "background", { inProcessHook: false, ...opts })
    : { ok: false, reason: "no backend configured" };

export async function keyOwner(config) {
  const res = await account(config, "accountKey", { body: {} });
  if (!res.ok) return { ok: false, reason: res.reason ?? `account key check returned ${res.status}` };
  const userId = res.data?.userId;
  if (typeof userId !== "string" || !userId) return { ok: false, reason: "account key check returned no userId" };
  return { ok: true, userId };
}

export async function pendingHistorySync(config, deviceId) {
  const res = await account(config, "accountDeviceHistory", { query: { deviceId } });
  if (!res.ok) return { ok: false, reason: res.reason ?? `device history returned ${res.status}` };
  return {
    ok: true,
    requestedAt: typeof res.data?.requestedAt === "string" ? res.data.requestedAt : null,
    requestId: typeof res.data?.requestId === "string" ? res.data.requestId : null
  };
}
