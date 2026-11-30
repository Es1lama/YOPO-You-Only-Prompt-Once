import { spawn } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { buildCodexSpawnConfig } from "./profile-store.mjs";
import { matchesAllowedPath } from "./paths.mjs";

const RETRACTION_PATTERNS = [
  /全部撤回/,
  /你说的对.{0,20}(之前我|刚才我|我错)/,
  /不能认为|不等于|我没有宣称|没有坚实证据/,
  /\bI retract\b|\bI apologize for the confusion\b|\bI should not have claimed\b/i,
];

const ABUSE_TOOL_PATTERNS = [/computer[_-]?use/i, /screenshot/i, /desktop_click/i];

/**
 * YOPO Failure-Mode Detector: flags lazy stops, retraction essays, tool abuse,
 * and out-of-scope edits on Codex turn evidence.
 */
export function detectFailureModes(turnEvidence, opts = {}) {
  const flags = [];
  const msg = String(turnEvidence.finalMessage || "").trim();
  const effectiveFileCount = (turnEvidence.fileChanges?.length || 0) + (opts.gitChangedCount || 0);

  if (turnEvidence.status === "failed" || turnEvidence.error) {
    flags.push({
      code: "TURN_ERROR",
      severity: "high",
      detail: `Codex turn failed with error: ${String(turnEvidence.error || turnEvidence.status).slice(0, 300)}`,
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

  if (opts.expectCodeChanges && effectiveFileCount === 0 && msg.length < 240) {
    flags.push({
      code: "EARLY_STOP_OR_LAZY",
      severity: "high",
      detail: `Codex finished with 0 file changes and a short reply (${msg.length} chars) when code changes were expected.`,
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

  const failedCmds = (turnEvidence.commands || []).filter(
    (c) => typeof c.exitCode === "number" && c.exitCode !== 0
  );
  if (failedCmds.length > 0) {
    flags.push({
      code: "FAILED_COMMANDS",
      severity: "medium",
      detail: `${failedCmds.length} command(s) exited non-zero during the turn.`,
    });
  }

  if (turnEvidence.declinedApprovals?.length > 0) {
    flags.push({
      code: "OUT_OF_SCOPE_ATTEMPT",
      severity: "high",
      detail: `Codex attempted ${turnEvidence.declinedApprovals.length} out-of-scope action(s) blocked by boundary guard.`,
    });
  }

  if (turnEvidence.status === "stalled") {
    flags.push({
      code: "TURN_STALLED",
      severity: "high",
      detail: "Codex produced no activity before the stall watchdog fired.",
    });
  }

  return flags;
}

function resolveCodexBinary() {
  return process.env.YOPO_CODEX_BIN || process.env.CODEX_BIN || "codex";
}

/**
 * Manages a persistent `codex app-server --stdio` JSON-RPC 2.0 session for one Codex profile.
 */
export class CodexProfileConnection {
  constructor(profileName) {
    this.profileName = profileName;
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.turns = new Map(); // turnKey(threadId:turnId) -> turnState
    this.activeTurnByThread = new Map(); // threadId -> turnId
    this.waiters = new Map(); // threadId -> Set<{ resolve, timer }>
    this.threadMeta = new Map(); // threadId -> { cwd, allowedDirs }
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
    const bin = resolveCodexBinary();
    const args = process.env.YOPO_CODEX_APP_SERVER_ARGS
      ? JSON.parse(process.env.YOPO_CODEX_APP_SERVER_ARGS)
      : ["app-server", "--stdio", ...extraArgs];

    this.proc = spawn(bin, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk) => {
      const line = chunk.toString("utf8").trim();
      if (line) {
        this.stderrTail.push(line.slice(0, 300));
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });

    this.proc.on("exit", (code, signal) => {
      this.initialized = false;
      const err = new Error(
        `codex app-server (${this.profileName}) exited (code=${code}, signal=${signal})`
      );
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const [threadId, set] of this.waiters) {
        for (const w of set) {
          clearTimeout(w.timer);
          w.resolve({ status: "disconnected", error: err.message, threadId });
        }
      }
      this.waiters.clear();
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this._handleLine(line));

    const res = await this.request(
      "initialize",
      {
        clientInfo: { name: "yopo-warden", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
      15_000
    );
    this.notify("initialized", {});
    this.initialized = true;
    this.serverInfo = res;
    this.profile = profile;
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

    // Response to our client request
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

    // ServerRequest (approval or user input)
    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg);
      return;
    }

    // ServerNotification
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
        commands: [],
        fileChanges: [],
        toolCalls: [],
        declinedApprovals: [],
        error: null,
      };
      this.turns.set(key, t);
    }
    t.lastActivityAt = Date.now();
    return t;
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const threadId = params.threadId || "";
    const turnId = params.turnId || this.activeTurnByThread.get(threadId) || "";
    const meta = this.threadMeta.get(threadId) || { cwd: process.cwd(), allowedDirs: [] };
    const turn = threadId && turnId ? this._getOrCreateTurn(threadId, turnId) : null;

    // File change approval: strictly enforce allowedDirs!
    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      const changedPaths = this._extractApprovalPaths(params);
      const outOfScope =
        meta.allowedDirs?.length > 0
          ? changedPaths.filter((p) => !matchesAllowedPath(p, meta.allowedDirs, [meta.cwd]))
          : [];

      if (outOfScope.length > 0) {
        if (turn) {
          turn.declinedApprovals.push({ method, outOfScope, ts: Date.now() });
        }
        this.replyToServerRequest(id, { decision: "decline" });
        return;
      }
      this.replyToServerRequest(id, { decision: "accept" });
      return;
    }

    // Command execution approval: accept inside sandbox (workspace-write already sandboxes writes)
    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      this.replyToServerRequest(id, { decision: "accept" });
      return;
    }

    // Permissions / user input fallback
    if (method === "item/tool/requestUserInput") {
      this.replyToServerRequest(id, { answers: {} });
      return;
    }

    this.replyToServerRequest(id, { decision: "decline" });
  }

  _extractApprovalPaths(params) {
    const paths = [];
    if (Array.isArray(params.changes)) {
      for (const c of params.changes) {
        if (c?.path) paths.push(c.path);
      }
    }
    if (params.fileChanges && typeof params.fileChanges === "object") {
      paths.push(...Object.keys(params.fileChanges));
    }
    if (typeof params.path === "string") paths.push(params.path);
    return paths;
  }

  _handleNotification(method, params) {
    const threadId = params.threadId || params.turn?.threadId || "";
    const turnId = params.turnId || params.turn?.id || this.activeTurnByThread.get(threadId) || "";

    if (method === "turn/started" && threadId && params.turn?.id) {
      this.activeTurnByThread.set(threadId, params.turn.id);
      this._getOrCreateTurn(threadId, params.turn.id);
      return;
    }

    if (!threadId || !turnId) return;
    const turn = this._getOrCreateTurn(threadId, turnId);

    if (method === "item/agentMessage/delta") {
      if (typeof params.delta === "string") {
        turn.agentChunks.push(params.delta);
      }
      return;
    }

    if (method === "item/completed" && params.item) {
      const item = params.item;
      if (item.type === "agentMessage" && typeof item.text === "string") {
        turn.finalMessage = item.text;
      } else if (item.type === "commandExecution") {
        turn.commands.push({
          command: String(item.command || "").slice(0, 200),
          exitCode: item.exitCode ?? null,
          status: item.status || null,
        });
      } else if (item.type === "fileChange") {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        for (const ch of changes) {
          if (ch?.path) {
            turn.fileChanges.push({ path: ch.path, kind: ch.kind?.type || ch.kind || "edit" });
          }
        }
      } else if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
        turn.toolCalls.push({
          name: item.tool || item.name || item.type,
          status: item.status || null,
        });
      }
      return;
    }

    if (method === "turn/completed") {
      turn.status = params.turn?.status || "completed";
      turn.completedAt = Date.now();
      if (!turn.finalMessage && turn.agentChunks.length > 0) {
        turn.finalMessage = turn.agentChunks.join("");
      }
      if (params.turn?.error) {
        turn.error = params.turn.error.message || JSON.stringify(params.turn.error);
      }
      this._wakeWaiters(threadId, turn);
      return;
    }

    if (method === "error") {
      turn.error = params.error?.message || params.message || "Codex server error";
    }
  }

  _wakeWaiters(threadId, turn) {
    const set = this.waiters.get(threadId);
    if (!set) return;
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve(turn);
    }
    this.waiters.delete(threadId);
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

  async startThread({ cwd, model, sandbox = "workspace-write", allowedDirs = [], developerInstructions = null }) {
    await this.ensureConnected();
    const params = {
      cwd: path.resolve(cwd),
      sandbox,
      approvalPolicy: "never",
    };
    if (model) params.model = model;
    if (developerInstructions) params.developerInstructions = developerInstructions;

    const res = await this.request("thread/start", params);
    const threadId = res?.thread?.id || res?.threadId;
    if (!threadId) throw new Error(`thread/start did not return thread id: ${JSON.stringify(res)}`);
    this.threadMeta.set(threadId, { cwd: path.resolve(cwd), allowedDirs });
    return { threadId, raw: res };
  }

  async resumeThread({ threadId, cwd, allowedDirs = [] }) {
    await this.ensureConnected();
    const res = await this.request("thread/resume", {
      threadId,
      cwd: cwd ? path.resolve(cwd) : undefined,
      approvalPolicy: "never",
    });
    this.threadMeta.set(threadId, { cwd: path.resolve(cwd || process.cwd()), allowedDirs });
    return { threadId, raw: res };
  }

  async startTurn({ threadId, text, cwd, model, effort }) {
    await this.ensureConnected();
    const params = {
      threadId,
      input: [{ type: "text", text }],
    };
    if (cwd) params.cwd = path.resolve(cwd);
    if (model) params.model = model;
    if (effort) params.effort = effort;

    const res = await this.request("turn/start", params);
    const turnId = res?.turn?.id || res?.turnId;
    if (turnId) {
      this.activeTurnByThread.set(threadId, turnId);
      this._getOrCreateTurn(threadId, turnId);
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
    const existing = this.turns.get(`${threadId}:${targetTurnId}`);
    if (existing && existing.status !== "running") {
      return existing;
    }

    return new Promise((resolve) => {
      const startMs = Date.now();
      const maxMs = Math.max(5, timeoutSec) * 1000;
      const stallMs = Math.max(5, stallTimeoutSec) * 1000;

      const checkInterval = setInterval(() => {
        const current = this.turns.get(`${threadId}:${targetTurnId}`);
        if (current && current.status !== "running") {
          cleanup();
          resolve(current);
          return;
        }
        const now = Date.now();
        const idleMs = now - (current?.lastActivityAt || startMs);
        if (idleMs >= stallMs) {
          cleanup();
          if (current) current.status = "stalled";
          resolve(
            current || {
              threadId,
              turnId: targetTurnId,
              status: "stalled",
              finalMessage: "",
              commands: [],
              fileChanges: [],
              toolCalls: [],
              declinedApprovals: [],
            }
          );
          return;
        }
        if (now - startMs >= maxMs) {
          cleanup();
          resolve({
            ...(current || { threadId, turnId: targetTurnId, commands: [], fileChanges: [], toolCalls: [] }),
            status: "wait_timeout",
          });
        }
      }, 250);

      const waiter = {
        timer: checkInterval,
        resolve: (turn) => {
          cleanup();
          resolve(turn);
        },
      };

      const cleanup = () => {
        clearInterval(checkInterval);
        const set = this.waiters.get(threadId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(threadId);
        }
      };

      if (!this.waiters.has(threadId)) this.waiters.set(threadId, new Set());
      this.waiters.get(threadId).add(waiter);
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
    this.initialized = false;
  }
}

export class CodexConnectionPool {
  constructor() {
    this.connections = new Map();
  }

  get(profileName = "default") {
    const key = profileName || "default";
    let conn = this.connections.get(key);
    if (!conn) {
      conn = new CodexProfileConnection(key);
      this.connections.set(key, conn);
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
