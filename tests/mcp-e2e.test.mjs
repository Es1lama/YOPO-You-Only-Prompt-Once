import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const mcpServerPath = path.join(rootDir, "src/mcp-server.mjs");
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

test("MCP E2E: full gap-loop (dispatch -> out-of-scope decline + failure modes + gate fail -> reject -> steer -> gate pass -> sanitized report)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-mcp-e2e-"));
  const stateDir = path.join(tmp, "state");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "repo\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  const client = new McpClient({
    ...process.env,
    YOPO_WARDEN_STATE_DIR: stateDir,
    YOPO_CODEX_BIN: process.execPath,
    YOPO_CODEX_APP_SERVER_ARGS: JSON.stringify([mockCodexPath]),
  });

  try {
    // 1. Initialize & verify NO ACL mutation tools are exposed to warden
    const init = await client.request("initialize", {});
    assert.equal(init.result.serverInfo.name, "yopo-warden");

    const listed = await client.request("tools/list", {});
    const toolNames = listed.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("warden_codex_dispatch"));
    assert.ok(toolNames.includes("warden_codex_steer"));
    assert.ok(!toolNames.some((n) => /acl|grant|unlock/i.test(n)), "ACL mutation must never be exposed via MCP");

    // 2. Create task with deterministic gate command
    const created = await client.callTool("warden_task_create", {
      taskId: "e2e-calc",
      goal: "Implement add(a,b) in mod_finance/calc.mjs",
      cwd: repo,
      allowedDirs: ["mod_finance/**"],
      gateCommands: ["node -e 'import(\"./mod_finance/calc.mjs\").then(m => { if (m.add(2,3)!==5) process.exit(1); })'"],
      todos: ["Implement add(a,b) accurately"],
    });
    assert.equal(created.isError, false);
    assert.equal(created.data.taskId, "e2e-calc");

    // 3. Dispatch attempt #1 -> mock Codex fails test, tries out-of-scope edit, emits retraction essay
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

    // 4. Trying to mark passed when gate failed must error
    const badPass = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "passed",
    });
    assert.equal(badPass.isError, true);

    // 5. Reject and run rework attempt #2 with mid-turn steer
    const rej = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "rejected",
      gapSummary: "add(2,3) returned -1 instead of 5",
    });
    assert.equal(rej.isError, false);

    const d2 = await client.callTool("warden_codex_dispatch", {
      taskId: "e2e-calc",
      instruction: "Fix add(a,b) to return a + b.",
    });
    assert.equal(d2.data.attempt, 2);

    const steer = await client.callTool("warden_codex_steer", {
      taskId: "e2e-calc",
      instruction: "Keep calc.mjs minimal and pure.",
    });
    assert.equal(steer.isError, false);
    assert.equal(steer.data.steered, true);

    const w2 = await client.callTool("warden_codex_wait", { taskId: "e2e-calc" });
    assert.equal(w2.isError, false);
    assert.equal(w2.data.gateReport.allPassed, true);
    assert.match(w2.data.codexMessage, /Steered count=1/);

    // 6. Mark passed & emit sanitized delivery report
    const pass = await client.callTool("warden_todo_verdict", {
      taskId: "e2e-calc",
      verdict: "passed",
    });
    assert.equal(pass.data.taskStatus, "completed");

    const report = await client.callTool("warden_emit_report", {
      taskId: "e2e-calc",
      summary: "Implemented add(a,b) in mod_finance/calc.mjs; all deterministic gates passed.",
    });
    assert.equal(report.data.schema, "yopo-warden.delivery-report.v1");
    assert.equal(report.data.status, "completed");
    assert.equal(report.data.gates.allPassed, true);
    assert.deepEqual(report.data.changedFiles, ["mod_finance/calc.mjs"]);
  } finally {
    client.close();
  }
});
