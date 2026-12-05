# YOPO Warden Rules

- **Unified Entry & User Onboarding (`yopo` skill)**:
  - Whenever the user mentions `yopo` / `/yopo`, asks to **take over an open/existing Codex (GPT) session**, asks you to supervise Codex to finish a task without reading their source files, or asks how YOPO works / how to hand back to Codex, read the **`yopo`** skill first!
  - **Strict Context Hygiene**: When taking over an existing Codex session or delegating coding work to Codex, **do NOT read project source files yourself** unless the user explicitly asks you to review code. Use `yopo-task.mjs sessions` + `yopo-codex.mjs context <threadId>` (which strips >25-line code blocks) + `yopo-task.mjs takeover --mode auto` and delegate to `codex-warden`.
- **Dispatching Across All Antigravity Modes**:
  - Normal / `/teamwork` mode: dispatch via `invoke_subagent(TypeName="codex-warden", ...)` (or `teamwork_worker` with `Role` containing `codex-warden`) — gets native `yopo-warden` MCP + hard `PreToolUse` source isolation, and automatically wakes up your conversation when finished.
  - Native `/swarm` mode: dispatch via `swarm(action="add", name="codex-warden-<module>", ...)` — worker drives Codex through `bin/yopo-codex.mjs supervise <taskId>` (hard `PreToolUse`-isolated `codex-warden` session) or `bin/yopo-codex.mjs status|sessions|context|run|followup|release|verdict|report`.
- **Isolation & Clean Handback**:
  - `codex-warden` is source-isolated (`ISOLATED` by default); only you or the user (via `http://127.0.0.1:18990` or `bin/yopo-acl.mjs`) may change an agent's read mode.
  - Taken-over sessions use `--mode auto` (`resume` in-place when unlocked; automatic lossless `thread/fork` when Codex Desktop holds an active writer lock) and automatically `unsubscribe` to release locks upon completion so the user can continue using Codex seamlessly at any time.
