#!/usr/bin/env node
/**
 * Parent/Human CLI for managing named local CODEX_HOME profiles and API profiles.
 */

import {
  listProfiles,
  addLocalHomeProfile,
  addApiProfile,
  removeProfile,
} from "../src/profile-store.mjs";
import { CodexProfileConnection } from "../src/codex-client.mjs";

function printHelp() {
  console.log(`yopo-profiles — Manage named Codex local CODEX_HOME & API profiles

Usage:
  yopo-profiles list
  yopo-profiles add-home <name> --dir <path> [--model <m>] [--effort <e>] [--default] [--desc "..."]
  yopo-profiles add-api  <name> --base-url <url> (--api-key <key> | --api-key-env <ENV>) [--model <m>] [--effort <e>] [--default]
  yopo-profiles remove   <name>
  yopo-profiles doctor   [name]

Examples:
  # Register a dedicated persistent local Codex profile (login once with CODEX_HOME=~/.codex-profiles/slot-1 codex login)
  yopo-profiles add-home slot-1 --dir ~/.codex-profiles/slot-1 --desc "Module M1/M2 dedicated Codex"

  # Register a local or official OpenAI Responses API profile
  yopo-profiles add-api local-gateway --base-url http://localhost:8080/v1 --api-key-env SUB2API_KEY --model gpt-6.2-sol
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

async function main() {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "list") {
    console.log(JSON.stringify({ profiles: listProfiles() }, null, 2));
    return;
  }

  if (cmd === "add-home") {
    const name = positional[1];
    if (!name || !flags.dir) {
      console.error("Usage: yopo-profiles add-home <name> --dir <codex_home_dir>");
      process.exit(1);
    }
    const p = addLocalHomeProfile(name, flags.dir, {
      model: flags.model,
      effort: flags.effort,
      description: flags.desc,
      setDefault: Boolean(flags.default),
    });
    console.log(JSON.stringify({ ok: true, profile: p }, null, 2));
    return;
  }

  if (cmd === "add-api") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles add-api <name> --base-url <url> (--api-key <k> | --api-key-env <ENV>)");
      process.exit(1);
    }
    const p = addApiProfile(name, {
      baseUrl: flags["base-url"],
      apiKey: flags["api-key"],
      apiKeyEnv: flags["api-key-env"],
      model: flags.model,
      effort: flags.effort,
      description: flags.desc,
      setDefault: Boolean(flags.default),
    });
    const safe = { ...p };
    if (safe.apiKey) {
      safe.apiKey = "[REDACTED]";
    }
    console.log(JSON.stringify({ ok: true, profile: safe }, null, 2));
    return;
  }

  if (cmd === "remove") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles remove <name>");
      process.exit(1);
    }
    const removed = removeProfile(name);
    console.log(JSON.stringify({ ok: removed, name }, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const targetName = positional[1];
    const targets = targetName ? [targetName] : listProfiles().map((p) => p.name);
    const results = [];
    for (const name of targets) {
      const conn = new CodexProfileConnection(name);
      try {
        await conn.ensureConnected();
        results.push({
          profile: name,
          ok: true,
          codexHome: conn.serverInfo?.codexHome || null,
          userAgent: conn.serverInfo?.userAgent || null,
        });
      } catch (err) {
        results.push({ profile: name, ok: false, error: err.message });
      } finally {
        conn.close();
      }
    }
    console.log(JSON.stringify({ results }, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
