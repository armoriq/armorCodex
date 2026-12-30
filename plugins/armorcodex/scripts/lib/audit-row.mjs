import { randomUUID } from "node:crypto";

const MAX_LINE_BYTES = 4000;
const MAX_POLICY_BYTES = 1500;
const ROW_BUDGET_BYTES =
  MAX_LINE_BYTES - Buffer.byteLength(JSON.stringify({ client_row_id: randomUUID(), _enqueuedAt: Number.MAX_SAFE_INTEGER }));

const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

// What a field that is too long becomes. The plugin's own records on the input stay whole.
const CUT = {
  input: ({ armoriq_policy, armoriq_plan }, originalBytes, preview) => ({
    truncated: true,
    originalBytes,
    preview,
    ...(armoriq_policy && jsonBytes(armoriq_policy) <= MAX_POLICY_BYTES && { armoriq_policy }),
    ...(armoriq_plan && { armoriq_plan })
  }),
  output: (_output, originalBytes, preview) => ({ truncated: true, originalBytes, preview }),
  error_message: (_text, originalBytes, preview) => `${preview} [cut, ${originalBytes} bytes]`,
  would_be_reason: (_text, originalBytes, preview) => `${preview} [cut, ${originalBytes} bytes]`
};

function truncateField(row, field) {
  const value = row[field];
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const originalBytes = Buffer.byteLength(text, "utf8");
  let keep = text.length;
  for (;;) {
    const preview = text.slice(0, keep).toWellFormed();
    const next = { ...row, [field]: CUT[field](value, originalBytes, preview) };
    const excess = jsonBytes(next) - ROW_BUDGET_BYTES;
    if (excess <= 0 || keep === 0) return next;
    const bytesPerCharacter = Buffer.byteLength(JSON.stringify(preview), "utf8") / keep;
    keep = Math.max(0, keep - Math.ceil(excess / bytesPerCharacter));
  }
}

export function fitAuditRow(row) {
  const largestFirst = Object.keys(CUT)
    .filter((field) => row[field] != null)
    .sort((a, b) => jsonBytes(row[b]) - jsonBytes(row[a]));
  let fitted = row;
  for (const field of largestFirst) {
    if (jsonBytes(fitted) <= ROW_BUDGET_BYTES) return fitted;
    const shrunk = truncateField(fitted, field);
    if (jsonBytes(shrunk) < jsonBytes(fitted)) fitted = shrunk;
  }
  const bytes = jsonBytes(fitted);
  if (bytes > ROW_BUDGET_BYTES) {
    throw new Error(`${row.tool} row is ${bytes} bytes after truncation, cap is ${MAX_LINE_BYTES}`);
  }
  return fitted;
}
