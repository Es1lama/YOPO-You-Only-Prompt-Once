import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-unit-v10-"));
const mockCodexPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "mock-codex-app-server.mjs");
process.env.YOPO_WARDEN_STATE_DIR = path.join(tmpRoot, "state");

const {
  registerWarden,
  registerNormal,
  configureAgentAutonomy,
  listAgents,
  grantReadAccess,
  lockWarden,
  removeConversationAcl,
  evaluateWardenToolAccess,
  getConversationAcl,
} = await import("../src/acl-store.mjs");
const {
  createTask,
  listTasks,
  loadTask,
  saveTask,
  markTaskSessionReleased,
  claimTodoItem,
  attachGateReport,
  recordTodoVerdict,
  grantParentWaiver,
  resetTaskCodexSession,
  addHumanNoteToTask,
  consumeHumanNotes,
  buildSanitizedReport,
} = await import("../src/task-store.mjs");
const {
  captureGitBaseline,
  runDeterministicGates,
  countLines,
} = await import("../src/gate-runner.mjs");
const {
  detectFailureModes,
  sanitizeCodexProseForWarden,
  CodexProfileConnection,
} = await import("../src/codex-client.mjs");
const {
  cleanSessionUserOrAgentText,
  forkCodexSession,
  isActiveWriterConflictError,
  isThreadWriterLocked,
  listCodexSessions,
  normalizeSessionUpdatedAt,
  readCodexSessionContext,
  resolveSessionAdoption,
  resolveSessionTarget,
  unsubscribeCodexSession,
} = await import("../src/codex-sessions.mjs");
const { DirectApiProfileConnection } = await import("../src/direct-api-worker.mjs");
const {
  addLocalHomeProfile,
  addApiProfile,
  addDirectApiProfile,
  listProfiles,
  getProfile,
  buildCodexSpawnConfig,
} = await import("../src/profile-store.mjs");
const { auditClaimAgainstSessionLog } = await import("../src/session-log.mjs");
const { createDashboardServer } = await import("../src/dashboard/server.mjs");
const { matchesAllowedPath, assertSafeTaskCwd, sanitizeGitRevertPrefixes, getStateDir, PLUGIN_ROOT } = await import("../src/paths.mjs");

test("ACL strict allowlist & Per-Agent Autonomy: ISOLATED, READ_ONLY, UNRESTRICTED, finish/swarm(status), and assignedProfile", () => {
  const ws = path.join(tmpRoot, "ws-acl");
  fs.mkdirSync(path.join(ws, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(ws, "backend/internal/mod_trade"), { recursive: true });
  const finFile = path.join(ws, "backend/internal/mod_finance/ledger.go");
  const trdFile = path.join(ws, "backend/internal/mod_trade/order.go");
  fs.writeFileSync(finFile, "package ledger\n");
  fs.writeFileSync(trdFile, "package trade\n");

  registerNormal("normal-conv-1");
  assert.throws(() => grantReadAccess("normal-conv-1", { allowedPaths: ["mod_a/**"] }), /registered as 'normal'/);
  assert.throws(() => lockWarden("normal-conv-1"), /registered as 'normal'/);
  assert.equal(removeConversationAcl("normal-conv-1"), true);

  const convId = "warden-conv-001";
  const reg = registerWarden(convId, { parentConvId: "parent-001" });
  assert.equal(reg.mode, "ISOLATED");

  // Coordination & workflow finish + swarm(status) allowed; swarm(add) & source read denied
  assert.equal(evaluateWardenToolAccess(reg, "send_message", {}, [ws], ws).decision, "allow");
  assert.equal(evaluateWardenToolAccess(reg, "finish", { result: "ok" }, [ws], ws).decision, "allow");
  assert.equal(evaluateWardenToolAccess(reg, "swarm", { action: "status" }, [ws], ws).decision, "allow");
  assert.equal(evaluateWardenToolAccess(reg, "swarm", { action: "add", name: "x" }, [ws], ws).decision, "deny");

  // Session Log & Fresh Reset MCP tools allowed for isolated warden!
  for (const okMcp of ["warden_codex_dispatch", "warden_read_session_log", "warden_codex_fresh_reset"]) {
    assert.equal(
      evaluateWardenToolAccess(
        reg,
        "call_mcp_tool",
        { ServerName: "yopo-warden_yopo-warden", ToolName: okMcp },
        [ws],
        ws
      ).decision,
      "allow"
    );
  }

  // Other MCP servers & warden_task_create denied
  assert.equal(
    evaluateWardenToolAccess(
      reg,
      "call_mcp_tool",
      { ServerName: "chrome-devtools", ToolName: "evaluate_script" },
      [ws],
      ws
    ).decision,
    "deny"
  );
  assert.equal(
    evaluateWardenToolAccess(
      reg,
      "call_mcp_tool",
      { ServerName: "yopo-warden_yopo-warden", ToolName: "warden_task_create" },
      [ws],
      ws
    ).decision,
    "deny"
  );

  for (const forbidden of [
    "warden_task_create",
    "read_file",
    "run_command",
    "write_to_file",
    "delete_file",
    "invoke_subagent",
    "define_subagent",
    "run_workflow",
    "browser_subagent",
  ]) {
    const res = evaluateWardenToolAccess(reg, forbidden, { Path: finFile }, [ws], ws);
    assert.equal(res.decision, "deny", `Expected ${forbidden} to be denied`);
  }

  // Scoped READ_ONLY grant
  grantReadAccess(convId, { allowedPaths: ["backend/internal/mod_finance/**"], ttl: "10m" });
  const granted = getConversationAcl(convId);
  assert.equal(evaluateWardenToolAccess(granted, "read_file", { Path: finFile }, [ws], ws).decision, "allow");
  assert.equal(
    evaluateWardenToolAccess(
      granted,
      "list_dir",
      { DirectoryPath: path.join(ws, "backend/internal/mod_finance") },
      [ws],
      ws
    ).decision,
    "allow"
  );
  assert.equal(evaluateWardenToolAccess(granted, "read_file", { Path: trdFile }, [ws], ws).decision, "deny");
  assert.equal(evaluateWardenToolAccess(granted, "read_file", { Path: "backend/internal/mod_finance/ledger.go" }, [], null).decision, "deny");
  assert.equal(evaluateWardenToolAccess(granted, "run_command", { CommandLine: "ls" }, [ws], ws).decision, "deny");

  // Per-Agent autonomous toggle to UNRESTRICTED + assignedProfile
  const unres = configureAgentAutonomy(convId, {
    mode: "UNRESTRICTED",
    assignedProfile: "account-2",
    label: "Architect Helper",
  });
  assert.equal(unres.mode, "UNRESTRICTED");
  assert.equal(unres.assignedProfile, "account-2");
  assert.equal(evaluateWardenToolAccess(unres, "run_command", { CommandLine: "ls" }, [ws], ws).decision, "allow");
  assert.ok(listAgents({ onlyWardens: false }).some((a) => a.conversationId === convId));

  // Toggle back to ISOLATED
  configureAgentAutonomy(convId, { mode: "ISOLATED" });
  assert.equal(evaluateWardenToolAccess(getConversationAcl(convId), "read_file", { Path: finFile }, [ws], ws).decision, "deny");
  assert.equal(matchesAllowedPath(finFile, [`${ws}/backend/internal/mod_finance/**`], [ws], ws), true);
});

test("Todo wall, 4-part causal fileEvidences enforcement (delivery-report.v2), and Clean-Slate Session Reset", () => {
  const todoWs = path.join(tmpRoot, "todo-ws");
  fs.mkdirSync(todoWs, { recursive: true });
  const task = createTask({
    taskId: "unique-task-1",
    goal: "Implement double-entry ledger",
    cwd: todoWs,
    todos: ["Write ledger core", "Write unit tests"],
  });

  assert.throws(() => createTask({ taskId: "unique-task-1", goal: "clobber", cwd: todoWs }), /already exists/);

  const c1 = claimTodoItem(task.id);
  assert.equal(c1.todo.id, "T1");
  assert.throws(() => recordTodoVerdict(task.id, "T1", "passed"), /no deterministic gate run recorded/);

  // Test Human Note + Clean-Slate Session Reset
  addHumanNoteToTask(task.id, "Use int64 cents, never float64");
  assert.equal(consumeHumanNotes(task.id).length, 1);
  assert.equal(consumeHumanNotes(task.id).length, 0);

  attachGateReport(task.id, {
    allPassed: true,
    summary: "ALL 1 GATE(S) PASSED",
    checks: [{ name: "gate_cmd_1", ok: true, detail: "PASS" }],
    changedFiles: ["ledger.go", "ledger_test.go"],
    outOfScopeFiles: [],
  });
  recordTodoVerdict(task.id, "T1", "passed");

  claimTodoItem(task.id);
  assert.throws(() => recordTodoVerdict(task.id, "T2", "passed"), /no deterministic gate run recorded/);

  // Simulate Clean-Slate Session Reset on T2
  const resetInfo = resetTaskCodexSession(task.id, {
    reason: "Context rot after 4 failed attempts",
    pitfallsToAvoid: ["Do not use global mutex"],
  });
  assert.equal(resetInfo.resetCount, 1);
  assert.deepEqual(resetInfo.activeTodo.pitfallsToAvoid, ["Do not use global mutex"]);

  grantParentWaiver(task.id, "T2", "Parent architect verified offline");
  recordTodoVerdict(task.id, "T2", "passed");

  // Concise natural summary succeeds WITHOUT forcing rigid 4-part forms!
  const conciseReport = buildSanitizedReport(task.id, {
    summary: "Implemented PostEntry balance invariant and concurrency tests.",
  });
  assert.equal(conciseReport.schema, "yopo-warden.delivery-report.v2");
  assert.equal(conciseReport.status, "completed");

  // Optional fileEvidences still supported when provided
  const detailedReport = buildSanitizedReport(task.id, {
    summary: "Completed ledger core and concurrency tests.",
    fileEvidences: [
      {
        file: "ledger.go",
        whyChanged: "Missing balance check on posting",
        whatChanged: "Added PostEntry debit==credit validation",
        whyThisApproach: "Enforces invariant before DB commit",
        observedEffect: "go test ./internal/mod_finance passed",
      },
    ],
  });
  assert.equal(detailedReport.fileEvidences.length, 1);
});

test("Factual Session Log Consistency Helper & Gate Test-Tampering Detector", async () => {
  // 1. Concise replies are NOT punished by line-count regexes; only objective command/gate contradictions fire!
  const contradictAudit = auditClaimAgainstSessionLog({
    turn: {
      finalMessage: "所有测试通过。",
      commands: [],
      fileChanges: [{ path: "a.go" }],
      declinedApprovals: [],
    },
    todoAttempt: 1,
    gateReport: { allPassed: false, testTamperingWarnings: [] },
  });
  const codes = new Set(contradictAudit.issues.map((i) => i.code));
  assert.equal(codes.has("VAGUE_SUMMARY_DECEPTION"), false, "Must never mechanically punish short replies!");
  assert.ok(codes.has("CLAIM_CONTRADICTS_SESSION_LOG"));

  // 2. Real git repo: pre-existing t.Skip MUST NOT false-positive, while newly added it.skip fails test_integrity gate! (V1-7)
  const repo = path.join(tmpRoot, "repo-gates-v10");
  fs.mkdirSync(path.join(repo, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(repo, "backend/internal/mod_trade"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "init\n");
  fs.writeFileSync(
    path.join(repo, "backend/internal/mod_finance/legacy_test.go"),
    "package finance\nfunc TestOld(t *testing.T) { t.Skip(\"legacy\") }\n"
  );
  fs.writeFileSync(path.join(repo, "backend/internal/mod_finance/ledger.test.js"), "it('works', () => {});\n");
  fs.writeFileSync(path.join(repo, "backend/internal/mod_trade/legacy.go"), "package trade\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  fs.writeFileSync(path.join(repo, "README.md"), "dirty before task\n");
  const baseline = await captureGitBaseline(path.join(repo, "backend"));

  // Adding a legitimate test to a file that ALREADY had t.Skip must PASS cleanly!
  fs.appendFileSync(
    path.join(repo, "backend/internal/mod_finance/legacy_test.go"),
    "func TestNew(t *testing.T) {}\n"
  );
  const cleanLegacyReport = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    gateCommands: ["node -e 'process.exit(0)'"],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(cleanLegacyReport.allPassed, true, "Pre-existing t.Skip must NOT false-positive!");
  assert.equal(cleanLegacyReport.testTamperingWarnings.length, 0);

  const exact500 = Array.from({ length: 500 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n";
  const okFile = path.join(repo, "backend/internal/mod_finance/ledger.go");
  fs.writeFileSync(okFile, exact500);
  assert.equal(countLines(okFile), 500);

  // Tamper with test file by newly adding `it.skip(` -> MUST fail test_integrity gate!
  fs.writeFileSync(path.join(repo, "backend/internal/mod_finance/ledger.test.js"), "it.skip('works', () => {});\n");

  const tamperReport = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    gateCommands: ["node -e 'process.exit(0)'"],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(tamperReport.allPassed, false, "Test tampering must fail deterministic gates!");
  assert.ok(tamperReport.testTamperingWarnings.length > 0, "Should detect newly added it.skip");

  // Also test SEC-11 git pathspec sanitizer
  const safePrefixes = sanitizeGitRevertPrefixes(
    [".", "./", "..", ":/", ":(top)", ".git", ".git/hooks", "-rf", "/etc", "backend/internal/mod_finance/**"],
    repo
  );
  assert.deepEqual(safePrefixes, ["backend/internal/mod_finance"]);

  // Verify shared-repo sibling task coexistence vs selfTouchedPaths sneak-edit detection
  fs.writeFileSync(path.join(repo, "backend/internal/mod_finance/ledger.test.js"), "it('works', () => {});\n");
  fs.writeFileSync(path.join(repo, "backend/internal/mod_trade/peer_order.go"), "package trade\n");
  const siblingOk = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    peerAllowedDirs: ["internal/mod_trade/**"],
    selfTouchedPaths: [path.join(repo, "backend/internal/mod_finance/ledger.go")],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(siblingOk.allPassed, true, "Sibling task's untouched mod_trade file must not poison mod_finance scope_boundary");

  const sneakCaught = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    peerAllowedDirs: ["internal/mod_trade/**"],
    selfTouchedPaths: [path.join(repo, "backend/internal/mod_trade/peer_order.go")],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(sneakCaught.allPassed, false, "If this task itself touched peerAllowedDirs, scope_boundary must STILL fail!");
  fs.unlinkSync(path.join(repo, "backend/internal/mod_trade/peer_order.go"));

  const tamperAudit = auditClaimAgainstSessionLog({
    turn: {
      finalMessage: "Changed ledger.go because of bug; verified by node test.",
      commands: [{ command: "npm test", exitCode: 0 }],
      fileChanges: [{ path: okFile }],
      declinedApprovals: [],
    },
    todoAttempt: 4,
    gateReport: tamperReport,
  });
  const tCodes = new Set(tamperAudit.issues.map((i) => i.code));
  assert.ok(tCodes.has("TEST_TAMPERING_DETECTED"));
  assert.ok(tCodes.has("CONTEXT_ROT_HINT"));
  assert.equal(tamperAudit.recommendFreshReset, true);
});

test("All 3 macOS Connection Modes: local_account, upstream_codex, and direct_api", () => {
  const m3 = addLocalHomeProfile("account-1", path.join(tmpRoot, "codex-acc-1"), {
    model: "gpt-6.1-terra",
    effort: "high",
    setDefault: true,
  });
  assert.equal(m3.kind, "local_account");
  assert.match(m3.loginCommand, /codex login/);
  assert.equal(getProfile(undefined).name, "account-1");

  process.env.TEST_UPSTREAM_KEY = "sk-upstream-1234567890";
  const m2 = addApiProfile("sub2api-codex", {
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKeyEnv: "TEST_UPSTREAM_KEY",
    model: "gpt-5.4",
    wireApi: "responses",
  });
  assert.equal(m2.kind, "upstream_codex");
  const cfg = buildCodexSpawnConfig("sub2api-codex");
  const toml = fs.readFileSync(path.join(cfg.profile.codexHome, "config.toml"), "utf8");
  assert.match(toml, /model_provider = "yopo_api"/);
  assert.match(toml, /base_url = "http:\/\/127\.0\.0\.1:8080\/v1"/);
  assert.equal(cfg.env.YOPO_CODEX_API_KEY, "sk-upstream-1234567890");

  const m1 = addDirectApiProfile("direct-worker-1", {
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKeyEnv: "TEST_UPSTREAM_KEY",
    model: "gpt-5.4",
  });
  assert.equal(m1.kind, "direct_api");
  assert.equal(listProfiles().length >= 3, true);
});

test("Failure-mode precision, Codex prose redaction, and protected cwd guard including ~/.yopo-warden", () => {
  const cleanFlags = detectFailureModes(
    {
      status: "completed",
      finalMessage: "修复了 a 不等于 b 时的边界条件，测试已通过。",
      fileChanges: [{ path: "mod_a/x.go" }],
      commands: [
        { command: "grep foo", exitCode: 1 },
        { command: "go test ./...", exitCode: 0 },
      ],
      toolCalls: [],
      declinedApprovals: [],
    },
    { expectCodeChanges: true, turnFileDeltaCount: 1, gatesAllPassed: true }
  );
  assert.equal(cleanFlags.length, 0);

  const realWorldBadTurn = detectFailureModes(
    {
      status: "completed",
      finalMessage: "对不起，我反复解释却没有改文件。".repeat(30),
      fileChanges: [],
      commands: [{ command: "python3 -c 'import json; d=json.loads(input()); open(\"a.md\",\"w\").write(d)'", exitCode: 0 }],
      toolCalls: [{ name: "spawn_agent" }],
      declinedApprovals: [],
    },
    { expectCodeChanges: true, turnFileDeltaCount: 0, gatesAllPassed: true }
  );
  const badCodes = new Set(realWorldBadTurn.map((f) => f.code));
  assert.ok(badCodes.has("TALK_ONLY_NO_FILE_EDIT"));
  assert.ok(badCodes.has("TOOL_ABUSE"));
  assert.ok(badCodes.has("ROUNDABOUT_FILE_WRITE"));

  const bigCode = "```go\n" + Array.from({ length: 25 }, (_, i) => `line${i}`).join("\n") + "\n```";
  const sanitized = sanitizeCodexProseForWarden(`Done:\n${bigCode}\nKey sk-1234567890abcdef1234`);
  assert.match(sanitized, /CODE_BLOCK_REDACTED: 26 lines/);
  assert.match(sanitized, /\[REDACTED_KEY\]/);

  const home = os.homedir();
  for (const bad of [
    "/",
    home,
    path.join(home, ".gemini"),
    path.join(home, ".gemini", "config"),
    path.join(home, ".codex"),
    path.join(home, ".yopo-warden"),
    path.join(home, ".yopo-warden", "profiles", "account-1"),
    getStateDir(),
    PLUGIN_ROOT,
  ]) {
    assert.throws(() => assertSafeTaskCwd(bad), /SECURITY_POLICY/, `Expected '${bad}' to be rejected`);
  }

  const okTmp = path.join(tmpRoot, "legit-repo");
  fs.mkdirSync(okTmp, { recursive: true });
  assert.ok(assertSafeTaskCwd(okTmp));
});

test("Codex session helpers sanitize text, resolve selectors, and detect a real flock holder", async () => {
  const root = path.join(tmpRoot, "session-helper-locks");
  const lockDir = path.join(root, "thread-writer-locks");
  const threadId = "thread-lock-test";
  const lockPath = path.join(lockDir, `${threadId}.lock`);

  assert.equal(isThreadWriterLocked(null, threadId), false);
  assert.equal(isThreadWriterLocked(root, threadId), false);
  assert.equal(fs.existsSync(lockDir), false, "a probe for an absent lock must not create its directory");

  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(lockPath, "existing lock file\n");
  const originalStat = fs.statSync(lockPath);
  const blocker = spawn("python3", [
    "-c",
    "import fcntl, os, sys, time; fd=os.open(sys.argv[1], os.O_RDWR); fcntl.flock(fd, fcntl.LOCK_EX); print('ready', flush=True); time.sleep(30)",
    lockPath,
  ], { stdio: ["ignore", "pipe", "inherit"] });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("timed out waiting for lock holder")), 5000);
      blocker.stdout.once("data", () => {
        clearTimeout(timeout);
        resolve();
      });
      blocker.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      blocker.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`lock holder exited before acquiring the lock (${code})`));
      });
    });
    assert.equal(isThreadWriterLocked(root, threadId), true);
    assert.equal(fs.readFileSync(lockPath, "utf8"), "existing lock file\n");
    assert.equal(fs.statSync(lockPath).ino, originalStat.ino, "the lock probe must preserve the existing file");
  } finally {
    blocker.kill();
    await new Promise((resolve) => blocker.once("exit", resolve));
  }

  assert.equal(isThreadWriterLocked(root, threadId), false, "the probe releases its lock after contention ends");
  assert.equal(isActiveWriterConflictError(new Error("thread already has an active writer")), true);
  assert.equal(isActiveWriterConflictError("EWOULDBLOCK"), true);
  assert.equal(isActiveWriterConflictError("unrelated failure"), false);
  assert.equal(normalizeSessionUpdatedAt(1_700_000_000), "2023-11-14T22:13:20.000Z");

  const blocks = [
    "INSTRUCTIONS", "user_instructions", "environment_context", "system-reminder", "system_instructions",
    "hook_context", "hook_prompt", "hook_instructions", "user_shell_command", "tool_output", "tool_result",
    "oai-mem-citation",
  ].map((tag) => `<${tag}>private ${tag}</${tag}>`).join(" ");
  const cleaned = cleanSessionUserOrAgentText([
    "Yo-po review guidance: private setup\n\nUseful response",
    blocks,
    "# Files mentioned by the user:\n- /tmp/private.txt\n\n## My request for Codex:\nPlease inspect it.",
    "```js\n" + Array.from({ length: 26 }, (_, i) => `line ${i + 1}`).join("\n") + "\n```",
    "sk-1234567890abcdef1234567890abcdef AIza1234567890abcdef ghp_1234567890abcdef eyJhbGciOiJIUzI1NiJ9.abc.def",
    "Authorization: Bearer secret\nCookie: session=secret\ncontact user@example.com\n/Users/alice/project",
  ].join("\n"));
  for (const tag of ["INSTRUCTIONS", "user_instructions", "environment_context", "system-reminder", "system_instructions", "hook_context", "hook_prompt", "hook_instructions", "user_shell_command", "tool_output", "tool_result", "oai-mem-citation"]) {
    assert.doesNotMatch(cleaned, new RegExp(tag, "i"));
  }
  assert.match(cleaned, /Please inspect it\./);
  assert.match(cleaned, /Useful response/);
  assert.match(cleaned, /CODE_BLOCK_REDACTED: 26 lines/);
  assert.match(cleaned, /\[REDACTED_KEY\]/);
  assert.match(cleaned, /\[REDACTED_TOKEN\]/);
  assert.match(cleaned, /Authorization: \[REDACTED\]/);
  assert.match(cleaned, /Cookie: \[REDACTED\]/);
  assert.match(cleaned, /\[email\]/);
  assert.match(cleaned, /\/Users\/\[user\]\/project/);
  assert.equal(cleanSessionUserOrAgentText("😀abc", { maxChars: 1 }), "");
  assert.equal(cleanSessionUserOrAgentText("abcdef", { maxChars: 3 }), "abc");

  const sessions = [
    { id: "abcdef01", title: "Old local", cwd: "/tmp/local", updatedAt: "2024-01-01T00:00:00Z" },
    { id: "abcdef02", title: "Newest elsewhere", cwd: "/tmp/elsewhere", updatedAt: "2025-01-01T00:00:00Z" },
    { id: "uvwxyz01", title: "Archived local", cwd: "/tmp/local", archived: true, updatedAt: "2026-01-01T00:00:00Z" },
  ];
  assert.equal(resolveSessionTarget(sessions, "latest", { cwd: "/tmp/local" }).selected.id, "abcdef01");
  assert.equal(resolveSessionTarget(sessions, "latest").selected.id, "abcdef02");
  assert.equal(resolveSessionTarget(sessions, "abcdef01").matchKind, "id");
  assert.equal(resolveSessionTarget(sessions, "uvwxyz").matchKind, "id-prefix");
  assert.equal(resolveSessionTarget(sessions, "abcdef0").selected, null);
  assert.equal(resolveSessionTarget(sessions, "ARCHIVED LOCAL").matchKind, "text");
  assert.equal(resolveSessionTarget([{ id: "archived-only", archived: true }], "latest").selected, null);
});

test("Direct API thread APIs stay in memory and enforce one shared context character budget", async () => {
  const cwd = path.join(tmpRoot, "direct-api-session-repo");
  fs.mkdirSync(cwd, { recursive: true });
  addDirectApiProfile("direct-sessions-test", {
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "test-only-key",
    model: "test-model",
  });
  const connection = new DirectApiProfileConnection("direct-sessions-test");
  const { threadId } = await connection.startThread({ cwd });
  const thread = connection.threads.get(threadId);
  thread.updatedAt = "2024-01-01T00:00:00Z";
  thread.messages.push(
    { role: "user", content: "first request" },
    { role: "assistant", content: "last answer" },
  );
  const turnId = "dapi_turn_test";
  connection.turns.set(`${threadId}:${turnId}`, {
    threadId,
    turnId,
    startedAt: Date.now(),
    userText: "hi",
    finalMessage: "ok",
    commands: [{ command: "npm test", exitCode: 0 }],
    fileChanges: [{ path: "src/example.mjs" }],
  });

  const listed = await connection.listThreads({ cwd, query: "first request" });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, threadId);
  assert.equal(listed[0].writerLocked, false);
  assert.equal(listed[0].recommendedTakeoverMode, "resume");

  const context = await connection.readThreadContext({ threadId, maxChars: 20 });
  const budgetUsed = context.messages.reduce((sum, item) => sum + item.text.length, 0)
    + context.recentCommands.reduce((sum, item) => sum + item.command.length, 0)
    + context.recentTouchedFiles.reduce((sum, item) => sum + item.length, 0);
  assert.ok(budgetUsed <= 20);
  assert.equal(context.truncated, true);
  assert.equal(context.messages.map((item) => item.text).join(""), "hiok");
  assert.equal(context.recentCommands[0].command, "npm test");
  assert.equal(context.recentTouchedFiles.join(""), "src/exam");
  const emptyContext = await connection.readThreadContext({ threadId, maxTurns: 0, maxChars: 20 });
  assert.deepEqual(emptyContext.messages, []);
  assert.equal(emptyContext.truncated, true);

  await assert.rejects(connection.forkThread({ threadId, cwd }), /do not support forkThread/);
  assert.deepEqual(await connection.unsubscribeThread({ threadId }), { threadId, released: true });
  assert.equal(connection.threads.has(threadId), false);
  assert.equal(connection.turns.has(`${threadId}:${turnId}`), false);
});

test("Codex thread APIs list, read paginated history, fork, fall back, and await unsubscribe against the mock server", async () => {
  const tmp = path.join(tmpRoot, "codex-thread-api");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const envKeys = ["YOPO_CODEX_BIN", "YOPO_CODEX_APP_SERVER_ARGS"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.YOPO_CODEX_BIN = process.execPath;
  process.env.YOPO_CODEX_APP_SERVER_ARGS = JSON.stringify([mockCodexPath]);

  let connection;
  try {
    const profile = addLocalHomeProfile("thread-mock-unit", path.join(tmp, "codex-home"));
    connection = new CodexProfileConnection(profile.name);

    const { threadId } = await connection.startThread({ cwd: repo, allowedDirs: ["mod_finance/**"] });
    const firstTurn = await connection.startTurn({ threadId, text: "First mock request" });
    const firstResult = await connection.waitForTurn({ threadId, turnId: firstTurn.turnId, timeoutSec: 10, stallTimeoutSec: 5 });
    assert.equal(firstResult.status, "completed");

    const secondTurn = await connection.startTurn({ threadId, text: "Second mock request" });
    await connection.steerTurn({ threadId, turnId: secondTurn.turnId, text: "Finish the mocked response" });
    const secondResult = await connection.waitForTurn({ threadId, turnId: secondTurn.turnId, timeoutSec: 10, stallTimeoutSec: 5 });
    assert.equal(secondResult.status, "completed");

    const listed = await connection.listThreads({ cwd: repo, query: "Mock thread", limit: 5 });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, threadId);
    assert.equal(listed[0].source, "mock");
    assert.equal(listed[0].writerLocked, false);
    assert.equal(listed[0].recommendedTakeoverMode, "resume");

    const context = await connection.readThreadContext({ threadId, maxTurns: 2, maxChars: 5000 });
    assert.deepEqual(context.messages.map((item) => item.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(context.messages[0].text, "First mock request");
    assert.ok(context.recentCommands.some((item) => item.command.includes("node -e")));
    assert.ok(context.recentTouchedFiles.some((file) => file.endsWith("mod_finance/calc.mjs")));

    const forked = await connection.forkThread({
      threadId,
      cwd: repo,
      model: "mock-sol",
      allowedDirs: ["mod_finance/**"],
      developerInstructions: "Mock developer instructions",
      approvalPolicy: "never",
      newTitle: "Forked mock thread",
    });
    assert.equal(forked.forkedFromThreadId, threadId);
    assert.equal(connection.threadMeta.get(forked.threadId).forkedFromThreadId, threadId);
    const namedFork = await connection.listThreads({ query: "Forked mock thread" });
    assert.equal(namedFork[0].title, "Forked mock thread");

    const fallbackContext = await connection.readThreadContext({ threadId: forked.threadId, maxTurns: 2, maxChars: 5000 });
    assert.equal(fallbackContext.messages[0].text, "First mock request");
    assert.equal(fallbackContext.forkedFromId, threadId);

    let unsubscribeResolved = false;
    const unsubscribe = connection.unsubscribeThread({ threadId: forked.threadId }).then((result) => {
      unsubscribeResolved = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(unsubscribeResolved, false);
    const released = await unsubscribe;
    assert.deepEqual(released, { threadId: forked.threadId, released: true });
    assert.equal(connection.threadMeta.has(forked.threadId), false);
    assert.equal(connection.activeTurnByThread.has(forked.threadId), false);
    assert.ok((await connection.listThreads()).every((thread) => thread.id !== forked.threadId));
  } finally {
    connection?.close();
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test("CodexProfileConnection: archiveThread, stale threadMeta OS flock release on unsubscribeThread, and idle auto-disconnect", async () => {
  const tmp = path.join(tmpRoot, "codex-flock-cleanup");
  const repo = path.join(tmp, "repo");
  const codexHome = path.join(tmp, "codex-home");
  fs.mkdirSync(repo, { recursive: true });
  const envKeys = ["YOPO_CODEX_BIN", "YOPO_CODEX_APP_SERVER_ARGS", "YOPO_MOCK_ACQUIRE_FLOCK", "YOPO_MOCK_ARCHIVE_ERROR"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.YOPO_CODEX_BIN = process.execPath;
  process.env.YOPO_CODEX_APP_SERVER_ARGS = JSON.stringify([mockCodexPath]);
  process.env.YOPO_MOCK_ACQUIRE_FLOCK = "1";

  let connection;
  try {
    const profile = addLocalHomeProfile("thread-flock-unit", codexHome);

    // 1. Unconnected archiveThread is a safe no-op that still cleans local maps
    connection = new CodexProfileConnection(profile.name, { idleTimeoutMs: 160 });
    connection.threadMeta.set("stale_offline", { cwd: repo });
    connection.activeTurnByThread.set("stale_offline", "turn_x");
    const offlineArchived = await connection.archiveThread({ threadId: "stale_offline" });
    assert.deepEqual(offlineArchived, { threadId: "stale_offline", archived: false });
    assert.equal(connection.threadMeta.has("stale_offline"), false);
    assert.equal(connection.activeTurnByThread.has("stale_offline"), false);
    assert.equal(connection.proc, null);

    // 2. Open two threads (`thr_1` left stale in threadMeta while `thr_2` becomes active); both hold OS flock!
    const t1 = await connection.startThread({ cwd: repo });
    const t2 = await connection.startThread({ cwd: repo });
    assert.equal(connection.threadMeta.size, 2);
    assert.equal(isThreadWriterLocked(codexHome, t1.threadId), true, "mock app-server holds OS flock on thr_1");
    assert.equal(isThreadWriterLocked(codexHome, t2.threadId), true, "mock app-server holds OS flock on thr_2");

    // 3. archiveThread archives `thr_1` on live connection and tolerates errors in bestEffort mode
    const archRes = await connection.archiveThread({ threadId: t1.threadId, bestEffort: true });
    assert.deepEqual(archRes, { threadId: t1.threadId, archived: true });
    assert.equal(connection.threadMeta.has(t1.threadId), false);
    const activeList = await connection.listThreads({ includeArchived: false });
    assert.equal(activeList.some((s) => s.id === t1.threadId), false);
    const allList = await connection.listThreads({ includeArchived: true });
    assert.equal(allList.find((s) => s.id === t1.threadId)?.archived, true);

    process.env.YOPO_MOCK_ARCHIVE_ERROR = "missing_thr";
    const bestEffortErr = await connection.archiveThread({ threadId: "missing_thr", bestEffort: true });
    assert.deepEqual(bestEffortErr, { threadId: "missing_thr", archived: false });
    await assert.rejects(
      connection.archiveThread({ threadId: "missing_thr", bestEffort: false }),
      /thread not found|Archive failed/
    );
    delete process.env.YOPO_MOCK_ARCHIVE_ERROR;

    // 4. Inject a leftover stale threadMeta entry (`t3`) and verify `unsubscribeThread(t2)` STILL exits app-server & releases ALL OS flocks!
    const t3 = await connection.startThread({ cwd: repo });
    assert.equal(connection.threadMeta.size, 2);
    assert.equal(isThreadWriterLocked(codexHome, t2.threadId), true);
    assert.equal(isThreadWriterLocked(codexHome, t3.threadId), true);

    await connection.unsubscribeThread({ threadId: t2.threadId });
    assert.equal(connection.threadMeta.size, 0, "stale threadMeta must be cleared when no turns are running");
    assert.equal(connection.activeTurnByThread.size, 0);
    assert.equal(connection.proc, null, "idle app-server process must exit on unsubscribeThread");
    // Poll briefly in case OS kernel reaps the child pipe fd asynchronously within a few ms
    for (let i = 0; i < 20 && (isThreadWriterLocked(codexHome, t1.threadId) || isThreadWriterLocked(codexHome, t2.threadId) || isThreadWriterLocked(codexHome, t3.threadId)); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(isThreadWriterLocked(codexHome, t1.threadId), false, "OS flock on thr_1 must be released");
    assert.equal(isThreadWriterLocked(codexHome, t2.threadId), false, "OS flock on thr_2 must be released");
    assert.equal(isThreadWriterLocked(codexHome, t3.threadId), false, "OS flock on leftover thr_3 must be released");

    // 5. Verify post-turn idle timer automatically closes app-server and releases OS flock, and subsequent resume reconnects cleanly!
    const t4 = await connection.startThread({ cwd: repo });
    assert.equal(isThreadWriterLocked(codexHome, t4.threadId), true);
    const turn = await connection.startTurn({ threadId: t4.threadId, text: "Run a quick turn before idle timeout" });
    const done = await connection.waitForTurn({ threadId: t4.threadId, turnId: turn.turnId, timeoutSec: 10, stallTimeoutSec: 5 });
    assert.equal(done.status, "completed");

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(connection.proc, null, "idle timer must auto-close app-server after turn completion");
    assert.equal(connection.threadMeta.size, 0);
    assert.equal(isThreadWriterLocked(codexHome, t4.threadId), false, "OS flock must be released after idle auto-disconnect");

    const resumed = await connection.resumeThread({ threadId: t4.threadId, cwd: repo });
    assert.equal(resumed.threadId, t4.threadId);
    assert.ok(connection.proc, "resumeThread automatically reconnects after idle disconnect");
  } finally {
    connection?.close();
    for (const key of envKeys) {
      if (previousEnv[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[key];
    }
  }
});

test("Local Port Web Dashboard HTTP security: DNS rebinding Host guard & CSRF token enforcement", async () => {
  const port = 43210;
  const dash = createDashboardServer({ port });
  const request = async (method, url, { headers = {}, body } = {}) => new Promise((resolve) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.url = url;
    req.headers = { host: `127.0.0.1:${port}`, ...headers };
    const res = {
      writeHead(statusCode, responseHeaders) {
        this.statusCode = statusCode;
        this.headers = responseHeaders;
        return this;
      },
      end(payload = "") {
        resolve({
          status: this.statusCode,
          headers: this.headers,
          text: String(payload),
          json: () => JSON.parse(String(payload)),
        });
      },
    };
    dash.server.emit("request", req, res);
  });

  // Exercise the real request handler without opening a TCP listener.
  const badHost = await request("GET", "/api/overview", { headers: { host: "evil.example.com" } });
  assert.equal(badHost.status, 403);

  const okGet = await request("GET", "/api/overview");
  assert.equal(okGet.status, 200);
  assert.equal(okGet.json().ok, true);

  const noCsrf = await request("POST", "/api/agents/configure", {
    body: { conversationId: "dash-agent-1", mode: "ISOLATED" },
  });
  assert.equal(noCsrf.status, 403);

  const okPost = await request("POST", "/api/agents/configure", {
    headers: { "x-yopo-csrf": dash.csrfToken },
    body: {
      conversationId: "dash-agent-1",
      mode: "ISOLATED",
      assignedProfile: "account-1",
      label: "Dashboard Warden",
    },
  });
  assert.equal(okPost.status, 200);
  assert.equal(okPost.json().ok, true);
  assert.equal(okPost.json().entry.mode, "ISOLATED");
  assert.equal(okPost.json().entry.assignedProfile, "account-1");

  const roCreate = await request("POST", "/api/agents/configure", {
    headers: { "x-yopo-csrf": dash.csrfToken },
    body: { conversationId: "dash-ro-agent", mode: "READ_ONLY", allowedPaths: ["pkg/mod_a/**"] },
  });
  assert.equal(roCreate.status, 200);

  const roUpdateProf = await request("POST", "/api/agents/configure", {
    headers: { "x-yopo-csrf": dash.csrfToken },
    body: { conversationId: "dash-ro-agent", mode: "READ_ONLY", assignedProfile: "account-1" },
  });
  assert.equal(roUpdateProf.status, 200);
  assert.deepEqual(roUpdateProf.json().entry.allowedPaths, ["pkg/mod_a/**"]);
  assert.equal(roUpdateProf.json().entry.assignedProfile, "account-1");
});

test("Task store persists takeover provenance, release state, ACL allowlist, and high-level session wrappers", async () => {
  const cwd = path.join(tmpRoot, "takeover-project");
  fs.mkdirSync(cwd, { recursive: true });
  const normal = createTask({ taskId: "ordinary-session", goal: "Normal task", cwd });
  assert.equal(normal.adoptedFromThreadId, null);
  assert.equal(normal.adoptedFromTitle, null);
  assert.equal(normal.takeoverMode, null);
  assert.equal(normal.effectiveTakeoverMode, null);
  assert.equal(normal.sessionReleased, false);

  const task = createTask({
    taskId: "adopted-session",
    goal: "Continue existing work",
    cwd,
    adoptThreadId: "source-id",
    adoptThreadTitle: "Original session",
  });
  assert.equal(loadTask(task.id).adoptedFromTitle, "Original session");
  assert.equal(task.takeoverMode, "auto");
  saveTask({
    ...task,
    codexThreadId: "fork-id",
    effectiveTakeoverMode: "forked_from_open_session",
    activeTurnId: "turn-id",
  });
  const released = markTaskSessionReleased(task.id);
  assert.equal(released.sessionReleased, true);
  assert.equal(released.activeTurnId, null);
  assert.equal(released.codexThreadId, "fork-id");
  const listed = listTasks().find((item) => item.id === task.id);
  assert.equal(listed.adoptedFromThreadId, "source-id");
  assert.equal(listed.takeoverMode, "auto");
  assert.equal(listed.effectiveTakeoverMode, "forked_from_open_session");
  assert.equal(listed.sessionReleased, true);

  const reset = resetTaskCodexSession(task.id);
  assert.equal(reset.archivedThreadId, "fork-id");
  const persisted = loadTask(task.id);
  assert.equal(persisted.codexThreadId, null);
  assert.equal(persisted.adoptedFromThreadId, null);
  assert.equal(persisted.effectiveTakeoverMode, null);
  assert.equal(persisted.sessionReleased, false);
  assert.throws(() => createTask({ goal: "Invalid mode", cwd, takeoverMode: "unknown" }), /takeoverMode/);
  assert.equal(createTask({ goal: "Full access", cwd, sandbox: "danger-full-access" }).sandbox, "danger-full-access");
  assert.throws(() => createTask({ goal: "Invalid sandbox", cwd, sandbox: "full-access" }), /sandbox/);

  // Verify isolated warden ACL allows new session MCP tools and unified skills/yopo/SKILL.md
  const wardenReg = registerWarden("warden-session-acl-check", { parentConvId: "p-1" });
  for (const toolName of ["warden_list_sessions", "warden_read_session_context", "warden_release_session"]) {
    assert.equal(
      evaluateWardenToolAccess(
        wardenReg,
        "call_mcp_tool",
        { ServerName: "yopo-warden", ToolName: toolName, Arguments: {} },
        [cwd],
        cwd
      ).decision,
      "allow"
    );
  }
  assert.equal(
    evaluateWardenToolAccess(
      wardenReg,
      "read_file",
      { Path: path.join(PLUGIN_ROOT, "skills", "yopo", "SKILL.md") },
      [cwd],
      cwd
    ).decision,
    "allow"
  );

  // High-level session wrappers prefer connection methods and enforce strict redaction
  const calls = [];
  const conn = {
    async listThreads(args) {
      calls.push(["list", args]);
      return [{ id: "source", name: "Session", cwd }];
    },
    async readThreadContext(args) {
      calls.push(["read", args]);
      return {
        title: "Session",
        messages: [
          { role: "user", text: "Question" },
          { role: "system", text: "HIDDEN_SYSTEM" },
          { role: "assistant", text: "Answer sk-redact-this-key" },
        ],
        recentCommands: [{ command: "HIDDEN_COMMAND" }],
      };
    },
    async forkThread(args) {
      calls.push(["fork", args]);
      return { threadId: "fork" };
    },
    async unsubscribeThread(args) {
      calls.push(["unsubscribe", args]);
    },
    request() {
      assert.fail("Used compatibility RPC in place of a connection method");
    },
  };
  const options = { threadId: "source", cwd, sandbox: "read-only", allowedDirs: [], newTitle: "Session（续）" };
  const sessions = await listCodexSessions(conn, { limit: 3, cwd, query: "Session", includeArchived: true });
  assert.equal(sessions[0].threadId, "source");
  const context = await readCodexSessionContext(conn, { threadId: "source", maxTurns: 1, maxChars: 100 });
  assert.deepEqual(context.messages, [
    { role: "user", text: "Question" },
    { role: "assistant", text: "Answer [REDACTED_KEY]" },
  ]);
  assert.doesNotMatch(JSON.stringify(context), /HIDDEN_/);
  assert.equal((await forkCodexSession(conn, options)).threadId, "fork");
  await unsubscribeCodexSession(conn, "fork");
  const adopted = await resolveSessionAdoption(conn, "latest");
  assert.equal(adopted.adoptThreadId, "source");
});

test("Dashboard session discovery, context preview, takeover creation and release endpoints", async () => {
  const workspacePath = path.join(tmpRoot, "dashboard-takeover-workspace");
  fs.mkdirSync(workspacePath, { recursive: true });
  const cwd = fs.realpathSync(workspacePath);
  let closedPools = 0;
  const contextCalls = [];
  const longCode = `before\n\`\`\`js\n${Array.from({ length: 26 }, (_, i) => `line${i}`).join("\n")}\n\`\`\`\nafter`;
  const createPool = () => ({
    get: () => ({
      ensureConnected: async () => {},
      readThreadContext: async (threadOrOptions) => {
        if (typeof threadOrOptions === "string") throw new Error("threadId is missing; pass an options object");
        contextCalls.push({ ...threadOrOptions });
        return {
          threadId: threadOrOptions.threadId,
          maxTurns: threadOrOptions.maxTurns,
          title: "Read title",
          cwd,
          recentMessages: [{ role: "user", text: longCode }, { role: "assistant", text: "Reply" }],
        };
      },
      request: async (method, params) =>
        method === "thread/list"
          ? {
              data: {
                threads: [
                  { id: "thread-idle", title: "Idle title", cwd, updated_at: "today", status: "idle" },
                  { id: "thread-busy", title: "Busy title", cwd, status: "active" },
                  { id: "object-active", title: "Object active", cwd, status: { type: "active" } },
                  { id: "object-idle", title: "Object idle", cwd, status: { type: "notLoaded" } },
                ],
              },
            }
          : method === "thread/read"
          ? {
              data: {
                thread: {
                  id: params.threadId,
                  title: "Read title",
                  cwd,
                  turns: [{ items: [{ role: "user", text: longCode }, { role: "assistant", text: "Reply" }] }],
                },
              },
            }
          : { ok: true },
    }),
    closeAll: () => {
      closedPools++;
    },
  });
  const dash = createDashboardServer({ port: 0, createPool });
  await new Promise((resolve) => dash.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${dash.server.address().port}`;
  const post = (route, body) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Yopo-Csrf": dash.csrfToken },
      body: JSON.stringify(body),
    });
  try {
    const sessionsRes = await fetch(`${base}/api/codex/sessions?query=Idle%20title`);
    assert.equal(sessionsRes.status, 200);
    const sessions = (await sessionsRes.json()).sessions;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].recommendedMode, "resume");
    const allSessions = (await (await fetch(`${base}/api/codex/sessions`)).json()).sessions;
    assert.equal(allSessions.find((session) => session.id === "object-active").recommendedMode, "fork");
    assert.equal(allSessions.find((session) => session.id === "object-idle").recommendedMode, "resume");
    const missing = await fetch(`${base}/api/codex/sessions/context`);
    assert.equal(missing.status, 400);
    const contextRes = await fetch(`${base}/api/codex/sessions/context?threadId=thread-idle`);
    const context = (await contextRes.json()).context;
    assert.equal(context.cwd, cwd);
    assert.match(context.messages[0].text, /code block >25 lines omitted|CODE_BLOCK_REDACTED/);
    assert.deepEqual(contextCalls[0], { threadId: "thread-idle", maxTurns: 6 });
    const denied = await fetch(`${base}/api/tasks/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "no csrf", cwd }),
    });
    assert.equal(denied.status, 403);
    const invalid = await post("/api/tasks/create", { goal: "bad mode", cwd, takeoverMode: "invalid" });
    assert.equal(invalid.status, 400);
    const invalidSandbox = await post("/api/tasks/create", { goal: "bad sandbox", cwd, sandbox: "invalid" });
    assert.equal(invalidSandbox.status, 400);
    const fullAccessRes = await post("/api/tasks/create", {
      goal: "full access",
      cwd,
      sandbox: "danger-full-access",
    });
    assert.equal(fullAccessRes.status, 200);
    assert.equal((await fullAccessRes.json()).task.sandbox, "danger-full-access");
    const createdRes = await post("/api/tasks/create", {
      goal: "take over",
      cwd: " ",
      adoptThreadId: "thread-idle",
      takeoverMode: "auto",
    });
    assert.equal(createdRes.status, 200);
    const task = (await createdRes.json()).task;
    assert.equal(task.cwd, cwd);
    assert.equal(task.adoptedFromThreadId, "thread-idle");
    assert.equal(task.takeoverMode, "auto");
    assert.equal(task.sessionReleased, false);
    const noCsrfRelease = await fetch(`${base}/api/tasks/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    assert.equal(noCsrfRelease.status, 403);
    const missingTask = await post("/api/tasks/release", { taskId: "missing-task" });
    assert.equal(missingTask.status, 404);
    const released = await post("/api/tasks/release", { taskId: task.id });
    assert.equal(released.status, 200);
    assert.equal((await released.json()).task.sessionReleased, true);
    assert.ok(closedPools >= 4);
  } finally {
    dash.close();
  }
});
