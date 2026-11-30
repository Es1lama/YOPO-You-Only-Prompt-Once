# YOPO Warden (`yopo-warden`)

> 基于 [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once) 理念打造的 **Google Antigravity 原生插件**：让懂人话的 Gemini 子代理像真人技术负责人一样监督本机多账号或 API 的 Codex 干活。

主控 Agent 保持极简干净的上下文；受 `PreToolUse` 硬隔离的 `codex-warden` 子代理作为“信息污染防火墙”，代替你向 Codex 下达干净的技术指令、在回答可疑时直接追问、按需抽查执行日志，并在上下文缠绕打转时一键重开零历史新会话。

---

## 安装

环境要求：Node.js 20+、Google Antigravity（Desktop / IDE / `agy` CLI），以及本机 `codex` CLI 或 OpenAI 兼容 API。

```bash
git clone https://github.com/Es1lama/yopo-warden.git
agy plugin install ./yopo-warden
```

启动可选的本地中文总控台（零 Token 消耗）：

```bash
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-dashboard.mjs start
# 浏览器打开 http://127.0.0.1:18990
```

---

## 日常使用（一句话即可，无需长提示词）

安装启用插件后，在 Antigravity 里直接用自然语言交代任务即可：

- **单模块 / 多模块并行交给 Codex**：
  > `把 internal/mod_auth 的登录鉴权和单测交给 codex-warden 做完`
- **`/teamwork` 混合协作**：
  > `/teamwork 后端模块派 codex-warden 并发写完，再用普通 Gemini 做跨模块联调和 Code Review`
- **原生 `/swarm` 混合协作**：
  > `/swarm 后端模块用 codex-warden 并发实现，前端和 Review 用 Neon/Gemini 协作`

---

## 全多 Agent 模式支持（均已真机实测）

| 运行模式 | 触发方式 | Codex 调用与源码隔离机制 |
| :--- | :--- | :--- |
| **单主 Agent + 并行 Subagent** | `invoke_subagent(TypeName="codex-warden")` | 原生 `yopo-warden` MCP + `PreToolUse` 硬隔离（默认 `ISOLATED`，禁读业务源码） |
| **`/teamwork`** | `teamwork_orchestrator` 派 `TypeName="codex-warden"`（或 `teamwork_worker` 且 `Role` 含 `codex-warden`） | 原生 `yopo-warden` MCP + `PreToolUse` 硬隔离，普通审查员保持 `UNRESTRICTED` |
| **原生 `/swarm`** | `swarm(action="add", name="codex-warden-<模块>")` | 因 Antigravity 原生 `/swarm` worker 不继承插件 MCP/Hook，钩子会自动在 `brief` 注入 CLI 桥接器 `bin/yopo-codex.mjs`：<br>① `supervise <taskId>` 拉起真正带 `PreToolUse` 硬隔离与 MCP 的 `codex-warden` 会话；<br>② `status\|run\|followup\|log\|reset\|verdict\|report` 零额外跳数直连同一套多槽位与门禁引擎 |
| **`run_workflow`** | Worker 首行带 `[YOPO_WARDEN_SESSION]` | `PreToolUse` 硬隔离并放行 `finish` 工具 |

---

## 核心特性

1. **三层污染隔离 + 每个 Agent 独立自主开关**
   - `codex-warden` 默认处于 `ISOLATED` 模式（`PreToolUse` 物理拦截业务源码读写，仅放行 `yopo-warden` MCP、自身工具 Schema 与协作通信工具）；
   - 可随时在本地 Web 控制台（`http://127.0.0.1:18990`）或 `bin/yopo-acl.mjs` 按单个会话独立切换 `ISOLATED` / `READ_ONLY`（支持目录白名单与 TTL 自动回收） / `UNRESTRICTED`。
2. **像真人一样追问，而不是机械填表**
   - 给 Codex 的指令保持原汁原味的干净技术需求，不塞长篇格式八股；
   - 门禁通过且回答扎实时直接放行；遇到含糊其辞或疑似漏测时，通过 `warden_codex_followup` 在同一会话直接追问，并可按需调用 `warden_read_session_log` 抽查真实命令与退出码。
3. **上下文缠绕时干净重开（`warden_codex_fresh_reset`）**
   - 多轮修改后上下文变脏或原地打转时，丢弃旧线程、可选回滚授权目录内未提交改动，只带一两句避坑要点开零历史新会话继续。
4. **Mac 三种 Codex 接入方式（支持多账号无锁并发）**
   - **多账号持久 `CODEX_HOME`**（`slot-1..4` 等独立目录，并发零 SQLite 锁冲突）；
   - **上游中转 API 注入本机 Codex CLI**（自动生成隔离 `config.toml`，不污染默认 `~/.codex`）；
   - **Direct API Worker**（无需本地 `codex` CLI，直接通过 OpenAI 兼容接口在沙箱内执行）。

---

## 验证

```bash
npm test
agy plugin validate --strict .
```
