# Windows 审查对话

## 双击打开反重力的 Gemini

1. 安装 Node.js 22 或更新版本。准备好本机 Codex 聊天，并按 Google 的说明安装官方 Antigravity CLI。在终端执行 `agy --version` 可检查安装，再运行 `agy` 按提示登录自己的账号。[Google 安装指南](https://antigravity.google/docs/getting-started?tab=cli) · [Google ACP 使用说明](https://antigravity.google/docs/ide/extensions/acp)
2. 解压整个项目，双击根目录的 **反重力审查对话.cmd**。窗口会显示 **Gemini · 官方 Antigravity（ACP）**。这个入口可以单独使用，无需填写 Yo-po API Key 或安装 Hooks。命令行也可在源码根目录运行 `node bin/yo-po.js review-chat --antigravity`。
3. 选择一个 Codex 聊天，输入问题并点 **发送** 或 **整理为草案**。此时 Yo-po 才通过本机 `agy acp` 调用 Gemini，同时发送所选聊天的近期文字和相关文件。自动审查继续使用它自己的配置。文件范围、草案和会话记录见下文。

Windows 的官方默认安装位置是 `%LOCALAPPDATA%\agy\bin\agy.exe`。如窗口报告找不到 CLI，请检查该位置并按安装指南补装。提示需要认证时，可运行 `agy acp --login` 完成登录后再发送。

## 先用模拟任务验收

需要 Windows 和 Node.js 22 或以上版本，无需安装 npm 依赖。

1. 双击根目录的 **本地体验审查对话.cmd**。这是本机模拟，不会启动 Codex、使用真实 API Key、扣费或修改已安装的 Hooks。
2. 在下拉框选 **任务 A**，输入“核对尺码表的单位”，点 **整理为草案**。先不要应用；点 **模拟下一次审查**，对话区应显示“没有收到任务专属规则”。
3. 在下方把草案改成你容易辨认的一句，例如“只核对厘米与英寸的换算”。点 **应用到本任务**，再点 **模拟下一次审查**：实际收到的应是你改过的文字，不是模型的原稿。
4. 切到 **任务 B**，点 **模拟下一次审查**：仍应显示“没有收到任务专属规则”。切回 A 可看到已应用版本。正常关闭窗口后，临时任务和模拟接口配置会一并清理。

“模拟下一次审查”只存在于体验版。它对临时样本调用真实的 Yo-po Stop 处理逻辑，再显示本机回环接口实际收到的规则，不会向运行中的 Codex 发出 Stop 或中断。模拟模型用固定逻辑生成示例，不代表你的模型的回答质量。

若旧预览只打开了一个黑色终端，请关闭旧终端再双击更新后的体验入口。新版终端会显示启动提示，并打开独立的「Yo-po · 审查对话」窗口。开发者可以在交互式 Windows 桌面运行 `powershell.exe -NoProfile -File test/windows-launch-smoke.ps1`，它会从实际 .cmd 入口验证窗口可见且显示两个任务，然后关闭测试窗口。

## 已配置接口的正常窗口

双击 **审查对话.cmd** 或运行 **node bin/yo-po.js review-chat**。下拉列表可选本机 Codex 已有聊天和正在审查的任务。聊天显示标题和更新时间，审查任务还显示阶段和运行编号。刚打开的新聊天可点 **刷新列表** 找到，刷新时会保留当前输入。请在列表中主动选择。

- 在反重力快捷窗口，或普通窗口的 `execution-review.json` 选择 `antigravity-acp` 时，窗口显示 **Gemini · 官方 Antigravity（ACP）**。点 **发送** 或 **整理为草案** 时，Gemini 会收到你的问题和所选 Codex 聊天近期的用户文字与助手最终回复。打开窗口、刷新和选择聊天时只读取目录资料。其他审查接口只收到本窗口的消息和最近几轮讨论。
- Gemini 可以读取所选聊天近期修改或引用的文本、代码、PDF 和 Word（.docx）正文，也能看 PNG、JPEG 和 WebP 截图。用 **添加文件** 可为当前消息选取工作区外的材料。也可在消息中写工作区相对路径，带空格的文件名用反引号包住。发送成功或切换聊天后会清空手选列表。扫描件可以截图发送。
- **附带的前文和文件**有长度与数量上限。窗口会提示前文截取、空白或未关联，文件略过与截取情况会写在对话区。工具调用及输出、模型推理和内部消息不随前文附带。程序会遮盖文本中可识别的凭据。发出前请确认所选聊天、文件和截图适合交给 Gemini。
- **应用到本任务**：有正在进行的审查时可保存编辑框中的文字，最多 2000 字符。规则只对这一次运行生效。按钮只保存规则，供任务后续审查读取。已结束或当前没有审查任务的聊天仍可讨论、编辑和复制草案。
- **生效时间**：该任务下一个尚未开始的 Stop 审查才会收到专属规则，此后同一运行继续沿用。正在请求中的审查不被撤销或重发。如果这一轮恰好结束整个任务，规则不会转给别的任务。确认新版本可替换本任务原来的专属规则。
- **审查边界**由原始任务、用户权限和实际证据决定。用 **应用到本任务** 确认的文字才是这一轮运行的补充验收标准。正常审查仍可按已有机制向 Codex 返回缺项，讨论窗口的消息只发给审查模型。
- 切换任务或关闭窗口会清空窗口中的讨论和未应用草案。Antigravity 模式会为每个 Codex 聊天使用单独的 Gemini 会话，手动讨论和这个聊天的 Stop 审查沿用同一个会话，所以发出的内容可能留在 Antigravity 的会话记录中。确认的规则存入 Yo-po 用户目录的 `sessions/<会话哈希>/<运行 UUID>/review-rule.json`，并会出现于引用该规则的常规审查输入记录。
- **任务状态**：派工、执行、续审和审查阶段由本版 Hooks 的最新本地记录确定。任务结束后仍可通过对应的 Codex 聊天整理草案。多个窗口编辑同一任务时，重新选择可读取最新的已应用版本。

## 可选：用独立配置接真实 Codex

**不需要用这一节验收模拟版。** 仅打开源码窗口不会升级现有 Hooks：0.3.1 的 Hooks 指向安装时固定的旧运行目录，不会读取新规则。不要为了预览而把现用配置覆盖掉。

要自行验证真实任务，可在**源码根目录的新 PowerShell 窗口**设置两套临时位置。以下环境变量只在这个终端及它启动的进程中生效，不用 setx：

~~~~powershell
$preview = Join-Path $env:TEMP ('yopo-codex-check-' + [guid]::NewGuid())
$env:YOPO_HOME = Join-Path $preview 'yo-po'
$env:CODEX_HOME = Join-Path $preview 'codex'
New-Item -ItemType Directory -Path $env:YOPO_HOME, $env:CODEX_HOME | Out-Null
~~~~

接真实模型会按你自己的服务商计费。若你希望复用当前 Windows 用户已保存的接口，且同意向它发送这个测试任务，可以在**同一终端**运行以下命令。只把当前用户的 provider.json 复制到这次的临时目录，不要复制现用 hooks.json、运行记录、Codex 令牌或历史记录。没有现成接口时，可改为在该临时环境按原向导配置。

~~~~powershell
Copy-Item -LiteralPath (Join-Path $HOME '.yo-po\provider.json') -Destination $env:YOPO_HOME
node bin\yo-po.js install-hooks
Start-Process -FilePath node -ArgumentList 'bin/yo-po.js','review-chat' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden
codex
~~~~

在这个独立 Codex 配置中按需登录，检查并信任本次的四项 Yo-po Hooks，按 CLI 提示重开。发一个不含敏感资料、能持续一会儿的小任务，再到审查窗口点 **刷新**。不必在 Codex 中另发消息来应用草案。结束后退出这个 Codex 和审查窗口并关闭 PowerShell，日常启动方式不受影响。临时目录保留给你检查，确认不需要后可在资源管理器删除**本次生成的那个目录**。
