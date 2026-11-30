---
name: vcp-tool-and-memory
description: >-
  Antigravity 与本机 VCP（VCPToolBox :6005 / VCPChat）的日常记忆检索、DailyNote 经验写回与安全插件直调指南。
  适用于：检索 VCP 热库语义记忆（vcp_memory_search）、全文/逐篇只读查阅日记（vcp_list_diaries / vcp_search_diaries / vcp_read_diary）、
  只读查看 VCPChat 角色与话题（vcp_list_agents / vcp_list_topics / vcp_read_topic）、通过 bin/vcp-agent-cli.mjs 写回 DailyNote 日记或调用 Tier 1/2 VCP 插件，
  以及排查 /v1/memory/search 与 /v1/human/tool 状态码问题。
---

# VCP 记忆检索与工具协作指南（vcp-tool-and-memory）

本 Skill 面向 Antigravity 与本机 VCP 生态（`VCPToolBox` / `VCPChat`）的日常协作，规范**主动/被动记忆检索、经验日记写回以及经 `/v1/human/tool` 安全调用 VCP 插件**的标准做法。

---

## 一、记忆与话题检索路由表

插件启用后，原生 `PreInvocation` 被动记忆召回 Hook（`hooks/vcp_memory_recall_hook.cjs`）会在每轮对话首跳前自动检索已配置的白名单热库日记（可通过侧栏「VCP 状态监控」面板的 `🧠 / ✨` 按钮实时开关）。需要更深入检索、精确关键字排查或读取话题时，按以下路由选择：

| 场景 | 优先方式 | 工具 / 命令 | 说明与边界 |
| :--- | :--- | :--- | :--- |
| **热库被动召回（每轮首跳）** | 原生 Hook（`vcp-bridge`） | `hooks/vcp_memory_recall_hook.cjs` | 读取 `~/.vcp-bridge/hook_config.json` 与 `config.json`；默认命中后以只读摘要注入，带 `10` 分钟去重与 `30` 秒失败冷却 |
| **热库语义回忆（主动首选）** | 原生 MCP（`vcp-bridge_vcp`） | `vcp_memory_search` | 使用独立只读令牌直连 `/v1/memory/search`，支持 `diaries`、`k`、`conversation`、`coreTags`、`associate`、`metaThinking`；未授权日记本返回 `HTTP 403` |
| **精确关键字 / 通读全文** | 原生 MCP（`vcp-bridge_vcp`） | `vcp_list_diaries` / `vcp_search_diaries` / `vcp_read_diary` | 适合已知精确文件名、报错原文或符号名的大小写不敏感全文子串检索（严格只读） |
| **查阅 VCPChat 角色与话题** | 原生 MCP（`vcp-bridge_vcp`） | `vcp_list_agents` / `vcp_list_topics` / `vcp_read_topic` | 从本地 `VCPChat/AppData` 只读读取角色、话题列表和最近消息 |
| **TDB 冷库语义检索** | 插件内置 CLI | `node <plugin_root>/bin/vcp-agent-cli.mjs cold "<查询词>" "<库名>" 3` | 通过 `LightMemo` 检索冷知识库（需 VCPToolBox 配置 `[知识库:...]` 支持） |
| **直调 VCP 其他插件** | 插件内置 CLI | `node <plugin_root>/bin/vcp-agent-cli.mjs tool <PluginName> '{"...":"..."}'` | 经 `POST /v1/human/tool` 调用，受 Tier-3 本地安全策略约束 |

---

## 二、经验写回与 RiverMemo V5 Tag 规范（`DailyNote`）

### 2.1 唯一写回通道与硬规范
- **统一入口**：写日记必须通过插件内置 CLI `<plugin_root>/bin/vcp-agent-cli.mjs`（`note` 子命令或 ESM `import { callVcpTool } from '.../bin/vcp-agent-cli.mjs'`）走 `POST /v1/human/tool` 调用 `DailyNote` 入库。**严禁直接用 `write_file` 修改 `VCPToolBox/dailynote/` 下的文件**。
- **严禁重复写日期头**：`DailyNote` 插件会自动在文本顶部拼接 `[YYYY-MM-DD] - <maid>`，传给 `Content` 的开头不要再手写 `[YYYY-MM-DD] - ...`。
- **标签覆盖与更新**：
  - 传入独立 `Tag` 参数会覆盖 `Content` 末尾的 `Tag:` 行，二者保留一处一致即可。
  - `command: "update"` 通常要求 `target` 足够精确并显式传入 `folder`（建议附带 `fileName` 片段），防止多篇误命中。
- **写后必回读核对**：调完 `DailyNote` 后用 `vcp_read_diary` 回读确认顶部为单层日期头、正文未截断且 `Tag:` 行完整。
- **零泄密铁律**：日记正文严禁写入任何 `Key`、`VCP_API_KEY`、只读令牌或带凭据 URL。

### 2.2 RiverMemo V5 河道排序与 Tag 长度硬上限
1. **河道排序流向**：**事件／专名领头 → 机制／概念居中 → 泛化归类殿后**，建议单篇控制在 `5–8` 枚精炼 Tag，多主题优先拆篇。
2. **正文-Tag 闭合**：每个 Tag 都应在正文中有实质提及。
3. **Rust 提取器长度硬上限（防静默丢弃）**：`rust-vexus-lite` 提取 Tag 时超限会**静默丢弃且不报错**——
   - **含中文 Tag 严格 ≤ 20 个字符**；
   - **纯非中文 Tag 严格 ≤ 40 个字符**；
   - **严禁包含日期格式**（如 `YYYY-MM-DD` / `YYYY年MM月`）。

---

## 三、`/v1/human/tool` 安全分级与 CLI 用法

### 3.1 安全分级边界
| 分级 | 说明 | 典型插件举例 | 调用要求 |
| :--- | :--- | :--- | :--- |
| **Tier 1** | 后端只读 / 低风险检索 | `LightMemo`、`DailyNoteSearcher`、`DailyNoteManager`、`VSearch`、`UrlFetch`、`DeepWikiVCP`、`ToolCallRecordQuery` | 可按需通过 CLI 调用 |
| **Tier 2** | 受控写入 / 耗外部资源 | `DailyNote`、`TopicSponsor`、各类生图/视频插件、`ComfyUIBridge` 写命令 | 生图或写入类操作应经用户确认；`ComfyUIBridge` 写命令须显式传 `confirm=true` |
| **Tier 3** | 高危本地命令 / 桌面接管 | `PowerShellExecutor`、`FileOperator`、`ServerFileOperator`、`PluginManager`、`ScreenPilot`、`DesktopRemote` 等 | **CLI 本地硬拦截（返回 `TIER3_BLOCKED`）**；独家 GUI 桥（`GodotBridge` 等）默认拦截，除非显式设 `VCP_ALLOW_GUI_BRIDGE=1` |

### 3.2 CLI 常用示例
```bash
# 1. 热库语义检索
node <plugin_root>/bin/vcp-agent-cli.mjs search "状态面板 端口探测" "开发笔记,公共知识" 5

# 2. 冷库 TDB 检索
node <plugin_root>/bin/vcp-agent-cli.mjs cold "插件协议" "VCP知识库" 3

# 3. 写入一篇日记
node <plugin_root>/bin/vcp-agent-cli.mjs note "开发笔记" "正文内容..." "专题名, 核心机制, 排障记录" "简短标题"

# 4. 查看近期调用遥测
node <plugin_root>/bin/vcp-agent-cli.mjs status
```

> 多行复杂正文建议通过 Node ESM 脚本 `import { callVcpTool } from 'file:///.../bin/vcp-agent-cli.mjs'` 传入对象参数，避免命令行引号转义出错。

---

## 四、常见 HTTP 状态码排障

| 端点 | 状态码 | 含义与处置 |
| :--- | :--- | :--- |
| `POST /v1/memory/search` | `400` | `query` 为空、`diaries` 非非空数组、或 `k` 非正整数 |
| `POST /v1/memory/search` | `401` | 独立只读令牌缺失、过期或与 `VCPToolBox/config.env` 中的 `MEMORY_READ_GRANTS` sha256 摘要不匹配；运行 `node setup.cjs` 重新对齐 |
| `POST /v1/memory/search` | `403` | 请求的 `diaries` 或 `metaThinking` 中包含未列入服务端 `MEMORY_READ_GRANTS` 白名单的笔记本 |
| `POST /v1/memory/search` | `503` | `VCPToolBox` 的记忆桥或向量嵌入服务尚未就绪 |
| `POST /v1/human/tool` | `401` | `VCP_API_KEY` 缺失或与 `VCPToolBox/config.env` 中的 `Key` 不匹配 |
| `POST /v1/human/tool` | `500` | 插件参数校验失败，或目标是依赖 `VCPChat` 客户端在线的分布式插件但客户端未打开 |
