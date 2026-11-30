# YOPO Warden (`yopo-warden`)

**An Antigravity-native evolution of [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once)**: a three-layer isolated multi-agent plugin that lets Google Antigravity spawn **file-isolated Codex Warden subagents** backed by `codex app-server --stdio`, deterministic engineering gates, and parent-controlled dynamic ACL toggling.

---

## Why This Exists (Solving the 3 Core Pain Points)

| Pain Point | How `yopo-warden` Solves It |
| :--- | :--- |
| **1. Stability & Blind Exit-Code Reviews** | Uses persistent `codex app-server --stdio` JSON-RPC 2.0 + idle stall watchdog + deterministic verification gates (git scope boundary, line-count limits, trash-filename ban, Go `mod_*` zero-cross-import check, custom `go test`/`lint` commands) fed back as compact JSON — objective verification without reading source code. |
| **2. Codex Going Off-Track / Retraction Essays** | Enforces YOPO's serial **Todo Wall** (1 item per dispatch), automatic **Failure-Mode Detector** (lazy stop, retraction essays, GUI tool abuse, out-of-scope edits), real-time **mid-turn `turn/steer`**, and `Stop`-hook anti-early-stop loop. |
| **3. Parent Agent Context Pollution** | Introduces **Layer 2 (`codex-warden`)** as a disposable Antigravity subagent **pollution firewall**: it absorbs all raw Codex chatter while staying hard-isolated from project source code, and reports ONLY a sanitized `yopo-warden.delivery-report.v1` schema back to the clean Parent Agent. |

---

## Three-Layer Architecture & Zero-Trust Hard Isolation

1. **Layer 1 — Parent Agent (Clean Context)**
   - Full workspace access; spawns ordinary Gemini/Antigravity subagents as usual.
   - Spawns `codex-warden` subagents with `EnableWriteTools=false`, `EnableMCPTools=true`.
   - **Exclusive ACL authority**: only the Parent Agent (or human) can run `bin/yopo-acl.mjs` via shell (`run_command`).
2. **Layer 2 — `codex-warden` Subagent (Pollution Firewall)**
   - Auto-tagged `[YOPO_WARDEN_SESSION]` by `PreToolUse(invoke_subagent)` overwrite + identified via step 0 of `transcriptPath`.
   - **Hard-blocked (`decision: "deny"`)** on all file-read/search/write/shell tools by default (`ISOLATED`).
   - Can only talk to Codex via `yopo-warden` MCP tools (which intentionally contain **zero** ACL mutation tools).
   - If the Parent Agent explicitly grants temporary scoped read access (`yopo-acl grant <convId> --paths "backend/internal/mod_finance/**" --ttl 10m`), `PreToolUse` allows read-only tools strictly within those paths until TTL expiry or `yopo-acl lock`.
3. **Layer 3 — Local Codex Execution Engine**
   - Supports **named persistent `CODEX_HOME` profiles** (each with isolated auth/SQLite/session state for zero-lock parallel modules) AND **named OpenAI Responses API profiles** (official API or local gateway).

---

## Quick Start

### 1. Validate & Install into Antigravity

```bash
# Validate plugin structure
agy plugin validate --strict /Users/zz/.gemini/antigravity/scratch/yopo-warden

# Install via agy CLI
agy plugin install /Users/zz/.gemini/antigravity/scratch/yopo-warden
```

### 2. Configure Codex Profiles (Local Persistent Homes and/or API)

```bash
# Check default ~/.codex profile health
node bin/yopo-profiles.mjs doctor

# Register dedicated persistent local CODEX_HOME profiles (login once per profile)
# CODEX_HOME=~/.codex-profiles/slot-1 codex login
node bin/yopo-profiles.mjs add-home slot-1 --dir ~/.codex-profiles/slot-1 --desc "Module M1/M2"
node bin/yopo-profiles.mjs add-home slot-2 --dir ~/.codex-profiles/slot-2 --desc "Module M3/M4"

# Or register an API profile (official OpenAI or local Responses API gateway)
node bin/yopo-profiles.mjs add-api api-main \
  --base-url https://api.openai.com/v1 \
  --api-key-env OPENAI_API_KEY \
  --model gpt-6.2-sol
```

### 3. Parent-Controlled Dynamic Isolation Toggle (`yopo-acl`)

```bash
# Inspect all active warden subagents and their effective mode
node bin/yopo-acl.mjs status

# Temporarily grant path-scoped read-only access (auto-expires)
node bin/yopo-acl.mjs grant <wardenConversationId> --paths "backend/internal/mod_finance/**" --ttl 10m

# Immediately re-lock back to ISOLATED
node bin/yopo-acl.mjs lock <wardenConversationId>
```

### 4. Run Automated Tests

```bash
npm test
```
