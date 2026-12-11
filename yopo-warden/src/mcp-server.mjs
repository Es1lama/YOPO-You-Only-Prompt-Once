#!/usr/bin/env node
/**
 * YOPO Warden Stdio MCP Server (Session Log Audit, Clean Handback & Fresh Session Reset)
 */

import path from "node:path";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { listProfiles, getProfile } from "./profile-store.mjs";
import {
  createTask,
  loadTask,
  saveTask,
  listTasks,
  getSiblingScopeContext,
  resolveClaimableTodo,
  claimTodoItem,
  consumeHumanNotes,
  resetTaskCodexSession,
  markTaskSessionReleased,
  attachGateReport,
  recordTodoVerdict,
  appendTurnRecord,
  buildSanitizedReport,
} from "./task-store.mjs";
import { captureGitBaseline, inspectGitChanges, runDeterministicGates } from "./gate-runner.mjs";
import {
  CodexConnectionPool,
  detectFailureModes,
  sanitizeCodexProseForWarden,
} from "./codex-client.mjs";
import {
  cleanSessionUserOrAgentText,
  forkCodexSession,
  isActiveWriterConflictError,
  listCodexSessions,
  readCodexSessionContext,
  resolveSessionAdoption,
  unsubscribeCodexSession,
} from "./codex-sessions.mjs";
import {
  appendSessionTurnLog,
  readSessionTurnLogs,
  auditClaimAgainstSessionLog,
} from "./session-log.mjs";
import { bindTaskToWarden, findAssignedProfileForTask } from "./acl-store.mjs";
import { assertSafeTaskCwd, revertUncommittedInScope } from "./paths.mjs";

const execFileAsync = promisify(execFile);
const pool = new CodexConnectionPool();
const turnPreFiles = new Map();
const sessionOperations = new Map();
const SESSION_MUTATIONS = new Set([
  "warden_codex_dispatch",
  "warden_codex_fresh_reset",
  "warden_release_session",
  "warden_emit_report",
]);

const TOOLS = [
  {
    name: "warden_list_profiles",
    description:
      "List all configured Codex & API profiles (Mac multi-account CODEX_HOME slots, upstream API -> Codex, and Direct API workers).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "warden_list_models",
    description:
      "Query live accessible model IDs and reasoning efforts for a given profile.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Profile name (omit for defaultProfile)." },
      },
    },
  },
  {
    name: "warden_list_sessions",
    description: "List Codex sessions available to the selected profile.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string" },
        cwd: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1 },
        includeArchived: { type: "boolean" },
      },
    },
  },
  {
    name: "warden_read_session_context",
    description: "Read a bounded, sanitized excerpt of a Codex session by thread or task ID.",
    inputSchema: {
      type: "object",
      anyOf: [{ required: ["threadId"] }, { required: ["taskId"] }],
      properties: {
        threadId: { type: "string" },
        taskId: { type: "string" },
        profile: { type: "string" },
        maxTurns: { type: "integer", minimum: 1 },
        maxChars: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "warden_release_session",
    description: "Unsubscribe from a task's Codex thread and clear its active turn.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: { taskId: { type: "string" } },
    },
  },
  {
    name: "warden_task_create",
    description:
      "Parent-only task creation (blocked for isolated codex-warden subagents; custom shell gateCommands require `bin/yopo-task.mjs create` or Web Dashboard).",
    inputSchema: {
      type: "object",
      required: ["goal"],
      anyOf: [{ required: ["cwd"] }, { required: ["adoptThreadId"] }],
      properties: {
        taskId: { type: "string" },
        goal: { type: "string" },
        cwd: { type: "string" },
        adoptThreadId: { type: "string", description: "Session ID, unambiguous prefix, latest, or title keyword." },
        takeoverMode: { type: "string", enum: ["auto", "resume", "fork"] },
        profile: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description:
            "Codex sandbox mode. Default workspace-write; use danger-full-access only when remote SSH, outbound network, or cross-workspace access is explicitly required.",
        },
        allowedDirs: { type: "array", items: { type: "string" } },
        enableCharterChecks: { type: "boolean" },
        todos: { type: "array", items: { oneOf: [{ type: "string" }, { type: "object" }] } },
      },
    },
  },
  {
    name: "warden_task_status",
    description: "Inspect Goal, Todo wall progress, active Codex session/turn, session reset history, and latest gate report.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID; omit to list all tasks." },
      },
    },
  },
  {
    name: "warden_codex_dispatch",
    description:
      "Claim the active/next Todo item and send a clean, direct first-person instruction to Codex (sent verbatim without internal Todo/task prefixes; never include Todo IDs, task IDs, gate regex/byte metrics, coined jargon, or third-person 'the user' phrasing).",
    inputSchema: {
      type: "object",
      required: ["taskId", "instruction"],
      properties: {
        taskId: { type: "string" },
        todoId: { type: "string" },
        instruction: { type: "string" },
        effort: { type: "string" },
        model: { type: "string" },
        freshThread: { type: "boolean", description: "Start a brand-new zero-history Codex session." },
      },
    },
  },
  {
    name: "warden_codex_followup",
    description:
      "Ask Codex a direct follow-up question in the active session (just like a human tech lead probing a vague claim, edge case, or design choice) and get its reply without resetting Todo attempts or adding prompt boilerplate.",
    inputSchema: {
      type: "object",
      required: ["taskId", "question"],
      properties: {
        taskId: { type: "string" },
        question: { type: "string", description: "Direct question or clarification request for Codex." },
        timeoutSec: { type: "number" },
        freshThread: { type: "boolean", description: "Start a brand-new zero-history Codex session." },
      },
    },
  },
  {
    name: "warden_codex_wait",
    description:
      "Wait for the active Codex turn to finish, run deterministic gates, and return a concise result.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        timeoutSec: { type: "number" },
        stallTimeoutSec: { type: "number" },
        runGates: { type: "boolean" },
        expectCodeChanges: { type: "boolean" },
      },
    },
  },
  {
    name: "warden_read_session_log",
    description:
      "On-demand spot-check: read recent compact turn logs (commands run, exit codes, files edited) only when Codex's reply looks suspicious or incomplete.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        turnId: { type: "string", description: "Optional specific turnId to inspect." },
        limit: { type: "number", description: "Max recent turns to return (default: 3)." },
      },
    },
  },
  {
    name: "warden_codex_fresh_reset",
    description:
      "Clean-Slate Session Reset: when Codex loops, runs wild, or gets confused from a bloated context, discard the current Codex session, optionally revert uncommitted working-tree mess in allowedDirs, record concise pitfallsToAvoid, and prepare a brand-new zero-history session!",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        reason: { type: "string", description: "Why the old session is being discarded (e.g. context rot / looping)." },
        pitfallsToAvoid: {
          oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "Crisp lessons/constraints carried into the fresh zero-history session so Codex doesn't repeat the same mistake.",
        },
        revertUncommittedInScope: {
          type: "boolean",
          description: "If true, safely reverts uncommitted changes inside allowedDirs (preserving baseline dirty files) before restarting cleanly.",
        },
        revertUncommitted: {
          type: "boolean",
          description: "Alias for revertUncommittedInScope.",
        },
      },
    },
  },
  {
    name: "warden_codex_steer",
    description: "Send a mid-turn steering correction (`turn/steer`) to a running Codex turn.",
    inputSchema: {
      type: "object",
      required: ["taskId", "instruction"],
      properties: {
        taskId: { type: "string" },
        instruction: { type: "string" },
      },
    },
  },
  {
    name: "warden_codex_interrupt",
    description: "Immediately interrupt/cancel a runaway or stalled Codex turn.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: { taskId: { type: "string" } },
    },
  },
  {
    name: "warden_run_gates",
    description: "Run deterministic verification gates asynchronously and return compact JSON.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: { taskId: { type: "string" } },
    },
  },
  {
    name: "warden_todo_verdict",
    description:
      "Record acceptance verdict for the active Todo item: `passed` (requires gates allPassed=true), `rejected` (logs gap for rework), or `blocked`.",
    inputSchema: {
      type: "object",
      required: ["taskId", "verdict"],
      properties: {
        taskId: { type: "string" },
        todoId: { type: "string" },
        verdict: { type: "string", enum: ["passed", "rejected", "blocked"] },
        gapSummary: { type: "string" },
        nextInstruction: { type: "string" },
        blockerReason: { type: "string" },
      },
    },
  },
  {
    name: "warden_emit_report",
    description:
      "Emit a concise, sanitized delivery report (`yopo-warden.delivery-report.v2`) back to the Parent Agent.",
    inputSchema: {
      type: "object",
      required: ["taskId", "summary"],
      properties: {
        taskId: { type: "string" },
        summary: { type: "string", description: "Concise factual summary of what was accomplished and verified." },
        keepSessionLocked: { type: "boolean", description: "Keep the Codex session subscribed after reporting." },
        fileEvidences: {
          type: "array",
          description: "Optional per-file notes if needed.",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              whyChanged: { type: "string" },
              whatChanged: { type: "string" },
              whyThisApproach: { type: "string" },
              observedEffect: { type: "string" },
              sessionTurnId: { type: "string" },
            },
          },
        },
        contractQuestions: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
  },
];

function buildCodexDeveloperInstructions(task) {
  if (task.allowedDirs.length > 0) {
    return `Modify files only within: ${task.allowedDirs.join(", ")}. Do not run git commit.`;
  }
  return null;
}

function resolveEffectiveProfileForTask(task) {
  const assigned = findAssignedProfileForTask(task.id, task.wardenConvId);
  if (assigned) return assigned;
  return task.profile;
}

export async function resolveTaskSessionAdoption({ profile, cwd, adoptThreadId }) {
  const resolvedProfile = getProfile(profile);
  const adoption = await resolveSessionAdoption(pool.get(resolvedProfile.name), adoptThreadId, cwd);
  return { ...adoption, profile: resolvedProfile.name };
}

function sessionOptions(task, model) {
  return {
    cwd: task.cwd,
    model: model || task.model || undefined,
    sandbox: task.sandbox || "workspace-write",
    allowedDirs: task.allowedDirs,
    developerInstructions: buildCodexDeveloperInstructions(task),
  };
}

async function retireDiscardedTaskThread(
  oldProfile,
  oldThreadId,
  adoptedFromThreadId,
  { connectForArchive = false, closeIfIdle = false } = {}
) {
  if (!oldThreadId) return { retired: false, action: null };
  try {
    const oldConn = pool.get(oldProfile);
    if (oldConn.profile?.kind === "direct_api") {
      await oldConn.unsubscribeThread?.({ threadId: oldThreadId, bestEffort: true });
      return { retired: true, action: "unsubscribed" };
    }
    if (oldThreadId !== adoptedFromThreadId) {
      const wasInitialized = Boolean(oldConn.initialized);
      if (typeof oldConn.archiveThread === "function") {
        await oldConn.archiveThread({
          threadId: oldThreadId,
          bestEffort: true,
          connectIfNeeded: connectForArchive,
        });
      }
      if ((closeIfIdle || !wasInitialized) && oldConn.proc && !oldConn._hasRunningTurns?.()) {
        await oldConn.unsubscribeThread?.({ threadId: null, bestEffort: true });
      }
      return { retired: true, action: "archived" };
    }
    if (typeof oldConn.unsubscribeThread === "function") {
      await oldConn.unsubscribeThread({ threadId: oldThreadId, bestEffort: true });
    }
    return { retired: true, action: "unsubscribed" };
  } catch {
    return { retired: false, action: null };
  }
}

async function openTaskThread(task, conn, profile, { freshThread, model, todoId } = {}) {
  const options = sessionOptions(task, model);
  const oldThreadId = task.codexThreadId || null;
  const oldProfile = task.codexThreadProfile || task.profile;
  const adoptedFromThreadId = task.adoptedFromThreadId || null;
  const profileChanged = Boolean(oldThreadId && profile !== oldProfile);
  const modelChanged = Boolean(oldThreadId && model && model !== task.model);
  const adopt = !oldThreadId && adoptedFromThreadId && !freshThread;
  let autoForked = false;

  if (adopt) {
    const source = { ...options, threadId: adoptedFromThreadId };
    let opened;
    if (task.takeoverMode !== "fork") {
      try {
        opened = await conn.resumeThread(source);
      } catch (err) {
        if (task.takeoverMode === "resume" || !isActiveWriterConflictError(err)) throw err;
        autoForked = true;
      }
    }
    if (task.takeoverMode === "fork" || autoForked) {
      const baseTitle =
        task.adoptedFromTitle ||
        cleanSessionUserOrAgentText(task.goal || "", { maxChars: 60 }) ||
        "续接会话";
      opened = await forkCodexSession(conn, {
        ...source,
        newTitle: task.adoptedFromTitle ? `${baseTitle}（续）` : baseTitle,
      });
      task.effectiveTakeoverMode = "forked_from_open_session";
    } else {
      task.effectiveTakeoverMode = "resumed_in_place";
    }
    if (!opened?.threadId) throw new Error("Codex takeover did not return a thread ID");
    task.codexThreadId = opened.threadId;
  } else if (!oldThreadId || freshThread || profileChanged || modelChanged) {
    if (oldThreadId && task.activeTurnId) {
      const oldConn = pool.get(oldProfile);
      const oldTurn = oldConn.turns?.get(`${oldThreadId}:${task.activeTurnId}`);
      if (oldTurn?.status === "running") {
        try {
          await oldConn.interruptTurn({ threadId: oldThreadId, turnId: task.activeTurnId });
        } catch {
          // ignore if already finished
        }
      }
    }
    if (oldThreadId && oldThreadId === adoptedFromThreadId) {
      await retireDiscardedTaskThread(oldProfile, oldThreadId, adoptedFromThreadId);
    }
    const started = await conn.startThread(options);
    if (oldThreadId && oldThreadId !== adoptedFromThreadId) {
      await retireDiscardedTaskThread(oldProfile, oldThreadId, adoptedFromThreadId, {
        connectForArchive: profileChanged,
        closeIfIdle: profileChanged,
      });
    }
    if (oldThreadId && (freshThread || profileChanged || modelChanged)) {
      task.archivedThreads ??= [];
      task.archivedThreads.push({
        threadId: oldThreadId,
        profile: oldProfile,
        archivedAt: new Date().toISOString(),
        reason: profileChanged
          ? `Profile switched from '${oldProfile}' to '${profile}'`
          : modelChanged
          ? `Model switched from '${task.model}' to '${model}'`
          : "Fresh session requested on dispatch/followup",
      });
    }
    task.codexThreadId = started.threadId;
    task.effectiveTakeoverMode = null;
  } else {
    if (task.sessionReleased || !conn.threadMeta?.has(task.codexThreadId)) {
      const resumed = await conn.resumeThread({ ...options, threadId: task.codexThreadId });
      if (resumed?.threadId && resumed.threadId !== task.codexThreadId) {
        task.codexThreadId = resumed.threadId;
      }
      task.codexThreadProfile = profile;
      saveTask(task);
    }
    return;
  }

  task.profile = profile;
  task.codexThreadProfile = profile;
  if (model) task.model = model;
  saveTask(task);
  if (autoForked) {
    appendSessionTurnLog(task.id, {
      type: "adopted_session_forked",
      todoId,
      profile,
      threadId: task.codexThreadId,
      reason: `Active writer on adopted thread ${adoptedFromThreadId}`,
    });
  }
}

async function releaseTaskSession(task, { bestEffort = false } = {}) {
  let confirmed = true;
  let conn = null;
  try {
    if (task.codexThreadId) {
      conn = pool.get(task.codexThreadProfile || task.profile);
      // Direct API workers have no app-server subscription or persistent writer lock.
      if (conn.profile?.kind !== "direct_api") await unsubscribeCodexSession(conn, task.codexThreadId);
    }
  } catch (err) {
    if (!bestEffort) throw err;
    confirmed = false;
    if (conn && conn.profile?.kind !== "direct_api") {
      await conn.unsubscribeThread?.({ threadId: null, bestEffort: true }).catch(() => {});
    }
  }
  markTaskSessionReleased(task.id);
  if (task.activeTurnId) turnPreFiles.delete(`${task.id}:${task.activeTurnId}`);
  return confirmed;
}

async function withSessionOperation(taskId, run) {
  // Order session changes issued concurrently on the same MCP connection.
  const previous = sessionOperations.get(taskId);
  const operation = (previous || Promise.resolve()).catch(() => {}).then(run);
  sessionOperations.set(taskId, operation);
  try {
    return await operation;
  } finally {
    if (sessionOperations.get(taskId) === operation) sessionOperations.delete(taskId);
  }
}

export async function handleToolCall(name, args = {}) {
  if (!SESSION_MUTATIONS.has(name) || !args.taskId) return runToolCall(name, args);
  return withSessionOperation(args.taskId, () => runToolCall(name, args));
}

async function runToolCall(name, args) {
  switch (name) {
    case "warden_list_profiles": {
      return { profiles: listProfiles() };
    }

    case "warden_list_models": {
      const profile = getProfile(args.profile || undefined);
      const conn = pool.get(profile.name);
      const models = await conn.listModels();
      return { profile: profile.name, kind: profile.kind, models };
    }

    case "warden_list_sessions": {
      const profile = getProfile(args.profile);
      return { profile: profile.name, sessions: await listCodexSessions(pool.get(profile.name), args) };
    }

    case "warden_read_session_context": {
      const task = !args.threadId && args.taskId ? loadTask(args.taskId) : null;
      const threadId = args.threadId || task?.codexThreadId || task?.adoptedFromThreadId;
      if (!threadId) throw new Error("Supply a threadId or a taskId with a Codex session");
      const profile = getProfile(args.profile || task?.profile);
      const context = await readCodexSessionContext(pool.get(profile.name), { ...args, threadId });
      return { profile: profile.name, ...context };
    }

    case "warden_release_session": {
      const task = loadTask(args.taskId);
      await releaseTaskSession(task);
      const releasedThreadId = task.codexThreadId || null;
      return {
        ok: true,
        taskId: task.id,
        releasedThreadId,
        message: releasedThreadId ? "Codex session released." : "Task had no active Codex session.",
      };
    }

    case "warden_task_create": {
      if (Array.isArray(args.gateCommands) && args.gateCommands.length > 0) {
        throw new Error(
          "SECURITY_POLICY: custom shell `gateCommands` cannot be supplied via MCP `warden_task_create`. Use `bin/yopo-task.mjs create` or Web Dashboard."
        );
      }
      const adoption = args.adoptThreadId === undefined ? {} : await resolveTaskSessionAdoption(args);
      const safeCwd = assertSafeTaskCwd(adoption.cwd || args.cwd);
      const gitBaseline = await captureGitBaseline(safeCwd);
      const task = createTask({
        ...args,
        ...adoption,
        cwd: safeCwd,
        gateCommands: [],
        createdBy: "mcp",
        gitBaseline,
      });
      if (args.wardenConvId) {
        bindTaskToWarden(args.wardenConvId, task.id);
      }
      return {
        ok: true,
        taskId: task.id,
        profile: task.profile,
        cwd: task.cwd,
        sandbox: task.sandbox,
        adoptedFromThreadId: task.adoptedFromThreadId,
        adoptedFromTitle: task.adoptedFromTitle,
        takeoverMode: task.takeoverMode,
        allowedDirs: task.allowedDirs,
        todos: task.todos.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      };
    }

    case "warden_task_status": {
      if (!args.taskId) {
        return { tasks: listTasks() };
      }
      const task = loadTask(args.taskId);
      return {
        taskId: task.id,
        status: task.status,
        createdBy: task.createdBy,
        profile: resolveEffectiveProfileForTask(task),
        cwd: task.cwd,
        sandbox: task.sandbox,
        goal: task.goal,
        allowedDirs: task.allowedDirs,
        gateCommands: task.gateCommands,
        codexThreadId: task.codexThreadId,
        adoptedFromThreadId: task.adoptedFromThreadId ?? null,
        adoptedFromTitle: task.adoptedFromTitle ?? null,
        takeoverMode: task.takeoverMode ?? null,
        effectiveTakeoverMode: task.effectiveTakeoverMode ?? null,
        sessionReleased: task.sessionReleased ?? false,
        archivedThreadsCount: (task.archivedThreads || []).length,
        activeTurnId: task.activeTurnId,
        activeTodoId: task.activeTodoId,
        pendingHumanNotesCount: (task.pendingHumanNotes || []).length,
        todos: task.todos,
        lastGateReport: task.lastGateReport,
        blockers: task.blockers,
        turnCount: task.turns.length,
      };
    }

    case "warden_codex_dispatch": {
      const preview = resolveClaimableTodo(args.taskId, args.todoId || null);
      const task = preview.task;
      const effectiveProfile = resolveEffectiveProfileForTask(task);
      const conn = pool.get(effectiveProfile);
      await openTaskThread(task, conn, effectiveProfile, { ...args, todoId: preview.todo.id });

      const preChanges = await inspectGitChanges(task.cwd, task.gitBaseline);
      const humanNotes = consumeHumanNotes(task.id);
      const pitfalls = preview.todo.pitfallsToAvoid || [];

      const sections = [String(args.instruction || "").trim()];
      if (humanNotes.length > 0) {
        sections.push(...humanNotes.map((n) => String(n.text || "").trim()).filter(Boolean));
      }
      if (pitfalls.length > 0) {
        sections.push(...pitfalls.map((p) => String(p || "").trim()).filter(Boolean));
      }
      const fullPrompt = sections.filter(Boolean).join("\n\n");

      const turn = await conn.startTurn({
        threadId: task.codexThreadId,
        text: fullPrompt,
        cwd: task.cwd,
        model: args.model || task.model || undefined,
        effort: args.effort || task.effort || undefined,
        sandbox: task.sandbox || "workspace-write",
        allowedDirs: task.allowedDirs,
      });

      const claimed = claimTodoItem(task.id, preview.todo.id);
      claimed.task.codexThreadId = task.codexThreadId;
      claimed.task.codexThreadProfile = effectiveProfile;
      claimed.task.profile = effectiveProfile;
      claimed.task.activeTurnId = turn.turnId;
      claimed.task.sessionReleased = false;
      saveTask(claimed.task);

      if (turn.turnId) {
        turnPreFiles.set(`${task.id}:${turn.turnId}`, new Set(preChanges.scopePaths));
      }

      return {
        dispatched: true,
        taskId: claimed.task.id,
        todoId: claimed.todo.id,
        attempt: claimed.todo.attempts,
        sessionResets: claimed.todo.sessionResets || 0,
        injectedHumanNotes: humanNotes.length,
        resumedTodo: claimed.resumed,
        profile: effectiveProfile,
        threadId: claimed.task.codexThreadId,
        turnId: turn.turnId,
      };
    }

    case "warden_codex_followup": {
      const { task, conn, started } = await withSessionOperation(args.taskId, async () => {
        const task = loadTask(args.taskId);
        if (!task.codexThreadId && !task.adoptedFromThreadId && !args.freshThread) {
          throw new Error(`Task '${task.id}' has no active Codex session to follow up on. Call warden_codex_dispatch first.`);
        }
        const profile = resolveEffectiveProfileForTask(task);
        const conn = pool.get(profile);
        await openTaskThread(task, conn, profile, { freshThread: args.freshThread, todoId: task.activeTodoId });
        const started = await conn.startTurn({
          threadId: task.codexThreadId,
          text: args.question,
          cwd: task.cwd,
          model: task.model || undefined,
          effort: task.effort || undefined,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
        });
        const current = loadTask(task.id);
        current.activeTurnId = started.turnId;
        current.sessionReleased = false;
        return { task: saveTask(current), conn, started };
      });

      const turn = await conn.waitForTurn({
        threadId: task.codexThreadId,
        turnId: started.turnId,
        timeoutSec: args.timeoutSec ?? 180,
        stallTimeoutSec: args.timeoutSec ?? 120,
      });

      let gateSummary = null;
      if (turn.status === "completed" && (turn.fileChanges?.length || 0) > 0) {
        const sib = getSiblingScopeContext(task, turn);
        const gateReport = await runDeterministicGates({
          cwd: task.cwd,
          allowedDirs: task.allowedDirs,
          peerAllowedDirs: sib.peerAllowedDirs,
          selfTouchedPaths: sib.selfTouchedPaths,
          gateCommands: task.gateCommands,
          enableCharterChecks: task.enableCharterChecks,
          gitBaseline: task.gitBaseline,
        });
        attachGateReport(task.id, gateReport);
        gateSummary = { allPassed: gateReport.allPassed, summary: gateReport.summary };
      }

      const codexReply = sanitizeCodexProseForWarden(turn.finalMessage, 2500);
      if (turn.status !== "stalled" && turn.status !== "wait_timeout") {
        appendSessionTurnLog(task.id, {
          taskId: task.id,
          todoId: task.activeTodoId,
          type: "followup",
          profile: task.profile,
          threadId: task.codexThreadId,
          turnId: turn.turnId,
          status: turn.status,
          commands: turn.commands || [],
          fileChanges: turn.fileChanges || [],
          codexMessage: codexReply,
          gateSummary: gateSummary?.summary || null,
          gateAllPassed: gateSummary?.allPassed ?? null,
        });
      }

      return {
        taskId: task.id,
        turnId: turn.turnId,
        status: turn.status,
        codexReply,
        filesChanged: turn.fileChanges?.length || 0,
        commandsRun: turn.commands?.length || 0,
        gates: gateSummary,
      };
    }

    case "warden_codex_wait": {
      const task = loadTask(args.taskId);
      if (!task.codexThreadId || !task.activeTurnId) {
        throw new Error(`Task '${task.id}' has no active Codex turn. Call warden_codex_dispatch first.`);
      }
      const activeProfile = task.profile;
      const conn = pool.get(activeProfile);
      const turn = await conn.waitForTurn({
        threadId: task.codexThreadId,
        turnId: task.activeTurnId,
        timeoutSec: args.timeoutSec ?? 300,
        stallTimeoutSec: args.stallTimeoutSec ?? 180,
      });

      let gateReport = null;
      if (args.runGates !== false && turn.status === "completed") {
        const sib = getSiblingScopeContext(task, turn);
        gateReport = await runDeterministicGates({
          cwd: task.cwd,
          allowedDirs: task.allowedDirs,
          peerAllowedDirs: sib.peerAllowedDirs,
          selfTouchedPaths: sib.selfTouchedPaths,
          gateCommands: task.gateCommands,
          enableCharterChecks: task.enableCharterChecks,
          gitBaseline: task.gitBaseline,
        });
        attachGateReport(task.id, gateReport);
      }

      let turnFileDeltaCount = 0;
      const preSet = turnPreFiles.get(`${task.id}:${turn.turnId}`);
      if (gateReport && preSet) {
        turnFileDeltaCount = gateReport.changedFiles.filter((f) => !preSet.has(f)).length;
      } else if (gateReport) {
        turnFileDeltaCount = gateReport.changedFiles.length;
      }
      if (turn.status !== "stalled" && turn.status !== "wait_timeout") {
        turnPreFiles.delete(`${task.id}:${turn.turnId}`);
      }

      const activeTodo = task.todos.find((t) => t.id === task.activeTodoId);
      const expectCodeChanges = args.expectCodeChanges ?? task.sandbox !== "read-only";
      const baseFlags = detectFailureModes(turn, {
        expectCodeChanges,
        turnFileDeltaCount,
        gatesAllPassed: gateReport ? gateReport.allPassed : null,
      });
      const sessionAudit = auditClaimAgainstSessionLog({
        turn,
        todoAttempt: activeTodo?.attempts || 1,
        turnFileDeltaCount,
        gateReport,
        expectCodeChanges,
      });
      const failureModes = [...baseFlags, ...sessionAudit.issues];
      const codexMessage = sanitizeCodexProseForWarden(turn.finalMessage, 2500);

      // Persist compact turn log for on-demand spot-checks (`warden_read_session_log`) & Web Dashboard
      if (turn.status !== "stalled" && turn.status !== "wait_timeout") {
        appendSessionTurnLog(task.id, {
          taskId: task.id,
          todoId: task.activeTodoId,
          attempt: activeTodo?.attempts || 1,
          profile: activeProfile,
          threadId: task.codexThreadId,
          turnId: turn.turnId,
          status: turn.status,
          durationMs: turn.completedAt && turn.startedAt ? turn.completedAt - turn.startedAt : null,
          reasoningLog: turn.reasoningLog || [],
          commands: turn.commands || [],
          fileChanges: turn.fileChanges || [],
          codexMessage,
          gateSummary: gateReport?.summary || null,
          gateAllPassed: gateReport?.allPassed ?? null,
        });
      }

      appendTurnRecord(task.id, {
        todoId: task.activeTodoId,
        threadId: task.codexThreadId,
        turnId: turn.turnId,
        status: turn.status,
        fileChangeCount: turn.fileChanges?.length || 0,
        turnFileDeltaCount,
        commandCount: turn.commands?.length || 0,
        touchedPaths: [
          ...(turn.fileChanges || []).map((f) => f?.path).filter(Boolean),
          ...(turn.declinedApprovals || []).flatMap((d) => d?.outOfScope || []).filter(Boolean),
        ].slice(0, 60),
        failureModeCodes: failureModes.map((f) => f.code),
        recommendFreshReset: sessionAudit.recommendFreshReset,
        gateAllPassed: gateReport?.allPassed ?? null,
      });

      const slimGate = gateReport
        ? {
            allPassed: gateReport.allPassed,
            summary: gateReport.summary,
            changedFiles: gateReport.changedFiles.slice(0, 25),
            outOfScopeFiles: gateReport.outOfScopeFiles.slice(0, 25),
            failedChecks: (gateReport.checks || []).filter((c) => !c.ok),
          }
        : null;

      return {
        taskId: task.id,
        todoId: task.activeTodoId,
        attempt: activeTodo?.attempts || 1,
        threadId: task.codexThreadId,
        turnId: turn.turnId,
        status: turn.status,
        error: turn.error || null,
        codexMessage,
        stats: {
          filesChanged: turn.fileChanges?.length || 0,
          commandsRun: turn.commands?.length || 0,
          declinedOutOfScopeCount: (turn.declinedApprovals || []).length,
        },
        failureModes,
        recommendFreshReset: sessionAudit.recommendFreshReset,
        gateReport: slimGate,
      };
    }

    case "warden_read_session_log": {
      const logs = readSessionTurnLogs(args.taskId, {
        turnId: args.turnId || null,
        limit: args.limit ?? 5,
      });
      return {
        taskId: args.taskId,
        turnCountReturned: logs.length,
        sessionLogs: logs,
      };
    }

    case "warden_codex_fresh_reset": {
      if (args.switchProfile) {
        throw new Error(
          "SECURITY_POLICY: wardens cannot switch Codex profiles via MCP. Request a profile change via Web Dashboard or `bin/yopo-acl.mjs config --profile`."
        );
      }
      const task = loadTask(args.taskId);
      const oldThreadId = task.codexThreadId || null;
      const oldProfile = task.codexThreadProfile || task.profile;
      const adoptedFromThreadId = task.adoptedFromThreadId || null;

      // Interrupt running turn if any (using the profile that owns activeTurnId)
      if (oldThreadId && task.activeTurnId) {
        try {
          const conn = pool.get(oldProfile);
          await conn.interruptTurn({ threadId: oldThreadId, turnId: task.activeTurnId });
        } catch {
          // ignore if already finished
        }
      }

      if (oldThreadId) {
        await retireDiscardedTaskThread(oldProfile, oldThreadId, adoptedFromThreadId, {
          connectForArchive: true,
        });
      }

      const shouldRevert = Boolean(args.revertUncommittedInScope ?? args.revertUncommitted);
      let revertedPaths = [];
      if (shouldRevert && task.allowedDirs?.length > 0) {
        revertedPaths = await revertUncommittedInScope(task.cwd, task.allowedDirs, task.gitBaseline);
      }

      const reason = args.reason || "Clean-slate session reset requested by warden";
      const resetRes = resetTaskCodexSession(args.taskId, {
        reason,
        pitfallsToAvoid: args.pitfallsToAvoid || "",
        newProfile: null,
      });

      appendSessionTurnLog(args.taskId, {
        taskId: args.taskId,
        todoId: resetRes.activeTodo?.id || null,
        type: "fresh_session_reset",
        archivedThreadId: resetRes.archivedThreadId,
        resetCount: resetRes.resetCount,
        reason,
        pitfallsToAvoid: args.pitfallsToAvoid || "",
        revertedPaths,
      });

      return {
        ok: true,
        taskId: args.taskId,
        archivedThreadId: resetRes.archivedThreadId,
        totalResetsOnTask: resetRes.resetCount,
        revertedPaths,
        nextDispatchWillUseFreshSession: true,
      };
    }

    case "warden_codex_steer": {
      const task = loadTask(args.taskId);
      if (!task.codexThreadId || !task.activeTurnId) {
        throw new Error(`Task '${task.id}' has no active Codex turn to steer.`);
      }
      const conn = pool.get(task.profile);
      return await conn.steerTurn({
        threadId: task.codexThreadId,
        turnId: task.activeTurnId,
        text: args.instruction,
      });
    }

    case "warden_codex_interrupt": {
      const task = loadTask(args.taskId);
      if (!task.codexThreadId || !task.activeTurnId) {
        throw new Error(`Task '${task.id}' has no active Codex turn to interrupt.`);
      }
      const conn = pool.get(task.profile);
      return await conn.interruptTurn({
        threadId: task.codexThreadId,
        turnId: task.activeTurnId,
      });
    }

    case "warden_run_gates": {
      if (args.extraCommands) {
        throw new Error(
          "SECURITY_POLICY: `extraCommands` is disabled. Only parent-authored `gateCommands` on the task may execute."
        );
      }
      const task = loadTask(args.taskId);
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
      return report;
    }

    case "warden_todo_verdict": {
      if (args.waiveReason) {
        throw new Error(
          "SECURITY_POLICY: wardens cannot self-waive failed gates. Request a parent waiver via `bin/yopo-task.mjs waive` or Web Dashboard."
        );
      }
      const { task, todo } = recordTodoVerdict(args.taskId, args.todoId, args.verdict, {
        gapSummary: args.gapSummary,
        nextInstruction: args.nextInstruction,
        blockerReason: args.blockerReason,
      });
      return {
        ok: true,
        taskId: task.id,
        taskStatus: task.status,
        todo: {
          id: todo.id,
          title: todo.title,
          status: todo.status,
          attempts: todo.attempts,
          sessionResets: todo.sessionResets || 0,
          gapCount: todo.gaps.length,
        },
        remainingTodos: task.todos
          .filter((t) => t.status !== "passed")
          .map((t) => ({ id: t.id, title: t.title, status: t.status })),
      };
    }

    case "warden_emit_report": {
      const report = buildSanitizedReport(args.taskId, args);
      const task = loadTask(args.taskId);
      const sessionReleased = args.keepSessionLocked !== true;
      const confirmed = !sessionReleased || await releaseTaskSession(task, { bestEffort: true });
      return {
        ...report,
        handback: {
          threadId: task.codexThreadId ?? null,
          adoptedFromThreadId: task.adoptedFromThreadId ?? null,
          effectiveTakeoverMode: task.effectiveTakeoverMode ?? null,
          sessionReleased,
        },
        ...(confirmed ? {} : { sessionReleaseWarning: "The app server did not confirm unsubscribe." }),
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function startServer() {
  const rl = readline.createInterface({ input: process.stdin });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = req;
    if (id === undefined || id === null) return;

    try {
      if (method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "yopo-warden", version: "1.1.0" },
          },
        });
        return;
      }

      if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
        return;
      }

      if (method === "tools/call") {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const data = await handleToolCall(toolName, toolArgs);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            },
          });
        } catch (err) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Error in ${toolName}: ${err.message}` }],
            },
          });
        }
        return;
      }

      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err.message },
      });
    }
  });

  const shutdown = () => {
    pool.closeAll();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  rl.on("close", shutdown);
}

export function closePool() {
  pool.closeAll();
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startServer();
}
