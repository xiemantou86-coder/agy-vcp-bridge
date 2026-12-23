'use strict';

const fs = require('node:fs');
const path = require('node:path');

function getExtraNodePaths() {
  const raw = process.env.NODE_PATH || '';
  const list = raw.split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  const localNm = path.join(__dirname, 'node_modules');
  if (fs.existsSync(localNm) && !list.includes(localNm)) list.unshift(localNm);
  return list;
}

const extraNodePaths = getExtraNodePaths();
const esbuildPath = require.resolve('esbuild', { paths: extraNodePaths.length ? extraNodePaths : undefined });
const esbuild = require(esbuildPath);

async function buildUi() {
  const cssPath = path.join(__dirname, 'ui_src', 'styles.css');
  const entryPath = path.join(__dirname, 'ui_src', 'app.mjs');
  const outHtmlPath = path.join(__dirname, 'vcp_status_app.html');

  const css = fs.readFileSync(cssPath, 'utf8');
  const bundle = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    nodePaths: extraNodePaths,
  });

  const jsCode = bundle.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VCP 状态监控</title>
  <style>${css}</style>
</head>
<body data-view-mode="pane">
  <div class="app-shell">
    <section class="hero-card" id="heroCard" data-state="idle">
      <div class="avatar-wrap" title="实时状态头像（支持序列帧 / Spritesheet 图集 / GIF 动图热加载）">
        <div class="avatar-inner">
          <canvas id="avatarCanvas" width="188" height="188"></canvas>
          <img id="avatarImg" class="avatar-img" alt="avatar" hidden />
        </div>
        <span class="work-corner-badge" id="workCornerBadge" hidden>✏️ 工作中</span>
        <div class="state-dot-corner"><span class="state-dot-core"></span></div>
      </div>
      <div class="hero-body">
        <div class="hero-topline full-only"><span class="status-pill" id="statusPill">🟢 连接检测中…</span></div>
        <h1 class="hero-title" id="heroTitle">正在连接本机 VCP…</h1>
        <p class="hero-subtitle" id="heroSubtitle">准备同步本机端口与 VCP 调用状态</p>
        <div class="meta-chips full-only">
          <span class="chip" id="chipGrants">📚 授权 -- 本</span>
          <span class="chip" id="chipToken">🔑 令牌检测中</span>
          <span class="chip" id="chipAvatar">🎨 默认三态图标</span>
        </div>
      </div>
      <div class="pane-status-right pane-only">
        <div class="port-dots" id="portDots" title="VCP 服务端口状态"></div>
        <div class="hook-icon-bar">
          <button class="icon-toggle active" id="btnPaneRecall" type="button" title="被动记忆回忆: 开">🧠</button>
          <button class="icon-toggle" id="btnPaneMeta" type="button" title="元思考星池注入: 关">✨</button>
        </div>
      </div>
    </section>

    <button class="port-alert-bar pane-only" id="portAlertBar" type="button" hidden></button>

    <div class="toolbar full-only">
      <div class="btn-group">
        <button class="btn primary" id="btnPing" type="button">🐾 试调一下</button>
        <button class="btn" id="btnReloadFrames" type="button">🎞️ 重载动画</button>
        <button class="btn" id="btnToggleDrawer" type="button">📂 动画槽位</button>
      </div>
      <div class="btn-group">
        <button class="btn" id="btnPause" type="button">⏸ 暂停</button>
        <button class="btn" id="btnClear" type="button">🧹 清空</button>
      </div>
    </div>

    <section class="hook-panel full-only" id="hookPanel">
      <div class="hook-left">
        <span class="section-title">🧠 被动记忆 Hook</span>
        <span class="chip" id="hookStateChip">待配置记忆库</span>
      </div>
      <div class="btn-group">
        <button class="btn toggle-on" id="btnPassiveRecall" type="button">🧠 被动回忆: 开</button>
        <button class="btn" id="btnPassiveMeta" type="button">✨ 元思考: 关</button>
      </div>
    </section>

    <div class="frames-drawer full-only" id="framesDrawer">
      <div>支持丢入 <code>0001.png</code> 序列帧、<code>manifest.json</code> Spritesheet 图集或单张 <code>.gif/.webp</code> 动图（可放根目录或分放 <code>idle/</code>、<code>working/</code>、<code>working_write/</code>、<code>working_laptop/</code>、<code>offline/</code>），<strong>1.5s 内自动热切换</strong>：</div>
      <div class="frames-drawer-row">
        <code id="framesDirCode">assets/avatar_frames</code>
        <button class="btn" id="btnPlaybackMode" type="button">播放: 往返</button>
      </div>
      <div class="frames-drawer-row">
        <span>动作预览：</span>
        <div class="btn-group" id="previewBar">
          <button class="btn active" data-preview="auto" type="button">自动</button>
          <button class="btn" data-preview="idle" type="button">待命</button>
          <button class="btn" data-preview="working_write" type="button">📝 写字</button>
          <button class="btn" data-preview="working_laptop" type="button">💻 电脑</button>
          <button class="btn" data-preview="offline" type="button">离线</button>
        </div>
      </div>
    </div>

    <section class="ports-grid full-only" id="portsGrid"></section>

    <section class="inbox-panel" id="inboxPanel">
      <div class="inbox-head full-only">
        <div class="inbox-title-wrap">
          <span class="section-title">📬 VCP 收件箱</span>
          <span class="inbox-unread-pill" id="inboxUnreadPill" hidden>0 未读</span>
        </div>
        <div class="btn-group">
          <button class="btn" id="btnNewTopicPolicy" type="button" title="切换新 VCP 话题投递策略：进默认窗 / 自动开新窗">🌱 新话题: 默认窗</button>
          <button class="btn toggle-on" id="btnAutoForward" type="button">🔔 自动转交: 开</button>
        </div>
      </div>
      <div class="route-status-badge unlocked full-only" id="routeStatusBadge">路由状态加载中…</div>
      <div class="inbox-route-bar full-only">
        <span class="route-label">📍 本窗:</span>
        <div class="btn-group route-pills" id="routePills"></div>
        <button class="btn mini-btn" id="btnFullSyncConvs" type="button" title="从 Antigravity 同步最新对话列表">🔄 刷新</button>
        <button class="btn" id="btnSetDefaultConv" type="button" title="将当前绑定会话设为默认收信窗口">⭐ 设为默认</button>
        <button class="btn" id="btnLockDefaultConv" type="button" title="锁定/解锁默认收信窗口，防止副窗误抢">🔓 未锁定</button>
      </div>
      <div class="topic-routes-bar full-only" id="fullTopicRoutes" hidden></div>

      <div class="pane-route-strip pane-only" id="paneRouteStrip" role="button" tabindex="0" title="点击展开/收起本窗路由切换">
        <span class="pane-route-text" id="paneRouteText">📍 路由检测中…</span>
        <div class="pane-route-right">
          <span class="inbox-unread-pill" id="paneUnreadPill" hidden>0</span>
          <button class="btn mini-btn" id="btnPaneBindQuick" type="button" hidden>设为本窗</button>
          <span class="pane-route-caret" id="paneRouteCaret">▾</span>
        </div>
      </div>
      <div class="pane-route-drawer pane-only" id="paneRouteDrawer" hidden>
        <div class="pane-route-tools">
          <div class="btn-group route-pills" id="paneRoutePills"></div>
          <div class="btn-group pane-route-actions">
            <button class="btn mini-btn" id="btnPaneNewTopicPolicy" type="button" title="切换新 VCP 话题投递策略：进默认窗 / 自动开新窗">🌱 默认窗</button>
            <button class="btn mini-btn" id="btnPaneSyncConvs" type="button" title="从 Antigravity 同步最新对话列表">🔄 刷新</button>
            <button class="btn mini-btn" id="btnPaneAddConvToggle" type="button" title="手动添加或重命名会话绑定">＋ 添加</button>
          </div>
        </div>
        <div class="topic-routes-bar" id="paneTopicRoutes" hidden></div>
        <form class="pane-add-form" id="paneAddConvForm" hidden>
          <input class="pane-add-input" id="inpPaneConvId" type="text" placeholder="会话 ID（如 8 位前缀或 UUID）" />
          <input class="pane-add-input" id="inpPaneConvTitle" type="text" placeholder="显示名称" />
          <button class="btn mini-btn primary" id="btnPaneAddConvSave" type="submit">保存</button>
        </form>
        <div class="pane-route-hint">点某话题卡片的「转交」或「绑本窗」会自动记住分话题路由；开启「开新窗」后全新 VCP 话题自动建独立窗</div>
      </div>

      <div class="inbox-notice" id="inboxNotice" hidden></div>
      <div class="inbox-list" id="inboxList">
        <div class="feed-empty">信箱空空如也，VCP 侧发来消息后会显示在这里~</div>
      </div>
    </section>

    <div class="section-head">
      <span class="section-title">最近 VCP 调用时间线</span>
      <span class="section-meta" id="feedMeta">实时轮询 1.5s</span>
    </div>
    <section class="feed-list" id="feedList"><div class="feed-empty">等待首次状态同步…</div></section>
  </div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

  fs.writeFileSync(outHtmlPath, html, 'utf8');
  console.log(`Built UI: ${outHtmlPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
}

async function buildMcpBundle() {
  const outBundlePath = path.join(__dirname, 'vcp_bridge_mcp.bundle.cjs');

  await esbuild.build({
    absWorkingDir: __dirname,
    entryPoints: ['vcp_bridge_mcp.cjs'],
    outfile: 'vcp_bridge_mcp.bundle.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node20'],
    minify: true,
    keepNames: true,
    legalComments: 'none',
    nodePaths: extraNodePaths,
  });

  const size = fs.statSync(outBundlePath).size;
  console.log(`Built MCP bundle: ${outBundlePath} (${size} bytes)`);
}

async function main() {
  await buildUi();
  await buildMcpBundle();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
