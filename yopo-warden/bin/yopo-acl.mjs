#!/usr/bin/env node
/**
 * Parent/Human-only CLI for per-agent autonomous isolation & profile binding.
 *
 * Security invariant: isolated `codex-warden` agents cannot run shell commands,
 * so ONLY the Parent Agent or human (via CLI or http://127.0.0.1:18990 Dashboard) can invoke this.
 */

import fs from "node:fs";
import {
  configureAgentAutonomy,
  grantReadAccess,
  lockWarden,
  removeConversationAcl,
  listAgents,
  listWardens,
  getAclAuditPath,
} from "../src/acl-store.mjs";

function printHelp() {
  console.log(`yopo-acl — Per-Agent autonomous isolation & profile controller for YOPO Warden

Usage:
  yopo-acl status [--all]
  yopo-acl config <conversationId> --mode <ISOLATED|READ_ONLY|UNRESTRICTED> [--profile <name>] [--paths <p1,p2>] [--all-read] [--ttl 10m] [--label "..."] [--reason "..."]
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

function splitCsv(val) {
  return val
    ? String(val)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}

function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "status") {
    if (flags.all) {
      const agents = listAgents({ onlyWardens: false });
      console.log(JSON.stringify({ count: agents.length, agents }, null, 2));
    } else {
      const wardens = listWardens();
      console.log(JSON.stringify({ count: wardens.length, wardens }, null, 2));
    }
    return;
  }

  if (cmd === "config") {
    const convId = positional[1];
    if (!convId) {
      console.error("Error: missing <conversationId>");
      process.exit(1);
    }
    const mode = flags.mode ? String(flags.mode).toUpperCase() : undefined;
    if (mode && !["ISOLATED", "READ_ONLY", "UNRESTRICTED"].includes(mode)) {
      console.error("Error: --mode must be ISOLATED, READ_ONLY, or UNRESTRICTED");
      process.exit(1);
    }
    const entry = configureAgentAutonomy(convId, {
      mode,
      assignedProfile: flags.profile !== undefined ? String(flags.profile) : undefined,
      label: flags.label !== undefined ? String(flags.label) : undefined,
      allowedPaths: flags.paths ? splitCsv(flags.paths) : undefined,
      allowAllRead: Boolean(flags["all-read"]),
      ttl: flags.ttl,
      noExpire: Boolean(flags["no-expire"]),
      reason: flags.reason,
    });
    console.log(JSON.stringify({ ok: true, entry }, null, 2));
    return;
  }

  if (cmd === "grant") {
    const convId = positional[1];
    if (!convId) {
      console.error("Error: missing <conversationId>");
      process.exit(1);
    }
    const entry = grantReadAccess(convId, {
      allowedPaths: splitCsv(flags.paths),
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
