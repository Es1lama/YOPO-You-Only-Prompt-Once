#!/usr/bin/env node
/**
 * YOPO Warden Stdio MCP Server (v1.0 — Session Log Audit, 4-Part Evidence & Fresh Session Reset)
 */

import readline from "node:readline";
import { execFile } from "node:child_process";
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
  appendSessionTurnLog,
  readSessionTurnLogs,
  auditClaimAgainstSessionLog,
} from "./session-log.mjs";
import { bindTaskToWarden, findAssignedProfileForTask } from "./acl-store.mjs";
import { assertSafeTaskCwd, revertUncommittedInScope } from "./paths.mjs";

const execFileAsync = promisify(execFile);
const pool = new CodexConnectionPool();
const turnPreFiles = new Map();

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
    name: "warden_task_create",
    description:
      "Parent-only task creation (blocked for isolated codex-warden subagents; custom shell gateCommands require `bin/yopo-task.mjs create` or Web Dashboard).",
    inputSchema: {
      type: "object",
      required: ["goal", "cwd"],
      properties: {
        taskId: { type: "string" },
        goal: { type: "string" },
        cwd: { type: "string" },
        profile: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        sandbox: { type: "string", enum: ["read-only", "workspace-write"] },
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
      "Claim the single active/next Todo item and dispatch an instruction to Codex (or Direct API worker). Automatically injects any pending human notes from the Web Dashboard and pitfalls from prior session resets.",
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
    name: "warden_codex_wait",
    description:
      "Wait reactively for the active turn to finish or stall. Records the full Codex Session Log, runs deterministic gates, and performs Session-Log vs Verbal-Claim anti-deception cross-examination.",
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
      "Read Codex's real recorded Session Log (reasoning summaries, exact commands & outputs, file patches, blocked edits, plans) to verify whether Codex is telling the truth without reading raw project source files.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        turnId: { type: "string", description: "Optional specific turnId to inspect." },
        limit: { type: "number", description: "Max recent turns to return (default: 5)." },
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
      "Emit the human-verifiable 4-part evidence delivery report (`yopo-warden.delivery-report.v2`). Requires `fileEvidences` explaining WHY each file changed, WHAT concrete logic changed, WHY this approach was chosen, and OBSERVED verification effect.",
    inputSchema: {
      type: "object",
      required: ["taskId", "summary"],
      properties: {
        taskId: { type: "string" },
        summary: { type: "string", description: "Overall factual engineering summary." },
        fileEvidences: {
          type: "array",
          description: "Required when files were modified: concrete 4-part human-verifiable evidence per file.",
          items: {
            type: "object",
            required: ["file", "whyChanged", "whatChanged", "whyThisApproach", "observedEffect"],
            properties: {
              file: { type: "string" },
              whyChanged: { type: "string", description: "为什么要改这个文件（原问题/缺口在哪）" },
              whatChanged: { type: "string", description: "具体改了什么细节（具体函数/逻辑变更，禁只报行数）" },
              whyThisApproach: { type: "string", description: "为什么要这么改（设计依据与取舍）" },
              observedEffect: { type: "string", description: "改完后的真实运行效果与验证输出证据" },
              sessionTurnId: { type: "string", description: "Optional turnId anchor in Session Log." },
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
  const scopeText =
    task.allowedDirs.length > 0
      ? `STRICT FILE SCOPE: You may ONLY modify files matching: ${task.allowedDirs.join(", ")}. Never touch files outside this scope. Never run git commit. Never delete test files or add skip markers to fake passing tests.`
      : "Never run git commit, delete tests, or modify unrelated files.";
  return [
    "You are a focused implementation worker supervised by a YOPO Warden that audits your full Session Log.",
    scopeText,
    "ANTI-DECEPTION RULE: Vague 5-line summaries like 'Modified 3 files, added 80 lines, tests pass' will be AUTOMATICALLY REJECTED.",
    "In your final reply, for EVERY modified file you MUST concretely state: (1) WHY that file needed changing, (2) WHAT specific functions/states/logic changed, (3) WHY you chose that approach, and (4) WHAT exact command you ran and its observed output.",
  ].join("\n");
}

function resolveEffectiveProfileForTask(task) {
  const assigned = findAssignedProfileForTask(task.id, task.wardenConvId);
  if (assigned) return assigned;
  return task.profile;
}

async function handleToolCall(name, args = {}) {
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

    case "warden_task_create": {
      if (Array.isArray(args.gateCommands) && args.gateCommands.length > 0) {
        throw new Error(
          "SECURITY_POLICY: custom shell `gateCommands` cannot be supplied via MCP `warden_task_create`. Use `bin/yopo-task.mjs create` or Web Dashboard."
        );
      }
      const safeCwd = assertSafeTaskCwd(args.cwd);
      const gitBaseline = await captureGitBaseline(safeCwd);
      const task = createTask({
        ...args,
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
        goal: task.goal,
        allowedDirs: task.allowedDirs,
        gateCommands: task.gateCommands,
        codexThreadId: task.codexThreadId,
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
      const devInst = buildCodexDeveloperInstructions(task);
      const profileChanged = Boolean(task.codexThreadId && effectiveProfile !== task.profile);
      const modelChanged = Boolean(task.codexThreadId && args.model && args.model !== task.model);

      if (!task.codexThreadId || args.freshThread || profileChanged || modelChanged) {
        if ((profileChanged || modelChanged) && task.codexThreadId) {
          if (!Array.isArray(task.archivedThreads)) task.archivedThreads = [];
          task.archivedThreads.push({
            threadId: task.codexThreadId,
            profile: task.profile,
            archivedAt: new Date().toISOString(),
            reason: profileChanged
              ? `Profile switched from '${task.profile}' to '${effectiveProfile}'`
              : `Model switched from '${task.model}' to '${args.model}'`,
          });
        }
        const started = await conn.startThread({
          cwd: task.cwd,
          model: args.model || task.model || undefined,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
          developerInstructions: devInst,
        });
        task.codexThreadId = started.threadId;
        task.profile = effectiveProfile;
        if (args.model) task.model = args.model;
        saveTask(task);
      } else if (!conn.threadMeta.has(task.codexThreadId)) {
        const resumed = await conn.resumeThread({
          threadId: task.codexThreadId,
          cwd: task.cwd,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
          developerInstructions: devInst,
        });
        if (resumed?.threadId && resumed.threadId !== task.codexThreadId) {
          task.codexThreadId = resumed.threadId;
          saveTask(task);
        }
      }

      const preChanges = await inspectGitChanges(task.cwd, task.gitBaseline);
      const humanNotes = consumeHumanNotes(task.id);
      const pitfalls = preview.todo.pitfallsToAvoid || [];
      const nextAttempt = preview.todo.attempts + 1;

      const sections = [
        `[ACTIVE TODO ${preview.todo.id} — Attempt #${nextAttempt}${preview.todo.sessionResets ? ` (Clean-Slate Session #${preview.todo.sessionResets + 1})` : ""}]`,
        `Title: ${preview.todo.title}`,
        `Acceptance Criteria: ${preview.todo.criteria}`,
        task.allowedDirs.length > 0 ? `Allowed Paths: ${task.allowedDirs.join(", ")}` : null,
      ];

      if (pitfalls.length > 0) {
        sections.push(
          "",
          "CRITICAL PITFALLS FROM PRIOR DISCARDED SESSIONS (DO NOT REPEAT):",
          ...pitfalls.map((p, idx) => `  ${idx + 1}. ${p}`)
        );
      }

      if (humanNotes.length > 0) {
        sections.push(
          "",
          "DIRECT USER NOTES FROM DASHBOARD (HIGHEST PRIORITY):",
          ...humanNotes.map((n) => `  - [${n.ts}] ${n.text}`)
        );
      }

      sections.push(
        "",
        "Instruction:",
        args.instruction,
        "",
        "Required Report Format: For every modified file, explicitly state (1) Why changed, (2) Exact logic changed, (3) Why this approach, (4) Observed verification command & output."
      );

      const fullPrompt = sections.filter((x) => x !== null).join("\n");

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
      claimed.task.profile = effectiveProfile;
      claimed.task.activeTurnId = turn.turnId;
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
      const codexMessage = sanitizeCodexProseForWarden(turn.finalMessage, 4000);

      // Persist full Session Log entry for Warden (`warden_read_session_log`) & Web Dashboard!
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
          planUpdates: turn.planUpdates || [],
          diffStatSummary: turn.diffStatSummary || null,
          commands: turn.commands || [],
          fileChanges: turn.fileChanges || [],
          declinedApprovals: turn.declinedApprovals || [],
          sessionEvents: turn.sessionEvents || [],
          codexMessage,
          failureModes,
          recommendFreshReset: sessionAudit.recommendFreshReset,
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

      return {
        taskId: task.id,
        todoId: task.activeTodoId,
        attempt: activeTodo?.attempts || 1,
        threadId: task.codexThreadId,
        turnId: turn.turnId,
        status: turn.status,
        error: turn.error || null,
        codexMessage,
        sessionLogDigest: {
          reasoningSteps: (turn.reasoningLog || []).length,
          reasoningPreview: (turn.reasoningLog || []).slice(-3),
          commandsExecuted: (turn.commands || []).slice(-20),
          filesTouchedInLog: (turn.fileChanges || []).slice(-50),
          diffStatSummary: turn.diffStatSummary || null,
          declinedOutOfScopeEdits: turn.declinedApprovals || [],
        },
        failureModes,
        recommendFreshReset: sessionAudit.recommendFreshReset,
        gateReport,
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
      // Interrupt running turn if any (using the profile that owns activeTurnId)
      if (task.codexThreadId && task.activeTurnId) {
        try {
          const conn = pool.get(task.profile);
          await conn.interruptTurn({ threadId: task.codexThreadId, turnId: task.activeTurnId });
        } catch {
          // ignore if already finished
        }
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
      return buildSanitizedReport(args.taskId, args);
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
            serverInfo: { name: "yopo-warden", version: "1.0.0" },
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

startServer();
