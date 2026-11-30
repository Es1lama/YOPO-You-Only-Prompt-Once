import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-unit-"));
process.env.YOPO_WARDEN_STATE_DIR = path.join(tmpRoot, "state");

const {
  registerWarden,
  grantReadAccess,
  lockWarden,
  evaluateWardenToolAccess,
  getConversationAcl,
} = await import("../src/acl-store.mjs");
const {
  createTask,
  claimTodoItem,
  attachGateReport,
  recordTodoVerdict,
  buildSanitizedReport,
} = await import("../src/task-store.mjs");
const { runDeterministicGates } = await import("../src/gate-runner.mjs");
const { detectFailureModes } = await import("../src/codex-client.mjs");

test("ACL enforces ISOLATED by default, scoped READ_ONLY on parent grant, TTL expiry, and permanent write/exec deny", async () => {
  const ws = path.join(tmpRoot, "ws-acl");
  fs.mkdirSync(path.join(ws, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(ws, "backend/internal/mod_trade"), { recursive: true });
  fs.writeFileSync(path.join(ws, "backend/internal/mod_finance/ledger.go"), "package ledger\n");
  fs.writeFileSync(path.join(ws, "backend/internal/mod_trade/order.go"), "package trade\n");

  const convId = "warden-conv-001";
  const reg = registerWarden(convId, { parentConvId: "parent-001" });
  assert.equal(reg.mode, "ISOLATED");

  // Default isolated denies read_file and run_command
  const r1 = evaluateWardenToolAccess(
    reg,
    "read_file",
    { Path: path.join(ws, "backend/internal/mod_finance/ledger.go") },
    [ws],
    ws
  );
  assert.equal(r1.decision, "deny");
  assert.match(r1.reason, /YOPO_WARDEN_ISOLATED/);

  // Parent grants scoped read-only to mod_finance/**
  grantReadAccess(convId, { allowedPaths: ["backend/internal/mod_finance/**"], ttl: "10m" });
  const granted = getConversationAcl(convId);

  const r2 = evaluateWardenToolAccess(
    granted,
    "read_file",
    { Path: path.join(ws, "backend/internal/mod_finance/ledger.go") },
    [ws],
    ws
  );
  assert.equal(r2.decision, "allow");

  // Outside granted scope still denied
  const r3 = evaluateWardenToolAccess(
    granted,
    "read_file",
    { Path: path.join(ws, "backend/internal/mod_trade/order.go") },
    [ws],
    ws
  );
  assert.equal(r3.decision, "deny");
  assert.match(r3.reason, /YOPO_WARDEN_SCOPE_DENIED/);

  // Write/exec permanently denied even during READ_ONLY grant
  const r4 = evaluateWardenToolAccess(granted, "run_command", { CommandLine: "cat ledger.go" }, [ws], ws);
  assert.equal(r4.decision, "deny");
  assert.match(r4.reason, /YOPO_WARDEN_HARD_LOCK/);

  // Parent locks again -> immediately denied
  lockWarden(convId);
  const locked = getConversationAcl(convId);
  const r5 = evaluateWardenToolAccess(
    locked,
    "read_file",
    { Path: path.join(ws, "backend/internal/mod_finance/ledger.go") },
    [ws],
    ws
  );
  assert.equal(r5.decision, "deny");

  // Expired TTL auto-denies
  const expiredEntry = {
    ...granted,
    expiresAt: new Date(Date.now() - 5000).toISOString(),
  };
  const r6 = evaluateWardenToolAccess(
    expiredEntry,
    "read_file",
    { Path: path.join(ws, "backend/internal/mod_finance/ledger.go") },
    [ws],
    ws
  );
  assert.equal(r6.decision, "deny");
  assert.match(r6.reason, /expired/);
});

test("Todo wall enforces strict serial claiming and blocks passing when deterministic gates fail", () => {
  const task = createTask({
    goal: "Implement double-entry ledger",
    cwd: tmpRoot,
    todos: ["Write ledger core", "Write unit tests"],
  });

  const c1 = claimTodoItem(task.id);
  assert.equal(c1.todo.id, "T1");
  assert.equal(c1.todo.attempts, 1);

  // Attempting to claim T2 while T1 is in_progress must fail
  assert.throws(() => claimTodoItem(task.id, "T2"), /Serial Todo Wall violation/);

  // Attach failing gate -> marking passed must fail
  attachGateReport(task.id, { allPassed: false, summary: "1/1 FAILED", checks: [], changedFiles: [] });
  assert.throws(() => recordTodoVerdict(task.id, "T1", "passed"), /deterministic gates failed/);

  // Reject logs gap
  recordTodoVerdict(task.id, "T1", "rejected", { gapSummary: "Tests failed" });
  const c1Retry = claimTodoItem(task.id);
  assert.equal(c1Retry.todo.id, "T1");
  assert.equal(c1Retry.todo.attempts, 2);

  // Pass gates -> marking T1 passed succeeds -> T2 can be claimed
  attachGateReport(task.id, {
    allPassed: true,
    summary: "ALL 1 GATE(S) PASSED",
    checks: [{ name: "gate_cmd_1", ok: true, detail: "PASS" }],
    changedFiles: ["ledger.go"],
    outOfScopeFiles: [],
  });
  recordTodoVerdict(task.id, "T1", "passed");

  const c2 = claimTodoItem(task.id);
  assert.equal(c2.todo.id, "T2");
  recordTodoVerdict(task.id, "T2", "passed");

  const report = buildSanitizedReport(task.id, { summary: "Ledger implemented and verified." });
  assert.equal(report.schema, "yopo-warden.delivery-report.v1");
  assert.equal(report.status, "completed");
  assert.equal(report.progress.passed, 2);
});

test("Deterministic gate runner catches out-of-scope edits, trash filenames, line bloat, and Go cross-module imports", () => {
  const repo = path.join(tmpRoot, "repo-gates");
  fs.mkdirSync(path.join(repo, "backend/internal/mod_finance"), { recursive: true });
  fs.mkdirSync(path.join(repo, "backend/internal/mod_trade"), { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "init\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  // Create violations:
  // 1) out-of-scope edit in mod_trade
  fs.writeFileSync(path.join(repo, "backend/internal/mod_trade/bad.go"), "package trade\n");
  // 2) trash filename utils.go + cross-module import + >500 lines in mod_finance
  const bigGo =
    'package finance\nimport _ "app/backend/internal/mod_trade/sub"\n' +
    Array.from({ length: 505 }, (_, i) => `// line ${i}`).join("\n") +
    "\n";
  fs.writeFileSync(path.join(repo, "backend/internal/mod_finance/utils.go"), bigGo);

  const report = runDeterministicGates({
    cwd: repo,
    allowedDirs: ["backend/internal/mod_finance/**"],
    gateCommands: ["node -e 'process.exit(0)'"],
    enableCharterChecks: true,
  });

  assert.equal(report.allPassed, false);
  const byName = Object.fromEntries(report.checks.map((c) => [c.name, c]));
  assert.equal(byName.scope_boundary.ok, false);
  assert.equal(byName.charter_no_trash_filenames.ok, false);
  assert.equal(byName.charter_line_limits.ok, false);
  assert.equal(byName.charter_go_zero_cross_import.ok, false);
  assert.equal(byName.gate_cmd_1.ok, true);
});

test("YOPO failure-mode detector flags retraction essays, lazy stops, and GUI tool abuse", () => {
  const flags = detectFailureModes(
    {
      status: "completed",
      finalMessage: "你说的对，之前我全部撤回，没有坚实证据。",
      fileChanges: [],
      commands: [{ command: "go test", exitCode: 1 }],
      toolCalls: [{ name: "computer_use_click" }],
      declinedApprovals: [{ method: "applyPatchApproval", outOfScope: ["other.go"] }],
    },
    { expectCodeChanges: true }
  );
  const codes = new Set(flags.map((f) => f.code));
  assert.ok(codes.has("RETRACTION_ESSAY"));
  assert.ok(codes.has("EARLY_STOP_OR_LAZY"));
  assert.ok(codes.has("TOOL_ABUSE"));
  assert.ok(codes.has("FAILED_COMMANDS"));
  assert.ok(codes.has("OUT_OF_SCOPE_ATTEMPT"));
});
