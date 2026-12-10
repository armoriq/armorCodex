import { buildAuthHeaders, postJson } from "./common.mjs";
import { createAuditWal } from "./audit-wal.mjs";

const walCache = new Map();
function getAuditWal(config) {
  const key = config.dataDir;
  let wal = walCache.get(key);
  if (!wal) {
    wal = createAuditWal({ dataDir: config.dataDir });
    walCache.set(key, wal);
  }
  return wal;
}

export function createIapService(config) {
  const backendEndpoint = config.backendEndpoint || "";
  const timeoutMs = config.timeoutMs || 8000;
  const headers = buildAuthHeaders(config);

  return {
    async createAuditLog(dto) {
      const response = await postJson(
        `${backendEndpoint}/iap/audit`,
        dto,
        headers,
        timeoutMs
      );

      if (!response.ok || !response.data) {
        const message = response.text
          ? `IAP audit creation failed: ${response.text}`
          : `IAP audit creation failed with status ${response.status}`;
        throw new Error(message);
      }

      return response.data;
    },

    async enqueueAudit(dto) {
      const wal = getAuditWal(config);
      await wal.appendLine(dto);
    },

    /** Throws on failure; the caller must not advance the WAL offset or the failed rows are lost. */
    async shipAuditBatch(rows) {
      if (!Array.isArray(rows) || rows.length === 0) {
        return { written: 0, failures: [] };
      }
      const response = await postJson(
        `${backendEndpoint}/iap/audit/batch`,
        { rows },
        headers,
        timeoutMs
      );
      if (!response.ok || !response.data) {
        const message = response.text
          ? `IAP audit batch failed: ${response.text}`
          : `IAP audit batch failed with status ${response.status}`;
        throw Object.assign(new Error(message), { status: response.status });
      }
      return response.data;
    }
  };
}
