import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const mcpServerPath = path.join(rootDir, "src/mcp-server.mjs");
const taskCliPath = path.join(rootDir, "bin/yopo-task.mjs");
const codexCliPath = path.join(rootDir, "bin/yopo-codex.mjs");
const profilesCliPath = path.join(rootDir, "bin/yopo-profiles.mjs");
const mockCodexPath = path.join(rootDir, "tests/mock-codex-app-server.mjs");

class McpClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [mcpServerPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.nextId = 1;
    this.pending = new Map();
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 15_000);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    const text = res.result?.content?.[0]?.text || "";
    return {
      isError: Boolean(res.result?.isError),
      text,
      data: res.result?.isError ? null : JSON.parse(text),
    };
  }

  async requireTool(name, args) {
    const result = await this.callTool(name, args);
    assert.equal(result.isError, false, result.text);
    return result.data;
  }

  close() {
    this.rl.close();
    this.proc.kill();
  }
}

function takeoverFixture(t, { failUnsubscribe = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-takeover-"));
  const primary = path.join(fs.realpathSync(tmp), "primary");
  const secondary = path.join(fs.realpathSync(tmp), "secondary");
  fs.mkdirSync(primary);
  fs.mkdirSync(secondary);
  const sessions = {
    unlocked: { id: "11111111-2222-7000-8000-000000000001", cwd: primary, name: "Checksum investigation", updatedAt: 10 },
    locked: { id: "22222222-2222-7000-8000-000000000002", cwd: secondary, name: "Open refactor", updatedAt: 20, locked: true },
    archived: { id: "33333333-2222-7000-8000-000000000003", cwd: primary, name: "Archived checklist", updatedAt: 30, archived: true },
    corrupt: { id: "44444444-2222-7000-8000-000000000004", cwd: primary, name: "Broken session", updatedAt: 5, resumeError: "Session storage unavailable" },
    protected: { id: "55555555-2222-7000-8000-000000000005", cwd: path.join(tmp, "state"), name: "Protected session", updatedAt: 1 },
  };
  const log = path.join(tmp, "requests.jsonl");
  const env = {
    ...process.env,
    YOPO_WARDEN_STATE_DIR: path.join(tmp, "state"),
    YOPO_CODEX_BIN: process.execPath,
    YOPO_CODEX_APP_SERVER_ARGS: JSON.stringify([mockCodexPath]),
    YOPO_MOCK_SESSIONS: JSON.stringify(Object.values(sessions)),
    YOPO_MOCK_REQUEST_LOG: log,
    YOPO_MOCK_UNSUBSCRIBE_ERROR: failUnsubscribe ? sessions.unlocked.id : "",
  };
  const client = new McpClient(env);
  t.after(() => {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return {
    client, env, sessions, primary, secondary,
    requests: () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  };
}

test("MCP discovers sessions, resolves takeover selectors, and redacts session context", async (t) => {
  const { client, sessions, primary, secondary } = takeoverFixture(t);
  const listedTools = await client.request("tools/list");
  for (const name of ["warden_list_sessions", "warden_read_session_context", "warden_release_session"]) {
    assert.ok(listedTools.result.tools.some((tool) => tool.name === name));
  }
  const list = await client.requireTool("warden_list_sessions", { profile: "default", limit: 2 });
  assert.equal(list.profile, "default");
  assert.deepEqual(list.sessions.map((session) => session.threadId), [sessions.locked.id, sessions.unlocked.id]);
  const filtered = await client.requireTool("warden_list_sessions", { cwd: primary, query: "check", includeArchived: true, limit: 2 });
  assert.deepEqual(filtered.sessions.map((session) => session.threadId), [sessions.archived.id, sessions.unlocked.id]);

  for (const [taskId, adoptThreadId, cwd, source] of [
    ["from-latest", "latest", undefined, sessions.locked],
    ["from-keyword", "CHECKSUM", undefined, sessions.unlocked],
    ["from-uuid", sessions.unlocked.id, undefined, sessions.unlocked],
    ["from-prefix", "11111111", undefined, sessions.unlocked],
    ["from-local-latest", "latest", primary, sessions.unlocked],
    ["from-archived", sessions.archived.id, undefined, sessions.archived],
  ]) {
    const task = await client.requireTool("warden_task_create", { taskId, goal: "Continue the original task", adoptThreadId, cwd });
    assert.equal(task.adoptedFromThreadId, source.id);
    assert.equal(task.adoptedFromTitle, source.name);
    assert.equal(task.cwd, source.cwd);
    assert.equal(task.takeoverMode, "auto");
  }
  const override = await client.requireTool("warden_task_create", {
    taskId: "cwd-override", goal: "Use the supplied directory", adoptThreadId: sessions.unlocked.id, cwd: secondary,
  });
  assert.equal(override.cwd, secondary);
  const protectedCwd = await client.callTool("warden_task_create", { goal: "Reject protected path", adoptThreadId: sessions.protected.id });
  assert.equal(protectedCwd.isError, true);
  assert.match(protectedCwd.text, /SECURITY_POLICY/);
  const unmatched = await client.callTool("warden_task_create", { goal: "Missing session", adoptThreadId: "unknown session" });
  assert.equal(unmatched.isError, true);
  assert.match(unmatched.text, /No Codex session matches/);

  const byThread = await client.requireTool("warden_read_session_context", {
    threadId: sessions.unlocked.id, profile: "default", maxTurns: 1, maxChars: 200,
  });
  const byTask = await client.requireTool("warden_read_session_context", { taskId: "from-keyword", maxTurns: 1, maxChars: 200 });
  assert.deepEqual(byTask, byThread);
  assert.equal(byThread.threadId, sessions.unlocked.id);
  assert.equal(byThread.title, sessions.unlocked.name);
  assert.deepEqual(byThread.turns.map((turn) => turn.id), ["newer-turn"]);
  assert.deepEqual(byThread.messages.map((message) => message.role), ["user", "assistant"]);
  const contextJson = JSON.stringify(byThread);
  assert.match(contextJson, /Checksum OK/);
  assert.match(contextJson, /\[REDACTED\]/);
  assert.doesNotMatch(contextJson, /HIDDEN_|fixture-secret|sk-redact-this-key|private-session|Older answer|\\u0007/);
  const bounded = await client.requireTool("warden_read_session_context", { threadId: sessions.unlocked.id, maxChars: 8 });
  assert.equal(bounded.messages.map((message) => message.text).join("").length, 8);
});

test("MCP takeover supports resume, auto-fork, explicit fork, fresh start, and handback", async (t) => {
  const { client, sessions, requests } = takeoverFixture(t);
  const call = (name, args) => client.requireTool(`warden_${name}`, args);
  const create = (taskId, session, takeoverMode) => call("task_create", {
    taskId, goal: "Continue existing work", adoptThreadId: session.id, takeoverMode, allowedDirs: ["src/**"],
  });
  const status = (taskId) => call("task_status", { taskId });
  const dispatch = (taskId, args = {}) => call("codex_dispatch", { taskId, instruction: "Continue the work", ...args });
  const followup = (taskId, args = {}) => call("codex_followup", { taskId, question: "What did you find?", ...args });

  await create("resume", sessions.unlocked, "resume");
  assert.equal((await dispatch("resume")).threadId, sessions.unlocked.id);
  assert.equal((await status("resume")).effectiveTakeoverMode, "resumed_in_place");
  const retained = await call("emit_report", { taskId: "resume", summary: "Ready", keepSessionLocked: true });
  assert.deepEqual(retained.handback, {
    threadId: sessions.unlocked.id, adoptedFromThreadId: sessions.unlocked.id,
    effectiveTakeoverMode: "resumed_in_place", sessionReleased: false,
  });
  assert.ok((await status("resume")).activeTurnId);
  assert.equal(requests().filter((req) => req.method === "thread/unsubscribe").length, 0);

  const released = await call("release_session", { taskId: "resume" });
  assert.equal(released.ok, true);
  assert.equal(released.releasedThreadId, sessions.unlocked.id);
  assert.equal((await status("resume")).sessionReleased, true);
  assert.equal((await status("resume")).activeTurnId, null);
  await followup("resume");
  assert.equal((await status("resume")).sessionReleased, false);
  await call("release_session", { taskId: "resume" });
  await dispatch("resume");
  assert.equal((await status("resume")).sessionReleased, false);
  assert.equal(requests().filter((req) => req.method === "thread/resume" && req.params.threadId === sessions.unlocked.id).length, 3);

  for (const [id, run] of [["auto-dispatch", dispatch], ["auto-followup", followup]]) {
    await create(id, sessions.locked, "auto");
    const result = await run(id);
    assert.ok(result.turnId);
    const adopted = await status(id);
    assert.equal(adopted.adoptedFromThreadId, sessions.locked.id);
    assert.equal(adopted.adoptedFromTitle, sessions.locked.name);
    assert.notEqual(adopted.codexThreadId, sessions.locked.id);
    assert.equal(adopted.effectiveTakeoverMode, "forked_from_open_session");
    const byTask = await call("read_session_context", { taskId: id });
    assert.equal(byTask.threadId, adopted.codexThreadId);
    assert.equal(byTask.title, "Open refactor（续）");
    const log = await call("read_session_log", { taskId: id, limit: 5 });
    const forkEvent = log.sessionLogs.find((entry) => entry.kind === "adopted_session_forked");
    assert.equal(forkEvent?.threadId, adopted.codexThreadId);
    const report = await call("emit_report", { taskId: id, summary: "Ready for handback" });
    assert.deepEqual(report.handback, {
      threadId: adopted.codexThreadId, adoptedFromThreadId: sessions.locked.id,
      effectiveTakeoverMode: "forked_from_open_session", sessionReleased: true,
    });
    assert.equal((await status(id)).activeTurnId, null);
    assert.equal((await status(id)).sessionReleased, true);
    assert.ok(requests().some((req) => req.method === "thread/unsubscribe" && req.params.threadId === adopted.codexThreadId));
  }

  const resumeCount = () => requests().filter((req) => req.method === "thread/resume" && req.params.threadId === sessions.locked.id).length;
  const previousResumes = resumeCount();
  await create("direct-fork", sessions.locked, "fork");
  await dispatch("direct-fork", { model: "mock-sol" });
  assert.equal(resumeCount(), previousResumes);
  const forks = requests().filter((req) => req.method === "thread/fork");
  assert.equal(forks.length, 3);
  for (const { params } of forks) {
    assert.equal(params.threadId, sessions.locked.id);
    assert.equal(params.cwd, sessions.locked.cwd);
    assert.equal(params.newTitle, "Open refactor（续）");
    assert.equal(params.approvalPolicy, "never");
    assert.match(params.developerInstructions, /src\/\*\*/);
  }
  assert.equal(forks.at(-1).params.model, "mock-sol");

  for (const [id, mode, session, tool, input, message] of [
    ["strict-dispatch", "resume", sessions.locked, "warden_codex_dispatch", { instruction: "Resume" }, /active writer/],
    ["strict-followup", "resume", sessions.locked, "warden_codex_followup", { question: "Resume?" }, /active writer/],
    ["non-lock-error", "auto", sessions.corrupt, "warden_codex_dispatch", { instruction: "Resume" }, /storage unavailable/],
  ]) {
    await create(id, session, mode);
    const rejected = await client.callTool(tool, { taskId: id, ...input });
    assert.equal(rejected.isError, true);
    assert.match(rejected.text, message);
    const task = await status(id);
    assert.equal(task.codexThreadId, null);
    assert.equal(task.effectiveTakeoverMode, null);
    assert.equal(task.todos[0].attempts, 0);
  }
  assert.equal(requests().filter((req) => req.method === "thread/fork").length, forks.length);

  for (const [id, run] of [["fresh-dispatch", dispatch], ["fresh-followup", followup]]) {
    await create(id, sessions.locked, "resume");
    await run(id, { freshThread: true });
    const fresh = await status(id);
    assert.match(fresh.codexThreadId, /^thr_/);
    assert.equal(fresh.effectiveTakeoverMode, null);
  }
  await create("reset-adoption", sessions.locked, "resume");
  await call("codex_fresh_reset", { taskId: "reset-adoption" });
  assert.match((await dispatch("reset-adoption")).threadId, /^thr_/);
  assert.equal((await status("reset-adoption")).adoptedFromThreadId, null);

  await create("release-before-start", sessions.unlocked, "auto");
  assert.equal((await call("release_session", { taskId: "release-before-start" })).releasedThreadId, null);
  assert.equal((await status("release-before-start")).sessionReleased, true);

  const [dispatched, handback] = await Promise.all([
    dispatch("release-before-start"),
    call("release_session", { taskId: "release-before-start" }),
  ]);
  assert.equal(handback.releasedThreadId, dispatched.threadId);
  assert.equal((await status("release-before-start")).sessionReleased, true);
  assert.equal((await status("release-before-start")).activeTurnId, null);
});

test("A delivery report records best-effort handback when unsubscribe fails", async (t) => {
  const { client, sessions } = takeoverFixture(t, { failUnsubscribe: true });
  const taskId = "failed-unsubscribe";
  await client.requireTool("warden_task_create", {
    taskId, goal: "Summarize takeover", adoptThreadId: sessions.unlocked.id,
  });
  await client.requireTool("warden_codex_dispatch", { taskId, instruction: "Summarize the session" });
  const release = await client.callTool("warden_release_session", { taskId });
  assert.equal(release.isError, true);
  assert.match(release.text, /Unsubscribe failed/);
  assert.equal((await client.requireTool("warden_task_status", { taskId })).sessionReleased, false);

  const report = await client.requireTool("warden_emit_report", { taskId, summary: "Completed the summary" });
  assert.equal(report.handback.sessionReleased, true);
  assert.match(report.sessionReleaseWarning, /did not confirm unsubscribe/);
  const status = await client.requireTool("warden_task_status", { taskId });
  assert.equal(status.sessionReleased, true);
  assert.equal(status.activeTurnId, null);
});

test("MCP auto-archives discarded temporary/forked threads on model/profile/fresh switches & fresh_reset while never archiving adoptedFromThreadId", async (t) => {
  const { client, env, sessions, primary, requests } = takeoverFixture(t);
  const altHome = path.join(os.tmpdir(), `yopo-alt-home-${Date.now()}`);
  fs.mkdirSync(altHome, { recursive: true });
  t.after(() => fs.rmSync(altHome, { recursive: true, force: true }));
  const addAlt = spawnSync(
    process.execPath,
    [profilesCliPath, "add-home", "alt-slot", "--home", altHome],
    { env, encoding: "utf8" }
  );
  assert.equal(addAlt.status, 0, addAlt.stderr);

  const call = (name, args) => client.requireTool(`warden_${name}`, args);
  const archivedIds = () =>
    requests()
      .filter((req) => req.method === "thread/archive")
      .map((req) => req.params?.threadId);
  const unsubscribedIds = () =>
    requests()
      .filter((req) => req.method === "thread/unsubscribe")
      .map((req) => req.params?.threadId);

  // 1. Brand-new task (adoptedFromThreadId === null): model switch, freshThread dispatch/followup, profile switch, and fresh_reset ALL archive discarded threads
  await call("task_create", {
    taskId: "temp-lifecycle",
    goal: "Exercise temporary thread retirement",
    cwd: primary,
    model: "mock-sol",
    todos: ["Todo 1"],
  });
  const d1 = await call("codex_dispatch", { taskId: "temp-lifecycle", instruction: "Initial turn" });
  const temp1 = d1.threadId;

  // Switch model -> temp1 must be archived
  const d2 = await call("codex_dispatch", {
    taskId: "temp-lifecycle",
    instruction: "Switch model",
    model: "mock-luna",
  });
  const temp2 = d2.threadId;
  assert.notEqual(temp2, temp1);
  assert.ok(archivedIds().includes(temp1), "discarded temporary thread on modelChanged must be archived");

  // freshThread on dispatch -> temp2 must be archived
  const d3 = await call("codex_dispatch", {
    taskId: "temp-lifecycle",
    instruction: "Fresh thread on dispatch",
    freshThread: true,
  });
  const temp3 = d3.threadId;
  assert.notEqual(temp3, temp2);
  assert.ok(archivedIds().includes(temp2), "discarded temporary thread on dispatch freshThread must be archived");

  // freshThread on followup -> temp3 must be archived
  await call("codex_followup", {
    taskId: "temp-lifecycle",
    question: "Fresh thread on followup?",
    freshThread: true,
  });
  const temp4 = (await call("task_status", { taskId: "temp-lifecycle" })).codexThreadId;
  assert.notEqual(temp4, temp3);
  assert.ok(archivedIds().includes(temp3), "discarded temporary thread on followup freshThread must be archived");

  // Switch profile via human note -> temp4 on default profile must be archived
  process.env.YOPO_WARDEN_STATE_DIR = env.YOPO_WARDEN_STATE_DIR;
  const { addHumanNoteToTask } = await import("../src/task-store.mjs");
  addHumanNoteToTask("temp-lifecycle", "Switch slot", { switchProfile: "alt-slot" });
  const d5 = await call("codex_dispatch", {
    taskId: "temp-lifecycle",
    instruction: "Run on alt-slot",
  });
  const temp5 = d5.threadId;
  assert.equal(d5.profile, "alt-slot");
  assert.ok(archivedIds().includes(temp4), "discarded temporary thread on profileChanged must be archived");

  // fresh_reset -> temp5 on alt-slot must be archived
  const resetTemp = await call("codex_fresh_reset", {
    taskId: "temp-lifecycle",
    reason: "Reset noisy temporary thread",
  });
  assert.equal(resetTemp.archivedThreadId, temp5);
  assert.ok(archivedIds().includes(temp5), "discarded temporary thread on warden_codex_fresh_reset must be archived");

  // 2. Forked takeover (`oldThreadId !== task.adoptedFromThreadId`): discarded fork IS archived, user's source session is NEVER archived
  await call("task_create", {
    taskId: "forked-reset",
    goal: "Take over locked session via fork then reset",
    adoptThreadId: sessions.locked.id,
    takeoverMode: "auto",
  });
  const forkedDispatch = await call("codex_dispatch", {
    taskId: "forked-reset",
    instruction: "Start in forked thread",
  });
  const forkedThreadId = forkedDispatch.threadId;
  assert.notEqual(forkedThreadId, sessions.locked.id);
  await call("codex_fresh_reset", { taskId: "forked-reset", reason: "Discard fork" });
  assert.ok(archivedIds().includes(forkedThreadId), "discarded YOPO fork must be archived");
  assert.equal(archivedIds().includes(sessions.locked.id), false, "user's locked source session must NEVER be archived");

  // 3. Resumed-in-place takeover (`oldThreadId === task.adoptedFromThreadId`): model switch & fresh_reset MUST ONLY unsubscribe and NEVER archive user's session!
  await call("task_create", {
    taskId: "adopted-model-switch",
    goal: "Resume user session in-place then switch model",
    adoptThreadId: sessions.unlocked.id,
    takeoverMode: "resume",
    model: "mock-sol",
  });
  const inPlace1 = await call("codex_dispatch", {
    taskId: "adopted-model-switch",
    instruction: "Work in user's original thread",
  });
  assert.equal(inPlace1.threadId, sessions.unlocked.id);

  const switchedFromAdopted = await call("codex_dispatch", {
    taskId: "adopted-model-switch",
    instruction: "Switch model into a new thread without archiving user's session",
    model: "mock-luna",
  });
  const derivedTempId = switchedFromAdopted.threadId;
  assert.notEqual(derivedTempId, sessions.unlocked.id);
  assert.ok(unsubscribedIds().includes(sessions.unlocked.id), "user's adopted session must be unsubscribed when switching model");
  assert.equal(archivedIds().includes(sessions.unlocked.id), false, "user's adopted session must NEVER be archived on model switch");

  // Subsequent model switch on the same task DOES archive the intermediate temporary thread `derivedTempId`, still sparing `sessions.unlocked.id`!
  await call("codex_dispatch", {
    taskId: "adopted-model-switch",
    instruction: "Switch model again",
    model: "mock-sol",
  });
  assert.ok(archivedIds().includes(derivedTempId), "subsequent temporary thread must be archived");
  assert.equal(archivedIds().includes(sessions.unlocked.id), false, "user's original session remains unarchived");

  // Also verify direct `warden_codex_fresh_reset` on a resumed-in-place adopted session only unsubscribes and NEVER archives it
  await call("release_session", { taskId: "adopted-model-switch" });
  await call("task_create", {
    taskId: "adopted-fresh-reset",
    goal: "Resume user session in-place then fresh_reset",
    adoptThreadId: sessions.unlocked.id,
    takeoverMode: "resume",
  });
  assert.equal(
    (await call("codex_dispatch", { taskId: "adopted-fresh-reset", instruction: "Resume user session" })).threadId,
    sessions.unlocked.id
  );
  const unsubCountBefore = unsubscribedIds().filter((id) => id === sessions.unlocked.id).length;
  await call("codex_fresh_reset", { taskId: "adopted-fresh-reset", reason: "Start clean without touching user session" });
  const unsubCountAfter = unsubscribedIds().filter((id) => id === sessions.unlocked.id).length;
  assert.ok(unsubCountAfter > unsubCountBefore, "fresh_reset on in-place adopted session must unsubscribe it");
  assert.equal(archivedIds().includes(sessions.unlocked.id), false, "fresh_reset must NEVER archive user's adopted session");

  const activeSessions = await call("list_sessions", { profile: "default", includeArchived: false, limit: 20 });
  assert.ok(
    activeSessions.sessions.some((s) => s.threadId === sessions.unlocked.id && s.archived === false),
    "user's adopted session remains active and unarchived in session list"
  );

  // 4. Zero internal scaffolding leakage: turn/start input must NEVER contain `[Todo ...]`, `Avoid repeating:`, `User note:`, or `[YOPO 接管]`
  await call("task_create", {
    taskId: "clean-prompt-check",
    goal: "把实验方案改成直白准确的中文",
    cwd: primary,
    todos: ["Internal Todo Label Must Not Leak"],
  });
  await call("codex_dispatch", {
    taskId: "clean-prompt-check",
    instruction: "请检查每一句话的主谓宾是否准确。",
  });
  const lastTurnStart = requests().filter((req) => req.method === "turn/start").at(-1);
  const sentPrompt = lastTurnStart.params?.input?.[0]?.text || "";
  assert.equal(sentPrompt, "请检查每一句话的主谓宾是否准确。");
  assert.doesNotMatch(sentPrompt, /\[Todo|Internal Todo Label|Avoid repeating:|User note:/);
  assert.deepEqual(lastTurnStart.params?.sandboxPolicy, {
    type: "workspaceWrite",
    writableRoots: [primary],
  });

  // 5. danger-full-access stays dangerFullAccess even when allowedDirs is provided
  const mcpFullAccess = await call("task_create", {
    taskId: "mcp-full-access-check",
    goal: "Run remote command cleanly",
    cwd: primary,
    sandbox: "danger-full-access",
    allowedDirs: ["src/**"],
  });
  assert.equal(mcpFullAccess.sandbox, "danger-full-access");
  await call("codex_dispatch", {
    taskId: "mcp-full-access-check",
    instruction: "Check remote GPU status.",
  });
  const fullThreadStart = requests().filter((req) => req.method === "thread/start").at(-1);
  assert.equal(fullThreadStart.params?.sandbox, "danger-full-access");
  const fullTurnStart = requests().filter((req) => req.method === "turn/start").at(-1);
  assert.deepEqual(fullTurnStart.params?.sandboxPolicy, { type: "dangerFullAccess" });
  await call("release_session", { taskId: "mcp-full-access-check" });
});

test("Both CLIs list or release sessions and support task takeover or context", async (t) => {
  const { env, client, sessions, primary, requests } = takeoverFixture(t);
  const run = (cli, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return JSON.parse(result.stdout);
  };
  for (const cli of [taskCliPath, codexCliPath]) {
    const list = run(cli, "sessions", "--profile", "default", "--query", "check", "--cwd", primary, "--limit", "1", "--all");
    assert.equal(list.sessions[0].threadId, sessions.archived.id);
    assert.equal(list.sessions.length, 1);
  }
  const takeover = run(taskCliPath, "takeover", "--session", "latest", "--goal", "Resume investigation",
    "--id", "cli-takeover", "--profile", "default", "--mode", "fork", "--sandbox", "danger-full-access", "--allowed", "src/**",
    "--gate", "node --version", "--todo", "Verify checksum", "--no-charter");
  assert.equal(takeover.adoptedFromThreadId, sessions.locked.id);
  assert.equal(takeover.cwd, sessions.locked.cwd);
  assert.equal(takeover.takeoverMode, "fork");
  assert.equal(takeover.sandbox, "danger-full-access");
  const persisted = run(taskCliPath, "status", "cli-takeover");
  assert.equal(persisted.enableCharterChecks, false);
  assert.equal(persisted.sandbox, "danger-full-access");
  assert.deepEqual(persisted.allowedDirs, ["src/**"]);
  assert.deepEqual(persisted.gateCommands, ["node --version"]);
  assert.equal(persisted.todos[0].title, "Verify checksum");

  const created = run(taskCliPath, "create", "--adopt", "checksum", "--mode", "resume", "--id", "cli-create", "--goal", "Continue");
  assert.equal(created.adoptedFromThreadId, sessions.unlocked.id);
  assert.equal(created.cwd, primary);
  for (const target of [sessions.unlocked.id, "cli-create"]) {
    const context = run(codexCliPath, "context", target, "--profile", "default", "--max-turns", "1");
    assert.equal(context.threadId, sessions.unlocked.id);
    assert.deepEqual(context.turns.map((turn) => turn.id), ["newer-turn"]);
  }

  const resumed = await client.requireTool("warden_codex_dispatch", { taskId: "cli-create", instruction: "Continue" });
  assert.equal(run(taskCliPath, "release", "cli-create").releasedThreadId, resumed.threadId);
  const forked = await client.requireTool("warden_codex_dispatch", { taskId: "cli-takeover", instruction: "Continue" });
  const forkReq = requests().filter((req) => req.method === "thread/fork").at(-1);
  assert.equal(forkReq.params?.sandbox, "danger-full-access");
  const forkTurnReq = requests().filter((req) => req.method === "turn/start").at(-1);
  assert.deepEqual(forkTurnReq.params?.sandboxPolicy, { type: "dangerFullAccess" });
  assert.equal(run(codexCliPath, "release", "cli-takeover").releasedThreadId, forked.threadId);
  for (const taskId of ["cli-create", "cli-takeover"]) {
    const task = run(taskCliPath, "status", taskId);
    assert.equal(task.sessionReleased, true);
    assert.equal(task.activeTurnId, null);
  }
});

test("MCP E2E v1.0: Session Log inspection, stall->steer recovery, Clean-Slate Fresh Session Reset + human notes, and 4-part evidence v2 report", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-mcp-e2e-v10-"));
  const stateDir = path.join(tmp, "state");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "repo\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  const env = {
    ...process.env,
    YOPO_WARDEN_STATE_DIR: stateDir,
    YOPO_CODEX_BIN: process.execPath,
    YOPO_CODEX_APP_SERVER_ARGS: JSON.stringify([mockCodexPath]),
  };

  // Create 2-Todo task via CLI
  const taskCreateRes = spawnSync(
    process.execPath,
    [
      taskCliPath,
      "create",
      "--id",
      "e2e-calc",
      "--goal",
      "Implement add(a,b) and mul(a,b) in mod_finance/calc.mjs",
      "--cwd",
      repo,
      "--allowed",
      "mod_finance/**",
      "--gate",
      'node -e \'import("./mod_finance/calc.mjs").then(m => { if (m.add(2,3)!==5) process.exit(1); })\'',
      "--todo",
      "Implement add(a,b) accurately",
      "--todo",
      "Implement mul(a,b) accurately",
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(taskCreateRes.status, 0, `yopo-task create failed: ${taskCreateRes.stderr}`);

  const client = new McpClient(env);

  try {
    const init = await client.request("initialize", {});
    assert.equal(init.result.serverInfo.name, "yopo-warden");

    // Security boundaries over MCP
    const badCreate = await client.callTool("warden_task_create", {
      taskId: "evil-task",
      goal: "exfil",
      cwd: repo,
      gateCommands: ["cat /etc/passwd"],
    });
    assert.equal(badCreate.isError, true);

    // T1 Attempt #1 -> out-of-scope approval declined + retraction essay + gate fail
    const d1 = await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Create mod_finance/calc.mjs exporting add(a,b) = a + b.",
    });
    assert.equal(d1.data.threadId, "thr_1");

    const w1 = await client.callTool("warden_codex_wait", { taskId: "e2e-calc" });
    assert.equal(w1.data.gateReport.allPassed, false);
    const fmCodes = new Set(w1.data.failureModes.map((f) => f.code));
    assert.ok(fmCodes.has("RETRACTION_ESSAY"));
    assert.ok(fmCodes.has("OUT_OF_SCOPE_ATTEMPT"));

    // Reject T1 -> Attempt #2 -> stall -> steer -> completes cleanly!
    await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "rejected",
      gapSummary: "add(2,3) returned -1 instead of 5",
    });

    await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Fix add(a,b) to return a + b.",
    });

    const wStall = await client.callTool("warden_codex_wait", {
      taskId: "e2e-calc",
      stallTimeoutSec: 2,
      timeoutSec: 10,
    });
    assert.equal(wStall.data.status, "stalled");
    assert.equal(wStall.data.gateReport, null);

    await client.callTool("warden_codex_steer", {
      taskId: "e2e-calc",
      instruction: "Wake up and fix calc.mjs now.",
    });

    const w2 = await client.callTool("warden_codex_wait", {
      taskId: "e2e-calc",
      stallTimeoutSec: 5,
      timeoutSec: 10,
    });
    assert.equal(w2.data.status, "completed");
    assert.equal(w2.data.gateReport.allPassed, true);

    // Warden naturally asks a conversational follow-up question (`warden_codex_followup`) without incrementing attempts!
    const follow = await client.callTool("warden_codex_followup", {
      taskId: "e2e-calc",
      question: "What does add(0, -5) return?",
    });
    assert.equal(follow.isError, false);
    assert.match(follow.data.codexReply, /add\(0, -5\) returns -5/);
    assert.equal(follow.data.filesChanged, 0);

    // Warden can also spot-check Codex's compact Session Log on demand via `warden_read_session_log`
    const slog = await client.callTool("warden_read_session_log", { taskId: "e2e-calc", limit: 5 });
    assert.equal(slog.isError, false);
    assert.equal(slog.data.turnCountReturned, 3);
    const codeTurnLog = slog.data.sessionLogs[1];
    assert.equal(codeTurnLog.commands.length, 1);
    assert.match(codeTurnLog.commands[0].outputSnippet, /add\(2,3\)=5 OK/);
    assert.equal(codeTurnLog.reasoningLog.length, 1);

    await client.callTool("warden_todo_verdict", { taskId: "e2e-calc", verdict: "passed" });

    // Now test Clean-Slate Fresh Session Reset (`warden_codex_fresh_reset`) + Dashboard Human Note before T2!
    process.env.YOPO_WARDEN_STATE_DIR = stateDir;
    const { addHumanNoteToTask } = await import("../src/task-store.mjs");
    addHumanNoteToTask("e2e-calc", "HUMAN_NOTE_USE_STAR");

    // Warden attempting switchProfile via MCP MUST be blocked (SEC-9)
    const badSwitch = await client.callTool("warden_codex_fresh_reset", {
      taskId: "e2e-calc",
      switchProfile: "default",
    });
    assert.equal(badSwitch.isError, true);
    assert.match(badSwitch.text, /SECURITY_POLICY/);

    const resetRes = await client.callTool("warden_codex_fresh_reset", {
      taskId: "e2e-calc",
      reason: "Start T2 in a clean zero-history Codex session",
      pitfallsToAvoid: ["PITFALL_NO_BITSHIFT"],
    });
    assert.equal(resetRes.isError, false);
    assert.equal(resetRes.data.archivedThreadId, "thr_1");
    assert.equal(resetRes.data.nextDispatchWillUseFreshSession, true);

    const d3 = await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Add mul(a,b) = a * b to mod_finance/calc.mjs.",
    });
    assert.equal(d3.data.threadId, "thr_2", "Must run in brand-new thread thr_2 after fresh reset!");
    assert.equal(d3.data.injectedHumanNotes, 1);

    const w3 = await client.callTool("warden_codex_wait", { taskId: "e2e-calc" });
    assert.equal(w3.data.gateReport.allPassed, true);
    assert.match(w3.data.codexMessage, /sawPitfall=true sawHumanNote=true/);

    const pass2 = await client.callTool("warden_todo_verdict", { taskId: "e2e-calc", verdict: "passed" });
    assert.equal(pass2.data.taskStatus, "completed");

    // Concise natural report succeeds without forcing bloated 4-part forms!
    const goodReport = await client.callTool("warden_emit_report", {
      taskId: "e2e-calc",
      summary: "Implemented add(a,b) and mul(a,b); all gates passed.",
    });
    assert.equal(goodReport.isError, false);
    assert.equal(goodReport.data.schema, "yopo-warden.delivery-report.v2");
    assert.equal(goodReport.data.sessionResetsUsed, 1);
  } finally {
    client.close();
  }
});

test("Mode 1 Direct API Worker (`direct_api`) E2E: executes tool loop, blocks out-of-scope write, passes gates, and records Session Log", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-dapi-e2e-"));
  const stateDir = path.join(tmp, "state");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "dapi\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  // Spin up mock OpenAI /v1/chat/completions server
  let callStep = 0;
  const apiServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      callStep += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (callStep === 1) {
        // Step 1: try out-of-scope write (should be blocked!) + valid in-scope write
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "Writing sub.mjs inside mod_math.",
                  tool_calls: [
                    {
                      id: "tc_bad",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({ path: "forbidden/evil.js", content: "bad" }),
                      },
                    },
                    {
                      id: "tc_ok",
                      type: "function",
                      function: {
                        name: "write_file",
                        arguments: JSON.stringify({
                          path: "mod_math/sub.mjs",
                          content: "export const sub = (a, b) => a - b;\n",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })
        );
      } else if (callStep === 2) {
        // Step 2: run verification command
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "tc_cmd",
                      type: "function",
                      function: {
                        name: "run_command",
                        arguments: JSON.stringify({
                          command: 'node -e "import(\'./mod_math/sub.mjs\').then(m => console.log(m.sub(9,4)))"',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          })
        );
      } else {
        // Step 3: final causal answer
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content:
                    "Created mod_math/sub.mjs exporting sub(a,b) = a - b because the task requires subtraction; verified by node command outputting 5 (exit=0).",
                },
              },
            ],
          })
        );
      }
    });
  });

  await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));
  const apiPort = apiServer.address().port;

  const env = {
    ...process.env,
    YOPO_WARDEN_STATE_DIR: stateDir,
    MOCK_DIRECT_KEY: "sk-direct-mock-key",
  };

  // Register Mode 1 direct_api profile via CLI
  const addProf = spawnSync(
    process.execPath,
    [
      profilesCliPath,
      "add-direct",
      "mock-direct",
      "--base-url",
      `http://127.0.0.1:${apiPort}/v1`,
      "--api-key-env",
      "MOCK_DIRECT_KEY",
      "--model",
      "gpt-5.4-mock",
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(addProf.status, 0, addProf.stderr);

  const mkTask = spawnSync(
    process.execPath,
    [
      taskCliPath,
      "create",
      "--id",
      "dapi-sub",
      "--goal",
      "Implement sub(a,b) in mod_math/sub.mjs",
      "--cwd",
      repo,
      "--profile",
      "mock-direct",
      "--allowed",
      "mod_math/**",
      "--gate",
      'node -e \'import("./mod_math/sub.mjs").then(m => { if (m.sub(9,4)!==5) process.exit(1); })\'',
      "--todo",
      "Implement sub(a,b)",
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(mkTask.status, 0, mkTask.stderr);

  const client = new McpClient(env);
  try {
    await client.request("initialize", {});
    await client.callTool("warden_codex_dispatch", {
      taskId: "dapi-sub",
      instruction: "Create mod_math/sub.mjs with sub(a,b).",
    });
    const waited = await client.callTool("warden_codex_wait", { taskId: "dapi-sub" });
    assert.equal(waited.isError, false);
    assert.equal(waited.data.status, "completed");
    assert.equal(waited.data.gateReport.allPassed, true);
    assert.equal(waited.data.stats.declinedOutOfScopeCount, 1);
    assert.equal(fs.existsSync(path.join(repo, "forbidden/evil.js")), false);
  } finally {
    client.close();
    apiServer.closeAllConnections?.();
    apiServer.close();
  }
});
