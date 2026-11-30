---
name: yopo-orchestrator
description: Parent Agent orchestration playbook for authoring immutable task contracts, spawning file-isolated `codex-warden` subagents backed by local Codex profiles or API, dynamically toggling read-only ACL access, and receiving pollution-free structured delivery reports.
---

# YOPO Orchestrator (Parent Agent — Layer 1)

Use this skill when you want to delegate coding modules to **OpenAI Codex** while keeping your own (Parent Agent) context completely clean from Codex chatter, retraction essays, and raw tool logs.

*(Assume `$YOPO_PLUGIN` points to the installed plugin directory, typically `~/.gemini/config/plugins/yopo-warden`.)*

## 1. Check Profiles & Accessible Models

```bash
node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" list
node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" doctor
```
Or call `warden_list_models(profile)` to verify accessible Codex model IDs before dispatching.
For parallel modules (e.g. `M1..M7` in separate git worktrees), assign each warden its own dedicated `profile` (persistent `CODEX_HOME` or API profile).

## 2. Author the Immutable Task Contract (Parent-Only CLI)

Because wardens cannot supply arbitrary shell commands (security invariant), create tasks with shell `gateCommands` via `yopo-task.mjs`:

```bash
node "$YOPO_PLUGIN/bin/yopo-task.mjs" create \
  --id "m4-ledger" \
  --goal "Implement double-entry ledger core in mod_finance/ledger" \
  --cwd "/path/to/repo" \
  --profile "default" \
  --model "gpt-6.1-sol" \
  --effort "high" \
  --allowed "backend/internal/mod_finance/**" \
  --gate "go test ./internal/mod_finance/..." \
  --todo "Implement ledger posting and balance invariant check" \
  --todo "Add unit tests covering debit/credit balance and concurrency"
```

This snapshots `git HEAD` + pre-existing dirty file hashes so Codex cannot evade scope checks via `git commit`, and pre-existing dirty files won't break gates.

## 3. Define & Spawn the Isolated `codex-warden` Subagent

Call `define_subagent` once per session:
- `Name`: `codex-warden` *(EXACT name required so `PreToolUse` auto-stamps `[YOPO_WARDEN_SESSION]`)*
- `EnableWriteTools`: `false`
- `EnableMCPTools`: `true`
- `EnableSubagentTools`: `false`
- `SystemPrompt`: Follow the `yopo-warden` skill strictly. Never try to read project files unless notified of a parent ACL grant. Return ONLY a sanitized `yopo-warden.delivery-report.v1` JSON report.

Call `invoke_subagent`:
- `TypeName`: `codex-warden`
- `Role`: `Codex Warden (<module>)`
- `Prompt`: Include `taskId` (e.g., `m4-ledger`), relevant interface/contract excerpts from your own inspection, and ask it to execute the Todo wall via `yopo-warden` MCP tools.

Record the returned `conversationId`.

## 4. Parent-Controlled Dynamic Read Access & Gate Waivers

```bash
# Temporarily grant path-scoped READ-ONLY access (auto-expires after TTL)
node "$YOPO_PLUGIN/bin/yopo-acl.mjs" grant <wardenConvId> \
  --paths "backend/internal/mod_finance/**" --ttl 10m \
  --reason "Diagnose failing ledger test"

# Immediately re-lock back to ISOLATED
node "$YOPO_PLUGIN/bin/yopo-acl.mjs" lock <wardenConvId>

# Inspect active wardens / audit log
node "$YOPO_PLUGIN/bin/yopo-acl.mjs" status
node "$YOPO_PLUGIN/bin/yopo-acl.mjs" audit

# Parent-only waiver if a non-critical gate must be waived
node "$YOPO_PLUGIN/bin/yopo-task.mjs" waive <taskId> <todoId> --reason "Approved by architect"
```

## 5. Final Acceptance

When the warden returns its sanitized `yopo-warden.delivery-report.v1`, verify `changedFiles`, `outOfScopeFiles`, and `gates.allPassed === true`, and run your own independent spot-check if needed. Never ask the warden to paste raw Codex transcripts.
