---
name: yopo-orchestrator
description: Lightweight Parent Agent guide for delegating tasks to `codex-warden` (single subagent, parallel `slot-1..4`, or `/swarm` hybrid Codex + Gemini) and launching the optional Web Dashboard (`127.0.0.1:18990`).
---

# YOPO Orchestrator (Layer 1)

假设 `$YOPO_PLUGIN=~/.gemini/config/plugins/yopo-warden`。用户只需自然说一句（例如“让 Codex 把某模块写了”或“`/swarm` 用 Codex 和 Gemini 一起做”），由你在后台完成建单与派发，**无需让用户写长篇提示词**。

## 1. 创建轻量任务契约

```bash
node "$YOPO_PLUGIN/bin/yopo-task.mjs" create \
  --id "m1-auth" \
  --goal "实现 internal/mod_auth 的 token 校验与单测" \
  --cwd "/path/to/repo" \
  --profile "slot-1" \
  --allowed "internal/mod_auth/**" \
  --gate "go test ./internal/mod_auth/..." \
  --todo "实现校验逻辑与边界单测"
```

- 多模块并行时，把不同任务分别绑到 `slot-1` ~ `slot-4`（查看槽位：`node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" list`，导入本机槽位：`sync-manifest`）。
- 本地可视化面板（按需开启）：`node "$YOPO_PLUGIN/bin/yopo-dashboard.mjs" start`（`http://127.0.0.1:18990`）。

## 2. 派发与混合协作（保持简短 Brief）

- **单模块 / 多模块并行子代理**：
  直接 `invoke_subagent(TypeName="codex-warden", Role="Warden m1", Prompt="完成 taskId m1-auth 并返回简要结果")`（附带必要的接口定义即可，不要塞长篇规矩）。
- **`/teamwork` 混合模式**（`teamwork_orchestrator` 编排）：
  1. 先建好各模块的 `yopo-task`（绑定 `slot-1..4`）。
  2. 派发 Codex 编码任务时直接 `invoke_subagent(TypeName="codex-warden", Role="codex-warden (m1)", Prompt="完成 taskId m1-auth ...")`（若必须用 `teamwork_worker`，让 `Role` 包含 `codex-warden` 即可自动触发硬隔离）；在 Prompt 里直接给 `taskId` 与关键接口，无需让它翻业务源码。
  3. 派发普通 `teamwork_worker` / Gemini 审查员直接读代码做跨模块联调与复核。
- **原生 `/swarm` 混合模式**（共享留言板协作）：
  1. 先对齐接口，为各模块建好 `yopo-task`（绑定 `slot-1..4`）。
  2. `swarm(action="add", name="codex-warden-<模块>", brief="...")` 负责各自 `taskId`。因 Antigravity 原生 `/swarm` worker 不继承插件 MCP/Hook，钩子会自动在 brief 注入 CLI 桥接提示：
     - **硬隔离模式（推荐）**：worker 调 `node ~/.gemini/config/plugins/yopo-warden/bin/yopo-codex.mjs supervise <taskId>`，自动拉起带 `PreToolUse` 硬隔离与 MCP 的真 `codex-warden` 监督 Codex，拿到干净摘要后在留言板发 `[done]`；
     - **零额外跳数直连模式**：worker 直接调 `bin/yopo-codex.mjs status|run|followup|log|reset|verdict|report <taskId>`（共享多槽位与门禁，但无 Hook 硬隔离）。
  3. `swarm(action="add", name="reviewer", ...)` 派普通 Gemini 审查员直接读代码联调复核，有问题在留言板 `@codex-warden-<模块>` 修复。
