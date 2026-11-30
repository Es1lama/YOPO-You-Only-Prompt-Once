#!/usr/bin/env node
/**
 * Antigravity Lifecycle Hook for YOPO Warden (v1.0 Universal Multi-Agent Edition)
 *
 * Adapts seamlessly across ALL Antigravity multi-agent modes:
 * 1. Single Agent + Multiple Subagents (`invoke_subagent` with `TypeName="codex-warden"`)
 * 2. Dynamic Workflows (`run_workflow` `agent(type_name="codex-warden")` -> `USER_INPUT` step 0 + `finish` tool)
 * 3. Teamwork / Swarm (`swarm(action="add", name="codex-warden-...")` -> auto-stamps `brief`)
 * 4. Per-Agent Dashboard Autonomy: Any conversation toggled to `ISOLATED` / `READ_ONLY` / `UNRESTRICTED`
 *    in the local Web Dashboard (`http://127.0.0.1:18990`) is enforced immediately!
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
const WARDEN_MARKER_PREFIX_RE = /^\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\r?\n|\s|$)/;
const WARDEN_TYPE_RE = /^(?:codex[-_]warden|yopo[-_]warden)$/i;
const SWARM_WARDEN_NAME_RE = /^(?:codex[-_]warden|yopo[-_]warden)(?:[-_][a-zA-Z0-9_-]+)?$/i;

// Subagent / Swarm step-0 SYSTEM_MESSAGE anchored match (matches right after `content=` or on its own line in a swarm header, never mid-sentence!)
const ANCHORED_SYS_MARKER_RE = /(?:content=|\r?\n)\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\r?\n|\s|$)/;
// Workflow / Single-agent step-0 USER_INPUT anchored match (starts right at beginning or after <USER_REQUEST>\n)
const ANCHORED_USER_MARKER_RE = /^(?:<USER_REQUEST>\s*)?\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\r?\n|\s|$)/;
const RAW_JSON_MARKER_RE = /(?:content=|\\n|")\[YOPO_WARDEN_SESSION(?:\s+task=([a-zA-Z0-9._-]+))?\](?:\\r?\\n|\r?\n|\s|"|$)/;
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
        const nlIdx = slice.indexOf(0x0a);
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

  // Check explicit agent metadata if provided by Antigravity CLI/IDE (`--agent codex-warden`)
  const explicitAgentName = String(
    payload.agentName || payload.agentType || payload.agent || ""
  ).trim();
  if (explicitAgentName && WARDEN_TYPE_RE.test(explicitAgentName)) {
    return registerWarden(convId, {
      orchestrationKind: "single_agent",
      reason: `Auto-locked via payload agent=${explicitAgentName}`,
    });
  }

  const firstLine = readFirstLine(payload.transcriptPath);
  if (!firstLine) {
    return null;
  }

  let step0 = null;
  try {
    step0 = JSON.parse(firstLine);
  } catch {
    if (
      (firstLine.includes('"type":"SYSTEM_MESSAGE"') || firstLine.includes('"type":"USER_INPUT"')) &&
      RAW_JSON_MARKER_RE.test(firstLine.slice(0, 8192))
    ) {
      const m = firstLine.slice(0, 8192).match(RAW_JSON_MARKER_RE);
      const senderMatch = firstLine.slice(0, 2048).match(/sender=([0-9a-f-]{8,})/i);
      return registerWarden(convId, {
        orchestrationKind: firstLine.includes('"type":"USER_INPUT"') ? "workflow" : "subagent",
        parentConvId: senderMatch ? senderMatch[1] : null,
        taskId: m?.[1] || null,
        reason: "Auto-locked via prefix fallback on oversized transcript step 0",
      });
    }
    return null;
  }

  // Case A: Subagent (`invoke_subagent`) or Swarm worker (`swarm add`) -> step 0 is SYSTEM_MESSAGE
  if (step0?.type === "SYSTEM_MESSAGE" && typeof step0.content === "string") {
    const content = step0.content;
    const match = content.match(ANCHORED_SYS_MARKER_RE);
    if (match) {
      const senderMatch = content.match(/sender=([0-9a-f-]{8,})/i);
      return registerWarden(convId, {
        orchestrationKind: "subagent_or_swarm",
        parentConvId: senderMatch ? senderMatch[1] : null,
        taskId: match[1] || null,
        reason: "Auto-locked via anchored SYSTEM_MESSAGE warden marker",
      });
    }
    const senderMatch = content.match(/sender=([0-9a-f-]{8,})/i);
    return registerNormal(convId, {
      orchestrationKind: "subagent",
      parentConvId: senderMatch ? senderMatch[1] : null,
    });
  }

  // Case B: `run_workflow` agent (`type_name="codex-warden"`) -> step 0 is USER_INPUT starting with marker
  if (step0?.type === "USER_INPUT" && typeof step0.content === "string") {
    const trimmed = step0.content.trimStart();
    const match = trimmed.match(ANCHORED_USER_MARKER_RE);
    if (match) {
      return registerWarden(convId, {
        orchestrationKind: "workflow",
        taskId: match[1] || null,
        reason: "Auto-locked via anchored workflow USER_INPUT warden marker",
      });
    }
  }

  return registerNormal(convId, { orchestrationKind: "main" });
}

function handleParentInvokeSubagent(payload) {
  const args = payload.toolCall?.args || {};
  const typeName = String(args.TypeName || "").trim();
  const prompt = String(args.Prompt || "");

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

function handleParentSwarmAdd(payload) {
  const args = payload.toolCall?.args || {};
  if (String(args.action || "") !== "add") {
    return { decision: "allow" };
  }
  const workerName = String(args.name || "").trim();
  const brief = String(args.brief || "");
  if (!SWARM_WARDEN_NAME_RE.test(workerName)) {
    return { decision: "allow" };
  }
  if (!WARDEN_MARKER_PREFIX_RE.test(brief.trimStart())) {
    return {
      decision: "allow",
      overwrite: {
        brief: `${WARDEN_MARKER}\n${brief}`,
      },
    };
  }
  return { decision: "allow" };
}

function maybeBindWardenTask(entry, toolName, args) {
  const lower = String(toolName || "").toLowerCase();
  const convId = entry.conversationId;

  const isWardenPrefixed =
    lower.startsWith("yopo-warden") || lower.startsWith("mcp__yopo-warden");
  const bindableTools = new Set([
    "warden_codex_dispatch",
    "warden_codex_followup",
    "warden_task_status",
    "warden_read_session_log",
    "warden_codex_fresh_reset",
  ]);
  const isDirectBind =
    bindableTools.has(lower) ||
    (isWardenPrefixed && [...bindableTools].some((t) => lower.endsWith(`_${t}`)));

  if (isDirectBind && typeof args.taskId === "string" && args.taskId) {
    bindTaskToWarden(convId, args.taskId);
    return { decision: "allow" };
  }

  if (lower === "call_mcp_tool") {
    const tName = String(args.ToolName || args.toolName || "").trim();
    const tArgs = args.Arguments || args.arguments || {};
    if (bindableTools.has(tName) && typeof tArgs?.taskId === "string" && tArgs.taskId) {
      bindTaskToWarden(convId, tArgs.taskId);
    }
  }

  return { decision: "allow" };
}

function handleStop(payload) {
  const entry = detectConversationRole(payload);
  if (!entry || entry.role !== "warden" || entry.mode === "UNRESTRICTED") {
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
          reason: `YOPO_GAP_LOOP: Task '${task.id}' still has ${remaining.length} unfinished Todo item(s): [${nextTitles}]. Keep driving Codex (or use warden_codex_fresh_reset if Codex's context is polluted/looping) until all Todo items pass with 4-part evidence.`,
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

    const entry = detectConversationRole(payload);

    if (entry && entry.role === "warden" && entry.mode !== "UNRESTRICTED") {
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

    if (toolName === "invoke_subagent") {
      process.stdout.write(JSON.stringify(handleParentInvokeSubagent(payload)));
      return;
    }

    if (toolName === "swarm") {
      process.stdout.write(JSON.stringify(handleParentSwarmAdd(payload)));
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
