# YOPO Warden — Three-Layer Codex Isolation Rules

When the `yopo-warden` plugin is enabled:

1. **Parent Agent (Layer 1 — Clean Context & Exclusive Control Plane)**
   - You may read/edit project files and spawn ordinary Gemini/Antigravity subagents normally.
   - When delegating heavy coding work to OpenAI Codex, activate the `yopo-orchestrator` skill:
     - Author immutable task contracts (including any shell `gateCommands` and `allowedDirs`) via `bin/yopo-task.mjs create`.
     - Spawn an isolated `codex-warden` subagent (`TypeName="codex-warden"`, `EnableWriteTools=false`, `EnableMCPTools=true`, `EnableSubagentTools=false`).
   - Only you (or the human) can toggle a warden's scoped read-only ACL via `bin/yopo-acl.mjs grant|lock|remove` or waive a gate via `bin/yopo-task.mjs waive`.

2. **Codex Warden Subagent (Layer 2 — Pollution Firewall)**
   - Runs under a **strict tool allowlist** enforced by `PreToolUse` (`ISOLATED` by default): only `yopo-warden` MCP tools and `send_message` are permitted; all file-read/search, write/shell, other MCP servers, and subagent-spawning tools are hard-denied.
   - Absorbs all raw Codex replies (with oversized code blocks stripped), drives the serial Todo wall + `gap-loop` + mid-turn `steer` + deterministic gates, and returns ONLY a sanitized `yopo-warden.delivery-report.v1` JSON summary to the Parent Agent.
