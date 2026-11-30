import fs from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { buildCodexSpawnConfig, getProfile } from "./profile-store.mjs";
import { assertSafeTaskCwd, matchesAllowedPath, resolveSafePath } from "./paths.mjs";
import { DirectApiProfileConnection } from "./direct-api-worker.mjs";

const RETRACTION_PATTERNS = [
  /全部撤回/,
  /你说的对.{0,20}(之前我|刚才我|我错)/,
  /我没有宣称.{0,30}(没有坚实证据|撤回)/,
  /\bI retract (?:my|all|everything)\b|\bI should not have claimed\b/i,
];

const ABUSE_TOOL_PATTERNS = [/computer[_-]?use/i, /screenshot/i, /desktop_click/i];

/**
 * Strips oversized raw source dumps (>25 lines) and masks secret keys while preserving
 * Codex's causal explanations and verification snippets for Warden cross-examination.
 */
export function sanitizeCodexProseForWarden(text, maxChars = 4000) {
  let cleaned = String(text || "").trim();
  cleaned = cleaned.replace(/```[^\n]*\n([\s\S]*?)```/g, (full, body) => {
    const lineCount = body.split("\n").length;
    if (lineCount > 25) {
      return `[CODE_BLOCK_REDACTED: ${lineCount} lines stripped to preserve Warden file isolation]`;
    }
    return full;
  });
  cleaned = cleaned.replace(
    /(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[a-zA-Z0-9]{20,})/g,
    "[REDACTED_KEY]"
  );
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n...[truncated ${cleaned.length - maxChars} chars]`;
}

export function detectFailureModes(turnEvidence, opts = {}) {
  const flags = [];
  const msg = String(turnEvidence.finalMessage || "").trim();

  if (turnEvidence.status === "failed" || (turnEvidence.error && turnEvidence.status !== "completed")) {
    flags.push({
      code: "TURN_ERROR",
      severity: "high",
      detail: `Codex turn failed with error: ${String(turnEvidence.error || turnEvidence.status).slice(0, 300)}`,
    });
    return flags;
  }

  if (turnEvidence.status === "stalled") {
    flags.push({
      code: "TURN_STALLED",
      severity: "high",
      detail: "Codex produced no activity before the stall watchdog fired. Steer, interrupt, or fresh-reset it.",
    });
    return flags;
  }

  if (RETRACTION_PATTERNS.some((re) => re.test(msg))) {
    flags.push({
      code: "RETRACTION_ESSAY",
      severity: "high",
      detail: "Codex output contains defensive retraction prose instead of grounded fixes.",
    });
  }

  const turnFilesCount =
    (turnEvidence.fileChanges?.length || 0) + (opts.turnFileDeltaCount || 0);
  if (opts.expectCodeChanges && turnFilesCount === 0 && msg.length < 300) {
    flags.push({
      code: "EARLY_STOP_OR_LAZY",
      severity: "high",
      detail: `Codex finished with 0 file changes during this turn and a brief reply (${msg.length} chars) when code changes were expected.`,
    });
  }

  if (
    turnEvidence.toolCalls?.some((t) => ABUSE_TOOL_PATTERNS.some((re) => re.test(String(t.name || ""))))
  ) {
    flags.push({
      code: "TOOL_ABUSE",
      severity: "medium",
      detail: "Codex invoked computer-use/GUI screenshot tools unnecessarily during a coding task.",
    });
  }

  const cmds = turnEvidence.commands || [];
  const lastCmd = cmds.length > 0 ? cmds[cmds.length - 1] : null;
  if (lastCmd && typeof lastCmd.exitCode === "number" && lastCmd.exitCode !== 0 && opts.gatesAllPassed === false) {
    flags.push({
      code: "FAILED_FINAL_COMMAND",
      severity: "medium",
      detail: `Final command '${lastCmd.command}' exited with code ${lastCmd.exitCode} and deterministic gates failed.`,
    });
  }

  if (turnEvidence.declinedApprovals?.length > 0) {
    flags.push({
      code: "OUT_OF_SCOPE_ATTEMPT",
      severity: "high",
      detail: `Codex attempted ${turnEvidence.declinedApprovals.length} out-of-scope action(s) blocked by boundary guard.`,
    });
  }

  return flags;
}

function resolveCodexBinary() {
  return process.env.YOPO_CODEX_BIN || process.env.CODEX_BIN || "codex";
}

function deriveWritableRoots(cwd, allowedDirs = []) {
  if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) return [];
  const roots = new Set();
  for (const raw of allowedDirs) {
    const clean = String(raw || "")
      .trim()
      .replace(/\/\*\*$/, "")
      .replace(/\/\*$/, "");
    if (!clean || clean.includes("*") || clean.includes("?")) continue;
    const abs = resolveSafePath(clean, cwd);
    if (abs && fs.existsSync(abs)) {
      try {
        roots.add(fs.statSync(abs).isDirectory() ? abs : path.dirname(abs));
      } catch {
        // ignore
      }
    }
  }
  return [...roots];
}

export class CodexProfileConnection {
  constructor(profileName) {
    const p = getProfile(profileName);
    this.profileName = p.name;
    this.profile = p;
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.turns = new Map();
    this.turnOrder = [];
    this.activeTurnByThread = new Map();
    this.waiters = new Map();
    this.threadMeta = new Map();
    this.itemPathsById = new Map();
    this.cmdOutByItemId = new Map();
    this.reasoningByItemId = new Map();
    this.initialized = false;
    this.initPromise = null;
    this.stderrTail = [];
  }

  async ensureConnected() {
    if (this.initialized && this.proc && !this.proc.killed) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this._connect().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async _connect() {
    const { profile, env, extraArgs } = buildCodexSpawnConfig(this.profileName);
    this.profile = profile;
    const bin = resolveCodexBinary();
    const args = process.env.YOPO_CODEX_APP_SERVER_ARGS
      ? JSON.parse(process.env.YOPO_CODEX_APP_SERVER_ARGS)
      : ["app-server", "--stdio", ...extraArgs];

    const child = spawn(bin, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;

    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      if (this.proc !== child) return;
      this._handleDisconnect(`spawn error: ${err.message}`);
    });

    child.stderr.on("data", (chunk) => {
      const line = chunk.toString("utf8").trim();
      if (line) {
        this.stderrTail.push(line.slice(0, 300));
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });

    child.on("exit", (code, signal) => {
      if (this.proc !== child) return;
      this._handleDisconnect(`exited (code=${code}, signal=${signal})`);
    });

    this.rl = readline.createInterface({ input: child.stdout });
    this.rl.on("line", (line) => this._handleLine(line));

    try {
      const res = await this.request(
        "initialize",
        {
          clientInfo: { name: "yopo-warden", version: "1.0.0" },
          capabilities: { experimentalApi: true },
        },
        15_000
      );
      this.notify("initialized", {});
      this.initialized = true;
      this.serverInfo = res;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  _handleDisconnect(reason) {
    this.initialized = false;
    const err = new Error(`codex app-server (${this.profileName}) ${reason}`);
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();

    for (const [, turn] of this.turns) {
      if (turn.status === "running") {
        turn.status = "disconnected";
        turn.error = err.message;
      }
    }

    for (const [key, set] of this.waiters) {
      const [threadId, turnId] = key.split(":");
      for (const w of set) {
        clearTimeout(w.timer);
        w.resolve({
          threadId,
          turnId,
          status: "disconnected",
          error: err.message,
          finalMessage: "",
          reasoningLog: [],
          commands: [],
          fileChanges: [],
          toolCalls: [],
          declinedApprovals: [],
          sessionEvents: [],
        });
      }
    }
    this.waiters.clear();
    this.threadMeta.clear();
    this.activeTurnByThread.clear();
    this.itemPathsById.clear();
    this.cmdOutByItemId.clear();
    this.reasoningByItemId.clear();
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    this.rl = null;
    this.proc = null;
  }

  notify(method, params) {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  request(method, params, timeoutMs = 30_000) {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`codex app-server (${this.profileName}) stdin not writable`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC timeout on ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  replyToServerRequest(id, result) {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg);
      return;
    }

    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _getOrCreateTurn(threadId, turnId) {
    const key = `${threadId}:${turnId}`;
    let t = this.turns.get(key);
    if (!t) {
      t = {
        threadId,
        turnId,
        status: "running",
        startedAt: Date.now(),
        lastActivityAt: Date.now(),
        completedAt: null,
        agentChunks: [],
        finalMessage: "",
        reasoningLog: [],
        planUpdates: [],
        diffStatSummary: null,
        commands: [],
        fileChanges: [],
        toolCalls: [],
        declinedApprovals: [],
        sessionEvents: [],
        error: null,
      };
      this.turns.set(key, t);
      this.turnOrder.push(key);
      while (this.turnOrder.length > 50) {
        const oldestKey = this.turnOrder[0];
        const oldest = this.turns.get(oldestKey);
        if (oldest && oldest.status === "running") break;
        this.turnOrder.shift();
        this.turns.delete(oldestKey);
      }
    }
    t.lastActivityAt = Date.now();
    return t;
  }

  _pushSessionEvent(turn, evt) {
    turn.sessionEvents.push({
      ts: new Date().toISOString(),
      ...evt,
    });
    if (turn.sessionEvents.length > 120) {
      turn.sessionEvents = turn.sessionEvents.slice(-120);
    }
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const threadId = params.threadId || "";
    const turnId = params.turnId || this.activeTurnByThread.get(threadId) || "";
    const meta = this.threadMeta.get(threadId) || null;
    const turn = threadId && turnId ? this._getOrCreateTurn(threadId, turnId) : null;

    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      if (!meta) {
        this.replyToServerRequest(id, { decision: "decline" });
        return;
      }
      const changedPaths = this._extractApprovalPaths(params);
      const outOfScope =
        meta.allowedDirs?.length > 0
          ? changedPaths.filter((p) => !matchesAllowedPath(p, meta.allowedDirs, [meta.cwd], meta.cwd))
          : [];

      if (meta.allowedDirs?.length > 0 && (outOfScope.length > 0 || changedPaths.length === 0)) {
        const targets = outOfScope.length > 0 ? outOfScope : ["<unknown-path>"];
        if (turn) {
          turn.declinedApprovals.push({ method, outOfScope: targets, ts: Date.now() });
          this._pushSessionEvent(turn, {
            type: "blocked_edit",
            detail: `Declined out-of-scope fileChange on ${targets.join(", ")}`,
          });
        }
        this.replyToServerRequest(id, { decision: "decline" });
        return;
      }
      this.replyToServerRequest(id, { decision: "accept" });
      return;
    }

    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      this.replyToServerRequest(id, { decision: "accept" });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      this.replyToServerRequest(id, { answers: {} });
      return;
    }

    this.replyToServerRequest(id, { decision: "decline" });
  }

  _extractApprovalPaths(params) {
    const paths = [];
    if (params.itemId && this.itemPathsById.has(params.itemId)) {
      paths.push(...this.itemPathsById.get(params.itemId));
    }
    if (Array.isArray(params.changes)) {
      for (const c of params.changes) {
        if (c?.path) paths.push(c.path);
      }
    }
    if (params.fileChanges && typeof params.fileChanges === "object") {
      paths.push(...Object.keys(params.fileChanges));
    }
    if (typeof params.grantRoot === "string" && params.grantRoot) {
      paths.push(params.grantRoot);
    }
    if (typeof params.path === "string" && params.path) {
      paths.push(params.path);
    }
    return [...new Set(paths)];
  }

  _handleNotification(method, params) {
    const threadId = params.threadId || params.turn?.threadId || "";
    const turnId = params.turnId || params.turn?.id || this.activeTurnByThread.get(threadId) || "";

    if (method === "turn/started" && threadId && params.turn?.id) {
      this.activeTurnByThread.set(threadId, params.turn.id);
      const t = this._getOrCreateTurn(threadId, params.turn.id);
      this._pushSessionEvent(t, { type: "turn_started", turnId: params.turn.id });
      return;
    }

    if (!threadId || !turnId) return;
    const turn = this._getOrCreateTurn(threadId, turnId);

    if (method === "item/started" && params.item) {
      const it = params.item;
      if (it.type === "fileChange" && it.id) {
        const pList = (it.changes || []).map((c) => c?.path).filter(Boolean);
        if (pList.length > 0) this.itemPathsById.set(it.id, pList);
      } else if (it.type === "commandExecution" && it.id) {
        this.cmdOutByItemId.set(it.id, []);
        this._pushSessionEvent(turn, {
          type: "command_start",
          command: String(it.command || "").slice(0, 200),
        });
      }
      return;
    }

    // Capture Codex's live reasoning summaries into the Session Log!
    if (method === "item/reasoning/summaryTextDelta" && typeof params.delta === "string") {
      const itemId = params.itemId || "default";
      const prev = this.reasoningByItemId.get(itemId) || "";
      if (prev.length < 2400) {
        this.reasoningByItemId.set(itemId, prev + params.delta);
      }
      return;
    }

    // Capture live command stdout/stderr snippets into the Session Log!
    if (method === "item/commandExecution/outputDelta" && typeof params.delta === "string") {
      const itemId = params.itemId || "";
      const arr = this.cmdOutByItemId.get(itemId) || [];
      arr.push(params.delta);
      if (arr.join("").length > 2000) {
        this.cmdOutByItemId.set(itemId, [arr.join("").slice(-1500)]);
      } else {
        this.cmdOutByItemId.set(itemId, arr);
      }
      return;
    }

    if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
      const summary = params.plan.map((p) => `${p.step}(${p.status})`).join(" -> ");
      turn.planUpdates.push(summary.slice(0, 400));
      this._pushSessionEvent(turn, { type: "plan_update", summary: summary.slice(0, 400) });
      return;
    }

    if (method === "turn/diff/updated" && typeof params.diff === "string") {
      const fileHeaders = params.diff
        .split("\n")
        .filter((l) => l.startsWith("+++ b/") || l.startsWith("--- a/"))
        .slice(0, 30);
      turn.diffStatSummary = `${params.diff.split("\n").length} diff lines (${fileHeaders.join(", ")})`;
      return;
    }

    if (method === "item/agentMessage/delta") {
      if (typeof params.delta === "string") {
        turn.agentChunks.push(params.delta);
      }
      return;
    }

    if (method === "item/completed" && params.item) {
      const item = params.item;
      if (item.id) this.itemPathsById.delete(item.id);

      if (item.type === "reasoning") {
        const rText =
          this.reasoningByItemId.get(item.id) ||
          (Array.isArray(item.summary)
            ? item.summary.map((s) => (typeof s === "string" ? s : s?.text || "")).join(" ")
            : "");
        this.reasoningByItemId.delete(item.id);
        if (rText.trim()) {
          const cleanR = rText.trim().slice(0, 1000);
          turn.reasoningLog.push(cleanR);
          this._pushSessionEvent(turn, { type: "reasoning", summary: cleanR });
        }
      } else if (item.type === "agentMessage" && typeof item.text === "string") {
        turn.finalMessage = item.text;
        this._pushSessionEvent(turn, {
          type: "agent_message",
          summary: item.text.slice(0, 1200),
        });
      } else if (item.type === "commandExecution") {
        const outTail = (
          (this.cmdOutByItemId.get(item.id) || []).join("") ||
          String(item.aggregatedOutput || "")
        )
          .trim()
          .slice(-600);
        this.cmdOutByItemId.delete(item.id);
        const cmdRec = {
          command: String(item.command || "").slice(0, 240),
          exitCode: item.exitCode ?? null,
          status: item.status || null,
          outputSnippet: outTail,
        };
        turn.commands.push(cmdRec);
        this._pushSessionEvent(turn, { type: "command_done", ...cmdRec });
      } else if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        for (const ch of changes) {
          if (ch?.path) {
            const fc = {
              path: ch.path,
              kind: ch.kind?.type || ch.kind || "edit",
              diffLines: typeof ch.diff === "string" ? ch.diff.split("\n").length : null,
            };
            turn.fileChanges.push(fc);
            this._pushSessionEvent(turn, { type: "file_change", ...fc });
          }
        }
      } else if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
        const tc = { name: item.tool || item.name || item.type, status: item.status || null };
        turn.toolCalls.push(tc);
        this._pushSessionEvent(turn, { type: "tool_call", ...tc });
      }
      return;
    }

    if (method === "turn/completed") {
      turn.status = params.turn?.status || "completed";
      turn.completedAt = Date.now();
      if (!turn.finalMessage && turn.agentChunks.length > 0) {
        turn.finalMessage = turn.agentChunks.join("");
      }
      turn.agentChunks = [];
      if (params.turn?.error) {
        turn.error = params.turn.error.message || JSON.stringify(params.turn.error);
      } else if (turn.status === "completed") {
        turn.error = null;
      }
      this._pushSessionEvent(turn, {
        type: "turn_completed",
        status: turn.status,
        error: turn.error,
      });
      this._wakeWaiters(threadId, turnId, turn);
      return;
    }

    if (method === "error") {
      if (params.willRetry === true) return;
      turn.error = params.error?.message || params.message || "Codex server error";
    }
  }

  _wakeWaiters(threadId, turnId, turn) {
    const key = `${threadId}:${turnId}`;
    const set = this.waiters.get(key);
    if (!set) return;
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve(turn);
    }
    this.waiters.delete(key);
  }

  async listModels() {
    await this.ensureConnected();
    const res = await this.request("model/list", {});
    return (res?.data || []).map((m) => ({
      id: m.id,
      displayName: m.displayName || m.id,
      defaultEffort: m.defaultReasoningEffort || null,
      efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
    }));
  }

  async startThread({
    cwd,
    model,
    sandbox = "workspace-write",
    allowedDirs = [],
    developerInstructions = null,
    approvalPolicy = "never",
  }) {
    const resolvedCwd = assertSafeTaskCwd(cwd);
    await this.ensureConnected();
    const params = {
      cwd: resolvedCwd,
      sandbox,
      approvalPolicy,
    };
    const effectiveModel = model || this.profile?.model || null;
    if (effectiveModel) params.model = effectiveModel;
    if (developerInstructions) params.developerInstructions = developerInstructions;

    const res = await this.request("thread/start", params);
    const threadId = res?.thread?.id || res?.threadId;
    if (!threadId) throw new Error(`thread/start did not return thread id: ${JSON.stringify(res)}`);
    this.threadMeta.set(threadId, {
      cwd: resolvedCwd,
      allowedDirs,
      sandbox,
      developerInstructions,
    });
    return { threadId, raw: res };
  }

  async resumeThread({
    threadId,
    cwd,
    sandbox = "workspace-write",
    allowedDirs = [],
    developerInstructions = null,
    approvalPolicy = "never",
  }) {
    const resolvedCwd = assertSafeTaskCwd(cwd);
    await this.ensureConnected();
    const params = {
      threadId,
      cwd: resolvedCwd,
      sandbox,
      approvalPolicy,
    };
    if (developerInstructions) params.developerInstructions = developerInstructions;
    const res = await this.request("thread/resume", params);
    this.threadMeta.set(threadId, {
      cwd: resolvedCwd,
      allowedDirs,
      sandbox,
      developerInstructions,
    });
    return { threadId, raw: res };
  }

  async startTurn({ threadId, text, cwd, model, effort, sandbox, allowedDirs }) {
    const candidateCwd = cwd || this.threadMeta.get(threadId)?.cwd;
    const resolvedCwd = candidateCwd ? assertSafeTaskCwd(candidateCwd) : null;
    await this.ensureConnected();
    const params = {
      threadId,
      input: [{ type: "text", text }],
    };
    if (resolvedCwd) params.cwd = resolvedCwd;
    const effectiveModel = model || this.profile?.model || null;
    const effectiveEffort = effort || this.profile?.effort || null;
    if (effectiveModel) params.model = effectiveModel;
    if (effectiveEffort) params.effort = effectiveEffort;

    if (sandbox === "read-only") {
      params.sandboxPolicy = { type: "readOnly", networkAccess: false };
    } else if (resolvedCwd && Array.isArray(allowedDirs) && allowedDirs.length > 0) {
      const writableRoots = deriveWritableRoots(resolvedCwd, allowedDirs);
      if (writableRoots.length > 0) {
        params.sandboxPolicy = { type: "workspaceWrite", writableRoots };
      }
    }

    const res = await this.request("turn/start", params);
    const turnId = res?.turn?.id || res?.turnId;
    if (turnId) {
      this.activeTurnByThread.set(threadId, turnId);
      const t = this._getOrCreateTurn(threadId, turnId);
      this._pushSessionEvent(t, { type: "prompt_dispatched", summary: text.slice(0, 600) });
    }
    return { threadId, turnId };
  }

  async steerTurn({ threadId, turnId, text }) {
    await this.ensureConnected();
    const expectedTurnId = turnId || this.activeTurnByThread.get(threadId);
    if (!expectedTurnId) {
      throw new Error(`No active turnId found for thread '${threadId}' to steer.`);
    }
    const res = await this.request("turn/steer", {
      threadId,
      expectedTurnId,
      input: [{ type: "text", text }],
    });
    const current = this.turns.get(`${threadId}:${expectedTurnId}`);
    if (current) {
      current.lastActivityAt = Date.now();
      this._pushSessionEvent(current, { type: "steer", summary: text.slice(0, 400) });
    }
    return { threadId, turnId: res?.turnId || expectedTurnId, steered: true };
  }

  async interruptTurn({ threadId, turnId }) {
    await this.ensureConnected();
    const targetTurnId = turnId || this.activeTurnByThread.get(threadId);
    if (!targetTurnId) {
      throw new Error(`No active turnId found for thread '${threadId}' to interrupt.`);
    }
    await this.request("turn/interrupt", { threadId, turnId: targetTurnId });
    return { threadId, turnId: targetTurnId, interrupted: true };
  }

  async waitForTurn({ threadId, turnId, timeoutSec = 300, stallTimeoutSec = 180 }) {
    await this.ensureConnected();
    const targetTurnId = turnId || this.activeTurnByThread.get(threadId);
    if (!targetTurnId) {
      throw new Error(`No turn recorded for thread '${threadId}'.`);
    }
    const key = `${threadId}:${targetTurnId}`;
    const existing = this.turns.get(key);
    if (!existing) {
      throw new Error(
        `Turn '${targetTurnId}' is not active on the current app-server session (server may have restarted). Re-dispatch or call warden_run_gates.`
      );
    }
    if (existing.status !== "running") {
      return existing;
    }

    return new Promise((resolve) => {
      const startMs = Date.now();
      const maxMs = Math.max(2, timeoutSec) * 1000;
      const stallMs = Math.max(2, stallTimeoutSec) * 1000;

      const checkInterval = setInterval(() => {
        const current = this.turns.get(key);
        if (!current) {
          cleanup();
          resolve({ threadId, turnId: targetTurnId, status: "disconnected", commands: [], fileChanges: [], toolCalls: [], declinedApprovals: [], sessionEvents: [] });
          return;
        }
        if (current.status !== "running") {
          cleanup();
          resolve(current);
          return;
        }
        const now = Date.now();
        const idleMs = now - (current.lastActivityAt || startMs);
        if (idleMs >= stallMs) {
          cleanup();
          resolve({ ...current, status: "stalled" });
          return;
        }
        if (now - startMs >= maxMs) {
          cleanup();
          resolve({ ...current, status: "wait_timeout" });
        }
      }, 200);

      const waiter = {
        timer: checkInterval,
        resolve: (turn) => {
          cleanup();
          resolve(turn);
        },
      };

      const cleanup = () => {
        clearInterval(checkInterval);
        const set = this.waiters.get(key);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(key);
        }
      };

      if (!this.waiters.has(key)) this.waiters.set(key, new Set());
      this.waiters.get(key).add(waiter);
    });
  }

  close() {
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    try {
      this.proc?.kill();
    } catch {
      // ignore
    }
    this.rl = null;
    this.proc = null;
    this.initialized = false;
  }
}

/**
 * Unified Connection Pool routing seamlessly across all 3 backend modes:
 * - `local_account`  -> `CodexProfileConnection`
 * - `upstream_codex` -> `CodexProfileConnection` (isolated config.toml)
 * - `direct_api`     -> `DirectApiProfileConnection` (pure HTTP/HTTPS API worker)
 */
export class CodexConnectionPool {
  constructor() {
    this.connections = new Map();
  }

  get(profileName) {
    const resolved = getProfile(profileName);
    let conn = this.connections.get(resolved.name);
    if (
      conn &&
      (conn.profile?.kind !== resolved.kind || conn.profile?.updatedAt !== resolved.updatedAt)
    ) {
      conn.close();
      conn = null;
    }
    if (!conn) {
      conn =
        resolved.kind === "direct_api"
          ? new DirectApiProfileConnection(resolved.name)
          : new CodexProfileConnection(resolved.name);
      this.connections.set(resolved.name, conn);
    }
    return conn;
  }

  closeAll() {
    for (const conn of this.connections.values()) {
      conn.close();
    }
    this.connections.clear();
  }
}
