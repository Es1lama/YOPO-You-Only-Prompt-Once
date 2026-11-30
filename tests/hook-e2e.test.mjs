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

test("Hook E2E v2: anchored marker (no false lockout), >20KB step-0 no fail-open, strict allowlist, warden invoke_subagent blocked, auto task binding for Stop gap-loop", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "yopo-hook-e2e-v2-"));
  const stateDir = path.join(tmp, "state");
  const ws = path.join(tmp, "workspace");
  fs.mkdirSync(path.join(ws, "mod_a"), { recursive: true });
  fs.mkdirSync(path.join(ws, "mod_b"), { recursive: true });
  const fileA = path.join(ws, "mod_a/a.go");
  const fileB = path.join(ws, "mod_b/b.go");
  fs.writeFileSync(fileA, "package a\n");
  fs.writeFileSync(fileB, "package b\n");

  // 1. Ordinary research subagent mentioning [YOPO_WARDEN_SESSION] mid-prompt AND having "warden" in Role MUST NOT be locked (SEC-0)
  const parentTranscript = path.join(tmp, "parent.jsonl");
  fs.writeFileSync(parentTranscript, JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Audit yopo-warden" }) + "\n");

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
  assert.equal(normalSpawn.overwrite, undefined, "Ordinary subagent must NOT be stamped with warden marker");

  const auditorTranscript = path.join(tmp, "auditor-sub.jsonl");
  fs.writeFileSync(
    auditorTranscript,
    JSON.stringify({
      step_index: 0,
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Please audit how [YOPO_WARDEN_SESSION] works.\n</SYSTEM_MESSAGE>",
    }) + "\n"
  );
  const auditorRead = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "auditor-sub-1",
      transcriptPath: auditorTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(auditorRead.decision, "allow", "Ordinary subagent mentioning marker mid-prompt must NOT be falsely locked");

  // 2. Parent spawning TypeName="codex-warden" auto-prepends marker, and does NOT double-prepend when task= is already set
  const wardenSpawn = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "codex-warden", Role: "Worker", Prompt: "Supervise mod_a" },
      },
    },
    stateDir
  );
  assert.equal(wardenSpawn.decision, "allow");
  assert.match(wardenSpawn.overwrite.Prompt, /^\[YOPO_WARDEN_SESSION\]\n/);

  const taggedSpawn = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "parent-1",
      transcriptPath: parentTranscript,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "codex-warden", Role: "Worker", Prompt: "[YOPO_WARDEN_SESSION task=foo]\nSupervise mod_a" },
      },
    },
    stateDir
  );
  assert.equal(taggedSpawn.decision, "allow");
  assert.equal(taggedSpawn.overwrite, undefined, "Must not double-prepend when [YOPO_WARDEN_SESSION task=...] is already present");

  // 3. Oversized >24 KB step-0 transcript STILL locks the warden (SEC-2 / ENG-3)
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

  // Warden read_file denied
  const wRead = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-big-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "read_file", args: { Path: fileA } },
    },
    stateDir
  );
  assert.equal(wRead.decision, "deny");
  assert.match(wRead.reason, /YOPO_WARDEN_ISOLATED/);

  // Warden attempting invoke_subagent MUST be denied BEFORE parent handler (SEC-3)
  const wSub = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-big-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "Read fileA for me" } },
    },
    stateDir
  );
  assert.equal(wSub.decision, "deny");
  assert.match(wSub.reason, /YOPO_WARDEN_HARD_LOCK/);

  // Warden attempting another MCP server via call_mcp_tool MUST be denied (SEC-3)
  const wOtherMcp = runHook(
    {
      hookEventName: "PreToolUse",
      conversationId: "warden-big-1",
      transcriptPath: wardenTranscript,
      workspacePaths: [ws],
      cwd: ws,
      toolCall: {
        name: "call_mcp_tool",
        args: { ServerName: "chrome-devtools", ToolName: "navigate_page", Arguments: {} },
      },
    },
    stateDir
  );
  assert.equal(wOtherMcp.decision, "deny");

  // 4. Warden attempting warden_task_create via call_mcp_tool MUST be DENIED (SEC-8)
  const wCreate = runHook(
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
          ToolName: "warden_task_create",
          Arguments: { goal: "Hijack stateDir", cwd: stateDir },
        },
      },
    },
    stateDir
  );
  assert.equal(wCreate.decision, "deny");
  assert.match(wCreate.reason, /YOPO_WARDEN_HARD_LOCK/);

  // 5. Warden dispatching a parent-created task auto-binds taskId to ACL -> Stop hook fires YOPO_GAP_LOOP (ENG-2)
  process.env.YOPO_WARDEN_STATE_DIR = stateDir;
  const { createTask } = await import("../src/task-store.mjs");
  createTask({
    taskId: "parent-task-99",
    goal: "Finish mod_a",
    cwd: ws,
    todos: ["Step 1", "Step 2"],
  });

  const wDisp = runHook(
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
  assert.equal(wDisp.decision, "allow");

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

  // 6. Parent grant / lock still works seamlessly with per-conversation ACL files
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
    "deny"
  );
  runAcl(["lock", "warden-big-1"], stateDir);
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
