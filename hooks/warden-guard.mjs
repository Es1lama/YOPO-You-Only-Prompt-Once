#!/usr/bin/env node
/**
 * Antigravity Lifecycle Hook for YOPO Warden
 *
 * Responsibilities:
 * 1. PreToolUse(invoke_subagent): When parent spawns `codex-warden` / `yopo-warden`,
 *    automatically injects `[YOPO_WARDEN_SESSION]` prefix into Prompt via `overwrite`
 *    so the child subagent is guaranteed to self-lock before its first tool call.
 * 2. PreToolUse(*): Identifies warden conversations via ACL cache + transcript step 0.
 *    - Parent & normal subagents -> immediate `allow` (zero interference).
 *    - Warden subagents -> hard `deny` on write/exec tools always, hard `deny` on
 *      read/search tools unless parent explicitly granted path-scoped READ_ONLY within TTL.
 * 3. Stop: If a warden subagent tries to stop early while its Todo wall still has
 *    unfinished items, returns `{"decision": "continue"}` (YOPO anti-early-stop loop).
 */

import fs from "node:fs";
import path from "node:path";
import {
  getConversationAcl,
  registerWarden,
  registerNormal,
  evaluateWardenToolAccess,
} from "../src/acl-store.mjs";
import { getStateDir, readJsonSafe } from "../src/paths.mjs";

const WARDEN_MARKER = "[YOPO_WARDEN_SESSION]";
const WARDEN_TYPE_RE = /^(?:codex[-_]warden|yopo[-_]warden)$/i;

function readFirstLine(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(16384);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const chunk = buf.toString("utf8", 0, n);
      const nl = chunk.indexOf("\n");
      return nl >= 0 ? chunk.slice(0, nl) : chunk;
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

  // Read step 0 of this conversation's transcript.
  // Parent sessions start with USER_INPUT; subagent sessions start with SYSTEM_MESSAGE
  // carrying `sender=<parentConvId> ... content=<prompt>`.
  const firstLine = readFirstLine(payload.transcriptPath);
  if (!firstLine) {
    // At SessionStart the transcript might not yet be flushed; defer classification
    return null;
  }

  let step0 = null;
  try {
    step0 = JSON.parse(firstLine);
  } catch {
    return null;
  }

  if (step0?.type === "SYSTEM_MESSAGE" && typeof step0.content === "string") {
    const content = step0.content;
    if (content.includes(WARDEN_MARKER)) {
      const senderMatch = content.match(/sender=([0-9a-f-]{8,})/i);
      const taskMatch = content.match(/\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\]/);
      return registerWarden(convId, {
        parentConvId: senderMatch ? senderMatch[1] : null,
        taskId: taskMatch?.[1] || null,
        reason: "Auto-locked via transcript step 0 warden marker",
      });
    }
  }

  return registerNormal(convId);
}

function handleInvokeSubagentPreTool(payload) {
  const args = payload.toolCall?.args || {};
  const typeName = String(args.TypeName || "").trim();
  const role = String(args.Role || "").trim();
  const prompt = String(args.Prompt || "");

  const isWardenSpawn =
    WARDEN_TYPE_RE.test(typeName) || /codex[-_\s]?warden|yopo[-_\s]?warden/i.test(role);

  if (!isWardenSpawn) {
    return { decision: "allow" };
  }

  if (!prompt.includes(WARDEN_MARKER)) {
    return {
      decision: "allow",
      overwrite: {
        Prompt: `${WARDEN_MARKER}\n${prompt}`,
      },
    };
  }
  return { decision: "allow" };
}

function handleStop(payload) {
  const entry = detectConversationRole(payload);
  if (!entry || entry.role !== "warden") {
    return {};
  }
  // Avoid infinite loops or blocking user cancellation / hard errors
  if (payload.continuationActive === true) return {};
  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") return {};

  // Check if there is an active task bound to this warden with unfinished Todo items
  const tasksDir = path.join(getStateDir(), "tasks");
  if (!fs.existsSync(tasksDir)) return {};

  try {
    const files = fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const task = readJsonSafe(path.join(tasksDir, f), null);
      if (!task) continue;
      if (task.status !== "active") continue;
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
          reason: `YOPO_GAP_LOOP: Task '${task.id}' still has ${remaining.length} unfinished Todo item(s): [${nextTitles}]. Continue supervising Codex until all Todo items pass gates, or explicitly mark the task blocked/failed and emit a sanitized delivery report.`,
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

    // Defense-in-depth: parent spawning codex-warden automatically stamps marker
    if (toolName === "invoke_subagent") {
      process.stdout.write(JSON.stringify(handleInvokeSubagentPreTool(payload)));
      return;
    }

    const entry = detectConversationRole(payload);
    if (!entry || entry.role !== "warden") {
      process.stdout.write(JSON.stringify({ decision: "allow" }));
      return;
    }

    const verdict = evaluateWardenToolAccess(
      entry,
      toolName,
      payload.toolCall?.args || {},
      payload.workspacePaths || [],
      payload.cwd || process.cwd()
    );
    process.stdout.write(JSON.stringify(verdict));
    return;
  }

  if (event === "Stop") {
    process.stdout.write(JSON.stringify(handleStop(payload)));
    return;
  }

  process.stdout.write(JSON.stringify({}));
}

main();
