#!/usr/bin/env node
/**
 * YOPO Warden Stdio MCP Server (Zero External Dependencies, Hardened v2)
 *
 * SECURITY INVARIANTS:
 * 1. ACL grant/lock mutations are NOT exposed over MCP (parent-only `bin/yopo-acl.mjs`).
 * 2. Arbitrary shell `gateCommands`, `extraCommands`, and gate waivers are NOT accepted
 *    from MCP callers — they are strictly parent-authored via `bin/yopo-task.mjs`.
 * 3. `warden_run_gates` executes asynchronously so parallel wardens never freeze the
 *    shared MCP server event loop.
 */

import readline from "node:readline";
import { listProfiles, getProfile } from "./profile-store.mjs";
import {
  createTask,
  loadTask,
  saveTask,
  listTasks,
  resolveClaimableTodo,
  claimTodoItem,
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
import { bindTaskToWarden } from "./acl-store.mjs";

const pool = new CodexConnectionPool();
const turnPreFiles = new Map(); // `${taskId}:${turnId}` -> Set<string>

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
        profile: { type: "string", description: "Codex profile name (omit to use defaultProfile)." },
      },
    },
  },
  {
    name: "warden_task_create",
    description:
      "Initialize a YOPO Warden task with immutable upstream Goal, serial Todo wall, allowedDirs boundary, and built-in charter checks. Note: custom shell gateCommands must be created by the Parent Agent via `bin/yopo-task.mjs create`.",
    inputSchema: {
      type: "object",
      required: ["goal", "cwd"],
      properties: {
        taskId: { type: "string", description: "Optional explicit task ID (must not already exist)." },
        goal: { type: "string", description: "Upstream immutable user/parent goal." },
        cwd: { type: "string", description: "Target git repository or worktree directory." },
        profile: { type: "string", description: "Codex profile name (omit for defaultProfile)." },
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
          description: "Directory/glob boundaries Codex is allowed to modify.",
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
          description: "Auto-injected by warden-guard hook for Stop-hook gap-loop binding.",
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
        runGates: { type: "boolean", description: "Automatically run deterministic gates after turn completes (default: true)." },
        expectCodeChanges: { type: "boolean", description: "Flag early-stop if 0 files changed this turn (default: true)." },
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
      "Run the task's deterministic verification gates (scope boundary, charter static checks, and parent-authored gateCommands) and return compact JSON without exposing raw source code.",
    inputSchema: {
      type: "object",
      required: ["taskId"],
      properties: {
        taskId: { type: "string" },
      },
    },
  },
  {
    name: "warden_todo_verdict",
    description:
      "Record acceptance verdict for the active Todo item: `passed` (requires gates allPassed=true for this attempt or parent CLI waiver), `rejected` (logs gap for rework), or `blocked` (escalate to Parent).",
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
    "Make the exact required edits cleanly, run the specified verification checks, and return a concise factual summary.",
  ].join("\n");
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
      return { profile: profile.name, models };
    }

    case "warden_task_create": {
      // Security invariant (SEC-1): reject arbitrary shell gateCommands from untrusted MCP callers
      if (Array.isArray(args.gateCommands) && args.gateCommands.length > 0) {
        throw new Error(
          "SECURITY_POLICY: custom shell `gateCommands` cannot be supplied via MCP `warden_task_create`. Have the Parent Agent create the task via `bin/yopo-task.mjs create --gate ...`, or omit `gateCommands` to use built-in deterministic scope & charter gates."
        );
      }

      const gitBaseline = await captureGitBaseline(args.cwd);
      const task = createTask({
        ...args,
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
        profile: task.profile,
        cwd: task.cwd,
        goal: task.goal,
        allowedDirs: task.allowedDirs,
        gateCommands: task.gateCommands,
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
      // Pre-validate Todo wall claim BEFORE mutating or spawning Codex
      const preview = resolveClaimableTodo(args.taskId, args.todoId || null);
      const task = preview.task;
      const conn = pool.get(task.profile);
      const devInst = buildCodexDeveloperInstructions(task);

      if (!task.codexThreadId || args.freshThread) {
        const started = await conn.startThread({
          cwd: task.cwd,
          model: args.model || task.model || undefined,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
          developerInstructions: devInst,
        });
        task.codexThreadId = started.threadId;
        // Persist threadId immediately so even if turn/start fails, no orphan thread is lost
        saveTask(task);
      } else if (!conn.threadMeta.has(task.codexThreadId)) {
        await conn.resumeThread({
          threadId: task.codexThreadId,
          cwd: task.cwd,
          sandbox: task.sandbox || "workspace-write",
          allowedDirs: task.allowedDirs,
          developerInstructions: devInst,
        });
      }

      const preChanges = await inspectGitChanges(task.cwd, task.gitBaseline);
      const nextAttempt = preview.todo.attempts + 1;

      const fullPrompt = [
        `[ACTIVE TODO ${preview.todo.id} — Attempt #${nextAttempt}]`,
        `Title: ${preview.todo.title}`,
        `Acceptance Criteria: ${preview.todo.criteria}`,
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
        sandbox: task.sandbox || "workspace-write",
        allowedDirs: task.allowedDirs,
      });

      // Commit Todo claim ONLY after startTurn succeeded (ENG-13)
      const claimed = claimTodoItem(task.id, preview.todo.id);
      claimed.task.codexThreadId = task.codexThreadId;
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
        resumedTodo: claimed.resumed,
        profile: claimed.task.profile,
        threadId: claimed.task.codexThreadId,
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

      // Only auto-run deterministic gates once Codex actually completed the turn (never mid-turn on stall/timeout!)
      let gateReport = null;
      if (args.runGates !== false && turn.status === "completed") {
        gateReport = await runDeterministicGates({
          cwd: task.cwd,
          allowedDirs: task.allowedDirs,
          gateCommands: task.gateCommands,
          enableCharterChecks: task.enableCharterChecks,
          gitBaseline: task.gitBaseline,
        });
        attachGateReport(task.id, gateReport);
      }

      // Measure per-turn file delta (not cumulative repo count)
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

      const expectCodeChanges = args.expectCodeChanges ?? task.sandbox !== "read-only";
      const failureModes = detectFailureModes(turn, {
        expectCodeChanges,
        turnFileDeltaCount,
        gatesAllPassed: gateReport ? gateReport.allPassed : null,
      });

      const codexMessage = sanitizeCodexProseForWarden(turn.finalMessage, 3200);

      appendTurnRecord(task.id, {
        todoId: task.activeTodoId,
        turnId: turn.turnId,
        status: turn.status,
        fileChangeCount: turn.fileChanges?.length || 0,
        turnFileDeltaCount,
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
        commands: (turn.commands || []).slice(-20),
        fileChanges: (turn.fileChanges || []).slice(-50),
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
      if (args.extraCommands) {
        throw new Error(
          "SECURITY_POLICY: `extraCommands` is disabled. Only parent-authored `gateCommands` on the task may execute."
        );
      }
      const task = loadTask(args.taskId);
      const report = await runDeterministicGates({
        cwd: task.cwd,
        allowedDirs: task.allowedDirs,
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
          "SECURITY_POLICY: wardens cannot self-waive failed gates. Request a parent waiver via `bin/yopo-task.mjs waive`."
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
            serverInfo: { name: "yopo-warden", version: "0.2.0" },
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
