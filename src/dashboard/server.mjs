import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  listAgents,
  configureAgentAutonomy,
  removeConversationAcl,
  getAclAuditPath,
} from "../acl-store.mjs";
import {
  listProfiles,
  getProfile,
  addLocalHomeProfile,
  addApiProfile,
  addDirectApiProfile,
  setDefaultProfile,
  removeProfile,
  syncSystemCodexManifest,
} from "../profile-store.mjs";
import {
  listTasks,
  loadTask,
  createTask,
  getSiblingScopeContext,
  attachGateReport,
  addHumanNoteToTask,
  resetTaskCodexSession,
  grantParentWaiver,
} from "../task-store.mjs";
import { captureGitBaseline, runDeterministicGates } from "../gate-runner.mjs";
import { readSessionTurnLogs, appendSessionTurnLog } from "../session-log.mjs";
import { CodexConnectionPool } from "../codex-client.mjs";
import {
  assertSafeTaskCwd,
  getStateDir,
  revertUncommittedInScope,
  writeJsonAtomic,
  readJsonSafe,
} from "../paths.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, "index.html");

export const DEFAULT_DASHBOARD_PORT = Number(process.env.YOPO_DASHBOARD_PORT || 18990);

export function getDaemonInfoPath() {
  return path.join(getStateDir(), "dashboard-daemon.json");
}

function readBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

function verifyLoopbackHostAndCsrf(req, port, csrfToken, isMutating) {
  const host = String(req.headers.host || "").toLowerCase();
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!allowedHosts.has(host)) {
    return { ok: false, status: 403, error: "Forbidden Host header (DNS rebinding guard)" };
  }
  if (!isMutating) return { ok: true };

  const origin = String(req.headers.origin || "").toLowerCase();
  if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
    return { ok: false, status: 403, error: "Forbidden Origin header" };
  }
  const headerToken = String(req.headers["x-yopo-csrf"] || "");
  if (!headerToken || headerToken !== csrfToken) {
    return { ok: false, status: 403, error: "Missing or invalid CSRF token" };
  }
  return { ok: true };
}

export function createDashboardServer({ port = DEFAULT_DASHBOARD_PORT } = {}) {
  const csrfToken = crypto.randomBytes(24).toString("hex");

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || `127.0.0.1:${port}`}`);
      const pathname = urlObj.pathname;
      const method = req.method || "GET";
      const isMutating = method !== "GET" && method !== "HEAD";

      const guard = verifyLoopbackHostAndCsrf(req, server.address()?.port || port, csrfToken, isMutating);
      if (!guard.ok) {
        return sendJson(res, guard.status, { ok: false, error: guard.error });
      }

      // Serve UI HTML with injected CSRF token
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = fs
          .readFileSync(HTML_PATH, "utf8")
          .replace("__YOPO_CSRF_TOKEN__", csrfToken);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/overview") {
        const agents = listAgents({ onlyWardens: false });
        const profiles = listProfiles();
        const tasks = listTasks();
        let auditTail = [];
        const auditPath = getAclAuditPath();
        if (fs.existsSync(auditPath)) {
          auditTail = fs
            .readFileSync(auditPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .slice(-25)
            .map((l) => {
              try {
                return JSON.parse(l);
              } catch {
                return null;
              }
            })
            .filter(Boolean)
            .reverse();
        }
        return sendJson(res, 200, {
          ok: true,
          now: new Date().toISOString(),
          agents,
          profiles,
          tasks,
          auditTail,
        });
      }

      if (method === "GET" && pathname.startsWith("/api/tasks/")) {
        const taskId = decodeURIComponent(pathname.slice("/api/tasks/".length));
        const task = loadTask(taskId);
        const sessionLogs = readSessionTurnLogs(taskId, { limit: 30 });
        return sendJson(res, 200, { ok: true, task, sessionLogs });
      }

      // Configure per-agent autonomy (ISOLATED / READ_ONLY / UNRESTRICTED + assignedProfile)
      if (method === "POST" && pathname === "/api/agents/configure") {
        const body = await readBody(req);
        if (!body.conversationId || !body.mode) {
          return sendJson(res, 400, { ok: false, error: "conversationId and mode are required" });
        }
        if (body.assignedProfile) {
          getProfile(body.assignedProfile);
        }
        const entry = configureAgentAutonomy(body.conversationId, {
          label: body.label,
          mode: body.mode,
          allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths : undefined,
          allowAllRead: body.allowAllRead !== undefined ? Boolean(body.allowAllRead) : undefined,
          ttl: body.ttl || undefined,
          noExpire: body.noExpire !== undefined ? Boolean(body.noExpire) : undefined,
          assignedProfile: body.assignedProfile,
          reason: body.reason || "Updated from Web Dashboard",
        });
        return sendJson(res, 200, { ok: true, entry });
      }

      if (method === "POST" && pathname === "/api/agents/remove") {
        const body = await readBody(req);
        const removed = removeConversationAcl(body.conversationId);
        return sendJson(res, 200, { ok: removed });
      }

      // Profile management (all 3 modes + batch 5-slot generator + doctor)
      if (method === "POST" && pathname === "/api/profiles/create") {
        const body = await readBody(req);
        const { kind, name } = body;
        let created;
        if (kind === "local_account") {
          created = addLocalHomeProfile(name, body.codexHome || null, {
            model: body.model || null,
            effort: body.effort || null,
            description: body.description || null,
            setDefault: Boolean(body.setDefault),
          });
        } else if (kind === "upstream_codex") {
          created = addApiProfile(name, {
            baseUrl: body.baseUrl,
            wireApi: body.wireApi || "responses",
            apiKey: body.apiKey || null,
            apiKeyEnv: body.apiKeyEnv || null,
            model: body.model || null,
            effort: body.effort || null,
            description: body.description || null,
            setDefault: Boolean(body.setDefault),
          });
        } else if (kind === "direct_api") {
          created = addDirectApiProfile(name, {
            baseUrl: body.baseUrl,
            wireApi: body.wireApi || "chat",
            apiKey: body.apiKey || null,
            apiKeyEnv: body.apiKeyEnv || null,
            model: body.model,
            effort: body.effort || null,
            description: body.description || null,
            setDefault: Boolean(body.setDefault),
          });
        } else {
          return sendJson(res, 400, { ok: false, error: `Unknown profile kind: ${kind}` });
        }
        const safe = { ...created };
        if (safe.apiKey) safe.apiKey = "[REDACTED]";
        return sendJson(res, 200, { ok: true, profile: safe });
      }

      if (method === "POST" && pathname === "/api/profiles/batch-accounts") {
        const body = await readBody(req);
        const count = Math.max(1, Math.min(10, Number(body.count || 5)));
        const prefix = String(body.prefix || "account").replace(/[^a-zA-Z0-9_-]/g, "") || "account";
        const created = [];
        for (let i = 1; i <= count; i++) {
          const p = addLocalHomeProfile(`${prefix}-${i}`, null, {
            model: body.model || null,
            description: `Mac 本地独立登录账号 #${i}`,
          });
          created.push(p);
        }
        return sendJson(res, 200, { ok: true, created });
      }

      if (method === "POST" && pathname === "/api/profiles/set-default") {
        const body = await readBody(req);
        const def = setDefaultProfile(body.name);
        return sendJson(res, 200, { ok: true, defaultProfile: def });
      }

      if (method === "POST" && pathname === "/api/profiles/remove") {
        const body = await readBody(req);
        const ok = removeProfile(body.name);
        return sendJson(res, 200, { ok });
      }

      if (method === "POST" && pathname === "/api/profiles/sync-manifest") {
        const synced = syncSystemCodexManifest();
        return sendJson(res, 200, { ok: true, ...synced });
      }

      if (method === "POST" && pathname === "/api/profiles/doctor") {
        const body = await readBody(req);
        const targets = body.name ? [body.name] : listProfiles().map((p) => p.name);
        const tempPool = new CodexConnectionPool();
        const results = [];
        try {
          for (const tName of targets) {
            try {
              const conn = tempPool.get(tName);
              await conn.ensureConnected();
              results.push({
                profile: tName,
                kind: conn.profile?.kind,
                ok: true,
                codexHome: conn.serverInfo?.codexHome || null,
                userAgent: conn.serverInfo?.userAgent || null,
              });
            } catch (err) {
              results.push({ profile: tName, ok: false, error: err.message });
            }
          }
        } finally {
          tempPool.closeAll();
        }
        return sendJson(res, 200, { ok: true, results });
      }

      // Task controls from Dashboard (create task, inject human note, fresh session reset, run gates, waive)
      if (method === "POST" && pathname === "/api/tasks/create") {
        const body = await readBody(req);
        const safeCwd = assertSafeTaskCwd(body.cwd);
        const gitBaseline = await captureGitBaseline(safeCwd);
        const task = createTask({
          taskId: body.taskId || undefined,
          goal: body.goal,
          cwd: safeCwd,
          profile: body.profile || null,
          model: body.model || null,
          effort: body.effort || null,
          allowedDirs: body.allowedDirs || [],
          gateCommands: body.gateCommands || [],
          todos: body.todos || [],
          createdBy: "dashboard",
          gitBaseline,
        });
        return sendJson(res, 200, { ok: true, task });
      }

      if (method === "POST" && pathname === "/api/tasks/note") {
        const body = await readBody(req);
        if (body.switchProfile) getProfile(body.switchProfile);
        const task = addHumanNoteToTask(body.taskId, body.note, {
          switchProfile: body.switchProfile || null,
        });
        return sendJson(res, 200, { ok: true, pendingCount: task.pendingHumanNotes.length });
      }

      if (method === "POST" && pathname === "/api/tasks/fresh-reset") {
        const body = await readBody(req);
        if (body.switchProfile) getProfile(body.switchProfile);
        const task = loadTask(body.taskId);
        let revertedPaths = [];
        if (body.revertUncommittedInScope && task.allowedDirs?.length > 0) {
          revertedPaths = await revertUncommittedInScope(task.cwd, task.allowedDirs, task.gitBaseline);
        }
        const resetRes = resetTaskCodexSession(body.taskId, {
          reason: body.reason || "Triggered by user in Web Dashboard",
          pitfallsToAvoid: body.pitfallsToAvoid || "",
          newProfile: body.switchProfile || null,
        });
        appendSessionTurnLog(body.taskId, {
          taskId: body.taskId,
          todoId: resetRes.activeTodo?.id || null,
          type: "fresh_session_reset",
          archivedThreadId: resetRes.archivedThreadId,
          resetCount: resetRes.resetCount,
          reason: body.reason || "Triggered by user in Web Dashboard",
          pitfallsToAvoid: body.pitfallsToAvoid || "",
          revertedPaths,
        });
        return sendJson(res, 200, { ok: true, ...resetRes, revertedPaths });
      }

      if (method === "POST" && pathname === "/api/tasks/waive") {
        const body = await readBody(req);
        const resWaive = grantParentWaiver(body.taskId, body.todoId, body.reason || "Waived in Web Dashboard");
        return sendJson(res, 200, { ok: true, todo: resWaive.todo });
      }

      if (method === "POST" && pathname === "/api/tasks/run-gates") {
        const body = await readBody(req);
        const task = loadTask(body.taskId);
        const sib = getSiblingScopeContext(task);
        const report = await runDeterministicGates({
          cwd: task.cwd,
          allowedDirs: task.allowedDirs,
          peerAllowedDirs: sib.peerAllowedDirs,
          selfTouchedPaths: sib.selfTouchedPaths,
          gateCommands: task.gateCommands || [],
          enableCharterChecks: task.enableCharterChecks,
          gitBaseline: task.gitBaseline,
        });
        attachGateReport(task.id, report);
        return sendJson(res, 200, { ok: true, report });
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  const close = () => {
    server.closeAllConnections?.();
    server.close();
  };

  return { server, csrfToken, close };
}

export async function startDashboardServer({
  port = DEFAULT_DASHBOARD_PORT,
  host = "127.0.0.1",
} = {}) {
  const { server, csrfToken } = createDashboardServer({ port });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  writeJsonAtomic(getDaemonInfoPath(), {
    pid: process.pid,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    startedAt: new Date().toISOString(),
  });
  return { server, port: actualPort, url: `http://${host}:${actualPort}`, csrfToken };
}

export function getRunningDashboardInfo() {
  const info = readJsonSafe(getDaemonInfoPath(), null);
  if (!info || !info.pid) return null;
  try {
    process.kill(info.pid, 0);
    return info;
  } catch {
    return null;
  }
}
