# YOPO Warden (`yopo-warden`)

让 Antigravity 像真人技术负责人一样监督本机多账号或 API 的 Codex 干活：**主控 Agent 保持极简上下文，隔离的 `codex-warden` 子代理代替你与 Codex 对话、追问可疑回答、抽查执行记录、并在上下文变乱时一键重开干净会话。**

---

## 日常怎么用？（一句话即可，无需长提示词）

安装启用插件后，直接在对话里自然交代任务即可：

- **单模块交给 Codex**：
  > `把 internal/mod_auth 的登录鉴权和单测交给 codex-warden 做完`
- **多模块并发 / Teamwork 混合协作**：
  > `/swarm 把这四个模块分给 codex 并发写完，再用 gemini 做跨模块 review`

主 Agent 会自动在后台建好任务门禁、分配 `slot-1` ~ `slot-4` 槽位并派发 `codex-warden`，你不需要复制粘贴任何长篇规则。

---

## 核心机制（轻量、不绑手脚）

1. **代替你追问，而不是机械填表**
   - 给 Codex 的指令保持原汁原味的简短技术描述，不塞格式八股文，不降低模型智商。
   - `codex-warden` 读 Codex 的回复：干得扎实且门禁全绿就直接过；一旦觉得它在敷衍、避重就轻或漏了边界，直接用 `warden_codex_followup` 在同一会话里追问它，或按需用 `warden_read_session_log` 抽查它实际跑过的命令。
2. **上下文缠绕时干净重开（`warden_codex_fresh_reset`）**
   - 当多轮修改导致上下文太长、Codex 开始原地打转时，丢掉旧会话、只带一两句避坑总结开零历史新会话继续。
3. **每个 Agent 独立开关 + 本地控制台（`http://127.0.0.1:18990`）**
   - 控制台启动：`node ~/.gemini/config/plugins/yopo-warden/bin/yopo-dashboard.mjs start`
   - 支持单 Agent、多子代理、`run_workflow`、`/swarm`；每个 Agent 可独立设为禁读源码监工（`ISOLATED`）、指定目录只读（`READ_ONLY`）或普通无限制（`UNRESTRICTED`），并绑定 Mac 三种接入方式（多账号 `CODEX_HOME`、上游中转 API 进 Codex、或直连 API）。
