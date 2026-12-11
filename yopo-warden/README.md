# YOPO Warden (`yopo-warden` v1.1)

> [YOPO (You Only Prompt Once)](https://github.com/Es1lama/YOPO-You-Only-Prompt-Once) 仓库内的 **Google Antigravity 监工与会话接管插件**：
> 跟 GPT / Codex 沟通太累时，直接接管你本机已有的（包括正在桌面端打开的）Codex 会话；由被 `PreToolUse` 钩子禁止直接读业务源码的 Gemini 监工代你核对原话、追问缺漏、运行门禁命令，每轮结束自动唤醒审查，完工后自动释放写锁交还 Codex 继续手聊。

---

## 快速上手

### 1. 安装插件

环境要求：Node.js 22+、Google Antigravity（Desktop / IDE / `agy` CLI），以及本机已登录的 `codex` CLI / 桌面端（或兼容 OpenAI API）。

```bash
git clone https://github.com/Es1lama/YOPO-You-Only-Prompt-Once.git
agy plugin install ./YOPO-You-Only-Prompt-Once/yopo-warden
```

### 2. 日常怎么用？（统一 `/yopo` 技能入口）

安装启用后，直接在 Antigravity 对话框输入自然语言（会自动匹配内置的 **`yopo` 技能**）：

- **查看可接管会话与账号槽位**：
  > `/yopo 看看我现在有哪些 Codex 会话可以接管，顺便检查下账号槽位`
- **直接接管正在打开或已有的 Codex 会话**：
  > `接管我刚才那个最新的 Codex 会话（或标题带“xxx”的会话），不要替它看源码，督促它把剩下的逻辑和单测跑通后叫我`
- **从零派单或多账号槽位并发（Subagent / `/teamwork` / `/swarm`）**：
  > `把 internal/mod_auth 的登录鉴权和单测交给 codex-warden 做完`
  > `/teamwork 后端模块派 codex-warden 并发写完，再用普通 Gemini 做跨模块联调和 Code Review`
  > `/swarm 后端模块用 codex-warden 并发实现，前端和 Review 用 Gemini 协作`

### 3. 不用 YOPO 之后，我的 Codex 还能继续用吗？

可以直接回到 Codex 接着用：
- **完工自动释放写锁**：`codex-warden` 提交完成报告（`warden_emit_report`）或你执行 `yopo-task release <taskId>` 时，会调用 `thread/unsubscribe` 并退出空闲子进程，释放会话写锁。
- **回到 Codex 接着聊**：接管期间的对话保存在你原本的 `~/.codex` 会话记录里；督促完成后，回到 Codex 桌面端或 CLI 打开该会话即可继续输入。
- **随时停用或卸载**：任务与权限记录默认存放在 `~/.gemini/cache/yopo-warden/`（多账号目录配置在 `~/.yopo-warden/profiles/`），不改动 `~/.codex/auth.json`；停用或卸载插件不影响本机 Codex。

---

## “接管已打开会话”的双模式说明（`--mode auto`）

Codex 桌面端（`ChatGPT.app`）打开某个会话时，会对 `~/.codex/thread-writer-locks/<threadId>.lock` 持有操作系统 `LOCK_EX` 独占写锁。`yopo-warden` 默认按锁状态自动选择接管方式：

| 当前 Codex 会话状态 | `--mode auto`（默认）行为 | 完工后如何在 Codex 继续用 |
| :--- | :--- | :--- |
| **🟢 会话未在桌面端占锁**（已关窗口或 CLI 闲置） | **原会话续写（`thread/resume`）**：直接在原 `threadId` 上继续派工与追问 | 打开 Codex 点回**原会话**，督促全过程已在里面，直接接着聊 |
| **🟡 会话正在 Codex 桌面端打开中**（持有 `LOCK_EX` 写锁） | **派生新线程接管（`thread/fork`）**：不用关桌面端，自动复制原会话完整上下文生成新线程（命名为 `原标题（续）`） | 打开 Codex 左侧列表点开 **`原标题（续）`**（含原上下文 + 督促记录），直接接着聊 |

---

## 核心机制与目录组成

1. **禁止监工直接读项目源码（`hooks/warden-guard.mjs`）**
   - `PreToolUse` 钩子默认将 `codex-warden` 限制在 `ISOLATED` 模式，拦截 `read_file` / `grep_search` 等源码读取调用，避免监工顺手替 Codex 查文件修代码；
   - 接管旧会话时，通过 `warden_read_session_context` 读取近期对话摘录（自动遮盖超 25 行的代码块、系统指令块与密钥）。
2. **每轮结束自动唤醒、追问与重开干净会话**
   - `warden_codex_wait` 等待 Codex 本轮结束，自动执行门禁命令并唤醒监工审查；
   - 遇到空泛表态零改文件、擅自派子代理或绕弯写脚本时自动标记异常，由监工用直白问题追问（`warden_codex_followup`）或核查命令退出码（`warden_read_session_log`）；
   - 长对话跑偏严重时，可用 `warden_codex_fresh_reset` 重开干净会话，并自动归档被废弃的临时分支线程（绝不归档用户的原会话）。
3. **3 个配套 Skill 与隔离子代理**
   - **`skills/yopo`**：用户交互入口，处理会话扫描、接管、多模式派发与交还说明；
   - **`skills/yopo-orchestrator`**：父 Agent 建单、槽位分配与 `/teamwork` `/swarm` 参数速查；
   - **`skills/yopo-warden` + `agents/codex-warden.md`**：隔离子代理的审查标准（含 20 秒直读看懂标准与真实步骤可执行核查）。
4. **本地网页总控台（`http://127.0.0.1:18990`）**
   ```bash
   node ~/.gemini/config/plugins/yopo-warden/bin/yopo-dashboard.mjs start
   ```
   - 在浏览器查看本机 Codex 会话及写锁状态、预览近期对话摘录、创建接管任务或手动释放写锁；
   - 支持按 Agent 切换 `ISOLATED` / `READ_ONLY`（带目录白名单与自动过期回收） / `UNRESTRICTED`，以及切换本机多账号 `CODEX_HOME`（`slot-1..4`）、上游 API 注入或 Direct API Worker。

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
