import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const hookScript = path.join(rootDir, "hooks/warden-guard.mjs");
const aclCli = path.join(rootDir, "bin/yopo-acl.mjs");

function runHook(payload, stateDir) {
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, YOPO_WARDEN_STATE_DIR: stateDir },
  });
  assert.equal(res.status, 0, `Hook failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
}

function runAcl(args, stateDir) {
  const res = spawnSync(process.execPath, [aclCli, ...args], {
    encoding: "utf8",
    env: { ...process.env, YOPO_WARDEN_STATE_DIR: stateDir },
  });
  assert.equal(res.status, 0, `ACL CLI failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
}

test("Hook E2E: auto-tags invoke_subagent, isolates warden, leaves parent/normal subagents untouched, supports parent grant/lock and Stop gap-loop", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-hook-e2e-"));
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "workspace");
  fs.mkdirSync(path.join(ws, "mod_a"), { recursive: true });
  fs.mkdirSync(path.join(ws, "mod_b"), { recursive: true });
  const fileA = path.join(ws, "mod_a/a.go");
  const fileB = path.join(ws, "mod_b/b.go");
  fs.writeFileSync(fileA, "package a\n");
  fs.writeFileSync(fileB, "package b\n");

  // 1. PreToolUse on invoke_subagent(codex-warden) auto-injects marker via overwrite
  const invokeRes = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "codex-warden", Role: "Codex Warden", Prompt: "Build mod_a" },
      },
    },
    stateDir
  );
  assert.equal(invokeRes.decision, "allow");
  assert.match(invokeRes.overwrite.Prompt, /^\[YOPO_WARDEN_SESSION\]/);

  // 2. Parent transcript (step 0 = USER_INPUT) -> read_file allowed
  const parentTranscript = path.join(tmp, "parent.jsonl");
  fs.writeFileSync(
    parentTranscript,
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Do work" }) + "\n"
  );
  const parentRead = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(parentRead.decision, "allow");

  // 3. Normal subagent (step 0 = SYSTEM_MESSAGE without marker) -> read_file allowed
  const normalTranscript = path.join(tmp, "normal-sub.jsonl");
  fs.writeFileSync(
    normalTranscript,
    JSON.stringify({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=parent-1 content=Research mod_a",
    }) + "\n"
  );
  const normalRead = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "normal-sub-1",
      transcriptPath: normalTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(normalRead.decision, "allow");

  // 4. Warden subagent (step 0 = SYSTEM_MESSAGE with [YOPO_WARDEN_SESSION]) -> HARD DENIED
  const wardenTranscript = path.join(tmp, "warden-sub.jsonl");
  fs.writeFileSync(
    wardenTranscript,
    JSON.stringify({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=parent-1 content=[YOPO_WARDEN_SESSION] Supervise Codex on mod_a",
    }) + "\n"
  );
  const wardenRead1 = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(wardenRead1.decision, "deny");
  assert.match(wardenRead1.reason, /YOPO_WARDEN_ISOLATED/);

  // 5. Parent grants mod_a/** via yopo-acl CLI -> fileA allowed, fileB still denied, run_command still denied
  runAcl(["grant", "warden-sub-1", "--paths", "mod_a/**", "--ttl", "10m"], stateDir);

  const wardenReadA = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(wardenReadA.decision, "allow");

  const wardenReadB = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileB } },
    },
    stateDir
  );
  assert.equal(wardenReadB.decision, "deny");

  const wardenExec = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "run_command", args: { CommandLine: "cat mod_b/b.go" } },
    },
    stateDir
  );
  assert.equal(wardenExec.decision, "deny");

  // 6. Parent locks again -> fileA denied again
  runAcl(["lock", "warden-sub-1"], stateDir);
  const wardenReadAfterLock = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(wardenReadAfterLock.decision, "deny");

  // 7. Stop hook blocks early stop when warden has an active task with unfinished Todo items
  process.env.YOPO_WARDEN_STATE_DIR = stateDir;
  const { createTask } = await import("../src/task-store.mjs");
  createTask({
    taskId: "task-stop-test",
    goal: "Finish mod_a",
    cwd: ws,
    wardenConvId: "warden-sub-1",
    todos: ["Step 1", "Step 2"],
  });

  const stopRes = runHook(
    {
      hookEventName: "Stop",
      conversationId: "warden-sub-1",
      transcriptPath: wardenTranscript,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    },
    stateDir
  );
  assert.equal(stopRes.decision, "continue");
  assert.match(stopRes.reason, /YOPO_GAP_LOOP/);
});
