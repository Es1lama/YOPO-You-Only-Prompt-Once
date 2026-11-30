#!/usr/bin/env node
/**
 * Parent/Human-only CLI for dynamically toggling codex-warden file-read isolation.
 *
 * Security invariant: codex-warden subagents cannot run shell commands (`EnableWriteTools=false`
 * + PreToolUse strict allowlist), so ONLY the Parent Agent or human can invoke this CLI.
 */

import fs from "node:fs";
import {
  grantReadAccess,
  lockWarden,
  removeConversationAcl,
  listWardens,
  getAclAuditPath,
} from "../src/acl-store.mjs";

function printHelp() {
  console.log(`yopo-acl — Parent/Human dynamic isolation controller for YOPO Warden

Usage:
  yopo-acl status
  yopo-acl grant  <conversationId> --paths <p1,p2,...> [--ttl 10m] [--reason "..."] [--force]
  yopo-acl grant  <conversationId> --all-read [--ttl 10m] [--reason "..."] [--force]
  yopo-acl lock   <conversationId> [--reason "..."] [--force]
  yopo-acl remove <conversationId>
  yopo-acl audit  [--tail 20]
`);
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "status") {
    const wardens = listWardens();
    console.log(JSON.stringify({ count: wardens.length, wardens }, null, 2));
    return;
  }

  if (cmd === "grant") {
    const convId = positional[1];
    if (!convId) {
      console.error("Error: missing <conversationId>");
      process.exit(1);
    }
    const allowedPaths = flags.paths
      ? String(flags.paths)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const entry = grantReadAccess(convId, {
      allowedPaths,
      allowAllRead: Boolean(flags["all-read"]),
      ttl: flags.ttl || "10m",
      noExpire: Boolean(flags["no-expire"]),
      reason: flags.reason,
      force: Boolean(flags.force),
    });
    console.log(JSON.stringify({ ok: true, entry }, null, 2));
    return;
  }

  if (cmd === "lock") {
    const convId = positional[1];
    if (!convId) {
      console.error("Error: missing <conversationId>");
      process.exit(1);
    }
    const entry = lockWarden(convId, {
      reason: flags.reason,
      force: Boolean(flags.force),
    });
    console.log(JSON.stringify({ ok: true, entry }, null, 2));
    return;
  }

  if (cmd === "remove") {
    const convId = positional[1];
    if (!convId) {
      console.error("Error: missing <conversationId>");
      process.exit(1);
    }
    const removed = removeConversationAcl(convId);
    console.log(JSON.stringify({ ok: removed, conversationId: convId }, null, 2));
    return;
  }

  if (cmd === "audit") {
    const tail = Number(flags.tail || 20);
    const p = getAclAuditPath();
    if (!fs.existsSync(p)) {
      console.log("[]");
      return;
    }
    const lines = fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean);
    const items = lines.slice(-tail).map((l) => JSON.parse(l));
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main();
