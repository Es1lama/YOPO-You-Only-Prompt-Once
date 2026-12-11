#!/usr/bin/env node
/**
 * YOPO Codex CLI Bridge (`bin/yopo-codex.mjs`)
 *
 * Bridges native `/swarm` workers (which do not inherit user MCP servers or hooks)
 * and any terminal agent into the YOPO Warden engine:
 * - `supervise <taskId>` : runs a real `PreToolUse`-isolated `agy --agent codex-warden` supervisor
 * - `status|run|followup|log|reset|verdict|report` : direct zero-hop CLI access to the same engine
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { handleToolCall, closePool } from "../src/mcp-server.mjs";
import { loadTask } from "../src/task-store.mjs";

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        if (flags[key] === undefined) flags[key] = next;
        else if (Array.isArray(flags[key])) flags[key].push(next);
        else flags[key] = [flags[key], next];
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function resolveAgyBin() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const localAgy = path.join(os.homedir(), ".local", "bin", "agy");
  if (fs.existsSync(localAgy)) return localAgy;
  return "agy";
}

function runSupervise(taskId, flags) {
  const task = loadTask(taskId);
  const agyBin = resolveAgyBin();
  const model = String(flags.model || process.env.YOPO_WARDEN_SUPERVISE_MODEL || "gemini-4-neon-low");
  const timeout = String(flags.timeout || "5m");
  const extraBrief = typeof flags.brief === "string" && flags.brief.trim() ? `\n${flags.brief.trim()}` : "";

  const prompt = [
    `[YOPO_WARDEN_SESSION task=${taskId}]`,
    `Supervise pre-created YOPO task '${taskId}' using yopo-warden MCP tools (warden_task_status -> warden_codex_dispatch -> warden_codex_wait -> optional warden_codex_followup / warden_read_session_log / warden_codex_fresh_reset -> warden_todo_verdict -> warden_emit_report).`,
    `Speak directly to Codex in first/second person using plain, exact words. Never leak internal IDs (taskId, T1/T2), gate regex/byte checks, or third-person 'the user' middleman phrasing into Codex prompts or deliverables; cross-examine vague or imprecise output by questioning its meaning and logic instead of spoon-feeding replacement sentences.${extraBrief}`,
  ].join("\n");

  const args = [
    "--agent",
    "codex-warden",
    "--output-format",
    "json",
    "--dangerously-skip-permissions",
    ...(model ? ["--model", model] : []),
    "--print-timeout",
    timeout,
    `--print=${prompt}`,
  ];

  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = spawnSync(agyBin, args, {
      cwd: task.cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });
    if (res.error) {
      throw new Error(`Failed to launch '${agyBin}': ${res.error.message}`);
    }
    const combinedErr = `${res.stderr || ""}\n${res.stdout || ""}`;
    if (
      res.status !== 0 &&
      attempt === 0 &&
      /Eligibility check failed|EOF|ECONNRESET|not recognized as a known model/i.test(combinedErr)
    ) {
      continue;
    }
    break;
  }

  let parsed = null;
  const outText = (res.stdout || "").trim();
  try {
    parsed = JSON.parse(outText);
  } catch {
    const lines = outText.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        parsed = JSON.parse(lines[i]);
        break;
      } catch {
        // continue
      }
    }
  }

  const updatedTask = loadTask(taskId);
  return {
    ok: res.status === 0 && (!parsed?.status || parsed.status === "SUCCESS"),
    exitCode: res.status,
    taskId,
    wardenConversationId: parsed?.conversation_id || null,
    taskStatus: updatedTask.status,
    lastGateAllPassed: updatedTask.lastGateReport?.allPassed ?? null,
    response: parsed?.response || outText.slice(0, 4000),
    stderr: res.status === 0 ? undefined : (res.stderr || "").trim().slice(0, 1000),
  };
}

function usage() {
  return [
    "Usage: yopo-codex.mjs <command> <taskId> [options]",
    "Commands:",
    "  supervise <taskId> [--brief '...'] [--model gemini-4-neon-low] [--timeout 5m]",
    "  status [taskId]",
    "  sessions [--profile <name>] [--cwd <dir>] [--query <keyword>] [--limit 20] [--all]",
    "  context <threadIdOrTaskId> [--profile <name>] [--max-turns <count>]",
    "  release <taskId>",
    "  run <taskId> --instruction '...' [--todo T1] [--model ...] [--effort low|medium|high] [--fresh]",
    "  followup <taskId> --question '...' [--timeout 180]",
    "  log <taskId> [--limit 3]",
    "  reset <taskId> --reason '...' [--pitfall '...'] [--revert]",
    "  verdict <taskId> --verdict passed|rejected|blocked [--todo T1] [--reason '...'] [--next '...']",
    "  report <taskId> --summary '...'",
  ].join("\n");
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const taskId = pos[1] || flags.task || flags.id;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(usage() + "\n");
    return;
  }

  let result;
  if (cmd === "supervise") {
    if (!taskId) throw new Error("supervise requires <taskId>");
    result = runSupervise(taskId, flags);
  } else if (cmd === "status") {
    result = await handleToolCall("warden_task_status", taskId ? { taskId } : {});
  } else if (cmd === "sessions") {
    result = await handleToolCall("warden_list_sessions", {
      profile: flags.profile,
      cwd: flags.cwd,
      query: flags.query,
      limit: flags.limit === undefined ? undefined : Number(String(flags.limit)),
      includeArchived: Boolean(flags.all),
    });
  } else if (cmd === "context") {
    if (!taskId) throw new Error("context requires <threadIdOrTaskId>");
    let target = { threadId: taskId };
    try {
      loadTask(taskId);
      target = { taskId };
    } catch (err) {
      if (err.message !== `Task not found: ${taskId}`) throw err;
    }
    result = await handleToolCall("warden_read_session_context", {
      ...target,
      profile: flags.profile,
      maxTurns: flags["max-turns"] === undefined ? undefined : Number(String(flags["max-turns"])),
    });
  } else if (cmd === "release") {
    if (!taskId) throw new Error("release requires <taskId>");
    result = await handleToolCall("warden_release_session", { taskId });
  } else if (cmd === "run" || cmd === "dispatch") {
    if (!taskId) throw new Error(`${cmd} requires <taskId>`);
    if (!flags.instruction) throw new Error(`${cmd} requires --instruction`);
    const dispatched = await handleToolCall("warden_codex_dispatch", {
      taskId,
      todoId: flags.todo || undefined,
      instruction: String(flags.instruction),
      model: flags.model ? String(flags.model) : undefined,
      effort: flags.effort ? String(flags.effort) : undefined,
      freshThread: Boolean(flags.fresh),
    });
    const waited = await handleToolCall("warden_codex_wait", {
      taskId,
      timeoutSec: flags.timeout ? Number(flags.timeout) : undefined,
      runGates: flags["no-gates"] ? false : true,
    });
    result = { ...waited, profile: dispatched.profile, dispatched: true };
  } else if (cmd === "followup") {
    if (!taskId) throw new Error("followup requires <taskId>");
    if (!flags.question) throw new Error("followup requires --question");
    result = await handleToolCall("warden_codex_followup", {
      taskId,
      question: String(flags.question),
      timeoutSec: flags.timeout ? Number(flags.timeout) : undefined,
      freshThread: Boolean(flags.fresh),
    });
  } else if (cmd === "log") {
    if (!taskId) throw new Error("log requires <taskId>");
    result = await handleToolCall("warden_read_session_log", {
      taskId,
      limit: flags.limit ? Number(flags.limit) : 3,
    });
  } else if (cmd === "reset") {
    if (!taskId) throw new Error("reset requires <taskId>");
    const pitfalls = flags.pitfall
      ? Array.isArray(flags.pitfall)
        ? flags.pitfall
        : [String(flags.pitfall)]
      : undefined;
    result = await handleToolCall("warden_codex_fresh_reset", {
      taskId,
      reason: flags.reason ? String(flags.reason) : "Clean-slate session reset via yopo-codex CLI",
      pitfallsToAvoid: pitfalls,
      revertUncommittedInScope: Boolean(flags.revert),
    });
  } else if (cmd === "verdict") {
    if (!taskId) throw new Error("verdict requires <taskId>");
    if (!flags.verdict) throw new Error("verdict requires --verdict passed|rejected|blocked");
    result = await handleToolCall("warden_todo_verdict", {
      taskId,
      todoId: flags.todo || undefined,
      verdict: String(flags.verdict),
      gapSummary: flags.reason ? String(flags.reason) : undefined,
      nextInstruction: flags.next ? String(flags.next) : undefined,
      blockerReason: flags.verdict === "blocked" && flags.reason ? String(flags.reason) : undefined,
    });
  } else if (cmd === "report") {
    if (!taskId) throw new Error("report requires <taskId>");
    if (!flags.summary) throw new Error("report requires --summary");
    result = await handleToolCall("warden_emit_report", {
      taskId,
      summary: String(flags.summary),
    });
  } else {
    throw new Error(`Unknown command '${cmd}'.\n${usage()}`);
  }

  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

main()
  .catch((err) => {
    process.stderr.write(`Error: ${err.message}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      closePool();
    } catch {
      // ignore
    }
  });
