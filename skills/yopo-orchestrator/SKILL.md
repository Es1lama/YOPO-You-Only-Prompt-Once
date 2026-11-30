---
name: yopo-orchestrator
description: Parent Agent orchestration playbook for launching the local YOPO Warden Web Dashboard (127.0.0.1:18990), configuring the 3 macOS Codex connection modes + multi-slot profiles (slot-1..4), authoring immutable task contracts, running Hybrid Codex + Gemini Teamwork (/swarm) or Subagent pipelines, and verifying 4-part evidence reports.
---

# YOPO Orchestrator (Parent Agent — Layer 1)

Use this skill when delegating heavy coding work to **Codex** while keeping your own (Layer 1) context completely clean from Codex chatter, vague line-count bragging, and noisy logs.

*(Assume `$YOPO_PLUGIN` points to `~/.gemini/config/plugins/yopo-warden`.)*

---

## 1. Launch Web Dashboard & Sync Multi-Account Profiles

```bash
node "$YOPO_PLUGIN/bin/yopo-dashboard.mjs" start
# Sync ~/.codex-profiles/profiles-manifest.json (imports slot-1 .. slot-4 without touching ~/.codex)
node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" sync-manifest
node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" list
node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" doctor
```

YOPO Warden supports **3 macOS connection modes** (manageable in `http://127.0.0.1:18990` or via `yopo-profiles.mjs`):
1. **Mode 1 — Direct API (`direct_api`)**: Seatbelt-sandboxed OpenAI-compatible API worker (`add-direct-api`, supports `chat` and `responses`) — requires no local `codex` CLI.
2. **Mode 2 — Upstream Relay + Local Codex (`upstream_codex`)**: Injects an upstream/relay API (`sub2api` `http://localhost:8080/v1` or official API) into an isolated `config.toml` (`wire_api = "responses"`, `requires_openai_auth = false`, `api_key_model_discovery = true`) driving `codex app-server --stdio` (`add-upstream`) without touching `~/.codex`.
3. **Mode 3 — Mac Multi-Account Persistent Homes (`local_account`)**: Isolated `CODEX_HOME` directories (`slot-1..4` in `~/.codex-profiles/` or `account-1..5` in `~/.yopo-warden/profiles/`, plus untouched `default` `~/.codex`) so 4+ parallel modules run concurrently with **zero SQLite lock contention**.

---

## 2. Author Immutable Task Contracts (Parent-Only CLI)

For parallel modules, assign each module its own dedicated `profile` (`slot-1` .. `slot-4`) and strict `allowedDirs` (or dedicated `git worktree`):

```bash
node "$YOPO_PLUGIN/bin/yopo-task.mjs" create \
  --id "m1-auth" \
  --goal "Implement JWT & session middleware in internal/mod_auth" \
  --cwd "/path/to/repo" \
  --profile "slot-1" \
  --model "gpt-6.1-sol" \
  --effort "high" \
  --allowed "internal/mod_auth/**" \
  --gate "go test ./internal/mod_auth/..." \
  --todo "Implement token verifier and unit tests"
```

---

## 3. Supported Multi-Agent Frameworks

- **Single/Subagent (`invoke_subagent`)**: `invoke_subagent(TypeName="codex-warden", Role="Codex Warden (m1)", Prompt="Execute taskId m1-auth...")`.
- **Parallel Subagents**: Spawn 2–4 `codex-warden` subagents in parallel bound to `slot-1`..`slot-4`.
- **Python Workflow (`run_workflow`)**: Start worker prompt with `[YOPO_WARDEN_SESSION]` (`finish` tool is permitted automatically).
- **CLI Single-Agent (`--agent codex-warden`)**: Start prompt with `[YOPO_WARDEN_SESSION]` or toggle `ISOLATED` in Dashboard (`127.0.0.1:18990`).
- **Hybrid `/teamwork` (`/swarm`) — Recommended for Large Multi-Module Projects**: Combine **Isolated Codex Wardens** (`codex-warden-m1..m4` on `slot-1..4`) for heavy implementation + **Unrestricted Gemini Reviewers** (`arch-reviewer`, `integration-verifier`) for cross-module contract checks and independent code review!

---

## 4. Battle-Tested Hybrid `/teamwork` (`/swarm`) Architecture & Prompt Templates

### Why Hybrid Codex + Gemini Works Best
1. **Codex Workers (`codex-warden-m1..m4`, `ISOLATED`)**: Assigned 1-to-1 to `slot-1..4` (`gpt-6.1-terra` / `gpt-6.1-sol`) in non-overlapping directories (or `workspace:"share"` worktrees). They absorb Codex noise, cross-examine Codex's real **Session Log** (`warden_read_session_log`), trigger **Clean-Slate Resets** (`warden_codex_fresh_reset`) if Codex loops, and post ONLY 4-part causal evidence reports (`delivery-report.v2`) to the Swarm board.
2. **Gemini Architect / Reviewer Workers (`gemini-reviewer-*`, `UNRESTRICTED`)**: Read actual project files across modules, verify cross-module interfaces/types, run integration tests, and challenge any weak assumption in a Warden's report — **never polluted by raw Codex chatter**.
3. **Coordinator (You — Layer 1)**: Freezes shared contracts first, creates `yopo-task` contracts per wave, spawns Codex Wardens + Gemini Reviewers, and gates wave transitions.

### Copy-Paste User Launch Prompt (for `/teamwork` or `/swarm` on a Large Project)

```markdown
/swarm 请按 YOPO Warden 混合编排模式推进本项目开发（控制台 http://127.0.0.1:18990）：

1. 【先冻结契约再并发编码】主控 Coordinator 先阅读架构与接口文档，按无文件交集的模块拆分为分波次（Wave）任务；每个模块用 `yopo-task.mjs create` 建立确定性契约（写清 `--allowed` 目录边界、`--gate` 真实测试命令、串行 `--todo` 清单），并分别绑定 `slot-1` ~ `slot-4`（模型 `gpt-6.1-terra` 或 `gpt-6.1-sol`）。
2. 【Codex 编码组（物理禁读源码 + Session Log 审讯）】通过 `swarm add` 派发 `codex-warden-<模块名>`：
   - 严禁直接读业务源码（保持 `ISOLATED`），必须用 `warden_read_session_log` 核查 Codex 真实跑过的命令、退出码与改动文件；
   - 遇到 Codex 只写五行字报行数吹牛、未跑测试谎称通过、或删改 skip 测试，一律 `rejected` 打回重做；
   - 若多轮修复后上下文变脏或原地打转，立即调 `warden_codex_fresh_reset` 丢弃旧线程、带上避坑摘要开全新零历史 Session 重跑，绝不轻易放弃；
   - 完工必须提交包含四要素（为什么改、具体改了什么逻辑、为什么这么改、真实运行验证输出）的 `delivery-report.v2`。
3. 【Gemini 独立审查组（交叉互检）】同时派发普通 Gemini 审查员 `gemini-reviewer`（`UNRESTRICTED`）：
   - 在每个 `codex-warden-*` 交单后，独立读取真实源码核对四要素证据是否属实、跨模块接口是否对齐、有无偷懒硬编码，并跑集成联调测试；
   - 审查不通过直接 @对应 `codex-warden-*` 继续闭环修复，全部通过后再推进下一波次。
```

### Standard `swarm add` Brief Template for `codex-warden-<module>`

```markdown
You own task `<taskId>` (bound to profile `<slot-N>`, model `gpt-6.1-sol`).
1. Call `warden_task_status(taskId="<taskId>")` to load the Todo wall and gates.
2. Drive ONE Todo at a time: `warden_codex_dispatch` -> `warden_codex_wait` -> `warden_read_session_log`.
3. Cross-check Codex's claim against `warden_read_session_log`: reject vague line-count summaries or unverified claims; if Codex loops or context rots, call `warden_codex_fresh_reset(taskId="<taskId>", reason="...", pitfallsToAvoid=[...])` and continue in a fresh session.
4. Once all Todos pass deterministic gates, call `warden_emit_report` with full 4-part `fileEvidences` (`whyChanged`, `whatChanged`, `whyThisApproach`, `observedEffect`) for EVERY changed file, and post the report summary tagging `@gemini-reviewer` and `@coordinator`.
```

### Standard `swarm add` Brief Template for `gemini-reviewer`

```markdown
You are the independent Cross-Module Code & Integration Reviewer (`UNRESTRICTED` Gemini agent).
Whenever any `@codex-warden-*` posts a `delivery-report.v2`:
1. Inspect the actual modified files in `changedFiles` and compare them against the Warden's 4-part `fileEvidences`.
2. Check for cross-module type/API mismatches, edge-case bugs, hardcoded stubs, or weakened assertions.
3. Run cross-module build/integration checks.
4. Post `REVIEW PASS (<taskId>)` to `@coordinator`, OR post concrete file:line defects tagging `@codex-warden-<module>` to reopen and fix via Codex.
```
