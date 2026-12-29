import { readFileSync } from "node:fs";

export function clientIdentity(manifest) {
  const channel = manifest.dependencies?.["@armoriq/sdk-dev"] ? "-dev" : "";
  return { product: `armorcodex${channel}`, version: manifest.version };
}

export const CLIENT = clientIdentity(
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
);
