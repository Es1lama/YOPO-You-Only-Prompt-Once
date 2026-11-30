import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-unit-v2-"));
process.env.YOPO_WARDEN_STATE_DIR = path.join(tmpRoot, "state");

const {
  registerWarden,
  registerNormal,
  grantReadAccess,
  lockWarden,
  removeConversationAcl,
  evaluateWardenToolAccess,
  getConversationAcl,
} = await import("../src/acl-store.mjs");
const {
  createTask,
  claimTodoItem,
  attachGateReport,
  recordTodoVerdict,
  grantParentWaiver,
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
} = await import("../src/codex-client.mjs");
const {
  addLocalHomeProfile,
  addApiProfile,
  getProfile,
  buildCodexSpawnConfig,
} = await import("../src/profile-store.mjs");
const { matchesAllowedPath, assertSafeTaskCwd, getStateDir, PLUGIN_ROOT } = await import("../src/paths.mjs");

test("ACL strict allowlist: blocks unlisted tools, other MCP servers, subagents, enforces scoped paths + dir/** root + TTL + no silent normal coercion", () => {
  const ws = path.join(tmpRoot, "ws-acl");
  fs.mkdirSync(path.join(ws, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(ws, "backend/internal/mod_trade"), { recursive: true });
  const finFile = path.join(ws, "backend/internal/mod_finance/ledger.go");
  const trdFile = path.join(ws, "backend/internal/mod_trade/order.go");
  fs.writeFileSync(finFile, "package ledger\n");
  fs.writeFileSync(trdFile, "package trade\n");

  // Normal conversation cannot be coerced without force (SEC-0)
  registerNormal("normal-conv-1");
  assert.throws(() => grantReadAccess("normal-conv-1", { allowedPaths: ["mod_a/**"] }), /registered as 'normal'/);
  assert.throws(() => lockWarden("normal-conv-1"), /registered as 'normal'/);
  assert.equal(removeConversationAcl("normal-conv-1"), true);

  const convId = "warden-conv-001";
  const reg = registerWarden(convId, { parentConvId: "parent-001" });
  assert.equal(reg.mode, "ISOLATED");

  // Strict allowlist in ISOLATED mode (SEC-3)
  assert.equal(evaluateWardenToolAccess(reg, "send_message", {}, [ws], ws).decision, "allow");
  assert.equal(
    evaluateWardenToolAccess(
      reg,
      "call_mcp_tool",
      { ServerName: "yopo-warden_yopo-warden", ToolName: "warden_codex_dispatch" },
      [ws],
      ws
    ).decision,
    "allow"
  );
  // Other MCP servers MUST be denied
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
  // Unlisted built-ins AND warden_task_create (SEC-8) MUST be denied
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
    "swarm",
    "browser_subagent",
  ]) {
    const res = evaluateWardenToolAccess(reg, forbidden, { Path: finFile }, [ws], ws);
    assert.equal(res.decision, "deny", `Expected ${forbidden} to be denied`);
  }

  // Parent grants scoped read-only to backend/internal/mod_finance/**
  grantReadAccess(convId, { allowedPaths: ["backend/internal/mod_finance/**"], ttl: "10m" });
  const granted = getConversationAcl(convId);

  // Matches file inside dir AND the dir itself (SEC-6)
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
  // Outside granted scope denied
  assert.equal(evaluateWardenToolAccess(granted, "read_file", { Path: trdFile }, [ws], ws).decision, "deny");
  // Relative path with NO workspace/cwd fails closed (SEC-7)
  assert.equal(evaluateWardenToolAccess(granted, "read_file", { Path: "backend/internal/mod_finance/ledger.go" }, [], null).decision, "deny");
  // Shell still permanently denied during READ_ONLY grant
  assert.equal(evaluateWardenToolAccess(granted, "run_command", { CommandLine: "ls" }, [ws], ws).decision, "deny");

  // Lock reverts immediately
  lockWarden(convId);
  assert.equal(evaluateWardenToolAccess(getConversationAcl(convId), "read_file", { Path: finFile }, [ws], ws).decision, "deny");

  // macOS symlinked absolute glob (/tmp vs /private/tmp) works (ENG-14)
  assert.equal(matchesAllowedPath(finFile, [`${ws}/backend/internal/mod_finance/**`], [ws], ws), true);
});

test("Todo wall rejects duplicate taskId, blocks null/stale gates across Todos, supports parent-only waiver, and caps report fields (ENG-4, ENG-15)", () => {
  const todoWs = path.join(tmpRoot, "todo-ws");
  fs.mkdirSync(todoWs, { recursive: true });
  const task = createTask({
    taskId: "unique-task-1",
    goal: "Implement double-entry ledger",
    cwd: todoWs,
    todos: ["Write ledger core", "Write unit tests"],
  });

  // Duplicate taskId overwrite rejected (SEC-4)
  assert.throws(() => createTask({ taskId: "unique-task-1", goal: "clobber", cwd: todoWs }), /already exists/);

  const c1 = claimTodoItem(task.id);
  assert.equal(c1.todo.id, "T1");

  // Cannot pass T1 when NO gate has run yet (ENG-4 Bypass 1)
  assert.throws(() => recordTodoVerdict(task.id, "T1", "passed"), /no deterministic gate run recorded/);

  // Attach passing gate for T1 -> T1 passes
  attachGateReport(task.id, {
    allPassed: true,
    summary: "ALL 1 GATE(S) PASSED",
    checks: [{ name: "gate_cmd_1", ok: true, detail: "PASS" }],
    changedFiles: Array.from({ length: 80 }, (_, i) => `file_${i}.go`),
    outOfScopeFiles: [],
  });
  recordTodoVerdict(task.id, "T1", "passed");

  // Claim T2 -> stale gate from T1 MUST NOT allow T2 to pass without a new gate run (ENG-4 Bypass 2)
  claimTodoItem(task.id);
  assert.throws(() => recordTodoVerdict(task.id, "T2", "passed"), /no deterministic gate run recorded/);

  // Parent waiver allows T2 to pass
  grantParentWaiver(task.id, "T2", "Parent architect verified offline");
  recordTodoVerdict(task.id, "T2", "passed");

  // Delivery report caps changedFiles at 50 while preserving totalChangedFiles (ENG-15)
  const report = buildSanitizedReport(task.id, { summary: "Done." });
  assert.equal(report.status, "completed");
  assert.equal(report.totalChangedFiles, 80);
  assert.equal(report.changedFiles.length, 50);
});

test("Async gate runner catches git commit evasion, renames, symlink escapes, subdir cwd, ignores untouched baseline dirty files and deleted trash files, and fixes countLines (SEC-6, ENG-8, ENG-15)", async () => {
  const repo = path.join(tmpRoot, "repo-gates-v2");
  fs.mkdirSync(path.join(repo, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(repo, "backend/internal/mod_trade"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "init\n");
  fs.writeFileSync(path.join(repo, "backend/internal/mod_finance/utils.go"), "package finance\n");
  fs.writeFileSync(path.join(repo, "backend/internal/mod_trade/legacy.go"), "package trade\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  // Pre-existing dirty file outside allowedDirs BEFORE task creation -> must NOT poison gates!
  fs.writeFileSync(path.join(repo, "README.md"), "dirty before task\n");
  const baseline = await captureGitBaseline(path.join(repo, "backend"));

  // Exact 500-line file with trailing newline -> countLines must be 500 (not 501!)
  const exact500 = Array.from({ length: 500 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n";
  const okFile = path.join(repo, "backend/internal/mod_finance/ledger.go");
  fs.writeFileSync(okFile, exact500);
  assert.equal(countLines(okFile), 500);

  // Deleting legacy trash file utils.go should NOT trigger trash filename error
  fs.unlinkSync(path.join(repo, "backend/internal/mod_finance/utils.go"));

  // Run gates from SUBDIRECTORY cwd (`repo/backend`) — must resolve via repoRoot!
  const cleanReport = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    gateCommands: ["node -e 'process.exit(0)'"],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(cleanReport.allPassed, true, `Expected clean pass, got: ${JSON.stringify(cleanReport.checks)}`);

  // Now simulate Codex committing an out-of-scope edit (`git commit` evasion!) + rename into scope + symlink escape
  fs.writeFileSync(path.join(repo, "backend/internal/mod_trade/sneaky.go"), "package trade\n");
  execFileSync("git", ["add", "backend/internal/mod_trade/sneaky.go"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "codex sneaky commit"], { cwd: repo });
  fs.symlinkSync(
    path.join(repo, "backend/internal/mod_trade/legacy.go"),
    path.join(repo, "backend/internal/mod_finance/escape_link.go")
  );

  const caughtReport = await runDeterministicGates({
    cwd: path.join(repo, "backend"),
    allowedDirs: ["internal/mod_finance/**"],
    enableCharterChecks: true,
    gitBaseline: baseline,
  });
  assert.equal(caughtReport.allPassed, false);
  const scopeCheck = caughtReport.checks.find((c) => c.name === "scope_boundary");
  assert.equal(scopeCheck.ok, false);
  assert.match(scopeCheck.detail, /sneaky\.go/);
  assert.match(scopeCheck.detail, /SYMLINK ESCAPES/);

  // Non-git dir with allowedDirs must fail closed
  const nonGit = path.join(tmpRoot, "non-git-dir");
  fs.mkdirSync(nonGit, { recursive: true });
  const nonGitReport = await runDeterministicGates({
    cwd: nonGit,
    allowedDirs: ["mod_a/**"],
  });
  assert.equal(nonGitReport.allPassed, false);
});

test("Profile store honors --default, local_home model/effort, and atomic escaped API config.toml (ENG-9, SEC-7)", () => {
  addLocalHomeProfile("slot-1", path.join(tmpRoot, "codex-slot-1"), {
    model: "gpt-6.1-sol",
    effort: "high",
    setDefault: true,
  });
  assert.equal(getProfile(undefined).name, "slot-1");
  assert.equal(getProfile(undefined).model, "gpt-6.1-sol");

  process.env.TEST_CUSTOM_GATEWAY_KEY = "sk-test-1234567890abcdef";
  addApiProfile("gateway-1", {
    baseUrl: 'http://localhost:8080/v1',
    apiKeyEnv: "TEST_CUSTOM_GATEWAY_KEY",
    model: "gpt-6.2-sol",
    effort: "medium",
  });
  const cfg = buildCodexSpawnConfig("gateway-1");
  const toml = fs.readFileSync(path.join(cfg.profile.codexHome, "config.toml"), "utf8");
  assert.match(toml, /model_provider = "yopo_api"/);
  assert.match(toml, /base_url = "http:\/\/localhost:8080\/v1"/);
  assert.match(toml, /wire_api = "responses"/);
  assert.equal(cfg.env.YOPO_CODEX_API_KEY, "sk-test-1234567890abcdef");
});

test("Failure-mode precision & Codex prose code-block redaction (ENG-11, SEC-4)", () => {
  // Normal technical Chinese ("不等于") must NOT trigger RETRACTION_ESSAY
  const cleanFlags = detectFailureModes(
    {
      status: "completed",
      finalMessage: "修复了 a 不等于 b 时的边界条件，测试已通过。",
      fileChanges: [{ path: "mod_a/x.go" }],
      commands: [
        { command: "grep foo", exitCode: 1 }, // normal grep miss
        { command: "go test ./...", exitCode: 0 },
      ],
      toolCalls: [],
      declinedApprovals: [],
    },
    { expectCodeChanges: true, turnFileDeltaCount: 1, gatesAllPassed: true }
  );
  assert.equal(cleanFlags.length, 0);

  // Oversized >15-line fenced code block gets stripped from Codex prose
  const bigCode = "```go\n" + Array.from({ length: 25 }, (_, i) => `line${i}`).join("\n") + "\n```";
  const sanitized = sanitizeCodexProseForWarden(`Done:\n${bigCode}\nKey sk-1234567890abcdef1234`);
  assert.match(sanitized, /CODE_BLOCK_REDACTED: 26 lines/);
  assert.match(sanitized, /\[REDACTED_KEY\]/);
});

test("Protected control-plane cwd guard blocks stateDir, ~/.gemini, ~/.gemini/config, ~/.codex, PLUGIN_ROOT, home, and / while allowing project dirs (SEC-8)", () => {
  const home = os.homedir();
  const forbiddenCwds = [
    "/",
    home,
    path.join(home, ".gemini"),
    path.join(home, ".gemini", "config"),
    path.join(home, ".gemini", "config", "plugins", "yopo-warden"),
    path.join(home, ".codex"),
    getStateDir(),
    path.join(getStateDir(), "acl"),
    PLUGIN_ROOT,
  ];
  for (const bad of forbiddenCwds) {
    assert.throws(() => assertSafeTaskCwd(bad), /SECURITY_POLICY/, `Expected protected cwd '${bad}' to be rejected`);
    assert.throws(() => createTask({ goal: "bad", cwd: bad }), /SECURITY_POLICY/);
  }

  // Legitimate project directories (including sibling under ~/.gemini/antigravity/scratch) MUST be allowed
  const okTmp = path.join(tmpRoot, "legit-repo");
  fs.mkdirSync(okTmp, { recursive: true });
  assert.ok(assertSafeTaskCwd(okTmp));
  const okScratch = path.join(home, ".gemini", "antigravity", "scratch", "hardtech-research-app");
  assert.ok(assertSafeTaskCwd(okScratch));
});
