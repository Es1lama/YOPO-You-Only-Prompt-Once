# YOPO Warden (`yopo-warden` v1.1)

> 与 [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once) 同源共建的 **Google Antigravity 原生监工与会话接管插件**：
> 跟 GPT / Codex 沟通心累时，**一句话接管你现有的（甚至正在桌面端打开的）Codex 会话**；由硬性禁读业务源码的 Gemini 监工代替你追问、防早停、核验门禁，**每轮结束自动唤醒会话，完工自动释放写锁无损交还 Codex 继续手聊**。

---

## 一分钟快速上手（3 步闭环，可进可退）

### 1. 安装插件

环境要求：Node.js 20+、Google Antigravity（Desktop / IDE / `agy` CLI），以及本机已登录的 `codex` CLI / 桌面端（或兼容 OpenAI API）。

```bash
git clone https://github.com/Es1lama/YOPO-You-Only-Prompt-Once.git
agy plugin install ./YOPO-You-Only-Prompt-Once/yopo-warden
```

### 2. 日常怎么用？（统一 `/yopo` 技能入口，一句话即可）

安装启用后，直接在 Antigravity 对话框输入自然语言（会自动触发内置的 **`yopo` 统一引导技能**）：

- **🆕 首次体验 / 查看可接管会话引导**：
  > `/yopo 看看我现在有哪些 Codex 会话可以接管，顺便检查下账号槽位`
- **🔥 核心场景：聊累了，直接接管“正在打开 / 已有”的 Codex 会话**：
  > `接管我刚才那个最新的 Codex 会话（或标题带“xxx”的会话），不要替它看源码，督促它把剩下的逻辑和单测彻底跑通后唤醒我`
- **⚡ 从零派单 / 多账号槽位并发（Subagent / `/teamwork` / `/swarm`）**：
  > `把 internal/mod_auth 的登录鉴权和单测交给 codex-warden 做完`
  > `/teamwork 后端模块派 codex-warden 并发写完，再用普通 Gemini 做跨模块联调和 Code Review`
  > `/swarm 后端模块用 codex-warden 并发实现，前端和 Review 用 Gemini 协作`

### 3. 不用 YOPO 之后，我的 Codex 还能继续用吗？

**100% 无损续用，零绑定、零侵入：**
- **完工即自动交还**：`codex-warden` 提交完成报告（`warden_emit_report`）或你执行 `yopo-task release <taskId>` 时，会自动调用 `thread/unsubscribe` **释放会话写锁**。
- **随时切回 Codex 接着聊**：所有接管对话都原生保存在你的 `~/.codex` 会话历史里；督促完成后，你直接回到 Codex 桌面端或 CLI 点开该会话就能无缝继续手敲对话。
- **随时停用或卸载**：YOPO 状态独立存放在 `~/.yopo-warden/`，绝不篡改 `~/.codex/auth.json`；停用或卸载插件后，本机 Codex 完好如初。

---

## “接管已打开会话”的智能双模式原理（`--mode auto`）

Codex 桌面端（`ChatGPT.app`）在内存打开某个会话时，会对 `~/.codex/thread-writer-locks/<threadId>.lock` 持有操作系统级 `LOCK_EX` 独占写锁。`yopo-warden` v1.1 内置了**自动写锁探测与双模无缝切换**：

| 当前 Codex 会话状态 | `--mode auto`（默认）自动行为 | 完工后如何在 Codex 继续用 |
| :--- | :--- | :--- |
| **🟢 会话未在桌面端占锁**（已关窗口或 CLI 闲置） | **原地续写（`thread/resume`）**：直接在原 `threadId` 本尊上继续派工与追问 | 打开 Codex 点回**原会话**，督促全过程已在里面，直接接着聊 |
| **🟡 会话正在 Codex 桌面端打开中**（持有 `LOCK_EX` 写锁） | **无感克隆接管（`thread/fork`）**：无需你关软件！自动 100% 完整继承原会话全部历史上下文派生新线程（自动命名为 `[YOPO 接管] 原标题`） | 打开 Codex 左侧列表直接点开 **`[YOPO 接管] 原标题`**（含原上下文 + 督促记录），无缝接着聊 |

---

## 核心特性与统一工具链

1. **硬性源码隔离（绝不替 GPT 看业务文件，防上下文污染）**
   - `PreToolUse` 钩子（`hooks/warden-guard.mjs`）默认将 `codex-warden` 锁死在 `ISOLATED` 模式，物理拦截 `read_file` / `grep_search` 等业务文件读取；
   - 接管旧会话时，通过 `warden_read_session_context` 读取**脱敏近期对话摘要**（自动剥离 >25 行代码块、系统指令块与密钥凭据），既懂前因后果又不污染监工大脑。
2. **结束自动唤醒 + 真人式追问 + 脏上下文一键重开**
   - `warden_codex_wait` 异步挂起等待 GPT 本轮结束，自动跑门禁并唤醒子代理；
   - 遇到敷衍早停立即 `warden_codex_followup` 追问、`warden_read_session_log` 抽查真实命令退出码；
   - 遇到长上下文原地打转时，`warden_codex_fresh_reset` 只带一两句避坑要点重开零历史干净新会话。
3. **统一 Skill 架构（装好即用，无需零散配置）**
   - **`skills/yopo`**（主入口）：统一承接新手体检引导、已有会话扫描接管、多模式派发与交还 Codex 说明；
   - **`skills/yopo-orchestrator`**：父 Agent 建单、槽位与 `/teamwork` `/swarm` 速查参考；
   - **`skills/yopo-warden` + `agents/codex-warden.md`**：硬隔离子代理的判卷与追问手册。
4. **本地中文可视化总控台（零 Token 消耗，`http://127.0.0.1:18990`）**
   ```bash
   node ~/.gemini/config/plugins/yopo-warden/bin/yopo-dashboard.mjs start
   ```
   - 内置**新手三步引导栏**与**本机现有 Codex 会话扫描器**（直观显示 `🟢 原地接管` / `🟡 自动克隆接管` 状态、预览脱敏上下文、一键创建接管单、一键释放写锁交还 Codex）；
   - 支持每个 Agent 独立切换 `ISOLATED` / `READ_ONLY`（带目录白名单与 TTL 自动回收） / `UNRESTRICTED`，以及 Mac 三种接入方式（多账号持久 `CODEX_HOME` `slot-1..4`、上游 API 注入 Codex CLI、Direct API Worker）。

---

## 常用 CLI 速查（供脚本或 `/swarm` 调用）

```bash
# 扫描本机现有 Codex 会话及写锁状态
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-task.mjs sessions --limit 10

# 查看某个会话的脱敏近期对话上下文
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-codex.mjs context <threadId>

# 一键创建接管任务（自动继承会话 cwd，自动处理 resume/fork）
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-task.mjs takeover \
  --session latest \
  --mode auto \
  --goal "补齐边界异常处理并跑通全部单测" \
  --gate "npm test"

# 手动释放会话写锁，立即交还 Codex 手聊
node ~/.gemini/config/plugins/yopo-warden/bin/yopo-task.mjs release <taskId>
```

---

## 验证与测试

```bash
npm test
```
