---
name: yopo
description: Unified YOPO entry & interactive onboarding guide (`/yopo`, "用 yopo", "接管 Codex 会话", "督促 GPT 完成", "怎么交还给 Codex"). Covers one-sentence takeover of open/existing Codex sessions (`auto` resume/fork), zero-source-pollution supervision, automatic turn-end wakeup, clean handback to Codex, multi-account `slot-1..4` parallelism, `/teamwork` & `/swarm` hybrid modes, and the local Web Dashboard (`127.0.0.1:18990`).
---

# YOPO 统一入口与全流程引导 (`/yopo`)

> 设 `$YOPO_PLUGIN=~/.gemini/config/plugins/yopo-warden`。
> **最高纪律（防上下文污染）**：当用户让你“用 YOPO 接管现有会话”或“督促 GPT/Codex 完成某任务”时，**主会话与 `codex-warden` 子代理均严禁去翻阅业务源码替它干活**。只管定契约、看脱敏对话摘要与门禁证据、追问验收，并在完成后自动释放写锁交还 Codex。

---

## 0. 用户首次询问 / 不确定怎么用时的引导模板（Onboarding）

当用户问“YOPO 怎么用”、“怎么接管我现在的 GPT 会话”或首次运行 `/yopo` 未带具体任务时：
1. 先静默执行一次快速体检（检查账号槽位与最近 Codex 会话）：
   ```bash
   node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" list
   node "$YOPO_PLUGIN/bin/yopo-task.mjs" sessions --limit 5
   ```
2. 用简短清晰的三步引导回复用户（并展示刚扫到的最近 3~5 条 Codex 会话供其直接点名）：
   - **姿势 ①：聊累了一句话接管现有 Codex 会话（最常用）**
     直接说：*“接管我刚才那个 `<会话标题关键词 / 最新>` 会话，督促它把 `<目标>` 做完并跑通 `<测试命令>`，别替它看源码”*。
     - 若该会话在 Codex 桌面端已关闭（无写锁）→ **原地 `resume` 续写原会话**；
     - 若该会话在 Codex 桌面端正打开着（持有 `LOCK_EX` 排他锁）→ **无需关窗口，自动 `fork` 完整继承原会话历史**并标为 `原标题（续）` 继续推进！
   - **姿势 ②：从零派单或多账号并发（单代理 / `/teamwork` / `/swarm`）**
     直接交代模块目标，后台自动绑定 `default` 或 `slot-1..4` 并发督促 Codex 完成。
   - **姿势 ③：随时停用、切回 Codex 自己聊**
     每单验收汇报时都会**自动释放会话写锁（`unsubscribe`）**；你无需卸载任何东西，直接回到 Codex 桌面端或 CLI 点开该会话即可接着聊。可选打开本地网页总控台：`node "$YOPO_PLUGIN/bin/yopo-dashboard.mjs" start`（`http://127.0.0.1:18990`）。

---

## 1. 场景 A：主动接管“已有 / 正在打开”的 Codex 会话（标准 4 步）

当用户要把正在跟 GPT 死磕的会话交给你督促完成时，**切勿翻看项目业务文件**，严格按以下 4 步执行：

### 第 1 步：定位目标 Codex 会话
```bash
node "$YOPO_PLUGIN/bin/yopo-task.mjs" sessions --limit 10
# 支持按关键词或目录过滤：--query "关键词" --cwd "/path/to/project" --profile "default"
```
- 若用户已明确说“最新那个”或标题唯一匹配：直接锁定该 `threadId`（及其自带的 `cwd`）。
- 若存在多个相近会话拿不准：把前 3~5 个候选（标题、目录、最后活跃时间、锁状态）列给用户一句话确认，不要盲猜。

### 第 2 步：读取脱敏近期上下文（不读业务源码！）
在建单前，先看一眼用户和 GPT 刚才聊到了哪一步、卡在哪里（系统会自动剥离超过 25 行的代码块与敏感凭据）：
```bash
node "$YOPO_PLUGIN/bin/yopo-codex.mjs" context "<threadId>"
```

### 第 3 步：创建接管任务契约（默认 `--mode auto` 自动按写锁状态选择接管方式）
```bash
node "$YOPO_PLUGIN/bin/yopo-task.mjs" takeover \
  --session "<threadId|latest|标题关键词>" \
  --mode auto \
  --goal "用户的真实验收目标（结合刚才未完成的卡点）" \
  --gate "可选的确定性验收命令，如 npm test / pytest / go test ./..." \
  --todo "拆解后的单点必办项 1" \
  --todo "拆解后的单点必办项 2"
```
> - `--cwd` 可省略（默认自动继承所选 Codex 会话记录的工作目录）。
> - 若目标仓库非特定章程仓库（或含 >500 行存量文件），加 `--no-charter` 避免误拦存量行数检查。
> - `--mode` 取值：`auto`（推荐默认：未锁则原地 `resume`，桌面端占锁则自动 `fork` 完整上下文）、`fork`（强制派生新分支会话）、`resume`（强制原线程续写，遇锁提示先关窗口）。
> - `--sandbox` 默认 `workspace-write`（仅当前工作区可写、禁外网）；若 Codex 确实需要远端 SSH、出站网络或跨工作区读写权限，可显式传 `--sandbox danger-full-access`。

### 第 4 步：派发硬隔离 `codex-warden` 异步督促（完工自动唤醒本会话 + 自动释放写锁）
```text
invoke_subagent(
  TypeName="codex-warden",
  Role="Warden Takeover",
  Prompt="接管 taskId <taskId>。先调 warden_read_session_context 了解前文进度与目录 AGENTS.md 规矩，用第一人称直白准确的中文直接跟 Codex 对话（严禁泄露 taskId/T1/门禁细节或写第三人称‘用户’，严禁生造缩略黑话或喂饭代写）。遇到含糊或用词失准的地方，摘出具体错例追问主谓逻辑并让它自己遍历全文改净，确认每项要求真正落实后再调 warden_emit_report 释放写锁交单。"
)
```
派发后直接结束当前轮次等待系统自动唤醒（Reactive Wakeup），无需轮询！子代理完工唤醒你后，把**交付结论 + 接管后的会话标题/ID（告知用户写锁已释放，可直接在 Codex 里接着用）**反馈给用户。

---

## 2. 场景 B：全新任务派发与多 Agent 混合协作

### 新建空白会话任务单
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
> 多模块并发时将不同任务分别绑到 `slot-1` ~ `slot-4`（`node "$YOPO_PLUGIN/bin/yopo-profiles.mjs" sync-manifest` 可一键导入本机隔离槽位）。

### 三种派发编排模式
1. **常规单/多模块并行 Subagent**：
   并行调用多个 `invoke_subagent(TypeName="codex-warden", Role="Warden m1", Prompt="完成 taskId m1-auth 并返回简要结果")`。
2. **`/teamwork` 混合协作**：
   `teamwork_orchestrator` 派发 `TypeName="codex-warden"`（或 `Role` 含 `codex-warden` 的 worker，自动触发 `PreToolUse` 硬隔离）写代码，再派普通 Gemini worker 做跨模块联调与 Code Review。
3. **原生 `/swarm` 共享留言板协作**：
   `swarm(action="add", name="codex-warden-<模块>", brief="...")`，钩子会自动注入 `bin/yopo-codex.mjs` CLI 桥接指引（推荐调 `node ~/.gemini/config/plugins/yopo-warden/bin/yopo-codex.mjs supervise <taskId>` 启动真硬隔离监工）。

---

## 3. 场景 C：交还 Codex / 释放写锁 / 控制台管理

- **手动提前释放会话锁（随时还给用户在 Codex 自己聊）**：
  ```bash
  node "$YOPO_PLUGIN/bin/yopo-task.mjs" release <taskId>
  ```
- **中途给下一轮顺手塞一句补充要求 / 断尾重开干净会话 / 开启本地中文总控台**：
  ```bash
  node "$YOPO_PLUGIN/bin/yopo-dashboard.mjs" start
  # 浏览器访问 http://127.0.0.1:18990 （可视化扫描接管会话、对账 Session 日志、按 Agent 独立切换 ISOLATED/READ_ONLY/UNRESTRICTED）
  ```
