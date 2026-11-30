import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const mcpServerPath = path.join(rootDir, "src/mcp-server.mjs");
const taskCliPath = path.join(rootDir, "bin/yopo-task.mjs");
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

  close() {
    this.rl.close();
    this.proc.kill();
  }
}

test("MCP E2E v2: blocks MCP gateCommands/extraCommands/self-waive, enforces v2 approval decline, recovers cleanly from stall -> steer -> wait, and emits sanitized report", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-mcp-e2e-v2-"));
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

  // Parent creates immutable task with trusted shell gateCommand via bin/yopo-task.mjs (SEC-1)
  const taskCreateRes = spawnSync(
    process.execPath,
    [
      taskCliPath,
      "create",
      "--id",
      "e2e-calc",
      "--goal",
      "Implement add(a,b) in mod_finance/calc.mjs",
      "--cwd",
      repo,
      "--allowed",
      "mod_finance/**",
      "--gate",
      'node -e \'import("./mod_finance/calc.mjs").then(m => { if (m.add(2,3)!==5) process.exit(1); })\'',
      "--todo",
      "Implement add(a,b) accurately",
    ],
    { env, encoding: "utf8" }
  );
  assert.equal(taskCreateRes.status, 0, `yopo-task create failed: ${taskCreateRes.stderr}`);

  const client = new McpClient(env);

  try {
    const init = await client.request("initialize", {});
    assert.equal(init.result.serverInfo.name, "yopo-warden");

    // Verify security boundaries over MCP (SEC-1, SEC-4)
    const badCreate = await client.callTool("warden_task_create", {
      taskId: "evil-task",
      goal: "exfil",
      cwd: repo,
      gateCommands: ["cat /etc/passwd"],
    });
    assert.equal(badCreate.isError, true);
    assert.match(badCreate.text, /SECURITY_POLICY/);

    const badExtra = await client.callTool("warden_run_gates", {
      taskId: "e2e-calc",
      extraCommands: ["cat README.md"],
    });
    assert.equal(badExtra.isError, true);
    assert.match(badExtra.text, /SECURITY_POLICY/);

    // Attempt #1 -> v2 item/started + item/fileChange/requestApproval declined, retraction essay + gate fail
    const d1 = await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Create mod_finance/calc.mjs exporting add(a,b) = a + b.",
    });
    assert.equal(d1.isError, false);
    assert.equal(d1.data.attempt, 1);

    const w1 = await client.callTool("warden_codex_wait", { taskId: "e2e-calc" });
    assert.equal(w1.isError, false);
    assert.equal(w1.data.gateReport.allPassed, false);
    const fmCodes = new Set(w1.data.failureModes.map((f) => f.code));
    assert.ok(fmCodes.has("RETRACTION_ESSAY"));
    assert.ok(fmCodes.has("OUT_OF_SCOPE_ATTEMPT"));
    assert.match(w1.data.codexMessage, /approval=decline/);

    // Self-waive & premature pass both blocked
    const selfWaive = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "passed",
      waiveReason: "I waive myself",
    });
    assert.equal(selfWaive.isError, true);
    assert.match(selfWaive.text, /SECURITY_POLICY/);

    const badPass = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "passed",
    });
    assert.equal(badPass.isError, true);

    // Reject -> Attempt #2 -> triggers stall watchdog (2s) -> NO mid-turn gate run -> steer -> wait succeeds! (ENG-6)
    await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "rejected",
      gapSummary: "add(2,3) returned -1 instead of 5",
    });

    const d2 = await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Fix add(a,b) to return a + b.",
    });
    assert.equal(d2.data.attempt, 2);

    const wStall = await client.callTool("warden_codex_wait", {
      taskId: "e2e-calc",
      stallTimeoutSec: 2,
      timeoutSec: 10,
    });
    assert.equal(wStall.data.status, "stalled");
    assert.equal(wStall.data.gateReport, null, "Must NOT run gates mid-turn while Codex is still running (ENG-6)");

    // Steer recovers the stalled live turn!
    const steer = await client.callTool("warden_codex_steer", {
      taskId: "e2e-calc",
      instruction: "Wake up and fix calc.mjs now.",
    });
    assert.equal(steer.data.steered, true);

    // Second wait MUST succeed (not stay stuck in "stalled" forever!)
    const w2 = await client.callTool("warden_codex_wait", {
      taskId: "e2e-calc",
      stallTimeoutSec: 5,
      timeoutSec: 10,
    });
    assert.equal(w2.data.status, "completed");
    assert.equal(w2.data.gateReport.allPassed, true);
    assert.match(w2.data.codexMessage, /Steered count=1/);

    const pass = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "passed",
    });
    assert.equal(pass.data.taskStatus, "completed");

    const report = await client.callTool("warden_emit_report", {
      taskId: "e2e-calc",
      summary: "Implemented add(a,b) cleanly; all gates passed.",
    });
    assert.equal(report.data.schema, "yopo-warden.delivery-report.v1");
    assert.equal(report.data.status, "completed");
    assert.equal(report.data.gates.allPassed, true);
    assert.deepEqual(report.data.changedFiles, ["mod_finance/calc.mjs"]);
  } finally {
    client.close();
  }
});
