#!/usr/bin/env node
/**
 * YOPO Warden Stdio MCP Server (Zero External Dependencies)
 *
 * Exposes Codex supervision, Todo-wall gap-loop, deterministic gate execution,
 * and sanitized delivery report tools to Antigravity Layer-2 `codex-warden` subagents.
 *
 * SECURITY INVARIANT:
 * ACL grant/lock mutations are intentionally NOT exposed as MCP tools — they live
 * exclusively in `bin/yopo-acl.mjs`, which requires shell execution (`run_command`).
 * Because `codex-warden` subagents have `EnableWriteTools=false` + PreToolUse deny,
 * ONLY the Parent Agent (or human) can unlock/lock a warden's file-read access.
 */

import readline from "node:readline";
import { listProfiles } from "./profile-store.mjs";
import {
  createTask,
  loadTask,
  saveTask,
  listTasks,
  claimTodoItem,
  attachGateReport,
  recordTodoVerdict,
  appendTurnRecord,
  buildSanitizedReport,
} from "./task-store.mjs";
import { runDeterministicGates } from "./gate-runner.mjs";
import { CodexConnectionPool, detectFailureModes } from "./codex-client.mjs";
import { bindTaskToWarden } from "./acl-store.mjs";

const pool = new CodexConnectionPool();

const TOOLS = [
  {
    name: "warden_list_profiles",
    description:
      "List configured local CODEX_HOME and API Codex profiles available on this machine (secrets redacted).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "warden_list_models",
    description:
      "Query live accessible Codex model IDs and supported reasoning efforts for a given profile via `codex app-server`.",
    inputSchema: {
      type: "object",
      properties: {
        profile: { type: "string", description: "Codex profile name (default: 'default')." },
      },
    },
  },
  {
    name: "warden_task_create",
    description:
      "Initialize a YOPO Warden task with an immutable upstream Goal, serial Todo wall, allowedDirs boundary, deterministic gate commands, and assigned Codex profile.",
    inputSchema: {
      type: "object",
      required: ["goal", "cwd"],
      properties: {
        taskId: { type: "string", description: "Optional explicit task ID." },
        goal: { type: "string", description: "Upstream immutable user/parent goal." },
        cwd: { type: "string", description: "Target git repository or worktree directory." },
        profile: { type: "string", description: "Codex profile name (default: 'default')." },
        model: { type: "string", description: "Optional Codex model override." },
        effort: {
          type: "string",
          description: "Optional reasoning effort (minimal|low|medium|high|xhigh|max).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description: "Codex sandbox mode (default: workspace-write).",
        },
        allowedDirs: {
          type: "array",
          items: { type: "string" },
          description: "Directory/glob boundaries Codex is allowed to modify (e.g. ['backend/internal/mod_finance/**']).",
        },
        gateCommands: {
          type: "array",
          items: { type: "string" },
          description: "Deterministic verification commands (e.g. ['go test ./internal/mod_finance/...']).",
        },
        enableCharterChecks: {
          type: "boolean",
          description: "Enable anti-bloat line limits, anti-trash filenames, and Go zero-cross-import checks (default: true).",
        },
        todos: {
          type: "array",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  id: { type: "string" },
                  title: { type: "string" },
                  criteria: { type: "string" },
                },
              },
            ],
          },
          description: "Ordered Todo wall items executed strictly one at a time.",
        },
        wardenConvId: {
          type: "string",
          description: "Optional conversationId of the warden subagent for Stop-hook gap-loop binding.",
        },
      },
    },
  },
  {
    name: "warden_task_status",
    description: "Inspect compact Goal, Todo wall progress, active Codex turn, and last gate summary.",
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
      "Claim the single active/next Todo item on the Todo wall and dispatch a concrete, self-contained instruction to the assigned Codex profile via `codex app-server`.",
    inputSchema: {
      type: "object",
      required: ["taskId", "instruction"],
      properties: {
        taskId: { type: "string" },
        todoId: { type: "string", description: "Optional Todo ID (must match current in_progress item if one exists)." },
        instruction: {
          type: "string",
          description: "Complete, unambiguous prompt for Codex covering ONLY the claimed Todo item.",
        },
        effort: { type: "string", description: "Optional per-turn reasoning effort override." },
        model: { type: "string", description: "Optional per-turn model override." },
        freshThread: { type: "boolean", description: "Force a new Codex thread instead of reusing task thread." },
      },
    },
  },
  {
    name: "warden_codex_wait",
    description:
      "Wait reactively for the active Codex turn to complete or hit the stall watchdog. Automatically runs deterministic gates on completion and runs YOPO failure-mode detection.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        timeoutSec: { type: "number", description: "Max wait seconds (default: 300)." },
        stallTimeoutSec: { type: "number", description: "Idle stall watchdog seconds (default: 180)." },
        runGates: { type: "boolean", description: "Automatically run deterministic gates after turn ends (default: true)." },
        expectCodeChanges: { type: "boolean", description: "Flag early-stop if 0 files changed (default: true)." },
      },
    },
  },
  {
    name: "warden_codex_steer",
    description:
      "Send a mid-turn steering correction (`turn/steer`) to a currently running Codex turn without waiting for it to finish.",
    inputSchema: {
      type: "object",
      required: ["taskId", "instruction"],
      properties: {
        taskId: { type: "string" },
        instruction: { type: "string", description: "Immediate mid-turn correction for Codex." },
      },
    },
  },
  {
    name: "warden_codex_interrupt",
    description: "Immediately interrupt/cancel a runaway or stalled Codex turn (`turn/interrupt`).",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
      },
    },
  },
  {
    name: "warden_run_gates",
    description:
      "Run deterministic engineering verification gates (scope boundary, charter line/filename/import checks, custom test/lint commands) and return compact JSON without exposing raw source code.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        extraCommands: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra verification commands to run in addition to task gateCommands.",
        },
      },
    },
  },
  {
    name: "warden_todo_verdict",
    description:
      "Record acceptance verdict for the active Todo item: `passed` (blocked if gates failed), `rejected` (logs gap for next gap-loop rework), or `blocked` (escalate to Parent Agent).",
    inputSchema: {
      type: "object",
      required: ["taskId", "verdict"],
      properties: {
        taskId: { type: "string" },
        todoId: { type: "string" },
        verdict: { type: "string", enum: ["passed", "rejected", "blocked"] },
        gapSummary: { type: "string", description: "Concrete gap list when verdict=rejected." },
        nextInstruction: { type: "string", description: "Planned next rework prompt when verdict=rejected." },
        blockerReason: { type: "string", description: "Why parent escalation/ACL unlock is needed when verdict=blocked." },
        waiveReason: { type: "string", description: "Explicit parent-approved waiver if passing despite a non-critical gate." },
      },
    },
  },
  {
    name: "warden_emit_report",
    description:
      "Emit the strictly sanitized `yopo-warden.delivery-report.v1` JSON report to send back to the Parent Agent (zero raw Codex chatter).",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
        summary: { type: "string", description: "Concise, factual engineering summary written by Warden." },
        contractQuestions: {
          type: "array",
          items: { type: "string" },
          description: "Any upstream contract ambiguities discovered.",
        },
      },
    },
  },
];

function buildCodexDeveloperInstructions(task) {
  const scopeText =
    task.allowedDirs.length > 0
      ? `STRICT FILE SCOPE: You may ONLY modify files matching: ${task.allowedDirs.join(", ")}. Never touch files outside this scope. Never run git commit.`
      : "Never run git commit or modify unrelated files.";
  return [
    "You are a focused implementation worker supervised by a YOPO Warden.",
    scopeText,
    "Do NOT write long apologetic or defensive essays. Do NOT stop early before running verification checks.",
    "Make the exact required edits cleanly, run the specified verification commands, and return a concise factual summary.",
  ].join("\n");
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "warden_list_profiles": {
      return { profiles: listProfiles() };
    }

    case "warden_list_models": {
      const conn = pool.get(args.profile || "default");
      const models = await conn.listModels();
      return { profile: args.profile || "default", models };
    }

    case "warden_task_create": {
      const task = createTask(args);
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
        profile: task.profile,
        cwd: task.cwd,
        goal: task.goal,
        allowedDirs: task.allowedDirs,
        codexThreadId: task.codexThreadId,
        activeTurnId: task.activeTurnId,
        activeTodoId: task.activeTodoId,
        todos: task.todos,
        lastGateReport: task.lastGateReport,
        blockers: task.blockers,
        turnCount: task.turns.length,
      };
    }

    case "warden_codex_dispatch": {
      const { task, todo, resumed } = claimTodoItem(args.taskId, args.todoId || null);
      const conn = pool.get(task.profile);

      if (!task.codexThreadId || args.freshThread) {
        const started = await conn.startThread({
          cwd: task.cwd,
          model: args.model || task.model || undefined,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
          developerInstructions: buildCodexDeveloperInstructions(task),
        });
        task.codexThreadId = started.threadId;
      } else {
        // Ensure connection knows thread metadata after restarts
        if (!conn.threadMeta.has(task.codexThreadId)) {
          await conn.resumeThread({
            threadId: task.codexThreadId,
            cwd: task.cwd,
            allowedDirs: task.allowedDirs,
          });
        }
      }

      const fullPrompt = [
        `[ACTIVE TODO ${todo.id} — Attempt #${todo.attempts}]`,
        `Title: ${todo.title}`,
        `Acceptance Criteria: ${todo.criteria}`,
        task.allowedDirs.length > 0 ? `Allowed Paths: ${task.allowedDirs.join(", ")}` : null,
        "",
        "Instruction:",
        args.instruction,
      ]
        .filter((x) => x !== null)
        .join("\n");

      const turn = await conn.startTurn({
        threadId: task.codexThreadId,
        text: fullPrompt,
        cwd: task.cwd,
        model: args.model || task.model || undefined,
        effort: args.effort || task.effort || undefined,
      });

      task.activeTurnId = turn.turnId;
      saveTask(task);

      return {
        dispatched: true,
        taskId: task.id,
        todoId: todo.id,
        attempt: todo.attempts,
        resumedTodo: resumed,
        profile: task.profile,
        threadId: task.codexThreadId,
        turnId: turn.turnId,
      };
    }

    case "warden_codex_wait": {
      const task = loadTask(args.taskId);
      if (!task.codexThreadId || !task.activeTurnId) {
        throw new Error(`Task '${task.id}' has no active Codex turn. Call warden_codex_dispatch first.`);
      }
      const conn = pool.get(task.profile);
      const turn = await conn.waitForTurn({
        threadId: task.codexThreadId,
        turnId: task.activeTurnId,
        timeoutSec: args.timeoutSec ?? 300,
        stallTimeoutSec: args.stallTimeoutSec ?? 180,
      });

      let gateReport = null;
      if (args.runGates !== false && turn.status !== "running" && turn.status !== "wait_timeout") {
        gateReport = runDeterministicGates({
          cwd: task.cwd,
          allowedDirs: task.allowedDirs,
          gateCommands: task.gateCommands,
          enableCharterChecks: task.enableCharterChecks,
        });
        attachGateReport(task.id, gateReport);
      }

      const expectCodeChanges = args.expectCodeChanges ?? task.sandbox !== "read-only";
      const failureModes = detectFailureModes(turn, {
        expectCodeChanges,
        gitChangedCount: gateReport?.changedFiles?.length || 0,
      });

      // Truncate Codex prose for Warden hygiene (max 3200 chars, matching YOPO discipline)
      const rawMsg = String(turn.finalMessage || "").trim();
      const codexMessage =
        rawMsg.length > 3200 ? `${rawMsg.slice(0, 3200)}\n...[truncated ${rawMsg.length - 3200} chars]` : rawMsg;

      appendTurnRecord(task.id, {
        todoId: task.activeTodoId,
        turnId: turn.turnId,
        status: turn.status,
        fileChangeCount: turn.fileChanges?.length || 0,
        commandCount: turn.commands?.length || 0,
        failureModeCodes: failureModes.map((f) => f.code),
        gateAllPassed: gateReport?.allPassed ?? null,
      });

      return {
        taskId: task.id,
        todoId: task.activeTodoId,
        threadId: task.codexThreadId,
        turnId: turn.turnId,
        status: turn.status,
        error: turn.error || null,
        codexMessage,
        commands: turn.commands || [],
        fileChanges: turn.fileChanges || [],
        declinedApprovals: turn.declinedApprovals || [],
        failureModes,
        gateReport,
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
      const task = loadTask(args.taskId);
      const cmds = [
        ...(task.gateCommands || []),
        ...(Array.isArray(args.extraCommands) ? args.extraCommands : []),
      ];
      const report = runDeterministicGates({
        cwd: task.cwd,
        allowedDirs: task.allowedDirs,
        gateCommands: cmds,
        enableCharterChecks: task.enableCharterChecks,
      });
      attachGateReport(task.id, report);
      return report;
    }

    case "warden_todo_verdict": {
      const { task, todo } = recordTodoVerdict(args.taskId, args.todoId, args.verdict, args);
      return {
        ok: true,
        taskId: task.id,
        taskStatus: task.status,
        todo: {
          id: todo.id,
          title: todo.title,
          status: todo.status,
          attempts: todo.attempts,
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

    // Notifications have no id
    if (id === undefined || id === null) {
      return;
    }

    try {
      if (method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "yopo-warden", version: "0.1.0" },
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
