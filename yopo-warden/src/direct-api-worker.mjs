/**
 * Mode 1: Direct API Coding Worker (`direct_api`)
 *
 * Allows utilizing an OpenAI / Codex-compatible API directly inside Antigravity
 * without requiring the local `codex` CLI binary or local OAuth login.
 *
 * Security Hardening (`SEC-9` & `V1-2`):
 * - File tools (`list_dir`, `read_file`, `write_file`) strictly enforce `cwd` + `allowedDirs`
 *   with symlink-resolving `resolveSafePath` + `matchesAllowedPath`.
 * - Shell tool (`run_command`) runs under macOS Seatbelt (`/usr/bin/sandbox-exec`) denying all
 *   network/loopback access (`(deny network*)`), denying reads/writes to YOPO control-plane dirs,
 *   and restricting writes strictly to `allowedDirs` (or `cwd` if unset) + `/tmp`.
 * - Sensitive environment variables are stripped before spawning commands, and secrets are redacted
 *   from command output before returning or logging.
 * - Supports both `/chat/completions` (`wireApi: "chat"`) and `/responses` (`wireApi: "responses"`),
 *   per-request 90s HTTP timeouts, `AbortSignal` child process termination, and stable `resumeThread`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import {
  PLUGIN_ROOT,
  assertSafeTaskCwd,
  getStateDir,
  matchesAllowedPath,
  resolveSafePath,
  sanitizeGitRevertPrefixes,
} from "./paths.mjs";
import { getProfile, resolveProfileApiKey } from "./profile-store.mjs";
import { cleanSessionUserOrAgentText, normalizeSessionUpdatedAt } from "./codex-sessions.mjs";

const CHAT_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and directories at a relative or absolute path inside the workspace.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read UTF-8 text from a file inside the workspace.",
      parameters: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file strictly within the allowed directories.",
      parameters: {
        type: "object",
        required: ["path", "content"],
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a sandboxed verification/build/test shell command inside the workspace directory.",
      parameters: {
        type: "object",
        required: ["command"],
        properties: { command: { type: "string" } },
      },
    },
  },
];

const RESPONSES_TOOLS = CHAT_TOOLS.map((t) => ({
  type: "function",
  name: t.function.name,
  description: t.function.description,
  parameters: t.function.parameters,
}));

const SENSITIVE_ENV_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|COOKIE|CREDENTIAL)/i;

function buildSanitizedChildEnv() {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function redactOutputSecrets(text) {
  return String(text || "")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, "Bearer [REDACTED_TOKEN]");
}

function sbQuote(p) {
  return JSON.stringify(String(p));
}

function buildSeatbeltProfile(ws, allowedDirs = []) {
  const home = resolveSafePath(os.homedir());
  const protectedDirs = [
    resolveSafePath(getStateDir()),
    resolveSafePath(path.join(home, ".gemini", "config")),
    resolveSafePath(path.join(home, ".codex")),
    resolveSafePath(path.join(home, ".codex-profiles")),
    resolveSafePath(path.join(home, ".yopo-warden")),
    resolveSafePath(PLUGIN_ROOT),
  ].filter(Boolean);

  const safePrefixes = sanitizeGitRevertPrefixes(allowedDirs, ws);
  const writableRoots =
    allowedDirs.length > 0
      ? safePrefixes.map((rel) => path.join(ws, rel))
      : [ws];

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    '(allow file-write* (subpath "/tmp") (subpath "/private/tmp") (subpath "/var/folders") (subpath "/private/var/folders") (subpath "/dev"))',
  ];

  for (const wRoot of writableRoots) {
    lines.push(`(allow file-write* (subpath ${sbQuote(wRoot)}))`);
  }
  for (const prot of protectedDirs) {
    lines.push(`(deny file-read* file-write* (subpath ${sbQuote(prot)}))`);
  }

  return lines.join("\n");
}

function execSandboxedCmdAsync(cmd, ws, allowedDirs, signal, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    const isDarwin = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
    if (!isDarwin && process.env.YOPO_ALLOW_UNSANDBOXED_DIRECT_CMD !== "1") {
      resolve({
        exitCode: 126,
        stdout: "",
        stderr:
          "SECURITY_POLICY: Direct API run_command requires macOS Seatbelt (/usr/bin/sandbox-exec) or explicit YOPO_ALLOW_UNSANDBOXED_DIRECT_CMD=1.",
      });
      return;
    }

    const childEnv = buildSanitizedChildEnv();
    let child;
    if (isDarwin) {
      const profileStr = buildSeatbeltProfile(ws, allowedDirs);
      child = spawn("/usr/bin/sandbox-exec", ["-p", profileStr, "/bin/zsh", "-lc", cmd], {
        cwd: ws,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      child = spawn(cmd, {
        cwd: ws,
        env: childEnv,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    const out = [];
    const err = [];
    let outLen = 0;
    let errLen = 0;
    const CAP = 64 * 1024;
    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };
    const timer = setTimeout(killChild, timeoutMs);
    if (signal) {
      if (signal.aborted) killChild();
      else signal.addEventListener("abort", killChild, { once: true });
    }

    child.stdout.on("data", (d) => {
      if (outLen < CAP) {
        out.push(d);
        outLen += d.length;
      }
    });
    child.stderr.on("data", (d) => {
      if (errLen < CAP) {
        err.push(d);
        errLen += d.length;
      }
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout: "", stderr: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

async function callModelStep({ baseUrl, wireApi, apiKey, model, effort, messages, signal }) {
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(90_000)])
    : AbortSignal.timeout(90_000);

  if (wireApi === "responses") {
    const url = `${baseUrl.replace(/\/+$/, "")}/responses`;
    const input = messages.map((m) => {
      if (m.role === "tool") {
        return {
          type: "function_call_output",
          call_id: m.tool_call_id,
          output: String(m.content || ""),
        };
      }
      if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        return m.tool_calls.map((tc) => ({
          type: "function_call",
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        }));
      }
      return { role: m.role, content: String(m.content || "") };
    }).flat();

    const body = {
      model,
      input,
      tools: RESPONSES_TOOLS,
    };
    if (effort) body.reasoning = { effort };

    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: reqSignal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Direct Responses API HTTP ${res.status}: ${text.slice(0, 400)}`);
    const json = JSON.parse(text);
    const outItems = Array.isArray(json.output) ? json.output : [];
    const toolCalls = outItems
      .filter((it) => it.type === "function_call")
      .map((it) => ({
        id: it.call_id || it.id || `call_${crypto.randomBytes(4).toString("hex")}`,
        type: "function",
        function: { name: it.name, arguments: String(it.arguments || "{}") },
      }));
    const textOut =
      json.output_text ||
      outItems
        .filter((it) => it.type === "message")
        .flatMap((it) => it.content || [])
        .map((c) => c.text || "")
        .join("\n");
    const reasoning = outItems
      .filter((it) => it.type === "reasoning")
      .flatMap((it) => it.summary || [])
      .map((s) => (typeof s === "string" ? s : s?.text || ""))
      .join(" ");
    return {
      role: "assistant",
      content: textOut || "",
      reasoning_content: reasoning || "",
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    };
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = {
    model,
    messages,
    tools: CHAT_TOOLS,
    tool_choice: "auto",
  };
  if (effort) body.reasoning_effort = effort;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: reqSignal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Direct API HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  const json = JSON.parse(text);
  const choice = json.choices?.[0]?.message;
  if (!choice) throw new Error(`Direct API empty response: ${text.slice(0, 300)}`);
  return choice;
}

export class DirectApiProfileConnection {
  constructor(profileName) {
    this.profile = getProfile(profileName);
    this.profileName = this.profile.name;
    this.threads = new Map();
    this.turns = new Map();
    this.activeTurnByThread = new Map();
    this.abortByTurn = new Map();
    this.steerQueueByTurn = new Map();
    this.waiters = new Map();
  }

  async ensureConnected() {
    resolveProfileApiKey(this.profile);
    this.serverInfo = {
      userAgent: `direct-api/${this.profile.model}`,
      codexHome: `direct_api:${this.profile.baseUrl}`,
    };
  }

  async listModels() {
    return [
      {
        id: this.profile.model,
        displayName: `${this.profile.model} (Direct API)`,
        defaultEffort: this.profile.effort || "medium",
        efforts: ["low", "medium", "high"],
      },
    ];
  }

  _initThreadRecord(threadId, { cwd, model, sandbox = "workspace-write", allowedDirs = [], developerInstructions = null }) {
    const resolvedCwd = assertSafeTaskCwd(cwd);
    const sysPrompt = developerInstructions || "You are a concise, accurate software engineering assistant.";
    const now = new Date().toISOString();
    this.threads.set(threadId, {
      cwd: resolvedCwd,
      model: model || this.profile.model,
      effort: this.profile.effort || null,
      sandbox,
      allowedDirs,
      createdAt: now,
      updatedAt: now,
      title: null,
      archived: false,
      forkedFromId: null,
      messages: [{ role: "system", content: sysPrompt }],
    });
    return { threadId };
  }

  async startThread(opts) {
    const threadId = `dapi_thr_${crypto.randomBytes(6).toString("hex")}`;
    return this._initThreadRecord(threadId, opts);
  }

  async resumeThread({ threadId, cwd, sandbox = "workspace-write", allowedDirs = [], developerInstructions = null }) {
    if (!this.threads.has(threadId)) {
      return this._initThreadRecord(threadId, { cwd, sandbox, allowedDirs, developerInstructions });
    }
    const existing = this.threads.get(threadId);
    if (cwd) existing.cwd = assertSafeTaskCwd(cwd);
    if (allowedDirs) existing.allowedDirs = allowedDirs;
    existing.updatedAt = new Date().toISOString();
    return { threadId };
  }

  get threadMeta() {
    return this.threads;
  }

  async listThreads({ limit = 25, includeArchived = false, cwd = null, query = null } = {}) {
    await this.ensureConnected();
    const cwdKey = cwd ? resolveSafePath(cwd) : null;
    const needle = query === null || query === undefined ? null : String(query).toLowerCase();
    return [...this.threads.entries()]
      .map(([id, thread]) => {
        const userMessages = thread.messages.filter((message) => message.role === "user");
        const assistantMessages = thread.messages.filter((message) => message.role === "assistant");
        const title = thread.title || cleanSessionUserOrAgentText(userMessages[0]?.content || "", { maxChars: 120 });
        const preview = cleanSessionUserOrAgentText(
          assistantMessages.at(-1)?.content || userMessages.at(-1)?.content || "",
          { maxChars: 300 }
        );
        return {
          id,
          title,
          cwd: thread.cwd,
          source: this.profileName,
          updatedAt: normalizeSessionUpdatedAt(thread.updatedAt),
          archived: Boolean(thread.archived),
          forkedFromId: thread.forkedFromId || null,
          writerLocked: false,
          recommendedTakeoverMode: "resume",
          preview,
        };
      })
      .filter((thread) => includeArchived || !thread.archived)
      .filter((thread) => !cwdKey || resolveSafePath(thread.cwd) === cwdKey)
      .filter((thread) => !needle || [thread.id, thread.title, thread.cwd, thread.preview].some((value) => String(value || "").toLowerCase().includes(needle)))
      .sort((a, b) => (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0))
      .slice(0, Math.max(0, Number(limit) || 0));
  }

  async readThreadContext({ threadId, maxTurns = 8, maxChars = 12000 } = {}) {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error(`Direct API thread not found: ${threadId}`);
    const turns = [...this.turns.values()]
      .filter((turn) => turn.threadId === threadId)
      .sort((a, b) => a.startedAt - b.startedAt);
    const turnLimit = Math.max(0, Number(maxTurns) || 0);
    const selected = turnLimit === 0 ? [] : turns.slice(-turnLimit);
    let remaining = Number.isFinite(Number(maxChars)) ? Math.max(0, Number(maxChars)) : 0;
    let truncated = selected.length < turns.length;
    const consumeBudget = (rawText) => {
      const cleaned = cleanSessionUserOrAgentText(rawText, { maxChars: Number.MAX_SAFE_INTEGER });
      if (cleaned.length <= remaining) {
        remaining -= cleaned.length;
        return cleaned;
      }
      let end = remaining;
      if (end > 0 && /[\uD800-\uDBFF]/.test(cleaned[end - 1])) end -= 1;
      const text = cleaned.slice(0, end).trimEnd();
      remaining -= text.length;
      truncated = true;
      return text;
    };
    const messages = [];
    for (const turn of selected) {
      for (const item of [
        { role: "user", text: turn.userText || "" },
        { role: "assistant", text: turn.finalMessage || "" },
      ]) {
        if (!item.text) continue;
        const clean = consumeBudget(item.text);
        if (clean) messages.push({ role: item.role, text: clean });
      }
    }
    const recentCommands = [];
    for (const command of selected.flatMap((turn) => turn.commands || [])) {
      const text = consumeBudget(command.command || "");
      if (text) recentCommands.push({ command: text, exitCode: command.exitCode });
    }
    const recentTouchedFiles = [];
    const touchedFiles = [...new Set(selected.flatMap((turn) => (turn.fileChanges || []).map((change) => change.path).filter(Boolean)))];
    for (const file of touchedFiles) {
      const text = consumeBudget(file);
      if (text) recentTouchedFiles.push(text);
    }
    const userMessages = thread.messages.filter((message) => message.role === "user");
    return {
      threadId,
      title: thread.title || cleanSessionUserOrAgentText(userMessages[0]?.content || "", { maxChars: 120 }) || null,
      cwd: thread.cwd,
      updatedAt: normalizeSessionUpdatedAt(thread.updatedAt),
      forkedFromId: thread.forkedFromId || null,
      truncated,
      messages,
      recentCommands,
      recentTouchedFiles,
    };
  }

  async forkThread() {
    throw new Error("Direct API profile connections do not support forkThread because their history is local to the in-memory worker.");
  }

  async archiveThread({ threadId } = {}) {
    await this.unsubscribeThread({ threadId });
    return { threadId, archived: true };
  }

  async unsubscribeThread({ threadId }) {
    this.threads.delete(threadId);
    this.activeTurnByThread.delete(threadId);
    for (const [key, controller] of this.abortByTurn) {
      if (!key.startsWith(`${threadId}:`)) continue;
      try {
        controller.abort();
      } catch {
        // ignore
      }
      this.abortByTurn.delete(key);
      this.steerQueueByTurn.delete(key);
      this.turns.delete(key);
      this.waiters.delete(key);
    }
    for (const key of [...this.turns.keys()]) {
      if (key.startsWith(`${threadId}:`)) this.turns.delete(key);
    }
    return { threadId, released: true };
  }

  async startTurn({ threadId, text, cwd, model, effort }) {
    const thr = this.threads.get(threadId);
    if (!thr) throw new Error(`Direct API thread not found: ${threadId}`);
    if (cwd) thr.cwd = assertSafeTaskCwd(cwd);
    if (model) thr.model = model;
    if (effort) thr.effort = effort;

    const turnId = `dapi_turn_${crypto.randomBytes(6).toString("hex")}`;
    const key = `${threadId}:${turnId}`;
    const turn = {
      threadId,
      turnId,
      status: "running",
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      completedAt: null,
      finalMessage: "",
      reasoningLog: [],
      commands: [],
      fileChanges: [],
      toolCalls: [],
      declinedApprovals: [],
      sessionEvents: [],
      error: null,
      userText: String(text || ""),
    };
    this.turns.set(key, turn);
    if (this.turns.size > 100) {
      const oldestKey = this.turns.keys().next().value;
      if (oldestKey && oldestKey !== key) this.turns.delete(oldestKey);
    }
    this.activeTurnByThread.set(threadId, turnId);
    thr.updatedAt = new Date().toISOString();
    const ac = new AbortController();
    this.abortByTurn.set(key, ac);
    this.steerQueueByTurn.set(key, []);

    this._runAgentLoop(thr, turn, text, ac.signal).catch((err) => {
      turn.status = ac.signal.aborted ? "interrupted" : "failed";
      turn.error = err.message;
      turn.completedAt = Date.now();
      this._wake(key, turn);
    });

    return { threadId, turnId };
  }

  async _runAgentLoop(thr, turn, userText, signal) {
    const key = `${turn.threadId}:${turn.turnId}`;
    const { key: apiKey } = resolveProfileApiKey(this.profile);
    thr.messages.push({ role: "user", content: userText });
    turn.sessionEvents.push({ ts: new Date().toISOString(), type: "user_prompt", summary: userText.slice(0, 600) });

    for (let step = 0; step < 16; step++) {
      if (signal.aborted) {
        turn.status = "interrupted";
        turn.completedAt = Date.now();
        this._wake(key, turn);
        return;
      }

      const steers = this.steerQueueByTurn.get(key) || [];
      while (steers.length > 0) {
        const s = steers.shift();
        thr.messages.push({ role: "user", content: `[MID-TURN SUPERVISOR STEER]: ${s}` });
        turn.sessionEvents.push({ ts: new Date().toISOString(), type: "steer", summary: s });
      }

      turn.lastActivityAt = Date.now();
      const msg = await callModelStep({
        baseUrl: this.profile.baseUrl,
        wireApi: this.profile.wireApi || "chat",
        apiKey,
        model: thr.model || this.profile.model,
        effort: thr.effort || this.profile.effort || null,
        messages: thr.messages,
        signal,
      });
      turn.lastActivityAt = Date.now();
      thr.messages.push(msg);

      if (msg.reasoning_content) {
        const r = String(msg.reasoning_content).slice(0, 1200);
        turn.reasoningLog.push(r);
        turn.sessionEvents.push({ ts: new Date().toISOString(), type: "reasoning", summary: r });
      }

      const toolCalls = msg.tool_calls || [];
      if (toolCalls.length === 0) {
        turn.finalMessage = String(msg.content || "");
        turn.status = "completed";
        turn.completedAt = Date.now();
        turn.sessionEvents.push({
          ts: new Date().toISOString(),
          type: "final_message",
          summary: turn.finalMessage.slice(0, 1500),
        });
        this._wake(key, turn);
        return;
      }

      for (const tc of toolCalls) {
        const fn = tc.function?.name;
        let fnArgs = {};
        try {
          fnArgs = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          fnArgs = {};
        }
        const toolResult = await this._executeWorkerTool(thr, turn, fn, fnArgs, signal);
        thr.messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: toolResult,
        });
      }
    }

    turn.status = "completed";
    turn.finalMessage = turn.finalMessage || "Reached max step budget (16 steps).";
    turn.completedAt = Date.now();
    this._wake(key, turn);
  }

  async _executeWorkerTool(thr, turn, fn, args, signal) {
    turn.lastActivityAt = Date.now();
    const ws = thr.cwd;

    if (fn === "list_dir") {
      const target = resolveSafePath(args.path || ".", ws);
      if (!target || !matchesAllowedPath(target, ["**"], [ws], ws)) {
        return "Error: path outside workspace";
      }
      try {
        const entries = fs.readdirSync(target, { withFileTypes: true }).map((d) =>
          d.isDirectory() ? `${d.name}/` : d.name
        );
        turn.sessionEvents.push({ ts: new Date().toISOString(), type: "tool", tool: "list_dir", target });
        return entries.join("\n") || "(empty)";
      } catch (e) {
        return `Error: ${e.message}`;
      }
    }

    if (fn === "read_file") {
      const target = resolveSafePath(args.path || "", ws);
      if (!target || !matchesAllowedPath(target, ["**"], [ws], ws)) {
        return "Error: path outside workspace";
      }
      try {
        const content = fs.readFileSync(target, "utf8").slice(0, 32_000);
        turn.sessionEvents.push({ ts: new Date().toISOString(), type: "tool", tool: "read_file", target });
        return content;
      } catch (e) {
        return `Error: ${e.message}`;
      }
    }

    if (fn === "write_file") {
      if (thr.sandbox === "read-only") return "Error: sandbox is read-only";
      const target = resolveSafePath(args.path || "", ws);
      if (!target || !matchesAllowedPath(target, ["**"], [ws], ws)) {
        turn.declinedApprovals.push({ method: "write_file", outOfScope: [args.path || ""], ts: Date.now() });
        return "Error: write outside workspace denied";
      }
      if (thr.allowedDirs?.length > 0 && !matchesAllowedPath(target, thr.allowedDirs, [ws], ws)) {
        turn.declinedApprovals.push({ method: "write_file", outOfScope: [target], ts: Date.now() });
        turn.sessionEvents.push({
          ts: new Date().toISOString(),
          type: "blocked_edit",
          target,
          detail: "Blocked out-of-scope write",
        });
        return `Error: path '${args.path}' is outside allowedDirs (${thr.allowedDirs.join(", ")})`;
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(args.content ?? ""), "utf8");
        turn.fileChanges.push({ path: target, kind: "edit" });
        turn.sessionEvents.push({
          ts: new Date().toISOString(),
          type: "file_change",
          target,
          lines: String(args.content ?? "").split("\n").length,
        });
        return `Wrote ${target}`;
      } catch (e) {
        return `Error writing file: ${e.message}`;
      }
    }

    if (fn === "run_command") {
      if (thr.sandbox === "read-only") return "Error: sandbox is read-only";
      const cmd = String(args.command || "");
      const res = await execSandboxedCmdAsync(cmd, ws, thr.allowedDirs || [], signal, 60_000);
      const outSnippet = redactOutputSecrets(`${res.stdout}\n${res.stderr}`.trim().slice(-2000));
      turn.commands.push({
        command: cmd.slice(0, 200),
        exitCode: res.exitCode,
        outputSnippet: outSnippet.slice(-600),
      });
      turn.sessionEvents.push({
        ts: new Date().toISOString(),
        type: "command",
        command: cmd.slice(0, 200),
        exitCode: res.exitCode,
        outputSnippet: outSnippet.slice(-600),
      });
      return `exit=${res.exitCode}\n${outSnippet}`;
    }

    return `Error: unknown tool '${fn}'`;
  }

  async steerTurn({ threadId, turnId, text }) {
    const expectedTurnId = turnId || this.activeTurnByThread.get(threadId);
    const key = `${threadId}:${expectedTurnId}`;
    const q = this.steerQueueByTurn.get(key);
    if (!q) throw new Error(`No active Direct API turn to steer.`);
    q.push(text);
    const t = this.turns.get(key);
    if (t) t.lastActivityAt = Date.now();
    return { threadId, turnId: expectedTurnId, steered: true };
  }

  async interruptTurn({ threadId, turnId }) {
    const targetTurnId = turnId || this.activeTurnByThread.get(threadId);
    const key = `${threadId}:${targetTurnId}`;
    const ac = this.abortByTurn.get(key);
    if (ac) ac.abort();
    return { threadId, turnId: targetTurnId, interrupted: true };
  }

  async waitForTurn({ threadId, turnId, timeoutSec = 300, stallTimeoutSec = 180 }) {
    const targetTurnId = turnId || this.activeTurnByThread.get(threadId);
    const key = `${threadId}:${targetTurnId}`;
    const existing = this.turns.get(key);
    if (!existing) throw new Error(`Turn '${targetTurnId}' not found.`);
    if (existing.status !== "running") return existing;

    return new Promise((resolve) => {
      const startMs = Date.now();
      const maxMs = Math.max(2, timeoutSec) * 1000;
      const stallMs = Math.max(2, stallTimeoutSec) * 1000;
      const timer = setInterval(() => {
        const cur = this.turns.get(key);
        if (!cur || cur.status !== "running") {
          cleanup();
          resolve(cur || { threadId, turnId: targetTurnId, status: "disconnected" });
          return;
        }
        const now = Date.now();
        if (now - (cur.lastActivityAt || startMs) >= stallMs) {
          cleanup();
          resolve({ ...cur, status: "stalled" });
          return;
        }
        if (now - startMs >= maxMs) {
          cleanup();
          resolve({ ...cur, status: "wait_timeout" });
        }
      }, 200);
      const waiter = {
        timer,
        resolve: (t) => {
          cleanup();
          resolve(t);
        },
      };
      const cleanup = () => {
        clearInterval(timer);
        this.waiters.get(key)?.delete(waiter);
      };
      if (!this.waiters.has(key)) this.waiters.set(key, new Set());
      this.waiters.get(key).add(waiter);
    });
  }

  _wake(key, turn) {
    const set = this.waiters.get(key);
    if (!set) return;
    for (const w of set) {
      clearInterval(w.timer);
      w.resolve(turn);
    }
    this.waiters.delete(key);
  }

  close() {
    for (const ac of this.abortByTurn.values()) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
  }
}
