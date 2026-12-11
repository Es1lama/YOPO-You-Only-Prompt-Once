---
name: yopo-orchestrator
description: Parent Agent orchestration quick-reference for `yopo-warden` (companion to the primary `yopo` skill): creating/adopting Codex tasks (`create` / `takeover` / `sessions` / `release`), binding `slot-1..4`, and dispatching `codex-warden` across Subagent, `/teamwork`, and `/swarm`.
---

# YOPO Orchestrator Quick Reference

> **统一主入口提示**：完整的新手引导、接管已打开 Codex 会话的标准 4 步流程及交还 Codex 指南已统一收口在 **[yopo](../yopo/SKILL.md)** 技能中。需要完整引导时优先阅读 `yopo`；本文件保留编排速查命令（`$YOPO_PLUGIN=~/.gemini/config/plugins/yopo-warden`）。

## 1. 扫描与接管已有 / 已打开的 Codex 会话（主 Agent 严禁翻阅业务源码）

```bash
# 1) 列出本机最近 Codex 会话及桌面端写锁状态 (resume vs fork)
node "$YOPO_PLUGIN/bin/yopo-task.mjs" sessions --limit 10 [--query "关键词"] [--profile default]

# 2) 读取指定会话的脱敏近期对话摘要（自动剥离 >25 行代码块，零源码污染）
node "$YOPO_PLUGIN/bin/yopo-codex.mjs" context "<threadId>"

# 3) 一键创建接管契约（--mode auto：未锁原地 resume，桌面端打开占锁则自动 fork 完整上下文）
node "$YOPO_PLUGIN/bin/yopo-task.mjs" takeover \
  --session "<threadId|latest|关键词>" \
  --mode auto \
  [--sandbox workspace-write|danger-full-access] \
  --goal "督促完成的目标" \
  [--gate "npm test"] \
  [--no-charter] \
  --todo "待完成事项"

# 4) 提前或手动释放写锁，交还用户在 Codex 继续手聊
node "$YOPO_PLUGIN/bin/yopo-task.mjs" release "<taskId>"
```

## 2. 从零建单与多账号槽位并发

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
- 查看/导入并发槽位：`node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" list` / `sync-manifest`（`slot-1..4`）。
- 启动本地可视化总控台：`node "$YOPO_PLUGIN/bin/yopo-dashboard.mjs" start`（`http://127.0.0.1:18990`）。

## 3. 派发与自动唤醒（Subagent / `/teamwork` / `/swarm`）

- **单模块 / 多模块并行 Subagent**：
  `invoke_subagent(TypeName="codex-warden", Role="Warden m1", Prompt="完成 taskId <id>：以第一人称直白准确的中文直接督促 Codex（严禁泄露内部 taskId/T1/门禁指标或写第三人称‘用户’，发现含糊失准用具体例子追问逻辑让其遍历自查），全部达标后释放写锁返回简明结论")` -> 停止调用工具，等待子代理完工自动唤醒（Reactive Wakeup）。
- **`/teamwork` 混合模式**：
  派 `TypeName="codex-warden"`（或 `Role` 含 `codex-warden`）负责编码督促，派普通 Gemini worker 做跨模块联调复核。
- **原生 `/swarm` 混合模式**：
  `swarm(action="add", name="codex-warden-<模块>", brief="...")`，worker 调用 `node ~/.gemini/config/plugins/yopo-warden/bin/yopo-codex.mjs supervise <taskId>` 启动带 `PreToolUse` 钩子隔离的 `codex-warden` 监督流程。
