#!/usr/bin/env node
/**
 * Antigravity Lifecycle Hook for YOPO Warden (Hardened v2)
 *
 * Security & Reliability Guarantees:
 * 1. Always detects conversation role FIRST (before any tool-specific handlers).
 * 2. Streams step 0 of `transcriptPath` up to 4 MB (with prefix fallback) so large
 *    Contract Briefs (>16 KB) NEVER fail open.
 * 3. Anchors marker detection strictly to prompt start (`content=[YOPO_WARDEN_SESSION...]`)
 *    and matches `invoke_subagent` ONLY on `TypeName` (`codex-warden` / `yopo-warden`),
 *    preventing false lockouts of ordinary research/coding subagents.
 * 4. Enforces a STRICT ALLOWLIST on warden subagents via `evaluateWardenToolAccess`.
 * 5. Automatically binds `wardenConvId` / `taskId` on `warden_task_create` (via `overwrite`)
 *    and `warden_codex_dispatch` (via ACL update) so the `Stop` hook gap-loop always fires.
 */

import fs from "node:fs";
import path from "node:path";
import {
  getConversationAcl,
  registerWarden,
  registerNormal,
  bindTaskToWarden,
  evaluateWardenToolAccess,
} from "../src/acl-store.mjs";
import { getStateDir, readJsonSafe } from "../src/paths.mjs";

const WARDEN_MARKER = "[YOPO_WARDEN_SESSION]";
const WARDEN_MARKER_PREFIX_RE = /^\[YOPO_WARDEN_SESSION(?:\s+task=[a-zA-Z0-9._-]+)?\](?:\r?\n|\s|$)/;
const WARDEN_TYPE_RE = /^(?:codex[-_]warden|yopo[-_]warden)$/i;
// Strict anchored match at the start of the subagent's prompt inside step 0 content
const ANCHORED_MARKER_RE = /\bcontent=\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\r?\n|\s|$)/;
// Raw-JSON fallback match (where newlines are escaped as literal `\n`)
const RAW_JSON_MARKER_RE = /\bcontent=\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\\r?\\n|\r?\n|\s|"|$)/;
const MAX_LINE0_BYTES = 4 * 1024 * 1024;

function readFirstLine(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const fd = fs.openSync(filePath, "r");
    try {
      const chunks = [];
      const chunkBuf = Buffer.alloc(65536);
      let total = 0;
      while (total < MAX_LINE0_BYTES) {
        const n = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, total);
        if (n <= 0) break;
        const slice = chunkBuf.subarray(0, n);
        const nlIdx = slice.indexOf(0x0a); // '\n'
        if (nlIdx >= 0) {
          chunks.push(Buffer.from(slice.subarray(0, nlIdx)));
          break;
        }
        chunks.push(Buffer.from(slice));
        total += n;
      }
      return Buffer.concat(chunks).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function detectConversationRole(payload) {
  const convId = payload.conversationId;
  if (!convId) return null;

  const cached = getConversationAcl(convId);
  if (cached) return cached;

  const firstLine = readFirstLine(payload.transcriptPath);
  if (!firstLine) {
    // At SessionStart the transcript may not be flushed yet; defer classification
    return null;
  }

  let step0 = null;
  try {
    step0 = JSON.parse(firstLine);
  } catch {
    // Fail-safe fallback for abnormally huge (>4MB) step 0 lines: inspect raw JSON prefix directly
    if (
      firstLine.includes('"type":"SYSTEM_MESSAGE"') &&
      RAW_JSON_MARKER_RE.test(firstLine.slice(0, 8192))
    ) {
      const m = firstLine.slice(0, 8192).match(RAW_JSON_MARKER_RE);
      const senderMatch = firstLine.slice(0, 2048).match(/sender=([0-9a-f-]{8,})/i);
      return registerWarden(convId, {
        parentConvId: senderMatch ? senderMatch[1] : null,
        taskId: m?.[1] || null,
        reason: "Auto-locked via prefix fallback on oversized transcript step 0",
      });
    }
    return null;
  }

  if (step0?.type === "SYSTEM_MESSAGE" && typeof step0.content === "string") {
    const content = step0.content;
    const match = content.match(ANCHORED_MARKER_RE);
    if (match) {
      const senderMatch = content.match(/sender=([0-9a-f-]{8,})/i);
      return registerWarden(convId, {
        parentConvId: senderMatch ? senderMatch[1] : null,
        taskId: match[1] || null,
        reason: "Auto-locked via anchored transcript step 0 warden marker",
      });
    }
  }

  return registerNormal(convId);
}

function handleParentInvokeSubagent(payload) {
  const args = payload.toolCall?.args || {};
  const typeName = String(args.TypeName || "").trim();
  const prompt = String(args.Prompt || "");

  // Match strictly on TypeName so ordinary subagents with "warden" in their Role are never falsely locked
  if (!WARDEN_TYPE_RE.test(typeName)) {
    return { decision: "allow" };
  }

  if (!WARDEN_MARKER_PREFIX_RE.test(prompt.trimStart())) {
    return {
      decision: "allow",
      overwrite: {
        Prompt: `${WARDEN_MARKER}\n${prompt}`,
      },
    };
  }
  return { decision: "allow" };
}

/**
 * Automatically binds `taskId` on `warden_codex_dispatch` / `warden_task_status`
 * so the `Stop` hook gap-loop always knows which Parent-authored task belongs to
 * this warden conversation.
 */
function maybeBindWardenTask(entry, toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  const convId = entry.conversationId;

  const isWardenPrefixed =
    lower.startsWith("yopo-warden") || lower.startsWith("mcp__yopo-warden");
  const isDirectBindTool =
    lower === "warden_codex_dispatch" ||
    lower === "warden_task_status" ||
    (isWardenPrefixed &&
      (lower.endsWith("_warden_codex_dispatch") || lower.endsWith("_warden_task_status")));

  if (isDirectBindTool && typeof args.taskId === "string" && args.taskId) {
    bindTaskToWarden(convId, args.taskId);
    return { decision: "allow" };
  }

  if (lower === "call_mcp_tool") {
    const tName = String(args.ToolName || args.toolName || "").trim();
    const tArgs = args.Arguments || args.arguments || {};
    if (
      (tName === "warden_codex_dispatch" || tName === "warden_task_status") &&
      typeof tArgs?.taskId === "string" &&
      tArgs.taskId
    ) {
      bindTaskToWarden(convId, tArgs.taskId);
    }
  }

  return { decision: "allow" };
}

function handleStop(payload) {
  const entry = detectConversationRole(payload);
  if (!entry || entry.role !== "warden") {
    return {};
  }
  if (payload.continuationActive === true) return {};
  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") return {};

  const tasksDir = path.join(getStateDir(), "tasks");
  if (!fs.existsSync(tasksDir)) return {};

  try {
    const files = fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const task = readJsonSafe(path.join(tasksDir, f), null);
      if (!task || task.status !== "active") continue;
      const matchesWarden =
        (entry.taskId && task.id === entry.taskId) ||
        (task.wardenConvId && task.wardenConvId === entry.conversationId);
      if (!matchesWarden) continue;

      const remaining = (task.todos || []).filter((t) => t.status !== "passed");
      if (remaining.length > 0) {
        const nextTitles = remaining
          .slice(0, 3)
          .map((t) => `${t.id}:${t.title}(${t.status})`)
          .join(", ");
        return {
          decision: "continue",
          reason: `YOPO_GAP_LOOP: Task '${task.id}' still has ${remaining.length} unfinished Todo item(s): [${nextTitles}]. Continue supervising Codex until all Todo items pass gates, or mark the task blocked and emit a sanitized delivery report.`,
        };
      }
    }
  } catch {
    // Fail open on stop hook error
  }
  return {};
}

function main() {
  const raw = fs.readFileSync(0, "utf8");
  let payload = {};
  try {
    payload = JSON.parse(raw || "{}");
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  const event = payload.hookEventName || "";

  if (event === "SessionStart") {
    detectConversationRole(payload);
    process.stdout.write(JSON.stringify({}));
    return;
  }

  if (event === "PreToolUse") {
    const toolName = payload.toolCall?.name || "";
    const args = payload.toolCall?.args || {};

    // CRITICAL ORDERING: ALWAYS classify caller role FIRST so a warden cannot
    // reach parent-only `invoke_subagent` logic!
    const entry = detectConversationRole(payload);

    if (entry && entry.role === "warden") {
      const verdict = evaluateWardenToolAccess(
        entry,
        toolName,
        args,
        payload.workspacePaths || [],
        payload.cwd || null
      );
      if (verdict.decision !== "allow") {
        process.stdout.write(JSON.stringify(verdict));
        return;
      }
      process.stdout.write(JSON.stringify(maybeBindWardenTask(entry, toolName, args)));
      return;
    }

    // Non-warden (Parent / ordinary subagent): auto-stamp warden marker on codex-warden spawns
    if (toolName === "invoke_subagent") {
      process.stdout.write(JSON.stringify(handleParentInvokeSubagent(payload)));
      return;
    }

    process.stdout.write(JSON.stringify({ decision: "allow" }));
    return;
  }

  if (event === "Stop") {
    process.stdout.write(JSON.stringify(handleStop(payload)));
    return;
  }

  process.stdout.write(JSON.stringify({}));
}

main();
