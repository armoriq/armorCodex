import { createHash } from "node:crypto";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { routeConsoleToStderr } from "./lib/stdio.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.dirname(__dirname);
const installedMarker = path.join(pluginRoot, "node_modules", ".armorcodex-installed");
const packageFiles = [
  path.join(pluginRoot, "node_modules", "@armoriq", "sdk", "package.json"),
  path.join(pluginRoot, "node_modules", "@armoriq", "sdk-next", "package.json"),
  path.join(pluginRoot, "node_modules", "zod", "package.json"),
  path.join(pluginRoot, "node_modules", "@modelcontextprotocol", "sdk", "package.json"),
];

function expectedMarker() {
  const pkg = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
  const lockFile = path.join(pluginRoot, "package-lock.json");
  const lock = existsSync(lockFile)
    ? createHash("sha256").update(readFileSync(lockFile)).digest("hex").slice(0, 16)
    : "no-lock";
  return `${pkg.version}+${lock}`;
}

function installedOk() {
  if (!existsSync(installedMarker)) return false;
  if (!packageFiles.every(existsSync)) return false;
  try {
    return readFileSync(installedMarker, "utf8").trim() === expectedMarker();
  } catch {
    return false;
  }
}

if (!installedOk()) {
  process.stderr.write("[armorcodex] installing dependencies (one-time)...\n");
  const result = spawnSync("npm", ["install", "--omit=dev", "--ignore-scripts", "--silent", "--no-audit", "--no-fund"], {
    cwd: pluginRoot,
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32"
  });
  if (result.status !== 0) {
    process.stderr.write("[armorcodex] npm install failed (exit " + result.status + ")\n");
    process.exit(1);
  }
  try {
    writeFileSync(installedMarker, expectedMarker(), "utf8");
  } catch {}
}

routeConsoleToStderr();

const target = process.argv[2];
if (target === "router") {
  await import("./hook-router.mjs");
} else if (target === "mcp") {
  await import("./policy-mcp.mjs");
} else {
  process.stderr.write("[armorcodex] bootstrap: unknown target '" + target + "'\n");
  process.exit(2);
}
