# VCP Bridge 本地协同与安全边界规范

本规则随 `vcp-bridge` 插件启用生效，用于约束 Antigravity 与本机 VCP（VCPToolBox / VCPChat）的日常安全协同。

1. **工具调用命名与零泄密红线**：
   - 调用本插件暴露的 MCP 工具时，`ServerName` 为 `vcp-bridge_vcp`，`ToolName` 使用原始名称（如 `vcp_open_status`、`vcp_memory_search`、`vcp_bridge_list`、`vcp_bridge_schema`、`vcp_bridge_exec`、`vcp_list_diaries`、`vcp_read_diary`、`vcp_list_topics`、`vcp_read_topic`）。
   - 严禁读取、打印、记录或回显 `config.env`、`mcp_config.json`、`rivermemo_read_token.txt` 或任何 API Key / 只读令牌。
   - 严禁尝试绕过服务端白名单去读取未授权的私人日记本（如遇到 `HTTP 403`，如实反馈权限限制，不强行探测或绕过）。

2. **VCP 内部数据只读保护**：
   - 严禁使用原生文件编辑工具直接写入、覆盖或删除 `VCPToolBox/dailynote/` 下的日记源文件、`VCPToolBox/VectorStore*` 数据库文件，或 `VCPChat/AppData/` 下的 `history.json` / `config.json` / 数据库文件。
   - 需要记录经验或笔记时，优先经 `vcp_bridge_exec`（或插件内置 CLI `bin/vcp-agent-cli.mjs`）调用 `DailyNote`（经 `:6005/v1/human/tool` 排队入库并增量更新向量索引），写完后使用 `vcp_read_diary` 回读核对。

3. **RiverMemo V5 Tag 长度硬上限**：
   - 调用 `DailyNote` 写入笔记时，`Content` 开头不要重复写 `[YYYY-MM-DD] - ...` 日期头（`DailyNote` 会自动拼接）。
   - 含中文的 `Tag` 长度严格不超过 `20` 个字符，纯非中文不超过 `40` 个字符，且不得包含日期格式（如 `YYYY-MM-DD`），避免被 `rust-vexus-lite` 提取器静默丢弃。

4. **Tier-3 安全围栏与异步防重试**：
   - 通过 `bin/vcp-agent-cli.mjs` 直调 VCP 插件时，遵循其内置 Tier-3 拦截策略，不绕过拦截去调用高危本地命令/桌面控制桥（如 `PowerShellExecutor`、`FileOperator`、`ScreenPilot`、`DesktopRemote` 等）。
   - 通过 `vcp_bridge_exec` 执行工具时，若返回业务失败或 `outcome=unknown`（超时/断连），严禁自动重试，须先核查实际执行状态。

5. **主动记忆与扩展用法**：
   - 遇到历史架构决策、跨端协议排查或需要经 `vcp_bridge_exec` / `bin/vcp-agent-cli.mjs` 调用 `LightMemo` / `DailyNote` / 联网检索插件时，先加载 `vcp-tool-and-memory` Skill 按规范操作；若额外接入了 VCPChat ProjectForge V5，加载 `vcp-projectforge-dev` Skill。
