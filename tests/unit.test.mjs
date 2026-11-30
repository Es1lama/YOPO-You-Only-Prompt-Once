import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-unit-v10-"));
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
} = await import("../src/codex-client.mjs");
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

  // Missing fileEvidences MUST be rejected on v2 report!
  assert.throws(() => buildSanitizedReport(task.id, { summary: "Updated 2 files, tests pass." }), /EVIDENCE_REQUIRED/);

  // Partial fileEvidences (omitting ledger_test.go) MUST be rejected!
  assert.throws(
    () =>
      buildSanitizedReport(task.id, {
        summary: "Done.",
        fileEvidences: [
          {
            file: "ledger.go",
            whyChanged: "Missing balance check on posting",
            whatChanged: "Added PostEntry debit==credit validation",
            whyThisApproach: "Enforces invariant before DB commit",
            observedEffect: "go test ./internal/mod_finance passed (0.04s)",
          },
        ],
      }),
    /EVIDENCE_MISSING_FILES/
  );

  // Full 4-part evidence for all changed files succeeds!
  const report = buildSanitizedReport(task.id, {
    summary: "Completed ledger core and concurrency tests.",
    fileEvidences: [
      {
        file: "ledger.go",
        whyChanged: "Missing balance check on posting",
        whatChanged: "Added PostEntry debit==credit validation",
        whyThisApproach: "Enforces invariant before DB commit",
        observedEffect: "go test ./internal/mod_finance passed",
      },
      {
        file: "ledger_test.go",
        whyChanged: "Need unit & race coverage for PostEntry",
        whatChanged: "Added TestPostEntryUnbalanced and TestPostEntryConcurrent",
        whyThisApproach: "Table-driven + goroutine stress test catches races",
        observedEffect: "go test -race passed 2/2 tests",
      },
    ],
  });
  assert.equal(report.schema, "yopo-warden.delivery-report.v2");
  assert.equal(report.status, "completed");
  assert.equal(report.fileEvidences.length, 2);
});

test("Anti-Deception Session Log Auditor & Gate Test-Tampering Detector", async () => {
  // 1. Catches classic 5-line vague bragging
  const bragAudit = auditClaimAgainstSessionLog({
    turn: {
      finalMessage: "修改了 3 个文件，新增了 120 行代码。\n所有测试通过。",
      commands: [],
      fileChanges: [{ path: "a.go" }, { path: "b.go" }, { path: "c.go" }],
      declinedApprovals: [],
    },
    todoAttempt: 1,
    turnFileDeltaCount: 3,
    gateReport: { allPassed: true, testTamperingWarnings: [] },
  });
  const codes = new Set(bragAudit.issues.map((i) => i.code));
  assert.ok(codes.has("VAGUE_SUMMARY_DECEPTION"));
  assert.ok(codes.has("CLAIM_CONTRADICTS_SESSION_LOG"), "Claimed tests passed with 0 commands in Session Log!");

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
    todoAttempt: 3,
    turnFileDeltaCount: 2,
    gateReport: tamperReport,
  });
  const tCodes = new Set(tamperAudit.issues.map((i) => i.code));
  assert.ok(tCodes.has("TEST_TAMPERING_DETECTED"));
  assert.ok(tCodes.has("CONTEXT_ROT_RECOMMEND_FRESH_RESET"));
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

test("Local Port Web Dashboard HTTP security: DNS rebinding Host guard & CSRF token enforcement", async () => {
  const dash = createDashboardServer({ port: 0 });
  await new Promise((resolve) => dash.server.listen(0, "127.0.0.1", resolve));
  const port = dash.server.address().port;

  try {
    // 1. Evil Host header blocked over raw HTTP (DNS rebinding guard)
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: "127.0.0.1", port, path: "/api/overview", method: "GET", headers: { Host: "evil.example.com" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(badHostStatus, 403);

    // 2. Valid GET /api/overview works
    const okGet = await fetch(`http://127.0.0.1:${port}/api/overview`);
    assert.equal(okGet.status, 200);
    const overview = await okGet.json();
    assert.equal(overview.ok, true);

    // 3. Mutating POST without CSRF token blocked
    const noCsrf = await fetch(`http://127.0.0.1:${port}/api/agents/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: "dash-agent-1", mode: "ISOLATED" }),
    });
    assert.equal(noCsrf.status, 403);

    // 4. Mutating POST with valid CSRF token succeeds!
    const okPost = await fetch(`http://127.0.0.1:${port}/api/agents/configure`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Yopo-Csrf": dash.csrfToken,
      },
      body: JSON.stringify({
        conversationId: "dash-agent-1",
        mode: "ISOLATED",
        assignedProfile: "account-1",
        label: "Dashboard Warden",
      }),
    });
    assert.equal(okPost.status, 200);
    const postJson = await okPost.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.entry.mode, "ISOLATED");
    assert.equal(postJson.entry.assignedProfile, "account-1");

    // 5. Updating assignedProfile on a READ_ONLY agent preserves existing allowedPaths (V1-4)
    const roCreate = await fetch(`http://127.0.0.1:${port}/api/agents/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Yopo-Csrf": dash.csrfToken },
      body: JSON.stringify({
        conversationId: "dash-ro-agent",
        mode: "READ_ONLY",
        allowedPaths: ["pkg/mod_a/**"],
      }),
    });
    assert.equal(roCreate.status, 200);

    const roUpdateProf = await fetch(`http://127.0.0.1:${port}/api/agents/configure`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Yopo-Csrf": dash.csrfToken },
      body: JSON.stringify({
        conversationId: "dash-ro-agent",
        mode: "READ_ONLY",
        assignedProfile: "account-1",
      }),
    });
    assert.equal(roUpdateProf.status, 200);
    const roJson = await roUpdateProf.json();
    assert.deepEqual(roJson.entry.allowedPaths, ["pkg/mod_a/**"]);
    assert.equal(roJson.entry.assignedProfile, "account-1");
  } finally {
    dash.close();
  }
});
