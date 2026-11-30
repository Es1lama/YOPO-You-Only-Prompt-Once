import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  assertSafeId,
  assertSafeTaskCwd,
  getStateDir,
  ensureDir,
  readJsonSafe,
  writeJsonAtomic,
} from "./paths.mjs";
import { getDefaultProfileName } from "./profile-store.mjs";

function getTasksDir() {
  return ensureDir(path.join(getStateDir(), "tasks"), 0o700);
}

function getTaskPath(taskId) {
  assertSafeId(taskId, "taskId");
  return path.join(getTasksDir(), `${taskId}.json`);
}

export function createTask({
  taskId,
  goal,
  cwd,
  profile = null,
  model = null,
  effort = null,
  sandbox = "workspace-write",
  allowedDirs = [],
  gateCommands = [],
  enableCharterChecks = true,
  todos = [],
  wardenConvId = null,
  createdBy = "parent", // "parent" | "mcp"
  gitBaseline = null,
}) {
  if (!goal || !String(goal).trim()) throw new Error("goal is required");
  if (!cwd || !String(cwd).trim()) throw new Error("cwd is required");
  const safeCwd = assertSafeTaskCwd(cwd);

  const id = taskId || `task-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  const filePath = getTaskPath(id);
  if (fs.existsSync(filePath)) {
    throw new Error(`Task '${id}' already exists. Refusing to overwrite existing task.`);
  }

  const resolvedProfile = profile || getDefaultProfileName();
  const now = new Date().toISOString();

  const normalizedTodos = (
    todos.length > 0 ? todos : [{ title: "Complete primary goal", criteria: goal }]
  ).map((item, idx) => {
    if (typeof item === "string") {
      return {
        id: `T${idx + 1}`,
        title: item,
        criteria: item,
        status: "pending", // pending | in_progress | passed | blocked
        attempts: 0,
        gaps: [],
        lastGateOk: null,
        parentWaiveReason: null,
        updatedAt: now,
      };
    }
    return {
      id: item.id || `T${idx + 1}`,
      title: item.title || `Item ${idx + 1}`,
      criteria: item.criteria || item.title || "",
      status: "pending",
      attempts: 0,
      gaps: [],
      lastGateOk: null,
      parentWaiveReason: null,
      updatedAt: now,
    };
  });

  const task = {
    version: 2,
    id,
    createdBy,
    status: "active", // active | completed | blocked | failed
    goal: String(goal).trim(),
    cwd: safeCwd,
    profile: resolvedProfile,
    model,
    effort,
    sandbox,
    allowedDirs: Array.isArray(allowedDirs) ? allowedDirs.filter(Boolean) : [],
    gateCommands: Array.isArray(gateCommands) ? gateCommands.filter(Boolean) : [],
    enableCharterChecks: Boolean(enableCharterChecks),
    gitBaseline: gitBaseline || null,
    wardenConvId,
    codexThreadId: null,
    activeTurnId: null,
    activeTodoId: null,
    todos: normalizedTodos,
    lastGateReport: null,
    turns: [],
    blockers: [],
    createdAt: now,
    updatedAt: now,
  };

  writeJsonAtomic(filePath, task, 0o600);
  return task;
}

export function loadTask(taskId) {
  const file = getTaskPath(taskId);
  if (!fs.existsSync(file)) {
    throw new Error(`Task not found: ${taskId}`);
  }
  return readJsonSafe(file, null);
}

export function saveTask(task) {
  task.updatedAt = new Date().toISOString();
  writeJsonAtomic(getTaskPath(task.id), task, 0o600);
  return task;
}

export function listTasks() {
  const dir = getTasksDir();
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJsonSafe(path.join(dir, f), null))
    .filter(Boolean)
    .map((t) => ({
      id: t.id,
      status: t.status,
      createdBy: t.createdBy || "unknown",
      profile: t.profile,
      cwd: t.cwd,
      goal: t.goal.slice(0, 120),
      progress: `${t.todos.filter((x) => x.status === "passed").length}/${t.todos.length}`,
      activeTodoId: t.activeTodoId,
      updatedAt: t.updatedAt,
    }));
}

/**
 * Resolves the target Todo item under the YOPO Serial Todo Wall rule WITHOUT mutating yet,
 * so failed Codex dispatches don't leave inflated attempt counters.
 */
export function resolveClaimableTodo(taskId, requestedTodoId = null) {
  const task = loadTask(taskId);
  const current = task.todos.find((t) => t.status === "in_progress");

  if (current) {
    if (!requestedTodoId || requestedTodoId === current.id) {
      return { task, todo: current, resumed: true };
    }
    throw new Error(
      `YOPO Serial Todo Wall violation: '${current.id}' (${current.title}) is still in_progress. Verify or resolve it before claiming '${requestedTodoId}'.`
    );
  }

  const target = requestedTodoId
    ? task.todos.find((t) => t.id === requestedTodoId)
    : task.todos.find((t) => t.status === "pending");

  if (!target) {
    throw new Error(
      requestedTodoId
        ? `Todo item '${requestedTodoId}' not found in task '${taskId}'.`
        : `No pending Todo items remain in task '${taskId}'.`
    );
  }
  if (target.status === "passed") {
    throw new Error(`Todo item '${target.id}' is already passed.`);
  }
  return { task, todo: target, resumed: false };
}

/**
 * Commits the Todo claim and resets `lastGateOk = null` so stale gate passes
 * from prior Todos or prior attempts can never pass a new attempt.
 */
export function claimTodoItem(taskId, requestedTodoId = null) {
  const { task, todo, resumed } = resolveClaimableTodo(taskId, requestedTodoId);
  todo.status = "in_progress";
  todo.attempts += 1;
  todo.lastGateOk = null;
  todo.updatedAt = new Date().toISOString();
  task.activeTodoId = todo.id;
  saveTask(task);
  return { task, todo, resumed };
}

export function attachGateReport(taskId, report) {
  const task = loadTask(taskId);
  task.lastGateReport = report;
  if (task.activeTodoId) {
    const todo = task.todos.find((t) => t.id === task.activeTodoId);
    if (todo) {
      todo.lastGateOk = Boolean(report?.allPassed);
      todo.updatedAt = new Date().toISOString();
    }
  }
  saveTask(task);
  return task;
}

/**
 * Parent-only CLI waiver (never exposed via MCP).
 */
export function grantParentWaiver(taskId, todoId, reason) {
  if (!reason || !String(reason).trim()) throw new Error("Waiver reason is required");
  const task = loadTask(taskId);
  const todo = task.todos.find((t) => t.id === todoId);
  if (!todo) throw new Error(`Todo item '${todoId}' not found in task '${taskId}'.`);
  todo.parentWaiveReason = String(reason).trim().slice(0, 400);
  todo.updatedAt = new Date().toISOString();
  saveTask(task);
  return { task, todo };
}

export function recordTodoVerdict(taskId, todoId, verdict, opts = {}) {
  const task = loadTask(taskId);
  const targetId = todoId || task.activeTodoId;
  const todo = task.todos.find((t) => t.id === targetId);
  if (!todo) throw new Error(`Todo item '${targetId}' not found.`);

  const now = new Date().toISOString();
  if (verdict === "passed") {
    const hasParentWaiver = Boolean(todo.parentWaiveReason);
    if (todo.lastGateOk !== true && !hasParentWaiver) {
      const detail =
        todo.lastGateOk === false
          ? `latest deterministic gates failed (${task.lastGateReport?.summary || "failed"})`
          : "no deterministic gate run recorded for this Todo attempt";
      throw new Error(
        `Cannot mark '${todo.id}' as passed because ${detail}. Run warden_run_gates (allPassed=true) or request a parent waiver via 'yopo-task waive'.`
      );
    }
    todo.status = "passed";
    todo.updatedAt = now;
    if (task.activeTodoId === todo.id) task.activeTodoId = null;

    if (task.todos.every((t) => t.status === "passed")) {
      task.status = "completed";
    }
  } else if (verdict === "rejected") {
    todo.status = "in_progress";
    todo.lastGateOk = null;
    todo.gaps.push({
      ts: now,
      attempt: todo.attempts,
      reason: String(opts.gapSummary || "Acceptance gap detected").slice(0, 600),
      nextInstruction: String(opts.nextInstruction || "").slice(0, 800),
    });
    if (todo.gaps.length > 20) todo.gaps = todo.gaps.slice(-20);
    todo.updatedAt = now;
    task.activeTodoId = todo.id;
  } else if (verdict === "blocked") {
    todo.status = "blocked";
    todo.updatedAt = now;
    task.status = "blocked";
    task.blockers.push({
      ts: now,
      todoId: todo.id,
      reason: String(opts.blockerReason || "Escalated to parent").slice(0, 400),
    });
    if (task.blockers.length > 20) task.blockers = task.blockers.slice(-20);
    if (task.activeTodoId === todo.id) task.activeTodoId = null;
  } else {
    throw new Error(`Invalid verdict '${verdict}'. Expected: passed | rejected | blocked`);
  }

  saveTask(task);
  return { task, todo };
}

export function appendTurnRecord(taskId, record) {
  const task = loadTask(taskId);
  task.turns.push({
    ts: new Date().toISOString(),
    ...record,
  });
  if (task.turns.length > 50) {
    task.turns = task.turns.slice(-50);
  }
  saveTask(task);
  return task;
}

/**
 * Generates a strictly sanitized, bounded, pollution-free delivery report for the Parent Agent.
 */
export function buildSanitizedReport(taskId, opts = {}) {
  const task = loadTask(taskId);
  const passedCount = task.todos.filter((t) => t.status === "passed").length;
  const gate = task.lastGateReport;
  const allChanged = gate?.changedFiles || [];
  const allOutOfScope = gate?.outOfScopeFiles || [];

  return {
    schema: "yopo-warden.delivery-report.v1",
    taskId: task.id,
    status: task.status,
    goal: task.goal.slice(0, 800),
    cwd: task.cwd,
    profile: task.profile,
    progress: {
      passed: passedCount,
      total: task.todos.length,
    },
    todos: task.todos.map((t) => ({
      id: t.id,
      title: String(t.title || "").slice(0, 200),
      status: t.status,
      attempts: t.attempts,
      gapCount: t.gaps.length,
      lastGateOk: t.lastGateOk,
      parentWaived: Boolean(t.parentWaiveReason),
    })),
    totalChangedFiles: allChanged.length,
    changedFiles: allChanged.slice(0, 50),
    totalOutOfScopeFiles: allOutOfScope.length,
    outOfScopeFiles: allOutOfScope.slice(0, 50),
    gates: gate
      ? {
          allPassed: gate.allPassed,
          summary: String(gate.summary || "").slice(0, 300),
          checks: (gate.checks || []).map((c) => ({
            name: c.name,
            ok: c.ok,
            detail: String(c.detail || "").slice(0, 400),
          })),
        }
      : { allPassed: null, summary: "No gate run recorded", checks: [] },
    blockers: (task.blockers || []).slice(-10).map((b) => ({
      ts: b.ts,
      todoId: b.todoId,
      reason: String(b.reason || "").slice(0, 400),
    })),
    wardenSummary: String(opts.summary || "").slice(0, 1200),
    contractQuestions: (Array.isArray(opts.contractQuestions) ? opts.contractQuestions : [])
      .slice(0, 10)
      .map((q) => String(q).slice(0, 400)),
    generatedAt: new Date().toISOString(),
  };
}
