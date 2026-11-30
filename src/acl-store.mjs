import path from "node:path";
import {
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
  "read_resource",
]);

export const WRITE_EXEC_TOOLS = new Set([
  "run_command",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "command_status",
  "send_command_input",
]);

export function getAclPath() {
  return path.join(getStateDir(), "acl.json");
}

export function getAclAuditPath() {
  return path.join(getStateDir(), "acl-audit.jsonl");
}

function loadAcl() {
  return readJsonSafe(getAclPath(), { version: 1, conversations: {} });
}

function saveAcl(acl) {
  writeJsonAtomic(getAclPath(), acl, 0o600);
}

export function getConversationAcl(conversationId) {
  const acl = loadAcl();
  return acl.conversations[conversationId] || null;
}

export function registerWarden(conversationId, meta = {}) {
  const acl = loadAcl();
  const existing = acl.conversations[conversationId];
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
  acl.conversations[conversationId] = entry;
  saveAcl(acl);
  appendJsonl(getAclAuditPath(), { ts: now, action: "register_warden", conversationId, meta });
  return entry;
}

export function registerNormal(conversationId) {
  const acl = loadAcl();
  if (acl.conversations[conversationId]) return acl.conversations[conversationId];
  const now = new Date().toISOString();
  const entry = {
    conversationId,
    role: "normal",
    createdAt: now,
    updatedAt: now,
  };
  acl.conversations[conversationId] = entry;
  saveAcl(acl);
  return entry;
}

export function bindTaskToWarden(conversationId, taskId) {
  const acl = loadAcl();
  const entry = acl.conversations[conversationId];
  if (!entry || entry.role !== "warden") return null;
  entry.taskId = taskId;
  entry.updatedAt = new Date().toISOString();
  saveAcl(acl);
  return entry;
}

export function grantReadAccess(conversationId, opts = {}) {
  const acl = loadAcl();
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const ttlMs = opts.ttl ? parseDurationMs(opts.ttl) : 10 * 60 * 1000;
  const expiresAt = opts.noExpire ? null : new Date(nowMs + ttlMs).toISOString();

  const existing = acl.conversations[conversationId] || {
    conversationId,
    role: "warden",
    parentConvId: null,
    taskId: null,
    createdAt: now,
  };
  existing.role = "warden";
  existing.mode = "READ_ONLY";
  existing.allowAllRead = Boolean(opts.allowAllRead);
  existing.allowedPaths = Array.isArray(opts.allowedPaths)
    ? [...new Set(opts.allowedPaths.filter(Boolean))]
    : [];
  existing.expiresAt = expiresAt;
  existing.updatedAt = now;
  existing.reason = opts.reason || "Granted by parent/user via yopo-acl";

  if (!existing.allowAllRead && existing.allowedPaths.length === 0) {
    throw new Error("grantReadAccess requires at least one path (--paths) or --all-read");
  }

  acl.conversations[conversationId] = existing;
  saveAcl(acl);
  appendJsonl(getAclAuditPath(), {
    ts: now,
    action: "grant_read",
    conversationId,
    allowAllRead: existing.allowAllRead,
    allowedPaths: existing.allowedPaths,
    expiresAt,
    reason: existing.reason,
  });
  return existing;
}

export function lockWarden(conversationId, reason = "Locked by parent/user via yopo-acl") {
  const acl = loadAcl();
  const now = new Date().toISOString();
  const existing = acl.conversations[conversationId] || {
    conversationId,
    role: "warden",
    parentConvId: null,
    taskId: null,
    createdAt: now,
  };
  existing.role = "warden";
  existing.mode = "ISOLATED";
  existing.allowAllRead = false;
  existing.allowedPaths = [];
  existing.expiresAt = null;
  existing.updatedAt = now;
  existing.reason = reason;

  acl.conversations[conversationId] = existing;
  saveAcl(acl);
  appendJsonl(getAclAuditPath(), { ts: now, action: "lock", conversationId, reason });
  return existing;
}

export function listWardens() {
  const acl = loadAcl();
  const nowMs = Date.now();
  return Object.values(acl.conversations)
    .filter((c) => c.role === "warden")
    .map((c) => {
      const expired = Boolean(c.expiresAt && Date.parse(c.expiresAt) <= nowMs);
      return {
        ...c,
        effectiveMode: c.mode === "READ_ONLY" && !expired ? "READ_ONLY" : "ISOLATED",
        expired,
      };
    });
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

/**
 * Evaluates whether a warden conversation may execute `toolName` with `args`.
 * Always returns `{ decision: "allow" | "deny", reason?: string }`.
 */
export function evaluateWardenToolAccess(entry, toolName, args = {}, workspacePaths = [], cwd = process.cwd()) {
  if (!entry || entry.role !== "warden") {
    return { decision: "allow" };
  }

  const normalizedTool = String(toolName || "").toLowerCase();

  // Wardens NEVER get shell execution or file writes — hard invariant!
  if (WRITE_EXEC_TOOLS.has(normalizedTool)) {
    return {
      decision: "deny",
      reason: `YOPO_WARDEN_HARD_LOCK: tool '${toolName}' is permanently forbidden for codex-warden subagents. Delegate execution to Codex via yopo-warden MCP tools.`,
    };
  }

  // Allow MCP tools, messaging, focus/step tools, etc.
  if (!READ_TOOLS.has(normalizedTool)) {
    return { decision: "allow" };
  }

  // Read/search tool — check mode & TTL
  const nowMs = Date.now();
  const isExpired = Boolean(entry.expiresAt && Date.parse(entry.expiresAt) <= nowMs);
  if (entry.mode !== "READ_ONLY" || isExpired) {
    const expiredNote = isExpired ? " (temporary parent grant expired)" : "";
    return {
      decision: "deny",
      reason: `YOPO_WARDEN_ISOLATED${expiredNote}: reading/searching project files via '${toolName}' is hard-blocked to prevent context pollution. Review using task contract + Codex evidence + deterministic gate JSON, or ask the parent agent to run 'yopo-acl grant ${entry.conversationId} --paths <dir> --ttl 10m'.`,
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

  const roots = workspacePaths && workspacePaths.length > 0 ? workspacePaths : [cwd];
  for (const target of targets) {
    if (!matchesAllowedPath(target, entry.allowedPaths, roots)) {
      return {
        decision: "deny",
        reason: `YOPO_WARDEN_SCOPE_DENIED: path '${target}' is outside parent-granted read paths [${entry.allowedPaths.join(", ")}].`,
      };
    }
  }

  return { decision: "allow" };
}
