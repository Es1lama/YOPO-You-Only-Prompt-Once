# YOPO Warden (`yopo-warden`)

**An Antigravity-native, hardened evolution of [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once)**: a zero-dependency three-layer isolation plugin that lets Google Antigravity spawn **file-isolated Codex Warden subagents** backed by `codex app-server --stdio`, parent-authored async engineering gates, and zero-trust parent-controlled ACL toggling.

---

## Architecture & Zero-Trust Guarantees

1. **Layer 1 — Parent Agent (Clean Context & Exclusive Control Plane)**
   - Full workspace access; spawns ordinary Gemini/Antigravity subagents without interference.
   - Authors immutable task contracts (including shell `gateCommands`, `allowedDirs`, and git baseline) via `bin/yopo-task.mjs create`.
   - Holds exclusive authority to toggle any warden's scoped read-only ACL via `bin/yopo-acl.mjs grant|lock|remove` and waive gates via `bin/yopo-task.mjs waive`.
2. **Layer 2 — `codex-warden` Subagent (Pollution Firewall)**
   - Auto-stamped `[YOPO_WARDEN_SESSION]` by `PreToolUse(invoke_subagent)` strictly when `TypeName` matches `codex-warden` / `yopo-warden` (anchored detection; never misclassifies ordinary subagents).
   - Enforced by a **strict `PreToolUse` allowlist**: only `yopo-warden` MCP tools and `send_message`/`update_focus`/`update_steps` are permitted by default; all file-read/search, write/shell, other MCP servers (`call_mcp_tool`), and subagent/workflow tools are hard-denied.
   - `Stop` hook auto-binds to the warden's task and blocks premature stops while Todos remain unfinished.
   - Absorbs Codex noise (with >15-line code blocks redacted) and emits ONLY a bounded, sanitized `yopo-warden.delivery-report.v1` report to Layer 1.
3. **Layer 3 — Local Codex Execution Engine (`codex app-server --stdio`)**
   - Supports **multiple persistent local `CODEX_HOME` profiles** (isolated SQLite/auth per parallel module) AND **OpenAI Responses API profiles** (official API or local gateway).
   - Runs async deterministic gates (`scope_boundary` including `git commit` + rename + symlink-escape detection, charter line/filename/Go cross-import checks, and parent-authored test commands).

---

## Quick Start

### 1. Validate & Install

```bash
agy plugin validate --strict .
agy plugin install .
```

### 2. Configure Codex Profiles (Local Persistent Homes and/or API)

```bash
PLUGIN_DIR=~/.gemini/config/plugins/yopo-warden

# Health-check default ~/.codex profile
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" doctor

# Register dedicated persistent local CODEX_HOME profiles (login once per slot)
# CODEX_HOME=~/.codex-profiles/slot-1 codex login
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" add-home slot-1 \
  --dir ~/.codex-profiles/slot-1 --model gpt-6.1-sol --desc "Module M1/M2"

# Or register a Responses API profile (prefers --api-key-env over inline --api-key)
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" add-api api-main \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-6.2-sol
```

### 3. Author a Task & Control Warden ACL (Parent / Human Only)

```bash
# Author immutable task contract with trusted shell gate commands
node "$PLUGIN_DIR/bin/yopo-task.mjs" create \
  --id "m4-ledger" \
  --goal "Implement double-entry ledger" \
  --cwd "/path/to/repo" \
  --profile "slot-1" \
  --allowed "backend/internal/mod_finance/**" \
  --gate "go test ./internal/mod_finance/..." \
  --todo "Implement ledger posting" \
  --todo "Add unit tests"

# Dynamically toggle scoped read-only access for a specific warden subagent
node "$PLUGIN_DIR/bin/yopo-acl.mjs" grant <wardenConvId> --paths "backend/internal/mod_finance/**" --ttl 10m
node "$PLUGIN_DIR/bin/yopo-acl.mjs" lock  <wardenConvId>
node "$PLUGIN_DIR/bin/yopo-acl.mjs" status
```

### 4. Run Automated Regression Suite

```bash
npm test
```
