import { spawn } from "node:child_process";
import { log } from "./log.mjs";

export function createWakeLock(opts) {
  let proc = null;

  function acquire() {
    if (!opts.caffeinate || process.platform !== "darwin" || proc) return;
    try {
      proc = spawn("/usr/bin/caffeinate", ["-ism", "-w", String(process.pid)], {
        stdio: "ignore",
      });
      proc.on("exit", () => {
        proc = null;
      });
      log("Sleep prevention enabled (caffeinate -ism)");
    } catch {
      proc = null;
    }
  }

  function release() {
    if (!proc) return;
    try {
      proc.kill("SIGTERM");
    } catch {}
    proc = null;
    log("Sleep prevention released (idle)");
  }

  return { acquire, release };
}
