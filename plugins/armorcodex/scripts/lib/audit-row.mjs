import { randomUUID } from "node:crypto";
import { isPlainObject } from "./common.mjs";

const MAX_LINE_BYTES = 4000;
const MAX_ADDED_BYTES = 1000;
const ROW_BUDGET_BYTES =
  MAX_LINE_BYTES - Buffer.byteLength(JSON.stringify({ client_row_id: randomUUID(), _enqueuedAt: Number.MAX_SAFE_INTEGER }));

const rowBytes = (row) => Buffer.byteLength(JSON.stringify(row), "utf8");
const fieldBytes = (row, field) => Buffer.byteLength(JSON.stringify(row[field] ?? null), "utf8");

function truncateField(row, field) {
  const json = JSON.stringify(row[field]);
  const originalBytes = Buffer.byteLength(json, "utf8");
  // A larger value under this name is the call's own data and is cut like the rest.
  const added = field === "input" && isPlainObject(row.input) && fieldBytes(row.input, "armoriq_plan") <= MAX_ADDED_BYTES;
  const plan = added ? row.input.armoriq_plan : undefined;
  let keep = json.length;
  for (;;) {
    const next = { ...row, [field]: { truncated: true, originalBytes, preview: json.slice(0, keep), ...(plan && { armoriq_plan: plan }) } };
    const excess = rowBytes(next) - ROW_BUDGET_BYTES;
    if (excess <= 0 || keep === 0) return next;
    keep = Math.max(0, keep - excess);
  }
}

export function fitAuditRow(row) {
  const largestFirst = ["input", "output"].sort((a, b) => fieldBytes(row, b) - fieldBytes(row, a));
  let fitted = row;
  for (const field of largestFirst) {
    if (rowBytes(fitted) <= ROW_BUDGET_BYTES) return fitted;
    const shrunk = truncateField(fitted, field);
    if (rowBytes(shrunk) < rowBytes(fitted)) fitted = shrunk;
  }
  const bytes = rowBytes(fitted);
  if (bytes > ROW_BUDGET_BYTES) {
    throw new Error(`${row.tool} row is ${bytes} bytes after truncation, cap is ${MAX_LINE_BYTES}`);
  }
  return fitted;
}
