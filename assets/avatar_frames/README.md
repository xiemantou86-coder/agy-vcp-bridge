# MCP App 动画头像槽位说明

把你喜欢的自定义动画素材放进本目录，**面板会在 1.5 秒内自动热加载生效，无需重新编译或重启 Antigravity**。可在面板点击「📂 动画槽位」切换「自动 / 待命 / 写字 / 电脑 / 离线」随时预览效果。

## 支持的三种格式（任选其一）

1. **序列帧图片（`.png` / `.webp` / `.jpg`）**
   按文件名编号（`0001.png`, `0002.png`…）放入本目录根目录，或分别放入 `idle/`、`working/`、`working_write/`、`working_laptop/`、`offline/` 子目录（空子目录自动回退）。
2. **单张动图（`.gif` / 动画 `.webp`）**
   只放 1 张 `.gif` 或 `.webp` 在根目录或对应状态子目录内，面板会自动用原生 `<img>` 播放，避免画布定格第 1 帧。
3. **Spritesheet 精灵图集（`manifest.json` 配置）**
   在 `manifest.json` 中声明 `"spritesheet": { "file": "sheet.webp", "cols": 5, "rows": 3, "count": 13 }`（也支持按 `idle` / `working` / `working_write` / `working_laptop` / `offline` 分别指定）。

## 播放参数调节（`manifest.json`）

- `"fps"`: `{ "idle": 10, "working": 10, "working_write": 10, "working_laptop": 10, "offline": 6 }`
- `"playback"`: `"loop"`（循环）或 `"pingpong"`（正倒往返）
- `"fit"`: `"cover"`（铺满）或 `"contain"`（完整居中）
