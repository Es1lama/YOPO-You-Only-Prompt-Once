import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PLUGIN_ROOT,
  assertSafeId,
  ensureDir,
  getStateDir,
  readJsonSafe,
  writeJsonAtomic,
  appendJsonl,
  matchesAllowedPath,
  parseDurationMs,
} from "./paths.mjs";

export const READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "find_by_name",
  "list_dir",
]);

/**
 * Strict allowlist of MCP tools an isolated `codex-warden` subagent may invoke.
 * Note: `warden_task_create`, ACL mutations, and profile mutations are excluded.
 */
export const WARDEN_MCP_TOOLS = new Set([
  "warden_list_profiles",
  "warden_list_models",
  "warden_list_sessions",
  "warden_read_session_context",
  "warden_release_session",
  "warden_task_status",
  "warden_codex_dispatch",
  "warden_codex_followup",
  "warden_codex_wait",
  "warden_read_session_log",
  "warden_codex_fresh_reset",
  "warden_codex_steer",
  "warden_codex_interrupt",
  "warden_run_gates",
  "warden_todo_verdict",
  "warden_emit_report",
]);

const ALLOWED_MCP_SERVERS = new Set(["yopo-warden", "yopo-warden_yopo-warden"]);

/**
 * Coordination tools permitted across Single/Subagent (`send_message`),
 * `run_workflow` (`finish`), native `/swarm` (`post_message`, `read_board`, `swarm_wait`),
 * and UI progress (`update_focus`, `update_steps`).
 */
export const WARDEN_BASE_ALLOWLIST = new Set([
  "send_message",
  "finish",
  "update_focus",
  "update_steps",
  "post_message",
  "read_board",
  "swarm_wait",
]);

const SELF_META_READ_TOOLS = new Set(["read_file", "view_file"]);

function getWardenSelfMetadataDirs() {
  const home = os.homedir();
  return [
    path.join(home, ".gemini", "antigravity", "mcp", "yopo-warden_yopo-warden"),
    path.join(home, ".gemini", "antigravity", "mcp", "yopo-warden"),
    path.join(home, ".gemini", "antigravity-cli", "mcp", "yopo-warden_yopo-warden"),
    path.join(home, ".gemini", "antigravity-cli", "mcp", "yopo-warden"),
    path.join(PLUGIN_ROOT, "skills", "yopo-warden"),
    path.join(PLUGIN_ROOT, "skills", "yopo"),
    path.join(home, ".gemini", "config", "plugins", "yopo-warden", "skills", "yopo-warden"),
    path.join(home, ".gemini", "config", "plugins", "yopo-warden", "skills", "yopo"),
  ];
}

function isWardenSelfMetadataRead(normalizedTool, args, workspacePaths, cwd) {
  if (!SELF_META_READ_TOOLS.has(normalizedTool)) return false;
  const targets = extractTargetPathsFromToolArgs(normalizedTool, args);
  if (targets.length === 0) return false;
  const metaDirs = getWardenSelfMetadataDirs();
  return targets.every((target) => matchesAllowedPath(target, metaDirs, workspacePaths, cwd));
}

export function getAclDir() {
  return ensureDir(path.join(getStateDir(), "acl"), 0o700);
}

export function getAclAuditPath() {
  return path.join(getStateDir(), "acl-audit.jsonl");
}

function getConvAclPath(conversationId) {
  assertSafeId(conversationId, "conversationId");
  return path.join(getAclDir(), `${conversationId}.json`);
}

export function getConversationAcl(conversationId) {
  try {
    const file = getConvAclPath(conversationId);
    if (!fs.existsSync(file)) return null;
    return readJsonSafe(file, null);
  } catch {
    return null;
  }
}

function saveConversationAcl(entry) {
  const file = getConvAclPath(entry.conversationId);
  writeJsonAtomic(file, entry, 0o600);
  return entry;
}

export function registerWarden(conversationId, meta = {}) {
  const existing = getConversationAcl(conversationId);
  const now = new Date().toISOString();
  if (existing && existing.role === "warden") {
    return existing;
  }
  const entry = {
    conversationId,
    label: meta.label || existing?.label || `Warden ${conversationId.slice(0, 8)}`,
    orchestrationKind: meta.orchestrationKind || existing?.orchestrationKind || "subagent",
    role: "warden",
    parentConvId: meta.parentConvId || existing?.parentConvId || null,
    taskId: meta.taskId || existing?.taskId || null,
    assignedProfile: meta.assignedProfile || existing?.assignedProfile || null,
    mode: "ISOLATED", // ISOLATED | READ_ONLY | UNRESTRICTED
    allowAllRead: false,
    allowedPaths: [],
    expiresAt: null,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    lastSeenAt: now,
    reason: meta.reason || "Auto-locked on warden session detection",
  };
  saveConversationAcl(entry);
  appendJsonl(getAclAuditPath(), { ts: now, action: "register_warden", conversationId, meta });
  return entry;
}

export function registerNormal(conversationId, meta = {}) {
  const existing = getConversationAcl(conversationId);
  const now = new Date().toISOString();
  if (existing) {
    existing.lastSeenAt = now;
    if (meta.label && !existing.label) existing.label = meta.label;
    return saveConversationAcl(existing);
  }
  const entry = {
    conversationId,
    label: meta.label || `Agent ${conversationId.slice(0, 8)}`,
    orchestrationKind: meta.orchestrationKind || "main_or_normal",
    role: "normal",
    parentConvId: meta.parentConvId || null,
    taskId: null,
    assignedProfile: null,
    mode: "UNRESTRICTED",
    allowAllRead: true,
    allowedPaths: [],
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
  };
  return saveConversationAcl(entry);
}

/**
 * Per-Agent Autonomous Configuration (used by Web Dashboard & CLI):
 * Allows toggling ANY individual agent between:
 * - `ISOLATED` (pure Codex supervisor, hard-blocked from reading project source files)
 * - `READ_ONLY` (allowed to read specified directories/globs or all files, no shell/write)
 * - `UNRESTRICTED` (ordinary full-access Gemini/Antigravity agent)
 * Plus binding a dedicated Codex profile (`assignedProfile`) and human label!
 */
export function configureAgentAutonomy(conversationId, cfg = {}) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const existing = getConversationAcl(conversationId) || {
    conversationId,
    label: cfg.label || `Agent ${conversationId.slice(0, 8)}`,
    orchestrationKind: cfg.orchestrationKind || "custom",
    role: "warden",
    mode: "ISOLATED",
    allowAllRead: false,
    allowedPaths: [],
    expiresAt: null,
    parentConvId: null,
    taskId: null,
    assignedProfile: null,
    createdAt: now,
  };

  if (cfg.label !== undefined) existing.label = String(cfg.label).trim() || existing.label;
  if (cfg.assignedProfile !== undefined) {
    existing.assignedProfile = cfg.assignedProfile ? String(cfg.assignedProfile).trim() : null;
  }
  if (cfg.taskId !== undefined) {
    existing.taskId = cfg.taskId ? String(cfg.taskId).trim() : null;
  }

  if (cfg.mode === "UNRESTRICTED") {
    existing.role = "normal";
    existing.mode = "UNRESTRICTED";
    existing.allowAllRead = true;
    existing.allowedPaths = [];
    existing.expiresAt = null;
    existing.reason = cfg.reason || "Configured as UNRESTRICTED via Dashboard/CLI";
  } else if (cfg.mode === "READ_ONLY") {
    const allowedPaths = Array.isArray(cfg.allowedPaths)
      ? [...new Set(cfg.allowedPaths.map((s) => String(s).trim()).filter(Boolean))]
      : existing.allowedPaths || [];
    const allowAllRead =
      cfg.allowAllRead !== undefined ? Boolean(cfg.allowAllRead) : Boolean(existing.allowAllRead);
    if (!allowAllRead && allowedPaths.length === 0) {
      throw new Error("READ_ONLY mode requires allowedPaths or allowAllRead=true");
    }
    let expiresAt = existing.expiresAt || null;
    if (cfg.noExpire === true) {
      expiresAt = null;
    } else if (cfg.ttl) {
      const ttlMs = parseDurationMs(cfg.ttl);
      expiresAt = ttlMs ? new Date(nowMs + ttlMs).toISOString() : null;
    }
    existing.role = "warden";
    existing.mode = "READ_ONLY";
    existing.allowAllRead = allowAllRead;
    existing.allowedPaths = allowedPaths;
    existing.expiresAt = expiresAt;
    existing.reason = cfg.reason || existing.reason || "Configured as READ_ONLY via Dashboard/CLI";
  } else if (cfg.mode === "ISOLATED") {
    existing.role = "warden";
    existing.mode = "ISOLATED";
    existing.allowAllRead = false;
    existing.allowedPaths = [];
    existing.expiresAt = null;
    existing.reason = cfg.reason || "Configured as ISOLATED pure Codex warden via Dashboard/CLI";
  }

  existing.manuallyConfigured = true;
  existing.updatedAt = now;
  existing.lastSeenAt = now;
  saveConversationAcl(existing);
  appendJsonl(getAclAuditPath(), {
    ts: now,
    action: "configure_agent",
    conversationId,
    role: existing.role,
    mode: existing.mode,
    assignedProfile: existing.assignedProfile,
    allowedPaths: existing.allowedPaths,
    expiresAt: existing.expiresAt,
  });
  return existing;
}

export function removeConversationAcl(conversationId) {
  const file = getConvAclPath(conversationId);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  appendJsonl(getAclAuditPath(), {
    ts: new Date().toISOString(),
    action: "remove",
    conversationId,
  });
  return true;
}

export function bindTaskToWarden(conversationId, taskId) {
  const entry = getConversationAcl(conversationId);
  if (!entry) return null;
  if (entry.taskId === taskId) return entry;
  entry.taskId = taskId;
  entry.updatedAt = new Date().toISOString();
  return saveConversationAcl(entry);
}

/**
 * Resolves any per-agent `assignedProfile` configured via Dashboard/CLI for the agent
 * bound to `taskId` (or explicit `wardenConvId`).
 */
export function findAssignedProfileForTask(taskId, explicitWardenConvId = null) {
  if (explicitWardenConvId) {
    const direct = getConversationAcl(explicitWardenConvId);
    if (direct?.assignedProfile) return direct.assignedProfile;
  }
  if (!taskId) return null;
  const agents = listAgents({ onlyWardens: false });
  for (const a of agents) {
    if (a.taskId === taskId && a.assignedProfile) {
      return a.assignedProfile;
    }
  }
  return null;
}

export function grantReadAccess(conversationId, opts = {}) {
  const existing = getConversationAcl(conversationId);
  if (existing && existing.role === "normal" && !opts.force) {
    throw new Error(
      `Conversation '${conversationId}' is registered as 'normal' (not a warden). Pass --force to override.`
    );
  }
  return configureAgentAutonomy(conversationId, {
    mode: "READ_ONLY",
    allowAllRead: Boolean(opts.allowAllRead),
    allowedPaths: opts.allowedPaths || [],
    ttl: opts.ttl || "10m",
    noExpire: Boolean(opts.noExpire),
    reason: opts.reason || "Granted by parent/user via yopo-acl",
  });
}

export function lockWarden(conversationId, opts = {}) {
  const reason = typeof opts === "string" ? opts : opts.reason || "Locked by parent/user via yopo-acl";
  const force = typeof opts === "object" && Boolean(opts.force);
  const existing = getConversationAcl(conversationId);
  if (existing && existing.role === "normal" && !force) {
    throw new Error(
      `Conversation '${conversationId}' is registered as 'normal' (not a warden). Pass --force to lock it as a warden.`
    );
  }
  return configureAgentAutonomy(conversationId, {
    mode: "ISOLATED",
    reason,
  });
}

/**
 * Lists ALL known agents (both `warden` and `normal`) for the Dashboard topology view,
 * or filters to `onlyWardens = true` for `yopo-acl status`.
 */
export function listAgents({ onlyWardens = false } = {}) {
  const dir = getAclDir();
  const nowMs = Date.now();
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  const result = [];

  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const full = path.join(dir, f);
    const c = readJsonSafe(full, null);
    if (!c) continue;
    if (c.role === "normal") {
      const age = nowMs - Date.parse(c.lastSeenAt || c.updatedAt || c.createdAt || 0);
      if (Number.isFinite(age) && age > sevenDaysMs) {
        try {
          fs.unlinkSync(full);
        } catch {
          // ignore
        }
        continue;
      }
      if (onlyWardens) continue;
      result.push({
        ...c,
        effectiveMode: "UNRESTRICTED",
        expired: false,
      });
      continue;
    }
    if (c.role === "warden") {
      const expired = Boolean(c.expiresAt && Date.parse(c.expiresAt) <= nowMs);
      result.push({
        ...c,
        effectiveMode:
          c.mode === "UNRESTRICTED"
            ? "UNRESTRICTED"
            : c.mode === "READ_ONLY" && !expired
            ? "READ_ONLY"
            : "ISOLATED",
        expired,
      });
    }
  }
  return result.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

export function listWardens() {
  return listAgents({ onlyWardens: true });
}

export function extractTargetPathsFromToolArgs(toolName, args = {}) {
  const paths = [];
  const keys = [
    "Path",
    "path",
    "AbsolutePath",
    "TargetFile",
    "DirectoryPath",
    "SearchPath",
    "SearchDirectory",
    "File",
  ];
  for (const k of keys) {
    if (typeof args[k] === "string" && args[k].trim()) {
      paths.push(args[k].trim());
    }
  }
  return paths;
}

function isAllowedWardenMcpTool(toolName, args = {}) {
  const lower = String(toolName || "").toLowerCase();
  if (WARDEN_MCP_TOOLS.has(lower)) return true;
  for (const allowed of WARDEN_MCP_TOOLS) {
    if (lower.endsWith(`_${allowed}`) || lower.endsWith(`__${allowed}`)) {
      if (lower.startsWith("yopo-warden") || lower.startsWith("mcp__yopo-warden")) {
        return true;
      }
    }
  }
  if (lower === "call_mcp_tool") {
    const server = String(args.ServerName || args.serverName || "").trim();
    const tName = String(args.ToolName || args.toolName || "").trim();
    return ALLOWED_MCP_SERVERS.has(server) && WARDEN_MCP_TOOLS.has(tName);
  }
  return false;
}

/**
 * Evaluates per-agent tool access:
 * - `role === "normal"` or `mode === "UNRESTRICTED"` -> `allow`.
 * - `role === "warden"` -> strict allowlist (`WARDEN_BASE_ALLOWLIST` + `WARDEN_MCP_TOOLS`,
 *   plus `swarm` status-only if inside swarm, plus `READ_TOOLS` when `READ_ONLY` is active).
 */
export function evaluateWardenToolAccess(
  entry,
  toolName,
  args = {},
  workspacePaths = [],
  cwd = null
) {
  if (!entry || entry.role !== "warden" || entry.mode === "UNRESTRICTED") {
    return { decision: "allow" };
  }

  const normalizedTool = String(toolName || "").toLowerCase();

  if (WARDEN_BASE_ALLOWLIST.has(normalizedTool)) {
    return { decision: "allow" };
  }

  // In /swarm (/teamwork), allow checking board status (never spawning/killing workers)
  if (normalizedTool === "swarm" && String(args.action || "") === "status") {
    return { decision: "allow" };
  }

  if (isAllowedWardenMcpTool(normalizedTool, args)) {
    return { decision: "allow" };
  }

  if (READ_TOOLS.has(normalizedTool)) {
    if (isWardenSelfMetadataRead(normalizedTool, args, workspacePaths, cwd)) {
      return { decision: "allow" };
    }

    const nowMs = Date.now();
    const isExpired = Boolean(entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs);
    if (entry.mode !== "READ_ONLY" || isExpired) {
      const expiredNote = isExpired ? " (temporary grant expired)" : "";
      return {
        decision: "deny",
        reason: `YOPO_WARDEN_ISOLATED${expiredNote}: reading project files via '${toolName}' is disabled for this Codex Warden. Inspect Codex's Session Log via 'warden_read_session_log' instead, or toggle this agent's read access in the YOPO Dashboard (http://127.0.0.1:18990) / 'yopo-acl grant'.`,
      };
    }

    if (entry.allowAllRead) {
      return { decision: "allow" };
    }

    const targets = extractTargetPathsFromToolArgs(normalizedTool, args);
    if (targets.length === 0) {
      return {
        decision: "deny",
        reason: `YOPO_WARDEN_SCOPE_DENIED: '${toolName}' did not specify an explicit target path within granted paths (${entry.allowedPaths.join(", ")}).`,
      };
    }

    for (const target of targets) {
      if (!matchesAllowedPath(target, entry.allowedPaths, workspacePaths, cwd)) {
        return {
          decision: "deny",
          reason: `YOPO_WARDEN_SCOPE_DENIED: path '${target}' is outside granted read paths [${entry.allowedPaths.join(", ")}].`,
        };
      }
    }

    return { decision: "allow" };
  }

  return {
    decision: "deny",
    reason: `YOPO_WARDEN_HARD_LOCK: tool '${toolName}' is blocked for isolated Codex Warden '${entry.conversationId}'. Use yopo-warden MCP tools (including warden_read_session_log / warden_codex_fresh_reset) or reconfigure this agent in the YOPO Dashboard.`,
  };
}
