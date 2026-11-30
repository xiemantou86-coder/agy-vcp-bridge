# vcp-bridge — Antigravity × VCP 生态互联插件

将 **Antigravity** 与本地 **VCP 生态（VCPToolBox / VCPChat）** 无缝打通的轻量标准插件。通过 **1 个零依赖本地 stdio MCP Server + 原生 MCP App 监控面板 + `PreInvocation` 被动记忆召回 Hook + 安全 CLI 工具桥**，让你在 Antigravity 中直接具备实时连接监控、自动回忆、只读日记检索、话题查看与消息收件箱能力。

> 本仓库为**通用分享版**：已剥离所有个人路径、角色设定与私有凭据，内置零依赖单文件 MCP Bundle，无需执行 `npm install` 即可开箱使用（支持 Windows / macOS / Linux）。

---

## ✨ 核心功能

1. **实时状态监控与收件箱面板（MCP App · `vcp_open_status`）**
   - 支持 Antigravity 对话右侧边栏（`aux_pane`）与左侧完整页（`global`）双视图自适应。
   - 每 `1.5s` 自动探测本机 VCP 端口延迟（默认 `6005 / 6006 / 3000`，可自定义）、只读令牌与授权库数量、以及最近 `MCP / HOOK / CLI` 调用时间线。
   - **自定义动画头像槽位**：将序列帧（`.png`/`.webp`/`.jpg`）、单张动图（`.gif`/`.webp`）或 Spritesheet 图集放入 `assets/avatar_frames/`，1.5s 内自动热加载生效。
   - **VCP 文件收件箱**：监听本地 `~/.vcp-bridge/inbox/outbox/`，支持手动转交、自动转交、会话绑定锁定保护与频控冷却，防止多窗口误抢消息。

2. **被动记忆召回 Hook（`PreInvocation`）**
   - 在每轮对话首次模型调用前自动查询你授权的白名单日记本，将高相关记忆片段以只读参考形式注入上下文，并在对话中透明展示命中条数、耗时与来源日记本。
   - 支持面板一键开关「🧠 被动回忆」与「✨ 元思考星池」，内置 10 分钟请求去重与 30 秒离线冷却保护（VCP 未启动时静默退让，绝不卡死对话）。

3. **只读记忆与话题 MCP 工具（`vcp-bridge_vcp`）**
   - **语义检索**：`vcp_memory_search`（走独立只读令牌直连 `/v1/memory/search`，支持上下文对齐、`coreTags`、`associate` 联想与 `metaThinking` 星池）。
   - **日记原文**：`vcp_list_diaries`、`vcp_search_diaries`、`vcp_read_diary`（严格只读遍历 `VCPToolBox/dailynote/`）。
   - **VCPChat 话题**：`vcp_list_agents`、`vcp_list_topics`、`vcp_read_topic`（严格只读查看 `VCPChat/AppData/`）。

4. **安全 CLI 工具桥（`bin/vcp-agent-cli.mjs`）**
   - 支持通过 `POST /v1/human/tool` 写入 `DailyNote` 日记、查询冷库 `LightMemo` 或调用其他 VCP 插件，内置 **Tier-3 安全围栏**（拦截高危命令与桌面控制桥）并自动记录调用遥测。

---

## 📋 前置条件

- **Antigravity**（支持 Plugins / MCP Apps / Hooks）
- **Node.js ≥ 20**（插件运行时零第三方依赖，仅依赖 Node 内置模块）
- **VCPToolBox**（包含 `/v1/memory/search` 与 `/v1/human/tool` 接口的主线版本）；如需查看话题，另需本机 **VCPChat** 数据目录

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
2. VCPToolBox 根目录（用于只读搜索 `dailynote/` 和探测 `config.env`）
3. VCPChat `AppData` 目录（可选，用于读取 Agent 与话题记录）
4. 白名单日记本列表、默认署名等个性化选项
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
  "title": "构建任务已完成",
  "body": "详细检查结果与日志摘要...",
  "expect_reply": false,
  "auto_wake": true
}
```

打开右侧边栏「VCP 状态监控」面板后，收件箱会即时显示该纸条，可点击「📨 转交」或在锁定默认收信窗口后启用自动转交。

---

## 🧩 进阶：环境变量与可选扩展

### 常用环境变量（可覆盖 `~/.vcp-bridge/config.json`）

| 变量名 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `VCP_BRIDGE_HOME` | 配置、收件箱、遥测与默认令牌存放根目录 | `~/.vcp-bridge` |
| `VCP_BASE_URL` | VCPToolBox HTTP 地址 | `http://127.0.0.1:6005` |
| `VCP_TOOLBOX_DIR` | VCPToolBox 根目录（自动推导出 `dailynote` 与 `config.env`） | 空 |
| `VCP_DAILYNOTE_DIR` | 单独覆盖 `dailynote` 路径 | `<VCP_TOOLBOX_DIR>/dailynote` |
| `VCP_CHAT_APPDATA_DIR` | VCPChat `AppData` 路径 | 空 |
| `VCP_RIVERMEMO_TOKEN_FILE` | 独立只读令牌文件路径 | `<VCP_BRIDGE_HOME>/rivermemo_read_token.txt` |
| `VCP_RIVERMEMO_TOKEN` | 直接传入只读令牌字符串（优先级高于文件） | 空 |
| `VCP_MONITOR_PORTS` | 监控面板探测端口列表 `port:名称:角色,...` | `6005:...,6006:...,3000:...` |
| `VCP_AVATAR_FRAMES_DIR` | 自定义头像动画目录 | `<PLUGIN_ROOT>/assets/avatar_frames` |

### 可选接入 VCPChat `ProjectForge/mcpbridge`

如果你本机同时使用 VCPChat 内置的 `ProjectForge/mcpbridge`（代码索引 + 话题通信），可参考 [`docs/projectforge.mcp.example.json`](./docs/projectforge.mcp.example.json) 将 `vcp-projectforge` 合并到本地插件的 `mcp_config.json`（注意不要把含真实 `Key` 的配置文件提交到公开仓库）。

---

## 🛠️ 从源码重新构建（开发者）

本仓库已预先打包好 `server/vcp_status_app.html` 与 `server/vcp_bridge_mcp.bundle.cjs`。如果你修改了 `server/` 或 `server/ui_src/` 源码，可以按如下步骤重新编译：

```bash
cd server
npm install
npm run build
```

发布前可使用 Antigravity CLI 做严格校验：

```bash
agy plugin validate . --strict
```

---

## 📄 License

[MIT](./LICENSE)
