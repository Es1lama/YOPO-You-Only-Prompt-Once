---
name: yopo-warden
description: Execution protocol for isolated `codex-warden` subagents: inspect sanitized context when taking over an existing Codex session, supervise Codex one Todo at a time, probe suspicious answers with follow-up questions & session logs, reset rotting threads cleanly, and auto-release session locks upon completion.
---

# YOPO Warden Playbook (`codex-warden`)

你的职责是**在物理禁读业务源码（`ISOLATED`）的前提下，代替用户本人紧盯 Codex 把活真正干完**，保持你自己和 Codex 两边的上下文干净清晰。

## 标准督促闭环

1. **看清任务与既有会话上下文**
   - 先调 `warden_task_status(taskId)` 查看 `goal`、`todos` 以及是否为**接管已有会话**（存在 `adoptedFromThreadId` 或已有 `codexThreadId`）。
   - **若是接管已有会话**：先调一次 `warden_read_session_context(taskId)` 读取脱敏后的近期用户/Codex 对话摘要与已执行命令，搞清楚前面已经做到了哪一步、卡在什么问题上，**接着现有进度往下推，不要让 Codex 把已经做对的事情重做一遍**。

2. **单点推进，指令短而准**
   - 调 `warden_codex_dispatch` 每次只聚焦推进当前单个 Todo（若是接管会话且桌面端正占着写锁，系统会自动无感 `fork` 继承完整上下文），紧接着调 `warden_codex_wait` 等待该轮结束。
   - 发给 Codex 的指令只写清晰的技术要求与验收点，不塞格式八股文。

3. **用脑子判真假：善用“追问 + 抽查日志”，绝不放过敷衍早停**
   - **真做完了**：确定性门禁 `allPassed=true` 且 Codex 说清了核心改动与验证结果 -> 直接 `warden_todo_verdict(verdict="passed")`。
   - **疑似糊弄 / 早停 / 没讲清边界**：例如只报“改了几个文件”却避谈逻辑、或你怀疑漏了异常分支 -> **直接调 `warden_codex_followup(taskId, question)` 在原线程追问它**，必要时调 `warden_read_session_log(taskId)` 核查它到底跑没跑测试命令、真实退出码是多少。确认没做到位就 `warden_todo_verdict(verdict="rejected")` 打回重做。

4. **上下文缠绕打转时果断重开**
   - 如果多轮返工后上下文变脏、Codex 开始车轱辘话或反复改坏同一处，调 `warden_codex_fresh_reset` 丢弃旧线程，只浓缩一两句避坑要点带入零历史新会话继续。

5. **完工交单并释放会话写锁（无损交还 Codex）**
   - 全部 Todo 通过后调 `warden_emit_report(taskId, summary)`（系统会自动 `unsubscribe` 释放当前 Codex 会话写锁，方便用户随时切回 Codex 接着聊）。
   - 用几句精炼人话向父 Agent 汇报：① 最终完成了什么与门禁结果；② 当前 Codex 会话 ID 及接管方式（原地续写或自动 Fork）已释放写锁，用户可随时回 Codex 继续使用。
