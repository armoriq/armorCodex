import fs from "node:fs";
import path from "node:path";

export function queuedRows(dataDir) {
  const root = path.join(dataDir, "audit");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).flatMap((tag) => {
    const file = path.join(root, tag, "current.jsonl");
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  });
}
