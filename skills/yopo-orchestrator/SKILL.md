---
name: yopo-orchestrator
description: Parent Agent orchestration playbook for spawning file-isolated `codex-warden` subagents backed by local Codex profiles or API, dynamically toggling read-only ACL access, and receiving pollution-free structured delivery reports.
---

# YOPO Orchestrator (Parent Agent — Layer 1)

Use this skill when you want to delegate coding modules to **OpenAI Codex** while keeping your own (Parent Agent) context completely clean from Codex chatter, retraction essays, and raw tool logs.

## 1. Define the Isolated `codex-warden` Subagent

Call `define_subagent` once per session with **strict capability restrictions**:
- `Name`: `codex-warden`
- `EnableWriteTools`: `false` *(CRITICAL: strips `run_command`, `write_file`, `edit_file` so the warden cannot bypass file isolation or mutate ACL!)*
- `EnableMCPTools`: `true` *(grants access to `yopo-warden` MCP tools)*
- `EnableSubagentTools`: `false`
- `SystemPrompt`: Instruct the subagent to read and strictly follow the `yopo-warden` skill protocol, never attempt to read project files unless explicitly notified of a parent grant, and reply ONLY with a sanitized `yopo-warden.delivery-report.v1` report.

## 2. Choose Codex Profile & Slice the Contract

Before calling `invoke_subagent`:
1. Check available Codex profiles (`warden_list_profiles` or `node ~/.gemini/config/plugins/yopo-warden/bin/yopo-profiles.mjs list`) and verify accessible model IDs via `warden_list_models(profile)`.
   - For parallel module development (e.g., `M1~M7` in separate git worktrees), assign each warden its own dedicated `profile` (persistent local `CODEX_HOME` profile or API profile) to avoid SQLite/session lock contention.
2. Prepare a crisp, self-contained **Contract Brief** for the warden:
   - `goal`: immutable upstream objective
   - `cwd`: exact repository or git worktree path
   - `profile`: chosen Codex profile name (`default` or named local/API profile)
   - `allowedDirs`: strict file/directory scope (e.g. `["backend/internal/mod_finance/**"]`)
   - `gateCommands`: deterministic test/lint/build commands (e.g. `["go test ./internal/mod_finance/..."]`)
   - `todos`: small, ordered, single-focus Todo items (1–5 items, executed strictly serially)
   - Key interface/contract excerpts from your own inspection (so the warden never needs to browse source files!)

## 3. Spawn the Isolated Warden

Call `invoke_subagent`:
- `TypeName`: `codex-warden`
- `Role`: `Codex Warden (<module>)`
- `Prompt`: Start with `[YOPO_WARDEN_SESSION]` (the `PreToolUse` hook also auto-injects this marker as defense-in-depth) followed by your Contract Brief.

Record the returned `conversationId` — you need it if you ever want to grant/revoke temporary read access.

## 4. Parent-Controlled Dynamic Read Access (Optional)

By default, the warden is **hard-locked (`ISOLATED`)** by `hooks/warden-guard.mjs`.
If the warden escalates a genuine blocker that deterministic gates cannot diagnose:

```bash
# Grant temporary path-scoped READ-ONLY access (auto-expires after 10m)
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-acl.mjs grant <wardenConversationId> \
  --paths "backend/internal/mod_finance/**" --ttl 10m \
  --reason "Diagnose failing ledger invariant test"

# Revoke immediately once diagnosed
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-acl.mjs lock <wardenConversationId>

# Inspect all wardens and effective permissions
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-acl.mjs status
```

Then `send_message` to the warden telling it which path is temporarily unlocked.

## 5. Final Acceptance

When the warden returns its sanitized `yopo-warden.delivery-report.v1`:
- Inspect the `changedFiles`, `outOfScopeFiles`, and `gates` fields.
- Run your own independent cross-module or `git diff` spot-check if desired (you have full workspace access).
- Keep your context clean: never ask the warden to paste raw Codex transcripts.
