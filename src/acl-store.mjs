import fs from "node:fs";
import path from "node:path";
import {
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
 * Strict allowlist of MCP tools a `codex-warden` subagent may invoke.
 * ACL mutations AND `warden_task_create` are intentionally excluded:
 * wardens operate strictly on immutable Parent-authored tasks (`bin/yopo-task.mjs create`).
 */
export const WARDEN_MCP_TOOLS = new Set([
  "warden_list_profiles",
  "warden_list_models",
  "warden_task_status",
  "warden_codex_dispatch",
  "warden_codex_wait",
  "warden_codex_steer",
  "warden_codex_interrupt",
  "warden_run_gates",
  "warden_todo_verdict",
  "warden_emit_report",
]);

const ALLOWED_MCP_SERVERS = new Set(["yopo-warden", "yopo-warden_yopo-warden"]);

/**
 * Non-file, non-exec coordination tools allowed for a warden subagent.
 * Everything outside this set + WARDEN_MCP_TOOLS (+ READ_TOOLS when parent-granted)
 * is DEFAULT-DENIED!
 */
export const WARDEN_BASE_ALLOWLIST = new Set([
  "send_message",
  "update_focus",
  "update_steps",
]);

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
    role: "warden",
    parentConvId: meta.parentConvId || null,
    taskId: meta.taskId || null,
    mode: "ISOLATED", // ISOLATED | READ_ONLY
    allowAllRead: false,
    allowedPaths: [],
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    reason: meta.reason || "Auto-locked on warden session detection",
  };
  saveConversationAcl(entry);
  appendJsonl(getAclAuditPath(), { ts: now, action: "register_warden", conversationId, meta });
  return entry;
}

export function registerNormal(conversationId) {
  const existing = getConversationAcl(conversationId);
  if (existing) return existing;
  const now = new Date().toISOString();
  const entry = {
    conversationId,
    role: "normal",
    createdAt: now,
    updatedAt: now,
  };
  return saveConversationAcl(entry);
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
  if (!entry || entry.role !== "warden") return null;
  if (entry.taskId === taskId) return entry;
  entry.taskId = taskId;
  entry.updatedAt = new Date().toISOString();
  return saveConversationAcl(entry);
}

export function grantReadAccess(conversationId, opts = {}) {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const ttlMs = opts.ttl ? parseDurationMs(opts.ttl) : 10 * 60 * 1000;
  const expiresAt = opts.noExpire ? null : new Date(nowMs + ttlMs).toISOString();

  const existing = getConversationAcl(conversationId);
  if (existing && existing.role === "normal" && !opts.force) {
    throw new Error(
      `Conversation '${conversationId}' is registered as 'normal' (not a warden). Pass --force to override.`
    );
  }

  const allowAllRead = Boolean(opts.allowAllRead);
  const allowedPaths = Array.isArray(opts.allowedPaths)
    ? [...new Set(opts.allowedPaths.filter(Boolean))]
    : [];
  if (!allowAllRead && allowedPaths.length === 0) {
    throw new Error("grantReadAccess requires at least one path (--paths) or --all-read");
  }

  const entry = existing || {
    conversationId,
    role: "warden",
    parentConvId: null,
    taskId: null,
    createdAt: now,
  };
  entry.role = "warden";
  entry.mode = "READ_ONLY";
  entry.allowAllRead = allowAllRead;
  entry.allowedPaths = allowedPaths;
  entry.expiresAt = expiresAt;
  entry.updatedAt = now;
  entry.reason = opts.reason || "Granted by parent/user via yopo-acl";

  saveConversationAcl(entry);
  appendJsonl(getAclAuditPath(), {
    ts: now,
    action: "grant_read",
    conversationId,
    allowAllRead,
    allowedPaths,
    expiresAt,
    reason: entry.reason,
  });
  return entry;
}

export function lockWarden(conversationId, opts = {}) {
  const reason = typeof opts === "string" ? opts : opts.reason || "Locked by parent/user via yopo-acl";
  const force = typeof opts === "object" && Boolean(opts.force);
  const now = new Date().toISOString();

  const existing = getConversationAcl(conversationId);
  if (existing && existing.role === "normal" && !force) {
    throw new Error(
      `Conversation '${conversationId}' is registered as 'normal' (not a warden). Pass --force to lock it as a warden.`
    );
  }

  const entry = existing || {
    conversationId,
    role: "warden",
    parentConvId: null,
    taskId: null,
    createdAt: now,
  };
  entry.role = "warden";
  entry.mode = "ISOLATED";
  entry.allowAllRead = false;
  entry.allowedPaths = [];
  entry.expiresAt = null;
  entry.updatedAt = now;
  entry.reason = reason;

  saveConversationAcl(entry);
  appendJsonl(getAclAuditPath(), { ts: now, action: "lock", conversationId, reason });
  return entry;
}

export function listWardens() {
  const dir = getAclDir();
  const nowMs = Date.now();
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  const wardens = [];

  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const full = path.join(dir, f);
    const c = readJsonSafe(full, null);
    if (!c) continue;
    if (c.role === "normal") {
      // Opportunistically prune stale normal-session cache entries > 7 days old
      const age = nowMs - Date.parse(c.updatedAt || c.createdAt || 0);
      if (Number.isFinite(age) && age > sevenDaysMs) {
        try {
          fs.unlinkSync(full);
        } catch {
          // ignore
        }
      }
      continue;
    }
    if (c.role === "warden") {
      const expired = Boolean(c.expiresAt && Date.parse(c.expiresAt) <= nowMs);
      wardens.push({
        ...c,
        effectiveMode: c.mode === "READ_ONLY" && !expired ? "READ_ONLY" : "ISOLATED",
        expired,
      });
    }
  }
  return wardens;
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

  // Direct MCP tool invocation (e.g. `warden_codex_dispatch` or `yopo-warden_warden_codex_dispatch`)
  if (WARDEN_MCP_TOOLS.has(lower)) return true;
  for (const allowed of WARDEN_MCP_TOOLS) {
    if (lower.endsWith(`_${allowed}`) || lower.endsWith(`__${allowed}`)) {
      // Ensure prefix belongs to yopo-warden server
      if (lower.startsWith("yopo-warden") || lower.startsWith("mcp__yopo-warden")) {
        return true;
      }
    }
  }

  // Lazy MCP invocation via `call_mcp_tool`
  if (lower === "call_mcp_tool") {
    const server = String(args.ServerName || args.serverName || "").trim();
    const tName = String(args.ToolName || args.toolName || "").trim();
    return ALLOWED_MCP_SERVERS.has(server) && WARDEN_MCP_TOOLS.has(tName);
  }

  return false;
}

/**
 * STRICT ALLOWLIST policy for `role === "warden"`.
 * - Normal conversations -> immediate `allow`.
 * - Wardens -> ONLY allowed:
 *     1) `yopo-warden` MCP tools (validated server + tool name),
 *     2) `WARDEN_BASE_ALLOWLIST` (`send_message`, `update_focus`, `update_steps`),
 *     3) `READ_TOOLS` strictly when Parent granted `READ_ONLY` + non-expired TTL + path within `allowedPaths`.
 * - Every other tool (write/exec, other MCP servers, subagent/swarm/workflow, browser, etc.) is DEFAULT-DENIED!
 */
export function evaluateWardenToolAccess(
  entry,
  toolName,
  args = {},
  workspacePaths = [],
  cwd = null
) {
  if (!entry || entry.role !== "warden") {
    return { decision: "allow" };
  }

  const normalizedTool = String(toolName || "").toLowerCase();

  if (WARDEN_BASE_ALLOWLIST.has(normalizedTool)) {
    return { decision: "allow" };
  }

  if (isAllowedWardenMcpTool(normalizedTool, args)) {
    return { decision: "allow" };
  }

  if (READ_TOOLS.has(normalizedTool)) {
    const nowMs = Date.now();
    const isExpired = Boolean(entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs);
    if (entry.mode !== "READ_ONLY" || isExpired) {
      const expiredNote = isExpired ? " (temporary parent grant expired)" : "";
      return {
        decision: "deny",
        reason: `YOPO_WARDEN_ISOLATED${expiredNote}: reading/searching project files via '${toolName}' is hard-blocked to prevent context pollution. Review via task contract + Codex evidence + deterministic gate JSON, or ask Parent Agent to run 'yopo-acl grant ${entry.conversationId} --paths <dir> --ttl 10m'.`,
      };
    }

    if (entry.allowAllRead) {
      return { decision: "allow" };
    }

    const targets = extractTargetPathsFromToolArgs(normalizedTool, args);
    if (targets.length === 0) {
      return {
        decision: "deny",
        reason: `YOPO_WARDEN_SCOPE_DENIED: '${toolName}' did not specify an explicit target path within parent-granted paths (${entry.allowedPaths.join(", ")}).`,
      };
    }

    for (const target of targets) {
      if (!matchesAllowedPath(target, entry.allowedPaths, workspacePaths, cwd)) {
        return {
          decision: "deny",
          reason: `YOPO_WARDEN_SCOPE_DENIED: path '${target}' is outside parent-granted read paths [${entry.allowedPaths.join(", ")}].`,
        };
      }
    }

    return { decision: "allow" };
  }

  // Default-deny ALL other tools (run_command, write/edit, other MCPs, invoke_subagent, swarm, browser, etc.)
  return {
    decision: "deny",
    reason: `YOPO_WARDEN_HARD_LOCK: tool '${toolName}' is not in the codex-warden strict allowlist. Delegate coding to Codex via yopo-warden MCP tools or communicate with Parent via send_message.`,
  };
}
