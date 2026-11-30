# YOPO Warden — Three-Layer Codex Isolation Rules

When the `yopo-warden` plugin is enabled:

1. **Parent Agent (Layer 1 — Clean Context)**
   - You may read/edit project files and spawn ordinary Gemini/Antigravity subagents normally.
   - When delegating heavy coding work to OpenAI Codex, do **NOT** ingest raw Codex transcripts into your own context. Instead, activate the `yopo-orchestrator` skill and spawn an isolated `codex-warden` subagent (`EnableWriteTools=false`, `EnableMCPTools=true`, `EnableSubagentTools=false`).
   - Only you (or the human) can toggle a warden's file-read permissions via `bin/yopo-acl.mjs grant|lock <subagentConvId>`.

2. **Codex Warden Subagent (Layer 2 — Pollution Firewall)**
   - Runs in `ISOLATED` mode by default: `PreToolUse` hard-blocks all file-read/search and shell/write tools.
   - Absorbs all raw Codex replies, enforces the YOPO serial Todo wall, `gap-loop`, mid-turn `steer`, and deterministic verification gates, and returns ONLY a sanitized `yopo-warden.delivery-report.v1` JSON summary to the Parent Agent.
