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

  close() {
    this.rl.close();
    this.proc.kill();
  }
}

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

    // Warden inspects Codex's real Session Log via `warden_read_session_log`!
    const slog = await client.callTool("warden_read_session_log", { taskId: "e2e-calc", limit: 5 });
    assert.equal(slog.isError, false);
    assert.equal(slog.data.turnCountReturned, 2);
    const lastTurnLog = slog.data.sessionLogs[1];
    assert.equal(lastTurnLog.commands.length, 1);
    assert.match(lastTurnLog.commands[0].outputSnippet, /add\(2,3\)=5 OK/);
    assert.equal(lastTurnLog.reasoningLog.length, 1);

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

    // Vague report WITHOUT fileEvidences MUST be rejected!
    const badReport = await client.callTool("warden_emit_report", {
      taskId: "e2e-calc",
      summary: "Modified 1 file, all tests pass.",
    });
    assert.equal(badReport.isError, true);
    assert.match(badReport.text, /EVIDENCE_REQUIRED/);

    // Full 4-part causal evidence report succeeds!
    const goodReport = await client.callTool("warden_emit_report", {
      taskId: "e2e-calc",
      summary: "Implemented add(a,b) and mul(a,b) with verified gates and fresh session reset.",
      fileEvidences: [
        {
          file: "mod_finance/calc.mjs",
          whyChanged: "Module needed exported add(a,b) and mul(a,b) arithmetic functions.",
          whatChanged: "Exported const add = (a, b) => a + b and const mul = (a, b) => a * b.",
          whyThisApproach: "Pure ES module functions with zero side effects match contract.",
          observedEffect: "Gate command and Session Log node checks exited 0 (add(2,3)=5, mul(3,4)=12).",
          sessionTurnId: w3.data.turnId,
        },
      ],
    });
    assert.equal(goodReport.isError, false);
    assert.equal(goodReport.data.schema, "yopo-warden.delivery-report.v2");
    assert.equal(goodReport.data.sessionResetsUsed, 1);
    assert.equal(goodReport.data.fileEvidences.length, 1);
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
    assert.equal(waited.data.sessionLogDigest.declinedOutOfScopeEdits.length, 1);
    assert.equal(fs.existsSync(path.join(repo, "forbidden/evil.js")), false);
  } finally {
    client.close();
    apiServer.closeAllConnections?.();
    apiServer.close();
  }
});
