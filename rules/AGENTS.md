# YOPO Warden Rules

- Keep your own context clean when delegating coding work to Codex (read `yopo-orchestrator` when creating tasks/profiles or orchestrating `/teamwork` / `/swarm`):
  - Normal / `/teamwork` mode: dispatch via `invoke_subagent(TypeName="codex-warden", ...)` (or `teamwork_worker` with `Role` containing `codex-warden`) — gets native `yopo-warden` MCP + hard `PreToolUse` source isolation.
  - Native `/swarm` mode: dispatch via `swarm(action="add", name="codex-warden-<module>", ...)` — native `/swarm` workers do not inherit plugin MCP/hooks, so the worker drives Codex through `bin/yopo-codex.mjs supervise <taskId>` (spawns a hard `PreToolUse`-isolated `codex-warden` session) or `bin/yopo-codex.mjs run|followup|verdict|report <taskId>`.
- `codex-warden` is source-isolated (`ISOLATED` by default) and acts as a sharp human proxy supervising Codex; only you or the user (via `http://127.0.0.1:18990` or `bin/yopo-acl.mjs`) may change an agent's read mode.
