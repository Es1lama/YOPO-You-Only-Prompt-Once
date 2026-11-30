# YOPO Warden (`yopo-warden` v1.0)

**An Antigravity-native, human-verifiable evolution of [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once)**: a zero-dependency three-layer Codex supervision plugin with a **local Web Dashboard (`http://127.0.0.1:18990`)**, **per-agent autonomous isolation**, **3 macOS Codex connection modes**, **Session Log anti-deception cross-examination**, **clean-slate session resets**, and **4-part causal evidence reports**.

---

## Core Capabilities

1. **Per-Agent Autonomous Config + Local Port Web Dashboard (`http://127.0.0.1:18990`)**
   - Every individual agent (`conversationId`) across **Single Agent**, **Multiple Subagents (`invoke_subagent`)**, **Python Workflows (`run_workflow`)**, and **`/swarm` (`/teamwork`)** appears in the local Chinese Web Dashboard and can be independently set to:
     - `ISOLATED`: Pure Codex supervisor — physically blocked from reading project source files so unfinished code never pollutes its judgment, while inspecting Codex's Session Log.
     - `READ_ONLY`: Allowed to read specific directories/globs (with optional auto-expiring TTL), no write/shell access.
     - `UNRESTRICTED`: Ordinary full-access Gemini/Antigravity agent.
   - Ships a built-in `agents/codex-warden.md` agent out of the box.

2. **All 3 macOS Connection Modes**
   - **Mode 1 — Direct API (`direct_api`)**: Built-in OpenAI-compatible tool-calling worker inside Antigravity (`add-direct`) — works even without local `codex` CLI login.
   - **Mode 2 — Upstream Relay + Local Codex (`upstream_codex`)**: Injects your upstream/relay API (e.g., local `sub2api` on `http://localhost:8080/v1` or official API) into an isolated `config.toml` driving `codex app-server --stdio` (`add-upstream`) without touching `~/.codex`.
   - **Mode 3 — Mac Multi-Account Persistent Homes (`local_account`)**: One-click generation of 5 isolated `CODEX_HOME` slots (`~/.yopo-warden/profiles/account-1..5` + default `~/.codex`) with copy-paste `CODEX_HOME=... codex login` commands and live `doctor` checks (`init-five`, `add-account`).

3. **Session Log Cross-Examination + 4-Part Causal Evidence (`delivery-report.v2`)**
   - Even while source-isolated, `codex-warden` calls `warden_read_session_log` to inspect every command Codex actually ran, exit codes, changed files, and reasoning summaries.
   - Automatically flags vague 5–6 line bragging (`VAGUE_SUMMARY_DECEPTION`), false test claims (`CLAIM_CONTRADICTS_SESSION_LOG`), and deleted/skipped tests (`TEST_TAMPERING_DETECTED`).
   - Requires **4 causal fields per changed file** before emitting a completed report: `whyChanged` (原问题), `whatChanged` (具体改动细节), `whyThisApproach` (为什么这么改), and `observedEffect` (真实运行验证结果).

4. **Clean-Slate Fresh Session Reset (`warden_codex_fresh_reset`)**
   - Never gives up prematurely at 3 failed rounds. Whenever long session history causes Codex to loop or run wild, `warden_codex_fresh_reset` (or the 1-click **"🧹 丢弃旧上下文·开全新 Session 重试"** button in the Dashboard) archives the polluted thread, carries forward concise `pitfallsToAvoid` + any human dashboard notes, optionally reverts uncommitted mess in `allowedDirs`, and starts a **brand-new zero-history Codex session**.

---

## Quick Start

### 1. Validate, Install & Launch the Local Web Dashboard

```bash
agy plugin validate --strict .
agy plugin install .

PLUGIN_DIR=~/.gemini/config/plugins/yopo-warden
node "$PLUGIN_DIR/bin/yopo-dashboard.mjs" start
# Open http://127.0.0.1:18990 in your browser!
```

### 2. Configure Any of the 3 macOS Connection Modes (CLI or Web Dashboard)

```bash
# Mode 3: Initialize 5 persistent Mac multi-account slots (account-1 .. account-5)
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" init-five --model gpt-6.1-terra

# Mode 2: Register an upstream relay (e.g. local sub2api) driving local codex CLI
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" add-upstream relay-codex \
  --base-url http://127.0.0.1:8080/v1 --api-key-env SUB2API_KEY --model gpt-5.4

# Mode 1: Register a pure Direct API worker (no local codex CLI required)
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" add-direct direct-api-1 \
  --base-url http://127.0.0.1:8080/v1 --api-key-env SUB2API_KEY --model gpt-5.4

# Health-check profiles
node "$PLUGIN_DIR/bin/yopo-profiles.mjs" doctor
```

### 3. Author a Task & Configure Per-Agent Autonomy

```bash
node "$PLUGIN_DIR/bin/yopo-task.mjs" create \
  --id "m4-ledger" \
  --goal "Implement double-entry ledger" \
  --cwd "/path/to/repo" \
  --profile "default" \
  --model "gpt-6.1-terra" \
  --allowed "backend/internal/mod_finance/**" \
  --gate "go test ./internal/mod_finance/..." \
  --todo "Implement ledger posting" \
  --todo "Add unit tests"

# Toggle any agent's autonomy mode & bound profile
node "$PLUGIN_DIR/bin/yopo-acl.mjs" config <convId> --mode ISOLATED --profile account-1
node "$PLUGIN_DIR/bin/yopo-acl.mjs" grant  <convId> --paths "backend/internal/mod_finance/**" --ttl 10m
node "$PLUGIN_DIR/bin/yopo-acl.mjs" lock   <convId>
node "$PLUGIN_DIR/bin/yopo-acl.mjs" status --all
```

### 4. Run Automated Regression Suite

```bash
npm test
```
