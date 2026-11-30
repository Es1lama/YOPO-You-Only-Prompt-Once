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

test("Hook E2E v1.0: Single/Subagent/run_workflow/Swarm isolation, anchored markers, Stop gap-loop, and Per-Agent UNRESTRICTED toggle", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-hook-e2e-v10-"));
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "workspace");
  fs.mkdirSync(path.join(ws, "mod_a"), { recursive: true });
  fs.mkdirSync(path.join(ws, "mod_b"), { recursive: true });
  const fileA = path.join(ws, "mod_a/a.go");
  const fileB = path.join(ws, "mod_b/b.go");
  fs.writeFileSync(fileA, "package a\n");
  fs.writeFileSync(fileB, "package b\n");

  const parentTranscript = path.join(tmp, "parent.jsonl");
  fs.writeFileSync(parentTranscript, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Audit yopo-warden" }) + "\n");

  // 1. Ordinary research subagent mentioning [YOPO_WARDEN_SESSION] mid-prompt MUST NOT be locked
  const normalSpawn = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "research", Role: "Audit yopo-warden", Prompt: "Check [YOPO_WARDEN_SESSION] logic." },
      },
    },
    stateDir
  );
  assert.equal(normalSpawn.decision, "allow");
  assert.equal(normalSpawn.overwrite, undefined);

  // 2. Native /swarm integration: `swarm(add, name="codex-warden-m1")` auto-stamps brief, while normal worker is untouched!
  const swarmWardenSpawn = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "codex-warden-m1", brief: "Supervise module M1 via task m1" },
      },
    },
    stateDir
  );
  assert.equal(swarmWardenSpawn.decision, "allow");
  assert.match(swarmWardenSpawn.overwrite.brief, /^\[YOPO_WARDEN_SESSION\]\n/);

  const swarmNormalSpawn = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "ui-reviewer", brief: "Review UI layout" },
      },
    },
    stateDir
  );
  assert.equal(swarmNormalSpawn.decision, "allow");
  assert.equal(swarmNormalSpawn.overwrite, undefined);

  // 3. Python `run_workflow` integration: step-0 USER_INPUT with `[YOPO_WARDEN_SESSION]` locks read_file while allowing `finish`!
  const workflowTranscript = path.join(tmp, "workflow-warden.jsonl");
  fs.writeFileSync(
    workflowTranscript,
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      content: "[YOPO_WARDEN_SESSION]\nRun task m1 and return structured result.",
    }) + "\n"
  );
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "wf-warden-1",
        transcriptPath: workflowTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "read_file", args: { Path: fileA } },
      },
      stateDir
    ).decision,
    "deny"
  );
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "wf-warden-1",
        transcriptPath: workflowTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "finish", args: { status: "done" } },
      },
      stateDir
    ).decision,
    "allow"
  );

  // 4. Oversized >24 KB step-0 subagent transcript STILL locks the warden + blocks subagent/other-MCP/task_create
  const bigPrompt = `[YOPO_WARDEN_SESSION]\nContract:\n${"X".repeat(25_000)}`;
  const wardenTranscript = path.join(tmp, "warden-big.jsonl");
  fs.writeFileSync(
    wardenTranscript,
    JSON.stringify({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      content: `[Message] sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=${bigPrompt}\n</SYSTEM_MESSAGE>`,
    }) + "\n"
  );

  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "read_file", args: { Path: fileA } },
      },
      stateDir
    ).decision,
    "deny"
  );
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "Read fileA" } },
      },
      stateDir
    ).decision,
    "deny"
  );
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "yopo-warden_yopo-warden", ToolName: "warden_read_session_log", Arguments: { taskId: "t1" } },
        },
      },
      stateDir
    ).decision,
    "allow"
  );

  // 5. Auto-binds taskId -> Stop hook fires YOPO_GAP_LOOP
  process.env.YOPO_WARDEN_STATE_DIR = stateDir;
  const { createTask } = await import("../src/task-store.mjs");
  createTask({
    taskId: "parent-task-99",
    goal: "Finish mod_a",
    cwd: ws,
    todos: ["Step 1", "Step 2"],
  });

  runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-big-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "yopo-warden_yopo-warden",
          ToolName: "warden_codex_dispatch",
          Arguments: { taskId: "parent-task-99", instruction: "Do step 1" },
        },
      },
    },
    stateDir
  );

  const stopRes = runHook(
    {
      hookEventName: "Stop",
      conversationId: "warden-big-1",
      transcriptPath: wardenTranscript,
      terminationReason: "NO_TOOL_CALL",
      continuationActive: false,
    },
    stateDir
  );
  assert.equal(stopRes.decision, "continue");
  assert.match(stopRes.reason, /YOPO_GAP_LOOP/);

  // 6. Per-Agent Autonomous Config via CLI: READ_ONLY -> UNRESTRICTED -> ISOLATED
  runAcl(["grant", "warden-big-1", "--paths", "mod_a/**", "--ttl", "5m"], stateDir);
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "read_file", args: { Path: fileA } },
      },
      stateDir
    ).decision,
    "allow"
  );

  runAcl(["config", "warden-big-1", "--mode", "UNRESTRICTED", "--profile", "account-3"], stateDir);
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "read_file", args: { Path: fileB } },
      },
      stateDir
    ).decision,
    "allow"
  );

  runAcl(["config", "warden-big-1", "--mode", "ISOLATED"], stateDir);
  assert.equal(
    runHook(
      {
        hookEventName: "PreToolUse",
        conversationId: "warden-big-1",
        transcriptPath: wardenTranscript,
        workspacePaths: [ws],
        cwd: ws,
        toolCall: { name: "read_file", args: { Path: fileA } },
      },
      stateDir
    ).decision,
    "deny"
  );
});
