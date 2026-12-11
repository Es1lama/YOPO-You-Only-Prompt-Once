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
  VALID_SANDBOX_MODES,
  getSiblingScopeContext,
  attachGateReport,
  addHumanNoteToTask,
  resetTaskCodexSession,
  grantParentWaiver,
  saveTask,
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

async function readThreadContext(conn, threadId, maxTurns) {
  if (typeof conn.readThreadContext !== "function") return null;
  try {
    return await conn.readThreadContext(threadId, { maxTurns });
  } catch (err) {
    if (!/threadId.*(missing|required)|(?:missing|required).*threadId/i.test(String(err?.message || err))) throw err;
    return conn.readThreadContext({ threadId, maxTurns });
  }
}

export function createDashboardServer({ port = DEFAULT_DASHBOARD_PORT, createPool = () => new CodexConnectionPool() } = {}) {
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

      if (method === "GET" && pathname === "/api/codex/sessions") {
        const profile = urlObj.searchParams.get("profile") || "default";
        const query = (urlObj.searchParams.get("query") || "").toLowerCase();
        const cwd = urlObj.searchParams.get("cwd") || "";
        const limit = Math.max(1, Math.min(200, Number.parseInt(urlObj.searchParams.get("limit"), 10) || 30));
        const includeArchived = /^(1|true|yes)$/i.test(urlObj.searchParams.get("includeArchived") || "");
        const pool = createPool();
        try {
          const conn = pool.get(profile);
          let threads;
          if (typeof conn.listThreads === "function") {
            threads = await conn.listThreads({ query: urlObj.searchParams.get("query") || "", cwd, limit, includeArchived });
          } else {
            await conn.ensureConnected();
            const requestThreads = async (archived) => {
              const result = await conn.request("thread/list", { cursor: null, archived, limit, sortKey: "updated_at", useStateDbOnly: true });
              return result?.data?.threads || result?.threads || result?.data || [];
            };
            threads = await requestThreads(false);
            if (includeArchived) {
              const archivedThreads = await requestThreads(true);
              threads = [...(Array.isArray(threads) ? threads : []), ...(Array.isArray(archivedThreads) ? archivedThreads : [])];
            }
            if (!Array.isArray(threads)) threads = [];
            threads = threads.filter((t) => includeArchived || !t.archived)
              .filter((t) => !cwd || String(t.cwd || "").includes(cwd))
              .filter((t) => !query || [t.title, t.preview, t.cwd, t.id, t.threadId].some((v) => String(v || "").toLowerCase().includes(query)))
              .slice(0, limit);
          }
          const list = Array.isArray(threads) ? threads : threads?.threads || [];
          const sessions = list.map((t) => {
            const threadId = t.threadId || t.id;
            const status = typeof t.status === "object" ? String(t.status?.type || "").toLowerCase() : String(t.status || "").toLowerCase();
            const loadedOrLocked = [t.writerLocked, t.hasWriterLock, t.desktopOpen, t.isLoaded, t.loaded, t.isBusy, t.hasActiveTurn].some(Boolean);
            const statusRecommendsFork = ["loaded", "active", "busy", "running"].includes(status);
            const suggestedMode = t.recommendedTakeoverMode || t.recommendedMode;
            const busy = suggestedMode === "fork" || loadedOrLocked || statusRecommendsFork;
            const recommendedMode = busy ? "fork" : "resume";
            return { threadId, id: threadId, title: t.title || t.preview || "（无标题）", cwd: t.cwd || "", updatedAt: t.updatedAt || t.updated_at || null, archived: Boolean(t.archived), isBusy: busy, writerLocked: busy, recommendedMode };
          });
          return sendJson(res, 200, { ok: true, sessions });
        } finally { pool.closeAll?.(); }
      }

      if (method === "GET" && pathname === "/api/codex/sessions/context") {
        const threadId = urlObj.searchParams.get("threadId");
        if (!threadId) return sendJson(res, 400, { ok: false, error: "threadId is required" });
        const pool = createPool();
        try {
          const conn = pool.get(urlObj.searchParams.get("profile") || "default");
          const maxTurns = Math.max(1, Math.min(50, Number.parseInt(urlObj.searchParams.get("maxTurns"), 10) || 6));
          let context;
          if (typeof conn.readThreadContext === "function") context = await readThreadContext(conn, threadId, maxTurns);
          else {
            await conn.ensureConnected();
            const result = await conn.request("thread/read", { threadId, includeTurns: true });
            const thread = result?.data?.thread || result?.thread || result?.data || result;
            const turns = thread.turns || thread.thread?.turns || [];
            const messages = turns.flatMap((turn) => (turn.items || turn.content || []).flatMap((item) => {
              const kind = String(item.role || item.type || "").toLowerCase();
              const role = /user/.test(kind) ? "user" : /assistant|agent/.test(kind) ? "assistant" : null;
              if (!role) return [];
              const content = item.text || item.message || (Array.isArray(item.content) ? item.content.map((part) => part.text || "").join("\n") : item.content) || "";
              return [{ role, text: content }];
            }));
            context = { threadId, title: thread.title || "", cwd: thread.cwd || "", updatedAt: thread.updatedAt || thread.updated_at || null, messages: messages.slice(-maxTurns) };
          }
          const messages = (context.messages || context.recentMessages || context.turns || []).slice(-maxTurns).map((m) => ({ role: m.role || m.type, text: String(m.text || m.content || "").replace(/```[^\n]*\n([\s\S]*?)```/g, (block, code) => code.split("\n").length > 25 ? "[... code block >25 lines omitted ...]" : block) }));
          return sendJson(res, 200, { ok: true, context: { threadId, title: context.title || "", cwd: context.cwd || "", updatedAt: context.updatedAt || null, messages } });
        } finally { pool.closeAll?.(); }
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
        if (body.takeoverMode && !["auto", "resume", "fork"].includes(body.takeoverMode)) return sendJson(res, 400, { ok: false, error: "Invalid takeoverMode" });
        if (body.sandbox && !VALID_SANDBOX_MODES.includes(body.sandbox)) return sendJson(res, 400, { ok: false, error: "Invalid sandbox" });
        let cwd = String(body.cwd || "").trim();
        let resolvedTitle = null;
        if (!cwd && body.adoptThreadId) {
          const pool = createPool();
          try {
            const conn = pool.get(body.profile || "default");
            if (typeof conn.readThreadContext === "function") {
              const ctx = await readThreadContext(conn, body.adoptThreadId, 1); cwd = ctx.cwd || ""; resolvedTitle = ctx.title || null;
            } else {
              await conn.ensureConnected();
              const result = await conn.request("thread/read", { threadId: body.adoptThreadId, includeTurns: false });
              const thread = result?.data?.thread || result?.thread || result?.data || result; cwd = thread.cwd || ""; resolvedTitle = thread.title || null;
            }
          } finally { pool.closeAll?.(); }
        }
        if (!cwd) return sendJson(res, 400, { ok: false, error: "cwd is required" });
        const safeCwd = assertSafeTaskCwd(cwd);
        const gitBaseline = await captureGitBaseline(safeCwd);
        const task = createTask({
          taskId: body.taskId || undefined,
          goal: body.goal,
          cwd: safeCwd,
          profile: body.profile || null,
          model: body.model || null,
          effort: body.effort || null,
          sandbox: body.sandbox || "workspace-write",
          allowedDirs: body.allowedDirs || [],
          gateCommands: body.gateCommands || [],
          todos: body.todos || [],
          createdBy: "dashboard",
          gitBaseline,
          adoptThreadId: body.adoptThreadId || null,
          adoptThreadTitle: body.adoptThreadTitle || resolvedTitle || null,
          takeoverMode: body.takeoverMode || "auto",
        });
        task.adoptedFromThreadId ??= body.adoptThreadId || null;
        task.adoptedThreadTitle ??= body.adoptThreadTitle || resolvedTitle || task.adoptedFromThreadTitle || null;
        task.adoptedFromThreadTitle ??= body.adoptThreadTitle || resolvedTitle || task.adoptedThreadTitle || null;
        task.takeoverMode ??= body.takeoverMode || "auto";
        task.sessionReleased ??= false;
        saveTask(task);
        return sendJson(res, 200, { ok: true, task });
      }

      if (method === "POST" && pathname === "/api/tasks/release") {
        const body = await readBody(req);
        if (!body.taskId) return sendJson(res, 400, { ok: false, error: "taskId is required" });
        let task;
        try { task = loadTask(body.taskId); } catch { return sendJson(res, 404, { ok: false, error: "Task not found" }); }
        if (task.codexThreadId) {
          const pool = createPool();
          try {
            const conn = pool.get(task.codexThreadProfile || task.profile || "default");
            if (typeof conn.unsubscribeThread === "function") {
              await conn.unsubscribeThread({ threadId: task.codexThreadId, bestEffort: true });
            } else {
              await conn.ensureConnected();
              await conn.request("thread/unsubscribe", { threadId: task.codexThreadId });
            }
          } catch {} finally {
            pool.closeAll?.();
          }
        }
        task.sessionReleased = true; task.activeTurnId = null; saveTask(task);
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
        if (task.codexThreadId) {
          const pool = createPool();
          try {
            const conn = pool.get(task.codexThreadProfile || task.profile || "default");
            if (task.codexThreadId !== task.adoptedFromThreadId && typeof conn.archiveThread === "function") {
              await conn.archiveThread({ threadId: task.codexThreadId, bestEffort: true, connectIfNeeded: true });
            } else if (typeof conn.unsubscribeThread === "function") {
              await conn.unsubscribeThread({ threadId: task.codexThreadId, bestEffort: true });
            }
          } catch {} finally {
            pool.closeAll?.();
          }
        }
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
