import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getStateDir, ensureDir, readJsonSafe, writeJsonAtomic } from "./paths.mjs";

function getTasksDir() {
  return ensureDir(path.join(getStateDir(), "tasks"), 0o700);
}

function getTaskPath(taskId) {
  if (!taskId || !/^[a-zA-Z0-9._-]+$/.test(taskId)) {
    throw new Error(`Invalid taskId: ${taskId}`);
  }
  return path.join(getTasksDir(), `${taskId}.json`);
}

export function createTask({
  taskId,
  goal,
  cwd,
  profile = "default",
  model = null,
  effort = null,
  sandbox = "workspace-write",
  allowedDirs = [],
  gateCommands = [],
  enableCharterChecks = true,
  todos = [],
  wardenConvId = null,
}) {
  if (!goal || !String(goal).trim()) throw new Error("goal is required");
  if (!cwd || !String(cwd).trim()) throw new Error("cwd is required");

  const id = taskId || `task-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  const now = new Date().toISOString();

  const normalizedTodos = (todos.length > 0 ? todos : [{ title: "Complete primary goal", criteria: goal }]).map(
    (item, idx) => {
      if (typeof item === "string") {
        return {
          id: `T${idx + 1}`,
          title: item,
          criteria: item,
          status: "pending", // pending | in_progress | passed | blocked
          attempts: 0,
          gaps: [],
          lastGateOk: null,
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
        updatedAt: now,
      };
    }
  );

  const task = {
    version: 1,
    id,
    status: "active", // active | completed | blocked | failed
    goal: String(goal).trim(),
    cwd: path.resolve(cwd),
    profile,
    model,
    effort,
    sandbox,
    allowedDirs: Array.isArray(allowedDirs) ? allowedDirs.filter(Boolean) : [],
    gateCommands: Array.isArray(gateCommands) ? gateCommands.filter(Boolean) : [],
    enableCharterChecks: Boolean(enableCharterChecks),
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

  writeJsonAtomic(getTaskPath(id), task, 0o600);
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
      profile: t.profile,
      cwd: t.cwd,
      goal: t.goal.slice(0, 120),
      progress: `${t.todos.filter((x) => x.status === "passed").length}/${t.todos.length}`,
      activeTodoId: t.activeTodoId,
      updatedAt: t.updatedAt,
    }));
}

/**
 * YOPO Serial Single-Task Rule:
 * Only ONE Todo item may be `in_progress` at a time to prevent attention dilution.
 */
export function claimTodoItem(taskId, requestedTodoId = null) {
  const task = loadTask(taskId);
  const current = task.todos.find((t) => t.status === "in_progress");

  if (current) {
    if (!requestedTodoId || requestedTodoId === current.id) {
      current.attempts += 1;
      current.updatedAt = new Date().toISOString();
      task.activeTodoId = current.id;
      saveTask(task);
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

  target.status = "in_progress";
  target.attempts += 1;
  target.updatedAt = new Date().toISOString();
  task.activeTodoId = target.id;
  saveTask(task);
  return { task, todo: target, resumed: false };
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

export function recordTodoVerdict(taskId, todoId, verdict, opts = {}) {
  const task = loadTask(taskId);
  const targetId = todoId || task.activeTodoId;
  const todo = task.todos.find((t) => t.id === targetId);
  if (!todo) throw new Error(`Todo item '${targetId}' not found.`);

  const now = new Date().toISOString();
  if (verdict === "passed") {
    if (task.lastGateReport && task.lastGateReport.allPassed === false && !opts.waiveReason) {
      throw new Error(
        `Cannot mark '${todo.id}' as passed while deterministic gates failed (${task.lastGateReport.summary}). Fix gaps or provide an explicit waiveReason.`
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
    todo.gaps.push({
      ts: now,
      attempt: todo.attempts,
      reason: opts.gapSummary || "Acceptance gap detected",
      nextInstruction: opts.nextInstruction || "",
    });
    todo.updatedAt = now;
    task.activeTodoId = todo.id;
  } else if (verdict === "blocked") {
    todo.status = "blocked";
    todo.updatedAt = now;
    task.status = "blocked";
    task.blockers.push({
      ts: now,
      todoId: todo.id,
      reason: opts.blockerReason || "Escalated to parent",
    });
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
 * Generates a strictly sanitized, pollution-free delivery report for the Parent Agent.
 * Strips all raw Codex prose, tool stdout chatter, and retraction essays.
 */
export function buildSanitizedReport(taskId, opts = {}) {
  const task = loadTask(taskId);
  const passedCount = task.todos.filter((t) => t.status === "passed").length;
  const gate = task.lastGateReport;

  return {
    schema: "yopo-warden.delivery-report.v1",
    taskId: task.id,
    status: task.status,
    goal: task.goal,
    cwd: task.cwd,
    profile: task.profile,
    progress: {
      passed: passedCount,
      total: task.todos.length,
    },
    todos: task.todos.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      attempts: t.attempts,
      gapCount: t.gaps.length,
      lastGateOk: t.lastGateOk,
    })),
    changedFiles: gate?.changedFiles || [],
    outOfScopeFiles: gate?.outOfScopeFiles || [],
    gates: gate
      ? {
          allPassed: gate.allPassed,
          summary: gate.summary,
          checks: gate.checks.map((c) => ({
            name: c.name,
            ok: c.ok,
            detail: c.detail,
          })),
        }
      : { allPassed: null, summary: "No gate run recorded", checks: [] },
    blockers: task.blockers,
    wardenSummary: String(opts.summary || "").slice(0, 1200),
    contractQuestions: Array.isArray(opts.contractQuestions) ? opts.contractQuestions : [],
    generatedAt: new Date().toISOString(),
  };
}
