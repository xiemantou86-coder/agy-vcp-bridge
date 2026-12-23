# vcp-bridge — Antigravity × VCP 生态互联插件

将 **Antigravity** 与本地 **VCP 生态（VCPToolBox / VCPChat）** 无缝打通的轻量标准插件。通过 **1 个零依赖本地 stdio MCP Server（14 个工具，含原生 VCPToolBridge）+ 原生 MCP App 监控面板（分话题路由与自动开新窗）+ `PreInvocation` P0/P1 被动记忆召回 Hook + 安全 CLI 工具桥**，让你在 Antigravity 中直接具备实时连接监控、省流去重自动回忆、零子进程插件调用、只读日记检索、话题查看与消息收件箱能力。

> 本仓库为**通用分享版**：已剥离所有个人路径、角色设定与私有凭据，内置零依赖单文件 MCP Bundle，无需执行 `npm install` 即可开箱使用（支持 Windows / macOS / Linux）。

---

## ✨ 核心功能（`v2.1.0`）

1. **实时状态监控与 A+B 分话题收件箱面板（MCP App · `vcp_open_status`）**
   - 支持 Antigravity 对话右侧边栏（`aux_pane`）与左侧完整页（`global`）双视图自适应。
   - 每 `1.5s` 自动探测本机 VCP 端口延迟（默认 `6005 / 6006 / 6007 / 3000`，可自定义）、只读令牌与授权库数量、以及最近 `MCP / HOOK / CLI` 调用时间线。
   - **自定义动画头像槽位**：将序列帧（`.png`/`.webp`/`.jpg`）、单张动图（`.gif`/`.webp`）或 Spritesheet 图集放入 `assets/avatar_frames/`，1.5s 内自动热加载生效。
   - **VCP 文件收件箱 & A+B 分话题路由**：
     - 监听 `~/.vcp-bridge/inbox/outbox/`，支持手动转交、自动转交、默认窗口锁定保护与频控冷却。
     - 支持按 `source_topic_id` 记住专属路由（`topicRoutes`，最多 60 条），卡片一键「📌 绑本窗 / 🔓 解绑话题」，顶部展示路由芯片栏。
     - 支持切换 `🌱 默认窗` / `✨ 开新窗` 新话题策略（后台调本地 `CreateConversation` 自动创建并命名为 `[VCP] <标题>`）。
     - 通过 MCP `_meta` 会话 ID 与面板轮询维护 6 秒在线窗格心跳（`onlinePaneIds` / `targetOnline`），并配合 `window.name` 持久化本窗绑定。

2. **被动记忆召回 Hook v2.1.0（`PreInvocation`）**
   - 默认省流高精档：`k=5`、`maxChars=4800`、`timeoutMs=12000`、`historyMessages=4`、`messageChars=800`，直搜 `800` / 关联 `500` 字截断。
   - **同会话近 6 轮 `diary/file` 去重**：重复命中的条目自动缩为单行引用提示，遇 `/compact` 或 `<CONTEXT_SUMMARY>` 变更自动清零重置。
   - **RiverMemo P1 增强 + 自动降级**：默认开启 `useGroup`（`::Group`）与 `timeAware`（`::Time`），首轮或问「最近/近期」时注入一次 `recentDiaries` 与可选 `timelineAgent` 月度时间线；遇旧后端 `HTTP 400` 自动剥离 P1 字段重试，遇私人库/时间线 `HTTP 403` 自动回退。
   - **降噪与上下文对齐**：跳过 `invocationNum > 0` 与短确认词，清洗 `[VCP来信]` 包装头与 `/cmd` 命令，自动继承上轮助手回复里的 `[@anchor]` 到 `coreTags`，支持可选 `hookRoutes` 自定义路由与 `active_persona.json` 私人库隔离。

3. **14 个 MCP 工具（`vcp-bridge_vcp`）**
   - **原生 VCPToolBridge 工具桥（零子进程按需懒加载）**：`vcp_bridge_list`、`vcp_bridge_schema`、`vcp_bridge_exec`（兼容 `functionCall` 与旧 `toolName/toolArgs`，完整支持两阶段异步回执 `requestId` → `vcp_tool_status` → `taskId`、多模态 `image_url` data URL 转换、错误脱敏与 `outcome=unknown` 防盲目重试）。
   - **语义记忆检索**：`vcp_memory_search`（独立只读令牌直连 `/v1/memory/search`，支持 `useGroup` / `timeAware` / `isFreshStart` / `recentLimit` / `timelineAgent` / `conversation` / `coreTags` / `associate` / `metaThinking` 与 `HTTP 400` 自动降级）。
   - **日记原文只读**：`vcp_list_diaries`、`vcp_search_diaries`、`vcp_read_diary`（严格只读遍历 `VCPToolBox/dailynote/`）。
   - **VCPChat 话题只读**：`vcp_list_agents`、`vcp_list_topics`、`vcp_read_topic`（严格只读查看 `VCPChat/AppData/`）。
   - **面板与收件箱**：`vcp_open_status` 以及 3 个面板内部工具（`vcp_status_poll`、`vcp_load_avatar_pack`、`vcp_inbox_action`）。

4. **安全 CLI 工具桥（`bin/vcp-agent-cli.mjs`）**
   - 作为 `POST /v1/human/tool` 的 CLI 兜底入口，支持写入 `DailyNote` 日记、查询冷库 `LightMemo` 或调用其他 VCP 插件，内置 **Tier-3 安全围栏**并自动记录调用遥测。

---

## 📋 前置条件

- **Antigravity**（支持 Plugins / MCP Apps / Hooks）
- **Node.js ≥ 20**（插件运行时零第三方依赖，仅依赖 Node 内置模块）
- **VCPToolBox**（包含 `/v1/memory/search` 与 `/v1/human/tool` 接口的主线版本；使用 `vcp_bridge_*` 时需启用 VCPToolBridge）；如需查看话题，另需本机 **VCPChat** 数据目录

---

## 🚀 三步快速上手

### 第一步：安装插件到 Antigravity

将本插件目录（含 `plugin.json`）放到 Antigravity 全局插件目录下：

- **方式 A（下载 Release `.zip`）**：解压使路径结构为：
  ```text
  ~/.gemini/config/plugins/vcp-bridge/plugin.json
  ```
- **方式 B（Git 克隆）**：
  ```bash
  git clone https://github.com/xiemantou86-coder/agy-vcp-bridge.git ~/.gemini/config/plugins/vcp-bridge
  ```
  > Windows PowerShell 对应路径为：`$env:USERPROFILE\.gemini\config\plugins\vcp-bridge`

### 第二步：运行交互式配置向导（`setup.cjs`）

在插件目录下打开终端运行：

```bash
node setup.cjs
```

向导会引导你完成以下配置（全部保存在你本机 `~/.vcp-bridge/config.json`，**不会污染插件目录**）：
1. VCPToolBox 服务地址（默认 `http://127.0.0.1:6005`）
2. VCPToolBox 根目录（用于只读搜索 `dailynote/`、读取 `MEMORY_READ_GRANTS` 与探测 `localTrustVault.js`）
3. VCPChat `AppData` 目录（可选，用于读取 Agent 与话题记录）
4. 白名单日记本列表、默认署名、可选 `timelineAgent` 等个性化选项
5. **生成独立只读令牌**（`~/.vcp-bridge/rivermemo_read_token.txt`），并打印一行可直接复制的 `MEMORY_READ_GRANTS='{"sha256:...":[...]}'`

将向导打印的那一行 `MEMORY_READ_GRANTS=...` 添加到你的 `VCPToolBox/config.env` 后，重启一次 VCPToolBox 使授权生效。

随时可通过以下命令做只读自检（不会打印任何密钥）：

```bash
node setup.cjs --check
```

### 第三步：在 Antigravity 中打开面板

1. 刷新或重启 Antigravity（若已开启插件，新发现的插件会自动加载）。
2. 在对话右侧边栏点击 **`+`** 菜单（或左侧全局菜单），选择 **「VCP 状态监控」**。
3. 确认状态灯变绿、白名单日记本与只读令牌显示就绪，即可点击 **「🐾 试调一下」** 验证连通！

---

## 🔒 为什么必须用独立只读令牌（`MEMORY_READ_GRANTS`）？

VCPToolBox 的 `/v1/memory/search` 接口使用**与主 `Key` 隔离的只读令牌机制**：
- 你将随机生成的只读令牌保存在本机 `~/.vcp-bridge/rivermemo_read_token.txt`；
- 在 `VCPToolBox/config.env` 的 `MEMORY_READ_GRANTS` 中只写入该令牌的 `sha256:` 摘要与允许检索的公开/技术日记本白名单；
- 即使被动召回 Hook 每轮自动运行，它也**只能读取你明确放行的笔记本**，无法访问私密日记本（请求未授权本会立刻返回 `HTTP 403`），也绝不会接触你的主 `Key`。

---

## 🎨 自定义状态头像与动画槽位

面板内置三套轻量 SVG 默认状态图标（`idle` / `working` / `offline`）。你也可以把自己的角色立绘或动图放进插件目录下的 `assets/avatar_frames/`：

- 详细格式说明见 [`assets/avatar_frames/README.md`](./assets/avatar_frames/README.md)
- 支持：编号序列帧、单张 `.gif` / `.webp` 动图、以及 `manifest.json` Spritesheet 精灵图集
- 放入后无需重启或编译，面板会在 **1.5 秒内**自动检测并切换

---

## 📬 使用 VCP 文件收件箱（反向投递消息）

若你想让 VCP 侧（例如定时任务或 VCP Agent 脚本）主动给当前 Antigravity 会话发通知或投递结果，只需往 `~/.vcp-bridge/inbox/outbox/` 写入一个 `.json` 文件（如 `msg_001.json`）：

```json
{
  "msg_id": "msg_20261130_001",
  "from_agent": "VCP",
  "source_topic_id": "topic_example_001",
  "title": "构建任务已完成",
  "body": "详细检查结果与日志摘要...",
  "expect_reply": false,
  "auto_wake": true
}
```

打开右侧边栏「VCP 状态监控」面板后，收件箱会即时显示该纸条，可点击「📨 转交」「📌 绑本窗」、锁定默认收信窗，或开启「✨ 开新窗」让全新 VCP 话题自动建独立会话。

---

## 🧩 进阶：环境变量与可选扩展

### 常用环境变量（可覆盖 `~/.vcp-bridge/config.json`）

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `VCP_BRIDGE_HOME` | 配置、收件箱、遥测与默认令牌存放根目录 | `~/.vcp-bridge` |
| `VCP_BASE_URL` | VCPToolBox HTTP 地址 | `http://127.0.0.1:6005` |
| `VCP_TOOLBOX_DIR` | VCPToolBox 根目录（自动推导出 `dailynote`、`config.env` 与 `localTrustVault`） | 空 |
| `VCP_DAILYNOTE_DIR` | 单独覆盖 `dailynote` 路径 | `<VCP_TOOLBOX_DIR>/dailynote` |
| `VCP_CHAT_APPDATA_DIR` | VCPChat `AppData` 路径 | 空 |
| `VCP_RIVERMEMO_TOKEN_FILE` | 独立只读令牌文件路径 | `<VCP_BRIDGE_HOME>/rivermemo_read_token.txt` |
| `VCP_RIVERMEMO_TOKEN` | 直接传入只读令牌字符串（优先级高于文件） | 空 |
| `VCP_TIMELINE_AGENT` | 可选 `VCPTimeLine` 角色名（留空则不请求月度时间线） | 空 |
| `VCP_ACTIVE_PERSONA_FILE` | 可选多角色私人日记隔离配置文件路径 | `<VCP_BRIDGE_HOME>/active_persona.json` |
| `VCP_TOOL_BRIDGE_WS_URL` | 可选覆写 `VCPToolBridge` WebSocket 地址 | 由 `VCP_BASE_URL` 推导 |
| `VCP_TOOL_BRIDGE_KEY` | 可选 `VCPToolBridge` 认证密钥（优先级高于 `localTrustVault`） | 空 |
| `VCP_NEW_TOPIC_MODEL` | 自动开新窗时可选指定会话模型 ID | 空 |
| `VCP_MONITOR_PORTS` | 监控面板探测端口列表 `port:名称:角色,...` | `6005:...,6006:...,6007:...,3000:...` |
| `VCP_AVATAR_FRAMES_DIR` | 自定义头像动画目录 | `<PLUGIN_ROOT>/assets/avatar_frames` |

在 `~/.vcp-bridge/config.json` 中还可以可选配置 `hookRoutes`（最多 20 条）实现按工作区路径或问题关键词动态分流日记本与 `coreTags`：

```json
{
  "hookRoutes": [
    {
      "id": "dev",
      "label": "开发",
      "pathPattern": "my-app|src",
      "queryPattern": "shader|build|render",
      "diaries": ["DevNotes", "PublicNotes"],
      "coreTags": ["Dev", "Build"]
    }
  ]
}
```

### 可选接入 VCPChat `ProjectForge/mcpbridge`（V5 中央代理）

如果你本机同时使用 VCPChat 官方 **V工程 V5**（`ProjectForge/mcpbridge` 中央 HTTP 代理），可参考 [`docs/projectforge.mcp.example.json`](./docs/projectforge.mcp.example.json) 与内置 Skill [`skills/vcp-projectforge-dev/SKILL.md`](./skills/vcp-projectforge-dev/SKILL.md) 将 `vcp-projectforge` 合并到本地插件的 `mcp_config.json`（切勿把含真实 `Token` / `Key` 的配置提交到公开仓库）。

---

## 🛠️ 从源码构建与测试（开发者）

本仓库已预先打包好 `server/vcp_status_app.html` 与 `server/vcp_bridge_mcp.bundle.cjs`。如果你修改了 `server/`、`hooks/` 或 `server/ui_src/` 源码，可以按如下步骤重新编译与测试（含 20 项离线单元测试）：

```bash
cd server
npm install
npm run build
npm test
```

发布前可使用 Antigravity CLI 做严格校验：

```bash
agy plugin validate . --strict
```

---

## 📄 License

[MIT](./LICENSE)
