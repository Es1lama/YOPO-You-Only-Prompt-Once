#!/usr/bin/env node
/**
 * Parent/Human-only CLI for creating immutable YOPO Warden tasks (with trusted shell
 * gateCommands, git baseline snapshot, and allowedDirs) and granting parent gate waivers.
 *
 * Security invariant: codex-warden subagents cannot run shell commands, so arbitrary shell
 * `gateCommands` and gate waivers are strictly authored by the Parent Agent or human.
 */

import path from "node:path";
import {
  createTask,
  listTasks,
  loadTask,
  grantParentWaiver,
} from "../src/task-store.mjs";
import { captureGitBaseline } from "../src/gate-runner.mjs";
import { assertSafeTaskCwd } from "../src/paths.mjs";
import { closePool, handleToolCall, resolveTaskSessionAdoption } from "../src/mcp-server.mjs";

function printHelp() {
  console.log(`yopo-task — Parent/Human-only task contract & gate waiver CLI

Usage:
  yopo-task create --goal "<goal>" [--cwd <dir>] [options]
    --adopt <session>         Session ID, prefix, latest, or keyword (supplies cwd when omitted)
    --mode <mode>             auto (default) | resume | fork
    --id <taskId>             Explicit task ID (fails if already exists)
    --profile <name>          Codex profile (defaults to configured defaultProfile)
    --model <id>              Optional Codex model override
    --effort <level>          Optional reasoning effort (low|medium|high|xhigh|max)
    --sandbox <mode>          workspace-write (default) | read-only | danger-full-access
    --allowed <glob>          Allowed dir/glob (repeatable or comma-separated)
    --gate <cmd>              Deterministic verification command (repeatable)
    --todo <title>            Serial Todo item (repeatable)
    --no-charter              Disable built-in charter static checks

  yopo-task sessions [--profile <name>] [--cwd <dir>] [--query <keyword>] [--limit 20] [--all]
  yopo-task takeover --session <id|latest|keyword> --goal "<goal>" [create options]
  yopo-task release <taskId>
  yopo-task list
  yopo-task status <taskId>
  yopo-task waive  <taskId> <todoId> --reason "<why>"
`);
}

function parseFlagsMulti(argv) {
  const positional = [];
  const flags = {};
  const multiKeys = new Set(["allowed", "gate", "todo"]);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        if (multiKeys.has(key)) {
          if (!Array.isArray(flags[key])) flags[key] = [];
          flags[key].push(next);
        } else {
          flags[key] = next;
        }
        i++;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseFlagsMulti(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "list") {
    console.log(JSON.stringify({ tasks: listTasks() }, null, 2));
    return;
  }

  if (cmd === "sessions") {
    const result = await handleToolCall("warden_list_sessions", {
      profile: flags.profile,
      cwd: flags.cwd,
      query: flags.query,
      limit: flags.limit === undefined ? undefined : Number(String(flags.limit)),
      includeArchived: Boolean(flags.all),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "release") {
    if (!positional[1]) throw new Error("Usage: yopo-task release <taskId>");
    const result = await handleToolCall("warden_release_session", { taskId: positional[1] });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "status") {
    const id = positional[1];
    if (!id) {
      console.error("Usage: yopo-task status <taskId>");
      process.exit(1);
    }
    console.log(JSON.stringify(loadTask(id), null, 2));
    return;
  }

  if (cmd === "waive") {
    const taskId = positional[1];
    const todoId = positional[2];
    if (!taskId || !todoId || !flags.reason) {
      console.error('Usage: yopo-task waive <taskId> <todoId> --reason "..."');
      process.exit(1);
    }
    const { todo } = grantParentWaiver(taskId, todoId, flags.reason);
    console.log(JSON.stringify({ ok: true, taskId, todoId: todo.id, parentWaiveReason: todo.parentWaiveReason }, null, 2));
    return;
  }

  if (cmd === "create" || cmd === "takeover") {
    const selector = cmd === "takeover" ? flags.session : flags.adopt;
    if (cmd === "takeover" && typeof selector !== "string") {
      throw new Error("takeover requires --session <id|latest|keyword>");
    }
    if (typeof flags.goal !== "string" || (!flags.cwd && selector === undefined)) {
      throw new Error('Provide --goal "<goal>" and either --cwd <dir> or a session selector.');
    }
    const allowedDirs = (flags.allowed || [])
      .flatMap((s) => String(s).split(","))
      .map((s) => s.trim())
      .filter(Boolean);
    const gateCommands = (flags.gate || []).map((s) => String(s).trim()).filter(Boolean);
    const todos = (flags.todo || []).map((s) => String(s).trim()).filter(Boolean);
    const adoption = selector === undefined ? {} : await resolveTaskSessionAdoption({
      profile: flags.profile,
      adoptThreadId: selector,
      cwd: flags.cwd,
    });
    const resolvedCwd = adoption.cwd || assertSafeTaskCwd(path.resolve(flags.cwd));
    const gitBaseline = await captureGitBaseline(resolvedCwd);

    const task = createTask({
      taskId: flags.id || undefined,
      goal: flags.goal,
      cwd: resolvedCwd,
      profile: flags.profile || null,
      model: flags.model || null,
      effort: flags.effort || null,
      sandbox: flags.sandbox || "workspace-write",
      allowedDirs,
      gateCommands,
      enableCharterChecks: !flags["no-charter"],
      todos,
      createdBy: "parent",
      gitBaseline,
      ...adoption,
      takeoverMode: flags.mode,
    });

    console.log(
      JSON.stringify(
        {
          ok: true,
          taskId: task.id,
          profile: task.profile,
          cwd: task.cwd,
          sandbox: task.sandbox,
          adoptedFromThreadId: task.adoptedFromThreadId,
          adoptedFromTitle: task.adoptedFromTitle,
          takeoverMode: task.takeoverMode,
          allowedDirs: task.allowedDirs,
          gateCommands: task.gateCommands,
          gitBaseline: {
            isGitRepo: Boolean(gitBaseline?.isGitRepo),
            baseHead: gitBaseline?.baseHead || null,
            baselineDirtyCount: Object.keys(gitBaseline?.dirtyHashes || {}).length,
          },
          todos: task.todos.map((t) => ({ id: t.id, title: t.title, status: t.status })),
        },
        null,
        2
      )
    );
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(closePool);
