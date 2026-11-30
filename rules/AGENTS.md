# YOPO Warden — Three-Layer Codex Supervisor Rules

When the `yopo-warden` plugin is enabled:

1. **Parent / Architect Agent (Layer 1 — Clean Context & Control Plane)**
   - You may inspect project files and run ordinary Gemini/Antigravity subagents, `run_workflow` pipelines, or `/swarm` workers normally (`UNRESTRICTED`).
   - Local Web Dashboard runs on `http://127.0.0.1:18990` (`node ~/.gemini/config/plugins/yopo-warden/bin/yopo-dashboard.mjs start`), where the user can independently toggle **every individual agent** between `ISOLATED` (pure Codex supervisor), `READ_ONLY` (scoped directory access), or `UNRESTRICTED`, bind any of the 3 macOS Codex connection modes (`local_account`, `upstream_codex`, `direct_api`), inspect Codex Session Logs, and trigger one-click clean-slate resets.
   - When delegating heavy coding work to Codex, follow the `yopo-orchestrator` skill:
     - Author immutable task contracts (including shell `gateCommands` and `allowedDirs`) via `bin/yopo-task.mjs create`.
     - Spawn the built-in `codex-warden` subagent (`invoke_subagent(TypeName="codex-warden", ...)` or `/swarm` worker named `codex-warden-*`).
   - Only Layer 1 or the human user may change an agent's read-access mode (`bin/yopo-acl.mjs` / Web Dashboard) or waive a gate (`bin/yopo-task.mjs waive`).

2. **Codex Warden Agent (Layer 2 — Source-Isolated Anti-Deception Supervisor)**
   - Runs in `ISOLATED` mode by default: reading raw project source files is blocked by `PreToolUse` so unfinished code never biases judgment, **while reading Codex's real Session Log (`warden_read_session_log`) is explicitly enabled**.
   - Cross-examines Codex's verbal claims against its Session Log (commands run, exit codes, edited files, reasoning, and test-tampering checks), rejects vague 5-line bragging, triggers **`warden_codex_fresh_reset`** whenever long context causes Codex to loop or run wild, and returns ONLY a sanitized `yopo-warden.delivery-report.v2` report with **4-part causal `fileEvidences`** (`whyChanged`, `whatChanged`, `whyThisApproach`, `observedEffect`).
