#!/usr/bin/env node
/**
 * CLI & Daemon launcher for the local YOPO Warden Web Dashboard (`http://127.0.0.1:18990`).
 *
 * Usage:
 *   yopo-dashboard serve [--port 18990]   # Foreground server
 *   yopo-dashboard start [--port 18990]   # Background daemon
 *   yopo-dashboard status                 # Show running URL & PID
 *   yopo-dashboard stop                   # Stop background daemon
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DASHBOARD_PORT,
  startDashboardServer,
  getRunningDashboardInfo,
  getDaemonInfoPath,
} from "../src/dashboard/server.mjs";
import { getStateDir } from "../src/paths.mjs";

const __filename = fileURLToPath(import.meta.url);

function parsePort(argv) {
  const idx = argv.indexOf("--port");
  if (idx >= 0 && argv[idx + 1]) return Number(argv[idx + 1]);
  return DEFAULT_DASHBOARD_PORT;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "status";
  const port = parsePort(argv);

  if (cmd === "serve") {
    const started = await startDashboardServer({ port });
    console.log(JSON.stringify({ ok: true, mode: "foreground", url: started.url, pid: process.pid }));
    const cleanup = () => {
      try {
        fs.unlinkSync(getDaemonInfoPath());
      } catch {
        // ignore
      }
      started.server.closeAllConnections?.();
      started.server.close(() => process.exit(0));
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    return;
  }

  if (cmd === "start") {
    const existing = getRunningDashboardInfo();
    if (existing) {
      console.log(JSON.stringify({ ok: true, alreadyRunning: true, ...existing }, null, 2));
      return;
    }
    const logFile = path.join(getStateDir(), "dashboard.log");
    const outFd = fs.openSync(logFile, "a", 0o600);
    const child = spawn(process.execPath, [__filename, "serve", "--port", String(port)], {
      detached: true,
      stdio: ["ignore", outFd, outFd],
    });
    child.unref();

    // Wait briefly for daemon info file
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const info = getRunningDashboardInfo();
      if (info) {
        console.log(JSON.stringify({ ok: true, started: true, ...info }, null, 2));
        return;
      }
    }
    console.error(`Dashboard failed to start within 2.5s; check ${logFile}`);
    process.exit(1);
  }

  if (cmd === "status") {
    const info = getRunningDashboardInfo();
    console.log(JSON.stringify({ running: Boolean(info), ...(info || {}) }, null, 2));
    return;
  }

  if (cmd === "stop") {
    const info = getRunningDashboardInfo();
    if (!info) {
      console.log(JSON.stringify({ ok: true, stopped: false, detail: "Not running" }));
      return;
    }
    try {
      process.kill(info.pid, "SIGTERM");
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(getDaemonInfoPath());
    } catch {
      // ignore
    }
    console.log(JSON.stringify({ ok: true, stopped: true, pid: info.pid }));
    return;
  }

  console.error(`Unknown command: ${cmd}. Expected: start | stop | status | serve`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
