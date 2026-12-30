import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export function installMarker(pluginRoot) {
  const pkg = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
  const lockFile = path.join(pluginRoot, "package-lock.json");
  const lock = existsSync(lockFile)
    ? createHash("sha256").update(readFileSync(lockFile)).digest("hex").slice(0, 16)
    : "no-lock";
  return `${pkg.version}+${lock}`;
}
