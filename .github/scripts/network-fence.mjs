import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NETWORK_MODULE =
  /(["'`])((?:node:)?(?:https?|http2|tls|net|dgram)|(?:axios|undici)(?:\/[^"'`\n]*)?|@armoriq\/sdk[\w.-]*\/dist(?:\/[^"'`\n]*)?)\1/g;

function networkModuleNames(source) {
  return [...source.matchAll(NETWORK_MODULE)].map((match) => ({
    line: source.slice(0, match.index).split("\n").length,
    name: match[2]
  }));
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(file);
    return /\.[cm]?js$/.test(entry.name) ? [file] : [];
  });
}

export function networkFence(dirs) {
  return dirs.flatMap((dir) =>
    sourceFiles(dir).flatMap((file) =>
      networkModuleNames(readFileSync(file, "utf8")).map(({ line, name }) => `${file}:${line}: ${name}`)
    )
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = networkFence(process.argv.slice(2));
  for (const hit of found) {
    process.stderr.write(`${hit} names a network module. ArmorIQ calls go through @armoriq/sdk/plugin.\n`);
  }
  process.exitCode = found.length ? 1 : 0;
}
