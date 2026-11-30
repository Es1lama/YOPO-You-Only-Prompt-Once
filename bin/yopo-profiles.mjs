#!/usr/bin/env node
/**
 * CLI for managing all 3 macOS Codex & API connection modes:
 *   1. `direct_api`     — Direct API Worker (no local codex CLI login required)
 *   2. `upstream_codex` — Upstream/Relay API injected into isolated local Codex CLI config.toml
 *   3. `local_account`  — Mac Multi-Account persistent CODEX_HOME slot
 */

import {
  listProfiles,
  addLocalHomeProfile,
  addApiProfile,
  addDirectApiProfile,
  setDefaultProfile,
  removeProfile,
  syncSystemCodexManifest,
} from "../src/profile-store.mjs";
import { CodexConnectionPool } from "../src/codex-client.mjs";

function printHelp() {
  console.log(`yopo-profiles — Manage all 3 macOS Codex & API connection modes

Usage:
  yopo-profiles list
  yopo-profiles add-account    <name> [--dir <path>] [--model <m>] [--effort <e>] [--default] [--desc "..."]
  yopo-profiles add-upstream   <name> --base-url <url> (--api-key <k> | --api-key-env <ENV>) [--model <m>] [--default]
  yopo-profiles add-direct-api <name> --base-url <url> --model <m> (--api-key <k> | --api-key-env <ENV>) [--wire-api chat|responses] [--default]
  yopo-profiles init-five      [--model <m>] [--effort <e>]
  yopo-profiles set-default    <name>
  yopo-profiles remove         <name>
  yopo-profiles doctor         [name]

Aliases (backward compatible):
  add-home -> add-account
  add-api  -> add-upstream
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

  if (cmd === "add-account" || cmd === "add-home") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles add-account <name> [--dir <codex_home_dir>]");
      process.exit(1);
    }
    const p = addLocalHomeProfile(name, flags.dir || null, {
      model: flags.model,
      effort: flags.effort,
      description: flags.desc,
      setDefault: Boolean(flags.default),
    });
    console.log(JSON.stringify({ ok: true, profile: p }, null, 2));
    return;
  }

  if (cmd === "add-upstream" || cmd === "add-api") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles add-upstream <name> --base-url <url> (--api-key <k> | --api-key-env <ENV>)");
      process.exit(1);
    }
    const p = addApiProfile(name, {
      baseUrl: flags["base-url"],
      wireApi: flags["wire-api"],
      apiKey: flags["api-key"],
      apiKeyEnv: flags["api-key-env"],
      model: flags.model,
      effort: flags.effort,
      description: flags.desc,
      setDefault: Boolean(flags.default),
    });
    const safe = { ...p };
    if (safe.apiKey) safe.apiKey = "[REDACTED]";
    console.log(JSON.stringify({ ok: true, profile: safe }, null, 2));
    return;
  }

  if (cmd === "sync-manifest") {
    const res = syncSystemCodexManifest(positional[1] || undefined);
    console.log(JSON.stringify({ ok: true, ...res }, null, 2));
    return;
  }

  if (cmd === "init-five") {
    const created = [];
    for (let i = 1; i <= 5; i++) {
      created.push(
        addLocalHomeProfile(`account-${i}`, null, {
          model: flags.model || null,
          effort: flags.effort || null,
          description: `Mac 持久登录账号槽位 #${i}`,
        })
      );
    }
    console.log(JSON.stringify({ ok: true, count: created.length, profiles: created }, null, 2));
    return;
  }

  if (cmd === "add-direct-api" || cmd === "add-direct") {
    const name = positional[1];
    if (!name || !flags.model) {
      console.error("Usage: yopo-profiles add-direct-api <name> --base-url <url> --model <m> (--api-key <k> | --api-key-env <ENV>)");
      process.exit(1);
    }
    const p = addDirectApiProfile(name, {
      baseUrl: flags["base-url"],
      wireApi: flags["wire-api"],
      apiKey: flags["api-key"],
      apiKeyEnv: flags["api-key-env"],
      model: flags.model,
      effort: flags.effort,
      description: flags.desc,
      setDefault: Boolean(flags.default),
    });
    const safe = { ...p };
    if (safe.apiKey) safe.apiKey = "[REDACTED]";
    console.log(JSON.stringify({ ok: true, profile: safe }, null, 2));
    return;
  }

  if (cmd === "set-default") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles set-default <name>");
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, defaultProfile: setDefaultProfile(name) }, null, 2));
    return;
  }

  if (cmd === "remove") {
    const name = positional[1];
    if (!name) {
      console.error("Usage: yopo-profiles remove <name>");
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: removeProfile(name), name }, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const targetName = positional[1];
    const targets = targetName ? [targetName] : listProfiles().map((p) => p.name);
    const pool = new CodexConnectionPool();
    const results = [];
    try {
      for (const name of targets) {
        try {
          const conn = pool.get(name);
          await conn.ensureConnected();
          results.push({
            profile: name,
            kind: conn.profile?.kind,
            ok: true,
            codexHome: conn.serverInfo?.codexHome || null,
            userAgent: conn.serverInfo?.userAgent || null,
          });
        } catch (err) {
          results.push({ profile: name, ok: false, error: err.message });
        }
      }
    } finally {
      pool.closeAll();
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
