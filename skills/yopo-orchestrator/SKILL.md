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
- **`/swarm`（`/teamwork`）Codex + Gemini 混合模式**：
  1. 你先对齐接口，为各模块建好 `yopo-task`（绑定 `slot-1..4`）。
  2. `swarm add` 派 `codex-warden-<模块>` 负责各自 `taskId` 的编码与过门禁。
  3. `swarm add` 派一个普通 Gemini 审查员（如 `reviewer`）直接读代码做跨模块联调与复核，有问题直接 @对应 `codex-warden-*` 修复。
