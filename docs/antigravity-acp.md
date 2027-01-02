# 使用 Antigravity CLI 对话

在本机安装官方 `agy.exe` 并用 `agy login` 登录。Perch 默认查找 `%LOCALAPPDATA%\agy\bin\agy.exe`，也可以在模型卡片中选择其他安装路径。无需填写 API Key。

- **首次使用**　在引导气泡中选择「Antigravity CLI」，点击「连接」。Perch 获取 CLI 的默认模型和推理强度，连接成功后设为主对话。
- **已有模型**　打开「设置 → 模型 → 添加模型 → Antigravity CLI」，点击「刷新模型」，选择模型和推理强度。点击「设为主对话」后保存。只想给一个人格使用时，在「人格」页为它指定模型并保存。人格单独指定的模型优先于主对话。
- **检查连接**　刷新模型和测试连接会建立专属会话，不发送聊天消息。打开设置页只检查程序签名。

Perch 校验 `agy.exe` 的 Google 数字签名，通过 `agy acp --stdio` 启动独立进程。连接时检查协议版本、会话恢复和人格提示能力。恢复会话前、打开会话后和发送消息前，都会检查专属会话文件以及日常桌面端和 CLI 的会话目录、最近记录。发现重复编号时会停止连接。

## 会发送什么

Perch 将各人格的 ACP 会话保存在 `%LOCALAPPDATA%\Perch\Antigravity`，每个人格单独绑定一个会话编号。每次打开时附加人格名称、提示词和示例对话，只提交本次用户输入、主动选择的文本附件和图片，不把其他服务商的历史重新发给 CLI。切换同一人格的模型沿用原会话。清空 Perch 对话会解除该人格的绑定。「清除专属数据」会移除本机所有人格的专属 CLI 数据，云端记录由服务商管理。

用户原有的辅助模型仍可以按设置处理聊天记录，用于记忆、总结、翻译等；未选辅助模型时，Antigravity 不充当后台模型。ACP 客户端不向 CLI 提供文件系统、终端或 MCP 服务，也不自动批准权限请求。隔离的是应用数据与工作目录，并非 Windows 用户权限。使用同一 Google 账号会共享额度，登录和云端数据处理由官方运行时负责。

参考：[Google 条款第 6 条](https://antigravity.google/terms/)、[官方 ACP 接口](https://antigravity.google/docs/ide/extensions/acp/)。不修改 CLI，不提取登录凭据，不提供模型代理。

## 复核本地会话隔离

1. 记录日常客户端的会话编号、配置摘要及现有进程。使用独立测试人格和一次性标识做图文测试，不使用真实聊天内容。
2. 从仓库根目录运行 `cargo test --manifest-path src-tauri/Cargo.toml --lib antigravity::tests::isolated_handshake -- --ignored` 检查新建会话、切换强度和跨进程恢复。另一个测试 `isolated_image_turn` 会发送一张纯色图片，消耗一次真实对话额度。请分别运行。
3. 在 `%LOCALAPPDATA%\Perch\ACP-Check` 或其一级子目录中保存 `run.json`，包含 `marker`、`sha256`（CLI 文件摘要）、`ids`（测试会话 GUID 数组）、`checkedAtUnix`（采样完成时间，秒）。不提交本机证据、数据库或运行日志。
4. 重启前后分别运行 `pwsh -NoProfile -File tools/check-acp-isolation.ps1`。脚本默认读取最近修改的 `run.json`，可用 `-Evidence` 指定文件。退出码 3 表示当前检查通过，等待重启复查。1 表示检查失败或 CLI 文件已变化。0 表示重启后自动检查通过。脚本只核对测试记录，不控制程序启用状态。
5. 重启后还需核对桌面全文搜索、日常 CLI 的 `/resume` 两个页签和 Agent View。若原来已有日常会话，核对 `agy -c` 恢复目标。若日常 CLI 从未初始化，保留用户偏好，在独立对照目录验证续聊并标记日常界面尚待确认。
