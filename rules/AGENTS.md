# YOPO Warden Rules

- Keep your own context clean: when delegating implementation work to Codex, spawn the `codex-warden` subagent (read `yopo-orchestrator` only when setting up tasks/profiles or `/swarm`).
- `codex-warden` is source-isolated (`ISOLATED` by default) and acts as a sharp human proxy supervising Codex; only you or the user (via `http://127.0.0.1:18990` or `bin/yopo-acl.mjs`) may change an agent's read mode.
