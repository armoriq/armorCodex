import { appendFileSync } from "node:fs";
import net from "node:net";

const log = process.env.ARMORCODEX_CONNECT_LOG;
const note = (target) => appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...target })}\n`);

function socketTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object") return { path: first.path, host: first.host ?? "localhost", port: first.port };
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { host: typeof args[1] === "string" ? args[1] : "localhost", port: first };
}

if (log) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function loggedConnect(...args) {
    note(socketTarget(args));
    return connect.apply(this, args);
  };
}
