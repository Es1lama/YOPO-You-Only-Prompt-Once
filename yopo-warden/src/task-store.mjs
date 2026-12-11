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

export const VALID_SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];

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
  createdBy = "parent",
  gitBaseline = null,
  adoptThreadId = null,
  adoptThreadTitle = null,
  takeoverMode = "auto",
}) {
  if (!goal || !String(goal).trim()) throw new Error("goal is required");
  if (!cwd || !String(cwd).trim()) throw new Error("cwd is required");
  const safeCwd = assertSafeTaskCwd(cwd);
  if (!["auto", "resume", "fork"].includes(takeoverMode)) {
    throw new Error("takeoverMode must be auto, resume, or fork");
  }
  if (!VALID_SANDBOX_MODES.includes(sandbox)) {
    throw new Error(`sandbox must be one of ${VALID_SANDBOX_MODES.join(", ")}`);
  }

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
        sessionResets: 0,
        pitfallsToAvoid: [],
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
      sessionResets: 0,
      pitfallsToAvoid: [],
      gaps: [],
      lastGateOk: null,
      parentWaiveReason: null,
      updatedAt: now,
    };
  });

  const task = {
    version: 3,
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
    codexThreadProfile: null,
    adoptedFromThreadId: adoptThreadId || null,
    adoptedFromTitle: adoptThreadTitle || null,
    takeoverMode: adoptThreadId ? takeoverMode : null,
    effectiveTakeoverMode: null,
    sessionReleased: false,
    archivedThreads: [],
    activeTurnId: null,
    activeTodoId: null,
    pendingHumanNotes: [],
    todos: normalizedTodos,
    lastGateReport: null,
    lastEvidenceReport: null,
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
      codexThreadId: t.codexThreadId,
      adoptedFromThreadId: t.adoptedFromThreadId ?? null,
      takeoverMode: t.takeoverMode ?? null,
      effectiveTakeoverMode: t.effectiveTakeoverMode ?? null,
      sessionReleased: t.sessionReleased ?? false,
      sessionResetCount: (t.archivedThreads || []).length,
      hasEvidenceReport: Boolean(t.lastEvidenceReport),
      updatedAt: t.updatedAt,
    }))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

/**
 * Collects `allowedDirs` of concurrent sibling YOPO tasks sharing the exact same `repoRoot` / `cwd`,
 * plus any paths explicitly touched/attempted by `currentTask` across its own turns.
 */
export function getSiblingScopeContext(currentTask, currentTurn = null) {
  const dir = getTasksDir();
  const curRepo = currentTask.gitBaseline?.repoRoot || currentTask.cwd;
  const peerAllowedDirs = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const other = readJsonSafe(path.join(dir, f), null);
    if (!other || other.id === currentTask.id) continue;
    const otherRepo = other.gitBaseline?.repoRoot || other.cwd;
    if (otherRepo === curRepo && Array.isArray(other.allowedDirs)) {
      peerAllowedDirs.push(...other.allowedDirs);
    }
  }

  const selfTouchedPaths = [];
  for (const tr of currentTask.turns || []) {
    if (Array.isArray(tr.touchedPaths)) selfTouchedPaths.push(...tr.touchedPaths);
  }
  if (currentTurn) {
    for (const fc of currentTurn.fileChanges || []) {
      if (fc?.path) selfTouchedPaths.push(fc.path);
    }
    for (const dec of currentTurn.declinedApprovals || []) {
      if (Array.isArray(dec?.outOfScope)) selfTouchedPaths.push(...dec.outOfScope);
    }
  }
  return {
    peerAllowedDirs: [...new Set(peerAllowedDirs)],
    selfTouchedPaths: [...new Set(selfTouchedPaths)],
  };
}

export function addHumanNoteToTask(taskId, note, { switchProfile = null } = {}) {
  const task = loadTask(taskId);
  if (note && String(note).trim()) {
    if (!Array.isArray(task.pendingHumanNotes)) task.pendingHumanNotes = [];
    task.pendingHumanNotes.push({
      ts: new Date().toISOString(),
      text: String(note).trim().slice(0, 1000),
    });
  }
  if (switchProfile) {
    task.profile = String(switchProfile).trim();
  }
  return saveTask(task);
}

export function consumeHumanNotes(taskId) {
  const task = loadTask(taskId);
  const notes = Array.isArray(task.pendingHumanNotes) ? [...task.pendingHumanNotes] : [];
  if (notes.length > 0) {
    task.pendingHumanNotes = [];
    saveTask(task);
  }
  return notes;
}

/**
 * Clean-Slate Fresh Session Reset:
 * Discards the polluted/looping Codex thread so the next dispatch starts in a brand-new
 * zero-history Codex session, carrying forward ONLY concise `pitfallsToAvoid` notes!
 */
export function resetTaskCodexSession(taskId, { reason = "", pitfallsToAvoid = "", newProfile = null } = {}) {
  const task = loadTask(taskId);
  const now = new Date().toISOString();
  const oldThreadId = task.codexThreadId;
  const oldProfile = task.codexThreadProfile || task.profile;

  if (!Array.isArray(task.archivedThreads)) task.archivedThreads = [];
  task.archivedThreads.push({
    threadId: oldThreadId || "pre-dispatch",
    profile: oldProfile,
    archivedAt: now,
    reason: String(reason || "Clean-slate reset due to context rot / thrashing").slice(0, 400),
  });

  task.codexThreadId = null;
  task.codexThreadProfile = null;
  task.adoptedFromThreadId = null;
  task.adoptedFromTitle = null;
  task.takeoverMode = null;
  task.effectiveTakeoverMode = null;
  task.sessionReleased = false;
  task.activeTurnId = null;
  if (newProfile) {
    task.profile = String(newProfile).trim();
  }

  const activeTodo =
    task.todos.find((t) => t.id === task.activeTodoId) ||
    task.todos.find((t) => t.status === "in_progress") ||
    task.todos.find((t) => t.status === "pending");
  if (activeTodo) {
    activeTodo.sessionResets = (activeTodo.sessionResets || 0) + 1;
    activeTodo.lastGateOk = null;
    const rawPitfalls = Array.isArray(pitfallsToAvoid) ? pitfallsToAvoid : [pitfallsToAvoid];
    for (const item of rawPitfalls) {
      const clean = String(item || "").trim();
      if (!clean) continue;
      if (!Array.isArray(activeTodo.pitfallsToAvoid)) activeTodo.pitfallsToAvoid = [];
      activeTodo.pitfallsToAvoid.push(clean.slice(0, 600));
    }
    if (Array.isArray(activeTodo.pitfallsToAvoid) && activeTodo.pitfallsToAvoid.length > 8) {
      activeTodo.pitfallsToAvoid = activeTodo.pitfallsToAvoid.slice(-8);
    }
    activeTodo.updatedAt = now;
  }

  saveTask(task);
  return {
    task,
    archivedThreadId: oldThreadId,
    resetCount: task.archivedThreads.length,
    activeTodo,
  };
}

export function markTaskSessionReleased(taskId) {
  const task = loadTask(taskId);
  task.sessionReleased = true;
  task.activeTurnId = null;
  return saveTask(task);
}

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
 * Validates and builds the Human-Verifiable 4-Part Evidence Delivery Report (`v2`).
 * Rejects vague "changed N files" reports on completed tasks when `changedFiles` exist
 * unless `fileEvidences` concretely explains WHY changed, WHAT logic changed,
 * WHY this approach was chosen, and OBSERVED verification effect!
 */
export function buildSanitizedReport(taskId, opts = {}) {
  const task = loadTask(taskId);
  const passedCount = task.todos.filter((t) => t.status === "passed").length;
  const gate = task.lastGateReport;
  const allChanged = gate?.changedFiles || [];
  const allOutOfScope = gate?.outOfScopeFiles || [];

  const rawEvidences = Array.isArray(opts.fileEvidences) ? opts.fileEvidences : [];
  if (task.status === "completed" && allChanged.length > 0 && opts.requireEvidence === true) {
    if (rawEvidences.length === 0) {
      throw new Error(
        `EVIDENCE_REQUIRED: Task '${taskId}' modified ${allChanged.length} file(s) (${allChanged.slice(0, 5).join(", ")}), so 'fileEvidences' is required! Explain for each key file: whyChanged, whatChanged, whyThisApproach, and observedEffect (no vague 'updated N files' claims).`
      );
    }
    for (const ev of rawEvidences) {
      for (const field of ["file", "whyChanged", "whatChanged", "whyThisApproach", "observedEffect"]) {
        if (!ev?.[field] || String(ev[field]).trim().length < 6) {
          throw new Error(
            `EVIDENCE_INCOMPLETE: fileEvidences entry for '${ev?.file || "unknown"}' is missing a substantive '${field}' explanation.`
          );
        }
      }
    }
    const requiredTarget = allChanged.slice(0, 20);
    const coveredRaw = rawEvidences
      .map((ev) => String(ev.file || "").replace(/\\/g, "/").replace(/^\.\/+/, "").trim())
      .filter(Boolean);
    const missing = requiredTarget.filter((f) => {
      const cleanF = String(f).replace(/\\/g, "/").replace(/^\.\/+/, "").trim();
      return !coveredRaw.some((c) => cleanF === c || cleanF.endsWith("/" + c) || c.endsWith("/" + cleanF));
    });
    if (missing.length > 0) {
      throw new Error(
        `EVIDENCE_MISSING_FILES: fileEvidences must cover changed files with exact or path-qualified names (missing: ${missing.join(", ")}).`
      );
    }
  }

  const sanitizedEvidences = rawEvidences.slice(0, 50).map((ev) => ({
    file: String(ev.file || "").slice(0, 240),
    whyChanged: String(ev.whyChanged || "").slice(0, 500),
    whatChanged: String(ev.whatChanged || "").slice(0, 700),
    whyThisApproach: String(ev.whyThisApproach || "").slice(0, 500),
    observedEffect: String(ev.observedEffect || "").slice(0, 600),
    sessionTurnId: ev.sessionTurnId ? String(ev.sessionTurnId).slice(0, 80) : null,
  }));

  const report = {
    schema: "yopo-warden.delivery-report.v2",
    taskId: task.id,
    status: task.status,
    goal: task.goal.slice(0, 800),
    cwd: task.cwd,
    profile: task.profile,
    sessionResetsUsed: (task.archivedThreads || []).length,
    progress: {
      passed: passedCount,
      total: task.todos.length,
    },
    todos: task.todos.map((t) => ({
      id: t.id,
      title: String(t.title || "").slice(0, 200),
      status: t.status,
      attempts: t.attempts,
      sessionResets: t.sessionResets || 0,
      gapCount: t.gaps.length,
      lastGateOk: t.lastGateOk,
      parentWaived: Boolean(t.parentWaiveReason),
    })),
    totalChangedFiles: allChanged.length,
    changedFiles: allChanged.slice(0, 50),
    totalOutOfScopeFiles: allOutOfScope.length,
    outOfScopeFiles: allOutOfScope.slice(0, 50),
    fileEvidences: sanitizedEvidences,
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
    wardenSummary: String(opts.summary || "").slice(0, 1500),
    contractQuestions: (Array.isArray(opts.contractQuestions) ? opts.contractQuestions : [])
      .slice(0, 10)
      .map((q) => String(q).slice(0, 400)),
    generatedAt: new Date().toISOString(),
  };

  task.lastEvidenceReport = report;
  saveTask(task);
  return report;
}
