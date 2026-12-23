import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

const POLL_INTERVAL_MS = 1500;
const FALLBACK_FRAME_MIN_MS = 42;
const ALL_STATES = ['idle', 'working', 'working_write', 'working_laptop', 'offline'];

const state = {
  viewMode: 'pane',
  paused: false,
  pollInFlight: false,
  avatarLoadInFlight: false,
  dispatchInFlight: false,
  canSendMessage: false,
  myConversationId: '',
  myConversationTitle: '',
  lastRoutePillsSig: '',
  confirmDefaultSwitchUntil: 0,
  paneRouteOpen: false,
  panePortsExpanded: false,
  processedExpanded: false,
  expandedMsgIds: new Set(),
  openMenuMsgIds: new Set(),
  expandedFeedGroups: new Set(),
  playbackOverride: null, // null | 'loop' | 'pingpong'
  previewOverride: null,  // null (auto) | 'idle' | 'working_write' | 'working_laptop' | 'offline'
  snapshot: null,
  heroState: 'idle',
  avatar: {
    rev: null,
    hasCustomFrames: false,
    framesDir: '',
    manifest: { fps: { idle: 10, working: 10, working_write: 10, working_laptop: 10, offline: 6 }, playback: 'pingpong', fit: 'contain' },
    fallbacks: { idle: null, working: null, offline: null },
    assets: { idle: null, working: null, working_write: null, working_laptop: null, offline: null },
  },
  anim: {
    lastRafMs: performance.now(),
    lastFallbackDrawMs: 0,
    cursor: 0,
    direction: 1,
    activeSeqState: 'idle',
    imgShownKey: '',
  },
};

const $ = (id) => document.getElementById(id);
const els = {
  heroCard: $('heroCard'),
  statusPill: $('statusPill'),
  workCornerBadge: $('workCornerBadge'),
  heroTitle: $('heroTitle'),
  heroSubtitle: $('heroSubtitle'),
  chipGrants: $('chipGrants'),
  chipToken: $('chipToken'),
  chipAvatar: $('chipAvatar'),
  avatarCanvas: $('avatarCanvas'),
  avatarImg: $('avatarImg'),
  portDots: $('portDots'),
  btnPaneRecall: $('btnPaneRecall'),
  btnPaneMeta: $('btnPaneMeta'),
  portAlertBar: $('portAlertBar'),
  hookStateChip: $('hookStateChip'),
  btnPassiveRecall: $('btnPassiveRecall'),
  btnPassiveMeta: $('btnPassiveMeta'),
  inboxUnreadPill: $('inboxUnreadPill'),
  btnNewTopicPolicy: $('btnNewTopicPolicy'),
  btnAutoForward: $('btnAutoForward'),
  routeStatusBadge: $('routeStatusBadge'),
  routePills: $('routePills'),
  btnFullSyncConvs: $('btnFullSyncConvs'),
  btnSetDefaultConv: $('btnSetDefaultConv'),
  btnLockDefaultConv: $('btnLockDefaultConv'),
  fullTopicRoutes: $('fullTopicRoutes'),
  paneRouteStrip: $('paneRouteStrip'),
  paneRouteText: $('paneRouteText'),
  paneUnreadPill: $('paneUnreadPill'),
  btnPaneBindQuick: $('btnPaneBindQuick'),
  paneRouteCaret: $('paneRouteCaret'),
  paneRouteDrawer: $('paneRouteDrawer'),
  paneRoutePills: $('paneRoutePills'),
  btnPaneNewTopicPolicy: $('btnPaneNewTopicPolicy'),
  btnPaneSyncConvs: $('btnPaneSyncConvs'),
  btnPaneAddConvToggle: $('btnPaneAddConvToggle'),
  paneTopicRoutes: $('paneTopicRoutes'),
  paneAddConvForm: $('paneAddConvForm'),
  inpPaneConvId: $('inpPaneConvId'),
  inpPaneConvTitle: $('inpPaneConvTitle'),
  btnPaneAddConvSave: $('btnPaneAddConvSave'),
  inboxNotice: $('inboxNotice'),
  inboxList: $('inboxList'),
  portsGrid: $('portsGrid'),
  feedList: $('feedList'),
  feedMeta: $('feedMeta'),
  btnPing: $('btnPing'),
  btnReloadFrames: $('btnReloadFrames'),
  btnToggleDrawer: $('btnToggleDrawer'),
  btnPause: $('btnPause'),
  btnClear: $('btnClear'),
  btnPlaybackMode: $('btnPlaybackMode'),
  framesDrawer: $('framesDrawer'),
  framesDirCode: $('framesDirCode'),
  previewBar: $('previewBar'),
};

function isWorking(st) {
  return st === 'working' || st === 'working_write' || st === 'working_laptop';
}

function decodeImage(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function formatClock(ts) {
  if (!ts) return '--:--:--';
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatRelativeTime(ts, now = Date.now()) {
  if (!ts) return '--';
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  return formatClock(ts);
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function groupTimelineItems(items) {
  const out = [];
  let currentGroup = null;
  const flushGroup = () => {
    if (!currentGroup) return;
    if (currentGroup.items.length === 1) {
      out.push({ isGroup: false, item: currentGroup.items[0] });
    } else {
      out.push(currentGroup);
    }
    currentGroup = null;
  };

  for (const item of items) {
    if (!item || item.status === 'running') {
      flushGroup();
      if (item) out.push({ isGroup: false, item });
      continue;
    }
    const chan = item.channel || 'MCP';
    const ts = Number(item.endTs || item.startTs || 0);
    if (
      currentGroup
      && currentGroup.channel === chan
      && Math.abs(currentGroup.lastTs - ts) < 10000
    ) {
      currentGroup.items.push(item);
      currentGroup.lastTs = ts;
      if (item.status === 'error') currentGroup.status = 'error';
      else if (item.status === '403' && currentGroup.status !== 'error') currentGroup.status = '403';
    } else {
      flushGroup();
      currentGroup = {
        isGroup: true,
        id: `grp_${item.id}`,
        channel: chan,
        items: [item],
        latestTs: ts,
        lastTs: ts,
        status: item.status || 'ok',
      };
    }
  }
  flushGroup();
  return out;
}

function drawFourPointStar(ctx, cx, cy, outerR, innerR, color, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const a = (Math.PI / 4) * i - Math.PI / 2;
    const r = i % 2 === 0 ? outerR : innerR;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawSrcFitted(ctx, srcImg, sx, sy, sw, sh, cw, ch, fitMode, offsetY = 0, scaleMul = 1) {
  const baseScale = fitMode === 'contain' ? Math.min(cw / sw, ch / sh) : Math.max(cw / sw, ch / sh);
  const scale = baseScale * scaleMul;
  const dw = sw * scale;
  const dh = sh * scale;
  ctx.drawImage(srcImg, sx, sy, sw, sh, (cw - dw) / 2, (ch - dh) / 2 + offsetY, dw, dh);
}

function stepFrameIndex(total, fps, dtSec, playback) {
  const step = dtSec * fps;
  if (playback === 'pingpong') {
    state.anim.cursor += step * state.anim.direction;
    if (state.anim.cursor >= total - 1) {
      state.anim.cursor = total - 1;
      state.anim.direction = -1;
    } else if (state.anim.cursor <= 0) {
      state.anim.cursor = 0;
      state.anim.direction = 1;
    }
  } else {
    state.anim.cursor = (state.anim.cursor + step) % total;
  }
  return Math.min(total - 1, Math.max(0, Math.floor(state.anim.cursor)));
}

function renderAvatarLoop(nowMs) {
  requestAnimationFrame(renderAvatarLoop);
  if (document.hidden) {
    state.anim.lastRafMs = nowMs;
    return;
  }

  const dtSec = Math.min(0.1, Math.max(0, (nowMs - state.anim.lastRafMs) / 1000));
  state.anim.lastRafMs = nowMs;

  const displayState = state.previewOverride || state.heroState || 'idle';
  if (state.anim.activeSeqState !== displayState) {
    state.anim.activeSeqState = displayState;
    state.anim.cursor = 0;
    state.anim.direction = 1;
    state.anim.lastFallbackDrawMs = 0;
  }

  const asset = state.avatar.assets[displayState] || (isWorking(displayState) ? state.avatar.assets.working : null);
  const fitMode = state.avatar.manifest?.fit || 'contain';

  if (asset?.mode === 'animated_img' && asset.dataUrl) {
    const key = `${displayState}:${state.avatar.rev}`;
    if (state.anim.imgShownKey !== key) {
      els.avatarImg.src = asset.dataUrl;
      state.anim.imgShownKey = key;
    }
    els.avatarImg.style.objectFit = fitMode;
    els.avatarImg.hidden = false;
    els.avatarCanvas.hidden = true;
    return;
  }

  els.avatarImg.hidden = true;
  els.avatarCanvas.hidden = false;
  if (state.anim.imgShownKey) state.anim.imgShownKey = '';

  const playback = state.playbackOverride || state.avatar.manifest?.playback || 'pingpong';
  const fps = state.avatar.manifest?.fps?.[displayState] || 10;
  const hasMultiFrame = (asset?.mode === 'spritesheet' && asset.count > 1) || (asset?.mode === 'sequence' && asset.frames.length > 1);
  if (!hasMultiFrame && nowMs - state.anim.lastFallbackDrawMs < FALLBACK_FRAME_MIN_MS) return;
  state.anim.lastFallbackDrawMs = nowMs;

  const canvas = els.avatarCanvas;
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const cssW = canvas.clientWidth || 76;
  const cssH = canvas.clientHeight || 76;
  const tw = Math.round(cssW * dpr);
  const th = Math.round(cssH * dpr);
  if (canvas.width !== tw || canvas.height !== th) {
    canvas.width = tw;
    canvas.height = th;
  }

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const t = nowMs / 1000;
  if (asset?.mode === 'spritesheet' && asset.img) {
    const idx = asset.count > 1 ? stepFrameIndex(asset.count, fps, dtSec, playback) : 0;
    const cellW = (asset.img.naturalWidth || asset.img.width) / asset.cols;
    const cellH = (asset.img.naturalHeight || asset.img.height) / asset.rows;
    const col = idx % asset.cols;
    const row = Math.floor(idx / asset.cols);
    const bobY = asset.count === 1 ? Math.sin(t * (displayState === 'offline' ? 1.5 : 2.3)) * (displayState === 'offline' ? 0.8 : 1.3) : 0;
    drawSrcFitted(ctx, asset.img, col * cellW, row * cellH, cellW, cellH, cssW, cssH, fitMode, bobY, 1);
  } else if (asset?.mode === 'sequence' && asset.frames.length > 1) {
    const frameImg = asset.frames[stepFrameIndex(asset.frames.length, fps, dtSec, playback)];
    if (frameImg) {
      drawSrcFitted(ctx, frameImg, 0, 0, frameImg.naturalWidth || frameImg.width, frameImg.naturalHeight || frameImg.height, cssW, cssH, fitMode, 0, 1);
    }
  } else {
    const fbKey = isWorking(displayState) ? 'working' : displayState;
    const img = (asset?.mode === 'sequence' && asset.frames[0]) || state.avatar.fallbacks[fbKey] || state.avatar.fallbacks.idle;
    if (img) {
      let bobY = Math.sin(t * 2.4) * 1.3;
      let zoom = 1;
      if (isWorking(displayState)) {
        bobY = -Math.abs(Math.sin(t * 6.2)) * 2.4;
        zoom = 1.02 + Math.sin(t * 6.2) * 0.015;
      } else if (displayState === 'offline') {
        bobY = Math.sin(t * 1.6) * 0.8;
      }
      drawSrcFitted(ctx, img, 0, 0, img.naturalWidth || img.width || 188, img.naturalHeight || img.height || 188, cssW, cssH, fitMode, bobY, zoom);
      if (isWorking(displayState)) {
        drawFourPointStar(ctx, cssW - 10, 10, 5.5, 2.0, '#fbbf24', 0.55 + 0.45 * Math.sin(t * 7.5));
        drawFourPointStar(ctx, 10, 14, 4.5, 1.6, '#f472b6', 0.55 + 0.45 * Math.cos(t * 6.0));
      }
    } else {
      ctx.fillStyle = '#a78bfa';
      ctx.font = 'bold 22px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('✦', cssW / 2, cssH / 2);
    }
  }
  ctx.restore();
}

function updateAvatarChip() {
  const counts = state.snapshot?.avatar?.counts || {};
  const playback = state.playbackOverride || state.avatar.manifest?.playback || 'pingpong';
  const modeLabel = playback === 'pingpong' ? '往返' : '循环';
  if (state.avatar.hasCustomFrames) {
    els.chipAvatar.className = 'chip highlight';
    if (counts.working_write || counts.working_laptop) {
      els.chipAvatar.textContent = `🎞️ 已挂载: 写字${counts.working_write || 0}帧 · 电脑${counts.working_laptop || 0}帧 · ${modeLabel}`;
    } else {
      els.chipAvatar.textContent = `🎞️ 已挂载 ${counts.idle || 0}/${counts.working || 0}帧 · ${modeLabel}`;
    }
  } else {
    els.chipAvatar.className = 'chip';
    els.chipAvatar.textContent = '🎨 默认三态图标';
  }
  els.btnPlaybackMode.textContent = `播放: ${modeLabel}`;
}

function syncHeroStateAppearance() {
  const displayState = state.previewOverride || state.heroState || 'idle';
  const working = isWorking(displayState);
  els.heroCard.dataset.state = working ? 'working' : displayState;
  if (els.workCornerBadge) {
    if (working) {
      els.workCornerBadge.hidden = false;
      els.workCornerBadge.textContent = displayState === 'working_write' ? '✏️ 工作中' : '💻 工作中';
    } else {
      els.workCornerBadge.hidden = true;
    }
  }
}

function renderHookConfig(hookConfig) {
  if (!hookConfig) return;
  const recallOn = hookConfig.passiveRecall !== false;
  const metaOn = Boolean(hookConfig.passiveMetaThinking);
  const diaryCount = Array.isArray(hookConfig.diaries) ? hookConfig.diaries.length : 0;
  const poolLabel = state.snapshot?.metaThinkingPool || '默认星池';

  if (els.btnPassiveRecall) {
    els.btnPassiveRecall.classList.toggle('toggle-on', recallOn);
    els.btnPassiveRecall.textContent = recallOn ? '🧠 被动回忆: 开' : '💤 被动回忆: 关';
  }
  if (els.btnPassiveMeta) {
    els.btnPassiveMeta.classList.toggle('toggle-on', metaOn);
    els.btnPassiveMeta.textContent = metaOn ? '✨ 元思考: 开' : '✨ 元思考: 关';
  }
  if (els.hookStateChip) {
    els.hookStateChip.className = recallOn && diaryCount > 0 ? 'chip highlight' : 'chip';
    if (diaryCount === 0) {
      els.hookStateChip.textContent = '未配置记忆库 · 运行 setup.cjs';
    } else {
      els.hookStateChip.textContent = `${diaryCount} 本记忆库 · ${recallOn ? (metaOn ? '召回+星池开' : '仅记忆召回') : 'Hook 已关闭'}`;
    }
  }
  if (els.btnPaneRecall) {
    els.btnPaneRecall.classList.toggle('active', recallOn);
    els.btnPaneRecall.title = diaryCount > 0
      ? `被动记忆回忆: ${recallOn ? '开' : '关'}（${diaryCount} 本记忆库，点击切换）`
      : '被动记忆回忆（请先运行 setup.cjs 配置白名单记忆库）';
  }
  if (els.btnPaneMeta) {
    els.btnPaneMeta.classList.toggle('active', metaOn);
    els.btnPaneMeta.title = `元思考星池注入: ${metaOn ? '开' : '关'}（${poolLabel}，点击切换）`;
  }
}

function formatConvLabel(id, knownList) {
  if (!id) return '';
  if (id === 'new') return '新会话 (new)';
  const found = Array.isArray(knownList) ? knownList.find((c) => c.id === id) : null;
  const shortId = id.slice(0, 8);
  return found?.title ? `${found.title} (${shortId})` : shortId;
}

function buildRoutePillsHtml(pillsList, defaultId, isLocked) {
  const pillHtml = pillsList.map((c) => {
    const isMine = state.myConversationId === c.id;
    const isDef = defaultId === c.id;
    const prefix = isDef ? (isLocked ? '🔒 ' : '⭐ ') : '';
    const label = `${prefix}${c.title || c.id.slice(0, 8)}`;
    return `<button class="btn route-pill ${isMine ? 'active' : ''}" data-bind-conv="${escapeHtml(c.id)}" type="button" title="点击将本窗绑定为 ${escapeHtml(c.title || c.id)} (${escapeHtml(c.id)})">${escapeHtml(label)}</button>`;
  });
  pillHtml.push(`<button class="btn route-pill ${!state.myConversationId ? 'active' : ''}" data-bind-conv="" type="button" title="不绑定本窗（防止自动抢信）">未绑定</button>`);
  return pillHtml.join('');
}

function renderTopicRoutesBar(el, topicRoutes, knownConvs) {
  if (!el) return;
  const entries = Object.entries(topicRoutes || {});
  if (entries.length === 0) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = entries
    .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
    .slice(0, 12)
    .map(([topicId, route]) => {
      const convLabel = formatConvLabel(route?.conversationId || '', knownConvs);
      const topicLabel = route?.topicTitle || topicId.slice(-10);
      return `<span class="topic-route-chip" title="${escapeHtml(`${topicId} → ${convLabel}`)}"><span>📌 ${escapeHtml(topicLabel)} → ${escapeHtml(convLabel)}</span><button class="topic-route-del" data-unbind-topic="${escapeHtml(topicId)}" type="button" title="解绑该话题路由">×</button></span>`;
    })
    .join('');
}

function renderInboxCard(item, { compactMode, knownConvs, topicRoutes }) {
  const isActive = item.status === 'pending' || item.status === 'dispatching' || item.status === 'error';
  const showExpired = item.status === 'pending' && Boolean(item.expired);
  const isExpanded = state.expandedMsgIds.has(item.msgId);
  const disabledAttr = !state.canSendMessage || state.dispatchInFlight ? 'disabled' : '';
  const relTime = formatRelativeTime(item.ts);

  let statusChip = '';
  if (item.status === 'pending') statusChip = '<span class="badge running">待转交</span>';
  else if (item.status === 'dispatching') statusChip = '<span class="badge running">发送中</span>';
  else if (item.status === 'error') statusChip = '<span class="badge err">需重试</span>';

  const expiredChip = showExpired ? '<span class="badge expired" title="已过 TTL，不再自动唤醒">⌛ 已过期</span>' : '';
  const effTarget = item.effectiveTargetId ?? item.targetConversationId ?? '';
  const routeSrc = item.routeSource || '';
  let routeBadge = '';
  if (routeSrc === 'new_topic_auto' && isActive) {
    routeBadge = '<span class="badge route-new" title="后台将自动新开独立窗口并绑定该话题">✨ 自动开新窗</span>';
  } else if (effTarget && effTarget !== 'new' && isActive && effTarget !== state.myConversationId && item.targetOnline === false) {
    const waitLabel = formatConvLabel(effTarget, knownConvs);
    routeBadge = `<span class="badge expired" title="该目标窗口当前未开侧栏，切过去后自动收信">⏳ 待切窗: ${escapeHtml(waitLabel)}</span>`;
  } else if (routeSrc === 'topic_route' && effTarget) {
    const label = effTarget === state.myConversationId ? '📌 本窗' : `📌 ${formatConvLabel(effTarget, knownConvs)}`;
    routeBadge = `<span class="badge route-pin" title="已按来源话题路由到: ${escapeHtml(effTarget)}">${escapeHtml(label)}</span>`;
  } else if (effTarget && isActive && !compactMode) {
    routeBadge = `<span class="badge chan" title="目标: ${escapeHtml(effTarget)}">🎯 ${escapeHtml(formatConvLabel(effTarget, knownConvs))}</span>`;
  }
  const replyHint = !isActive && item.expectReply && item.repliedAt ? ' · ↩ 已回信' : '';

  const boundRoute = item.sourceTopicId ? topicRoutes?.[item.sourceTopicId] : null;
  const boundToMe = Boolean(boundRoute?.conversationId && state.myConversationId && boundRoute.conversationId === state.myConversationId);
  const topicBindBtnHtml = item.sourceTopicId && state.myConversationId
    ? (boundToMe
      ? `<button class="btn mini-btn" data-unbind-topic="${escapeHtml(item.sourceTopicId)}" type="button" title="解除该 VCP 话题与本窗的绑定">🔓 解绑话题</button>`
      : `<button class="btn mini-btn" data-bind-topic="${escapeHtml(item.sourceTopicId)}" data-bind-topic-title="${escapeHtml(item.title || '')}" type="button" title="将此 VCP 话题后续来信固定路由到本窗">📌 绑本窗</button>`)
    : '';

  const showQuickButtons = isActive || isExpanded;
  const primaryBtnLabel = item.status === 'sent' ? '🔁 重发' : '📨 转交';
  const menuOpen = state.openMenuMsgIds.has(item.msgId);

  const actionControls = showQuickButtons
    ? `<div class="btn-group">
        <button class="btn primary mini-btn" data-inbox-send="${escapeHtml(item.msgId)}" type="button" ${disabledAttr}>${primaryBtnLabel}</button>
        ${isActive
          ? `<button class="btn mini-btn" data-inbox-menu="${escapeHtml(item.msgId)}" type="button" title="更多操作">⋯</button>`
          : `<button class="btn mini-btn" data-inbox-hide="${escapeHtml(item.msgId)}" type="button" title="从列表隐藏">×</button>`}
      </div>`
    : '';

  const moreActionsHtml = isActive && menuOpen
    ? `<div class="more-actions">
        ${topicBindBtnHtml}
        <button class="btn mini-btn" data-inbox-read="${escapeHtml(item.msgId)}" type="button">✓ 标已读</button>
        <button class="btn mini-btn" data-inbox-hide="${escapeHtml(item.msgId)}" type="button">× 隐藏</button>
      </div>`
    : '';

  return `
    <div class="inbox-card ${isExpanded ? 'expanded' : ''}" data-status="${escapeHtml(item.status)}" data-inbox-card="${escapeHtml(item.msgId)}">
      <div class="inbox-row-top">
        <div class="inbox-meta-left">
          <span class="inbox-sender">${escapeHtml(item.fromAgent)}</span>
          <span>·</span>
          <span title="${formatClock(item.ts)}">${escapeHtml(relTime)}${escapeHtml(replyHint)}</span>
          ${statusChip}
          ${expiredChip}
          ${routeBadge}
        </div>
        ${actionControls}
      </div>
      <div class="inbox-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
      ${moreActionsHtml}
      ${item.lastError ? `<div class="inbox-err">↳ ${escapeHtml(item.lastError)}</div>` : ''}
      <div class="inbox-details">
        <div class="inbox-body">${escapeHtml(item.body)}</div>
        <div class="inbox-foot">
          <span class="feed-id">${escapeHtml(item.sourceTopicId || item.msgId)}</span>
          <div class="btn-group">
            ${topicBindBtnHtml}
            ${isActive ? `<button class="btn mini-btn" data-inbox-read="${escapeHtml(item.msgId)}" type="button">✓ 标已读</button>
            <button class="btn mini-btn" data-inbox-hide="${escapeHtml(item.msgId)}" type="button">× 隐藏</button>` : ''}
          </div>
        </div>
      </div>
    </div>`;
}

function savePaneBinding(id, title) {
  try {
    window.name = id ? `vcp_pane:${JSON.stringify({ id, title: title || '' })}` : '';
  } catch {}
}

function loadPaneBinding() {
  try {
    if (typeof window.name === 'string' && window.name.startsWith('vcp_pane:')) {
      const parsed = JSON.parse(window.name.slice('vcp_pane:'.length));
      if (parsed?.id && typeof parsed.id === 'string') {
        return { id: parsed.id, title: String(parsed.title || '') };
      }
    }
  } catch {}
  return { id: '', title: '' };
}

function resolveCurrentCandidate(inbox) {
  const knownConvs = Array.isArray(inbox?.knownConversations) ? inbox.knownConversations : [];
  const id = state.myConversationId
    || inbox?.defaultConversationId
    || '';
  if (!id) return { id: '', title: '' };
  const match = knownConvs.find((c) => c.id === id);
  const title = (id === state.myConversationId ? state.myConversationTitle : '')
    || match?.title
    || id.slice(0, 8);
  return { id, title };
}

function renderInbox(inbox) {
  if (!inbox) return;
  const now = Date.now();
  if (state.confirmDefaultSwitchUntil && now > state.confirmDefaultSwitchUntil) {
    state.confirmDefaultSwitchUntil = 0;
  }
  const confirmArmed = Boolean(state.confirmDefaultSwitchUntil && now <= state.confirmDefaultSwitchUntil);
  const knownConvs = Array.isArray(inbox.knownConversations) ? inbox.knownConversations : [];
  const defaultId = inbox.defaultConversationId || '';
  const isLocked = Boolean(inbox.defaultLocked && defaultId);

  const pillsList = [...knownConvs];
  if (state.myConversationId && !pillsList.some((c) => c.id === state.myConversationId)) {
    pillsList.push({ id: state.myConversationId, title: state.myConversationTitle || state.myConversationId.slice(0, 8) });
  }
  const sig = JSON.stringify([pillsList, state.myConversationId || '', defaultId, isLocked]);
  if (sig !== state.lastRoutePillsSig) {
    state.lastRoutePillsSig = sig;
    const html = buildRoutePillsHtml(pillsList, defaultId, isLocked);
    if (els.routePills) els.routePills.innerHTML = html;
    if (els.paneRoutePills) els.paneRoutePills.innerHTML = html;
  }

  if (els.routeStatusBadge) {
    const defText = defaultId ? formatConvLabel(defaultId, knownConvs) : '未设置';
    const lockText = defaultId ? (isLocked ? '🔒 已锁定' : '🔓 未锁定') : '🔓 未锁定';
    if (!state.myConversationId) {
      els.routeStatusBadge.className = 'route-status-badge subpane full-only';
      els.routeStatusBadge.textContent = `全局默认: ${defText} (${lockText}) · 当前窗: 未绑定`;
    } else if (defaultId && state.myConversationId === defaultId) {
      els.routeStatusBadge.className = 'route-status-badge match full-only';
      els.routeStatusBadge.textContent = `全局默认: ${defText} (${lockText}) · ✅ 本窗已命中默认收信`;
    } else {
      els.routeStatusBadge.className = `route-status-badge ${isLocked ? 'subpane' : 'unlocked'} full-only`;
      els.routeStatusBadge.textContent = `全局默认: ${defText} (${lockText}) · 当前窗: ${formatConvLabel(state.myConversationId, knownConvs)} (仅收显式点名)`;
    }
  }

  if (els.btnSetDefaultConv) {
    els.btnSetDefaultConv.classList.remove('warn-confirm');
    if (!state.myConversationId) {
      els.btnSetDefaultConv.disabled = true;
      els.btnSetDefaultConv.textContent = '⭐ 设为默认';
      els.btnSetDefaultConv.classList.remove('toggle-on');
      els.btnSetDefaultConv.title = '请先在左侧选择本窗所属会话';
    } else if (confirmArmed && isLocked) {
      els.btnSetDefaultConv.disabled = false;
      els.btnSetDefaultConv.textContent = defaultId === state.myConversationId ? '⚠️ 再点取消默认' : '⚠️ 再点确认切默认';
      els.btnSetDefaultConv.classList.remove('toggle-on');
      els.btnSetDefaultConv.classList.add('warn-confirm');
      els.btnSetDefaultConv.title = '确认跨窗更改默认收信窗口（需解除当前锁定保护）';
    } else if (defaultId === state.myConversationId) {
      els.btnSetDefaultConv.disabled = false;
      els.btnSetDefaultConv.textContent = '⭐ 默认收信窗';
      els.btnSetDefaultConv.classList.add('toggle-on');
      els.btnSetDefaultConv.title = '点击取消默认收信窗';
    } else {
      els.btnSetDefaultConv.disabled = false;
      els.btnSetDefaultConv.textContent = '⭐ 设为默认';
      els.btnSetDefaultConv.classList.remove('toggle-on');
      els.btnSetDefaultConv.title = '将当前会话设为默认收信窗';
    }
  }

  if (els.btnLockDefaultConv) {
    els.btnLockDefaultConv.disabled = !defaultId;
    els.btnLockDefaultConv.classList.toggle('toggle-on', isLocked);
    els.btnLockDefaultConv.textContent = isLocked ? '🔒 已锁定' : '🔓 锁定默认';
  }

  const autoOn = Boolean(inbox.autoForward);
  if (els.btnAutoForward) {
    els.btnAutoForward.textContent = autoOn ? '🔔 自动转交: 开' : '🔕 自动转交: 关';
    els.btnAutoForward.classList.toggle('toggle-on', autoOn);
  }

  const newWindowPolicy = inbox.newTopicPolicy === 'new_window';
  if (els.btnNewTopicPolicy) {
    els.btnNewTopicPolicy.textContent = newWindowPolicy ? '✨ 新话题: 开新窗' : '🌱 新话题: 默认窗';
    els.btnNewTopicPolicy.classList.toggle('toggle-on', newWindowPolicy);
  }
  if (els.btnPaneNewTopicPolicy) {
    els.btnPaneNewTopicPolicy.textContent = newWindowPolicy ? '✨ 开新窗' : '🌱 默认窗';
    els.btnPaneNewTopicPolicy.classList.toggle('toggle-on', newWindowPolicy);
  }

  const topicRoutes = inbox.topicRoutes || {};
  renderTopicRoutesBar(els.fullTopicRoutes, topicRoutes, knownConvs);
  renderTopicRoutesBar(els.paneTopicRoutes, topicRoutes, knownConvs);

  const unread = Number(inbox.unreadCount || 0);
  if (els.inboxUnreadPill) {
    els.inboxUnreadPill.hidden = unread <= 0;
    els.inboxUnreadPill.textContent = `${unread} 未读`;
  }

  if (els.paneRouteStrip && els.paneRouteText) {
    const candidate = resolveCurrentCandidate(inbox);
    const matchedAndLocked = Boolean(isLocked && defaultId && state.myConversationId === defaultId);
    const isBoundNonDefault = Boolean(state.myConversationId && defaultId && state.myConversationId !== defaultId);
    els.paneRouteStrip.classList.toggle('ok', matchedAndLocked || isBoundNonDefault);
    els.paneRouteStrip.classList.toggle('warn', !matchedAndLocked && !isBoundNonDefault);
    if (matchedAndLocked) {
      const modeTag = newWindowPolicy ? ' · ✨开新窗' : '';
      els.paneRouteText.textContent = `📍 本窗 ✅ 默认收信${modeTag} · 未读 ${unread}`;
      if (els.btnPaneBindQuick) els.btnPaneBindQuick.hidden = true;
    } else if (isBoundNonDefault) {
      const myLabel = state.myConversationTitle || formatConvLabel(state.myConversationId, knownConvs);
      els.paneRouteText.textContent = `📍 本窗: ${myLabel} (收专属话题) · 未读 ${unread}`;
      if (els.btnPaneBindQuick) {
        els.btnPaneBindQuick.hidden = false;
        els.btnPaneBindQuick.textContent = '设为默认';
        els.btnPaneBindQuick.title = `将「${myLabel}」切换为全局默认收信窗并锁定`;
      }
    } else {
      const stateText = !state.myConversationId
        ? (defaultId ? '本窗未认领（点选归属）' : '本窗未绑定')
        : (!defaultId ? '未设默认窗' : '默认未锁定');
      els.paneRouteText.textContent = `📍 ${stateText} · 未读 ${unread}`;
      if (els.btnPaneBindQuick) {
        els.btnPaneBindQuick.hidden = !candidate.id;
        els.btnPaneBindQuick.textContent = !state.myConversationId && defaultId ? `我是 ${candidate.title}` : '设为本窗';
        els.btnPaneBindQuick.title = !state.myConversationId && defaultId
          ? `确认本窗为默认收信窗「${candidate.title}」并立即开启自动收信`
          : (candidate.id ? `将「${candidate.title}」设为默认收信窗并锁定` : '选择本窗会话');
      }
    }
    if (els.paneUnreadPill) {
      els.paneUnreadPill.hidden = unread <= 0;
      els.paneUnreadPill.textContent = `${unread}`;
    }
    if (els.paneRouteCaret) els.paneRouteCaret.textContent = state.paneRouteOpen ? '▴' : '▾';
    if (els.paneRouteDrawer) els.paneRouteDrawer.hidden = !state.paneRouteOpen;
  }

  const items = Array.isArray(inbox.items) ? inbox.items : [];
  let noticeText = '';
  if (state.viewMode === 'full') {
    if (!state.canSendMessage) {
      noticeText = '当前为完整插件管理视图；若要启用自动/一键转交，请在对话右侧边栏打开';
    } else if (confirmArmed && isLocked) {
      noticeText = `⚠️ 默认窗口已被「${formatConvLabel(defaultId, knownConvs)}」锁定，6秒内再次点击确认变更`;
    } else if (inbox.rateLimited) {
      noticeText = `🛑 5分钟自动转交已达上限 (${inbox.recentAutoCount}/${inbox.maxAutoPerWindow})，请手动点击发送`;
    } else if (autoOn && !state.myConversationId && (defaultId || items.some((it) => it.status === 'pending' && it.targetConversationId))) {
      noticeText = '📍 请在上方选择本窗会话（未绑定窗口不会自动抢信）';
    } else if (autoOn && state.myConversationId && defaultId && state.myConversationId !== defaultId) {
      noticeText = `🔒 防抢信保护：默认收信窗为「${formatConvLabel(defaultId, knownConvs)}」，本窗仅接收指定本会话的来信`;
    } else if (autoOn && state.myConversationId === defaultId && !isLocked && items.some((it) => it.status === 'pending' && !it.targetConversationId)) {
      noticeText = '🔓 存在未指定 target_conversation_id 的来信，请锁定默认收信窗后再启用自动转交';
    } else if (autoOn && inbox.cooldownRemainingMs > 0 && unread > 0) {
      noticeText = `⏳ 自动转交冷却中 (${Math.ceil(inbox.cooldownRemainingMs / 1000)}s)…`;
    }
  } else {
    if (inbox.rateLimited) {
      noticeText = `🛑 5分钟自动转交已达上限 (${inbox.recentAutoCount}/${inbox.maxAutoPerWindow})，请手动转交`;
    } else if (autoOn && inbox.cooldownRemainingMs > 0 && unread > 0) {
      noticeText = `⏳ 自动转交冷却中 (${Math.ceil(inbox.cooldownRemainingMs / 1000)}s)…`;
    }
  }
  els.inboxNotice.hidden = !noticeText;
  els.inboxNotice.textContent = noticeText;

  if (items.length === 0) {
    els.inboxList.innerHTML = `<div class="feed-empty">信箱空空如也，VCP 侧发来消息后会显示在这里~</div>`;
    return;
  }

  const activeItems = items.filter((it) => it.status === 'pending' || it.status === 'dispatching' || it.status === 'error');
  const processedItems = items.filter((it) => it.status !== 'pending' && it.status !== 'dispatching' && it.status !== 'error');
  const compactMode = state.viewMode === 'pane';
  const processedOpen = compactMode ? state.processedExpanded : true;

  const chunks = [];
  for (const it of activeItems) {
    chunks.push(renderInboxCard(it, { compactMode, knownConvs, topicRoutes }));
  }
  if (processedItems.length > 0) {
    if (compactMode) {
      chunks.push(
        `<button class="processed-toggle" data-toggle-processed="1" type="button">${processedOpen ? '▾' : '▸'} 已处理 ${processedItems.length} 条</button>`
      );
    }
    if (processedOpen) {
      for (const it of processedItems) {
        chunks.push(renderInboxCard(it, { compactMode, knownConvs, topicRoutes }));
      }
    }
  }
  els.inboxList.innerHTML = chunks.join('');
}

async function dispatchInboxItem(item, isAuto) {
  if (!item?.msgId || state.dispatchInFlight || !state.canSendMessage) return;
  state.dispatchInFlight = true;
  if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
  try {
    const beginRes = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: {
        action: 'begin_dispatch',
        msgId: item.msgId,
        isAuto: Boolean(isAuto),
        callerConversationId: state.myConversationId || '',
        callerConversationTitle: state.myConversationTitle || '',
      },
    });
    const beginData = beginRes?.structuredContent;
    if (beginData?.snapshot) {
      state.snapshot = beginData.snapshot;
      renderInbox(beginData.snapshot.inbox);
    }
    if (!beginData?.actionResult?.allowed) return;

    const effTarget = item.effectiveTargetId ?? item.targetConversationId ?? '';
    const sendAsNew = isAuto ? (effTarget === 'new') : (item.targetConversationId === 'new');

    let ok = false;
    let errorText = '';
    let newConvId = '';
    try {
      const msgPayload = {
        role: 'user',
        content: [{ type: 'text', text: item.formattedPrompt }],
      };
      if (sendAsNew) {
        msgPayload._meta = { 'com.google.antigravity/message': { target: 'new' } };
      }
      const sendRes = await appInstance.sendMessage(msgPayload);
      ok = !sendRes?.isError;
      newConvId = sendRes?._meta?.['com.google.antigravity/message']?.conversationId || '';
      if (!ok) errorText = '宿主拒绝了自动插队或当前环境不支持发信';
    } catch (err) {
      ok = false;
      errorText = err?.message || 'sendMessage 调用异常';
    }

    const finRes = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: {
        action: 'finish_dispatch',
        msgId: item.msgId,
        ok,
        errorText,
        deliveredConversationId: newConvId || state.myConversationId || '',
        deliveredConversationTitle: newConvId ? `[VCP] ${item.title || newConvId.slice(0, 8)}` : (state.myConversationTitle || ''),
        createdNew: Boolean(sendAsNew && newConvId),
        topicTitle: item.title || '',
      },
    });
    if (finRes?.structuredContent?.snapshot) {
      state.snapshot = finRes.structuredContent.snapshot;
    }
  } finally {
    state.dispatchInFlight = false;
    if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
  }
}

function maybeAutoForward(inbox) {
  if (!inbox || !state.canSendMessage || state.dispatchInFlight) return;
  if (!inbox.autoForward || inbox.rateLimited || inbox.cooldownRemainingMs > 0) return;
  const items = Array.isArray(inbox.items) ? inbox.items : [];
  const pending = [...items].reverse().find((it) => {
    if (it.status !== 'pending' || it.autoWake === false || it.expired) return false;
    const reqTarget = it.effectiveTargetId ?? it.targetConversationId ?? '';
    if (reqTarget === 'new') {
      if (inbox.backendAutoSpawnReady) return false;
      return Boolean(inbox.defaultConversationId && state.myConversationId === inbox.defaultConversationId);
    }
    if (reqTarget) {
      return Boolean(state.myConversationId) && state.myConversationId === reqTarget;
    }
    return Boolean(inbox.defaultLocked && inbox.defaultConversationId && state.myConversationId === inbox.defaultConversationId);
  });
  if (pending) {
    dispatchInboxItem(pending, true);
  }
}

function renderCompactTimelineRow(item) {
  const isRun = item.status === 'running';
  const timing = isRun
    ? `${(Math.max(0, item.elapsedMs || 0) / 1000).toFixed(1)}s…`
    : `${item.durationMs ?? 0}ms · ${formatClock(item.endTs)}`;
  const label = item.actionLabel || item.tool;
  const detail = item.resultBrief || item.summary || '';
  return `
    <div class="feed-row-compact" data-channel="${escapeHtml(item.channel || 'MCP')}" data-status="${escapeHtml(item.status)}" title="${escapeHtml(`${item.tool} — ${item.summary || ''} ${item.resultBrief || ''}`)}">
      <div class="feed-row-main">
        <strong>${escapeHtml(label)}</strong>
        ${detail ? `<span class="feed-row-sub"> · ${escapeHtml(detail)}</span>` : ''}
      </div>
      <span class="feed-time">${escapeHtml(timing)}</span>
    </div>`;
}

function renderSnapshot(snap) {
  if (!snap) return;
  if (snap.paneIdentity?.conversationId && snap.paneIdentity.conversationId !== state.myConversationId) {
    state.myConversationId = snap.paneIdentity.conversationId;
    state.myConversationTitle = snap.paneIdentity.conversationTitle || state.myConversationTitle;
    savePaneBinding(state.myConversationId, state.myConversationTitle);
    state.lastRoutePillsSig = '';
  } else if (snap.paneIdentity?.conversationTitle && snap.paneIdentity.conversationId === state.myConversationId && !state.myConversationTitle) {
    state.myConversationTitle = snap.paneIdentity.conversationTitle;
  }
  state.snapshot = snap;
  state.heroState = snap.heroState || 'idle';
  syncHeroStateAppearance();

  const services = Array.isArray(snap.services) ? snap.services : [];
  const onlineCount = services.filter((s) => s.online).length;
  const totalCount = services.length || 4;
  const offlineServices = services.filter((s) => !s.online);

  if (isWorking(snap.heroState)) {
    els.statusPill.textContent = snap.activeCalls?.length > 0 ? '🟣 正在使用 VCP' : '✨ 刚完成调用';
  } else if (snap.heroState === 'offline') {
    els.statusPill.textContent = snap.toolboxOnline ? '⚠️ 权限/调用拦截' : '🔴 VCP 离线';
  } else {
    els.statusPill.textContent = '🟢 VCP 在线待命';
  }

  if (state.viewMode === 'pane' && !isWorking(snap.heroState)) {
    els.heroTitle.textContent = snap.toolboxOnline
      ? `${snap.agentName || 'VCP 助手'} · 在线待命`
      : 'VCP 核心离线';
    els.heroSubtitle.textContent = snap.toolboxOnline
      ? (snap.configured === false ? '未运行向导 · 请执行 node setup.cjs' : `VCP 已连接 · ${onlineCount}/${totalCount} 端口`)
      : `离线 · ${onlineCount}/${totalCount} 端口`;
  } else {
    els.heroTitle.textContent = snap.heroTitle || 'VCP 状态监控';
    els.heroSubtitle.textContent = snap.heroSubtitle || '';
  }

  els.chipGrants.textContent = snap.authorizedCount != null
    ? `📚 授权 ${snap.authorizedCount} 本`
    : '📚 未配置授权';
  els.chipToken.textContent = snap.tokenReady ? '🔑 只读令牌就绪' : '⚠️ 令牌未配置';
  if (snap.avatar?.framesDir) els.framesDirCode.textContent = snap.avatar.framesDir;
  updateAvatarChip();
  renderHookConfig(snap.hookConfig);

  if (els.portDots) {
    els.portDots.innerHTML = services.map((svc) => {
      const tip = `${svc.name} :${svc.port} · ${svc.online ? `${svc.latencyMs}ms` : '离线'}`;
      return `<span class="port-dot" data-online="${svc.online ? 'true' : 'false'}" title="${escapeHtml(tip)}"></span>`;
    }).join('');
  }
  if (els.portAlertBar) {
    if (offlineServices.length > 0) {
      els.portAlertBar.hidden = false;
      els.portAlertBar.textContent = `⚠️ ${offlineServices.map((s) => `${s.name} :${s.port}`).join('、')} 异常 · 点击${state.panePortsExpanded ? '收起' : '查看'}详情`;
      els.portsGrid.classList.toggle('force-open', state.panePortsExpanded);
    } else {
      els.portAlertBar.hidden = true;
      state.panePortsExpanded = false;
      els.portsGrid.classList.remove('force-open');
    }
  }

  if (snap.inbox) {
    renderInbox(snap.inbox);
    maybeAutoForward(snap.inbox);
  }

  els.portsGrid.innerHTML = services.map((svc) => `
    <div class="port-card" data-online="${svc.online ? 'true' : 'false'}">
      <div class="port-left">
        <span class="port-lamp"></span>
        <div>
          <div class="port-title">${escapeHtml(svc.name)} <span style="opacity:0.65;font-weight:400">:${svc.port}</span></div>
          <div class="port-sub">${escapeHtml(svc.role)}</div>
        </div>
      </div>
      <span class="port-latency">${svc.online ? `${svc.latencyMs}ms` : 'OFF'}</span>
    </div>`).join('');

  const combined = [...(snap.activeCalls || []), ...(snap.recentCalls || [])];
  els.feedMeta.textContent = `累计 ${snap.totalRecorded ?? combined.length} 次 · ${formatClock(snap.serverTime)}`;
  const who = escapeHtml(snap.agentName || '助手');

  if (combined.length === 0) {
    els.feedList.innerHTML = `<div class="feed-empty">暂无 VCP 调用记录，让${who}查一次记忆就能看到状态动起来~</div>`;
  } else if (state.viewMode === 'pane') {
    const grouped = groupTimelineItems(combined).slice(0, 8);
    els.feedList.innerHTML = grouped.map((entry) => {
      if (!entry.isGroup) return renderCompactTimelineRow(entry.item);
      const isOpen = state.expandedFeedGroups.has(entry.id);
      const first = entry.items[0];
      const timing = formatClock(entry.latestTs);
      const label = `${entry.channel} ×${entry.items.length}`;
      const brief = first?.actionLabel || first?.tool || '';
      return `
        <div class="feed-row-compact feed-group-row" data-feed-group="${escapeHtml(entry.id)}" data-channel="${escapeHtml(entry.channel)}" data-status="${escapeHtml(entry.status)}">
          <div class="feed-row-main">
            <strong>${escapeHtml(label)} ${isOpen ? '▾' : '▸'}</strong>
            ${brief ? `<span class="feed-row-sub"> · ${escapeHtml(brief)} 等</span>` : ''}
          </div>
          <span class="feed-time">${escapeHtml(timing)}</span>
        </div>
        <div class="feed-group-children" ${isOpen ? '' : 'hidden'}>
          ${entry.items.map(renderCompactTimelineRow).join('')}
        </div>`;
    }).join('');
  } else {
    const fullItems = combined.slice(0, 22);
    els.feedList.innerHTML = fullItems.map((item) => {
      const isRun = item.status === 'running';
      const badgeCls = isRun ? 'running' : item.status === 'ok' ? 'ok' : item.status === '403' ? 'b403' : 'err';
      const badgeLabel = isRun ? 'RUN' : item.status === 'ok' ? 'PASS' : item.status === '403' ? '403' : 'ERR';
      const chanCls = item.channel === 'HOOK' ? 'hook' : 'chan';
      const timing = isRun ? `${(Math.max(0, item.elapsedMs || 0) / 1000).toFixed(1)}s…` : `${item.durationMs ?? 0}ms · ${formatClock(item.endTs)}`;
      return `
        <div class="feed-item" data-status="${escapeHtml(item.status)}">
          <div class="feed-top">
            <div class="feed-badges">
              <span class="badge ${badgeCls}">${badgeLabel}</span>
              <span class="badge ${chanCls}">${escapeHtml(item.channel || 'MCP')}</span>
              <span class="feed-tool">${escapeHtml(item.actionLabel || item.tool)}</span>
              <span class="feed-id">${escapeHtml(item.tool)}</span>
            </div>
            <span class="feed-time">${escapeHtml(timing)}</span>
          </div>
          ${item.summary ? `<div class="feed-summary">${escapeHtml(item.summary)}</div>` : ''}
          ${item.resultBrief ? `<div class="feed-brief">↳ ${escapeHtml(item.resultBrief)}</div>` : ''}
        </div>`;
    }).join('');
  }

  if (snap.avatar?.rev && snap.avatar.rev !== state.avatar.rev && !state.avatarLoadInFlight) {
    loadAvatarPack(appInstance);
  }
}

async function fetchStateAsset(app, targetState, mode) {
  if (mode === 'fallback') return null;
  if (mode === 'spritesheet' || mode === 'animated_img') {
    const res = await app.callServerTool({ name: 'vcp_load_avatar_pack', arguments: { state: targetState } });
    const pack = res?.structuredContent;
    if (pack?.mode === 'spritesheet' && pack.sheetDataUrl) {
      return { mode: 'spritesheet', img: await decodeImage(pack.sheetDataUrl), cols: pack.cols, rows: pack.rows, count: pack.count };
    }
    if (pack?.mode === 'animated_img' && pack.dataUrl) {
      return { mode: 'animated_img', dataUrl: pack.dataUrl };
    }
    return null;
  }
  const frames = [];
  let offset = 0;
  let guard = 0;
  while (offset !== null && guard < 30) {
    guard += 1;
    const res = await app.callServerTool({ name: 'vcp_load_avatar_pack', arguments: { state: targetState, offset } });
    const pack = res?.structuredContent;
    if (!pack || !Array.isArray(pack.frames) || pack.frames.length === 0) break;
    const decoded = await Promise.all(pack.frames.map((f) => decodeImage(f.dataUrl)));
    for (const im of decoded) if (im) frames.push(im);
    offset = typeof pack.nextOffset === 'number' ? pack.nextOffset : null;
  }
  return frames.length ? { mode: 'sequence', frames } : null;
}

async function loadAvatarPack(app) {
  if (!app || state.avatarLoadInFlight) return;
  state.avatarLoadInFlight = true;
  try {
    const overview = (await app.callServerTool({ name: 'vcp_load_avatar_pack', arguments: {} }))?.structuredContent;
    if (!overview) return;
    state.avatar.rev = overview.rev;
    state.avatar.hasCustomFrames = Boolean(overview.hasCustomFrames);
    state.avatar.framesDir = overview.framesDir || '';
    if (overview.manifest) state.avatar.manifest = overview.manifest;

    if (overview.fallbacks) {
      const [idle, working, offline] = await Promise.all([
        decodeImage(overview.fallbacks.idle),
        decodeImage(overview.fallbacks.working),
        decodeImage(overview.fallbacks.offline),
      ]);
      if (idle) state.avatar.fallbacks.idle = idle;
      if (working) state.avatar.fallbacks.working = working;
      if (offline) state.avatar.fallbacks.offline = offline;
    }

    const modes = overview.modes || {};
    const sharedAs = overview.sharedAs || {};
    const nextAssets = {};
    for (const st of ALL_STATES) {
      const alias = sharedAs[st];
      if (alias && Object.prototype.hasOwnProperty.call(nextAssets, alias)) {
        nextAssets[st] = nextAssets[alias];
      } else {
        nextAssets[st] = await fetchStateAsset(app, st, modes[st] || 'fallback');
      }
    }
    state.avatar.assets = nextAssets;
    state.anim.imgShownKey = '';
    updateAvatarChip();
  } catch (err) {
    console.warn('[vcp-status-app] loadAvatarPack error:', err);
  } finally {
    state.avatarLoadInFlight = false;
  }
}

async function runPoll(app, action = 'poll') {
  if (!app || state.pollInFlight) return;
  state.pollInFlight = true;
  try {
    const args = { action };
    if (state.myConversationId) args.conversationId = state.myConversationId;
    const res = await app.callServerTool({ name: 'vcp_status_poll', arguments: args });
    if (res?.structuredContent) renderSnapshot(res.structuredContent);
  } catch (err) {
    console.warn('[vcp-status-app] poll error:', err);
  } finally {
    state.pollInFlight = false;
  }
}

async function togglePassiveRecall() {
  const cur = state.snapshot?.hookConfig?.passiveRecall !== false;
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: { action: 'set_hook_config', passiveRecall: !cur },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
}

async function togglePassiveMeta() {
  const cur = Boolean(state.snapshot?.hookConfig?.passiveMetaThinking);
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: { action: 'set_hook_config', passiveMetaThinking: !cur },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
}

function handleBindConversation(id) {
  const known = state.snapshot?.inbox?.knownConversations || [];
  const match = known.find((c) => c.id === id);
  state.myConversationId = id;
  state.myConversationTitle = match?.title || '';
  savePaneBinding(state.myConversationId, state.myConversationTitle);
  state.confirmDefaultSwitchUntil = 0;
  state.lastRoutePillsSig = '';
  if (state.snapshot?.inbox) {
    renderInbox(state.snapshot.inbox);
    maybeAutoForward(state.snapshot.inbox);
  }
}

const appInstance = new App({ name: 'VCP 状态监控', version: '2.1.0' }, {});
appInstance.ontoolinput = () => {};
appInstance.ontoolresult = (result) => {
  const pid = result?.structuredContent?.paneIdentity;
  if (pid?.conversationId) {
    state.myConversationId = pid.conversationId;
    state.myConversationTitle = pid.conversationTitle || state.myConversationTitle;
    savePaneBinding(state.myConversationId, state.myConversationTitle);
  }
  if (result?.structuredContent) renderSnapshot(result.structuredContent);
};
appInstance.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

requestAnimationFrame(renderAvatarLoop);

els.btnPing.addEventListener('click', async () => {
  els.btnPing.disabled = true;
  state.heroState = 'working_laptop';
  syncHeroStateAppearance();
  els.statusPill.textContent = '🟣 正在使用 VCP';
  els.heroTitle.textContent = '正在调用 VCP · 试调探针';
  try { await runPoll(appInstance, 'test_ping'); } finally { els.btnPing.disabled = false; }
});
els.btnReloadFrames.addEventListener('click', async () => {
  state.avatar.rev = null;
  await loadAvatarPack(appInstance);
  await runPoll(appInstance, 'poll');
});
els.btnToggleDrawer.addEventListener('click', () => els.framesDrawer.classList.toggle('open'));
els.btnPlaybackMode.addEventListener('click', () => {
  const cur = state.playbackOverride || state.avatar.manifest?.playback || 'pingpong';
  state.playbackOverride = cur === 'loop' ? 'pingpong' : 'loop';
  updateAvatarChip();
});
els.btnPause.addEventListener('click', () => {
  state.paused = !state.paused;
  els.btnPause.textContent = state.paused ? '▶ 继续刷新' : '⏸ 暂停';
});
els.btnClear.addEventListener('click', () => runPoll(appInstance, 'clear_history'));

els.btnPassiveRecall?.addEventListener('click', togglePassiveRecall);
els.btnPaneRecall?.addEventListener('click', togglePassiveRecall);
els.btnPassiveMeta?.addEventListener('click', togglePassiveMeta);
els.btnPaneMeta?.addEventListener('click', togglePassiveMeta);

els.portAlertBar?.addEventListener('click', () => {
  state.panePortsExpanded = !state.panePortsExpanded;
  els.portsGrid.classList.toggle('force-open', state.panePortsExpanded);
  if (state.snapshot) renderSnapshot(state.snapshot);
});

els.paneRouteStrip?.addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  state.paneRouteOpen = !state.paneRouteOpen;
  if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
});

els.btnPaneBindQuick?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const btn = els.btnPaneBindQuick;
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '绑定中…';
  try {
    let latestInbox = state.snapshot?.inbox || {};
    if (!state.myConversationId) {
      const syncRes = await appInstance.callServerTool({
        name: 'vcp_inbox_action',
        arguments: { action: 'sync_conversations' },
      });
      if (syncRes?.structuredContent?.snapshot) {
        state.snapshot = syncRes.structuredContent.snapshot;
        latestInbox = syncRes.structuredContent.snapshot.inbox || latestInbox;
      }
    }
    const target = resolveCurrentCandidate(latestInbox);
    if (!target.id) {
      state.paneRouteOpen = true;
      if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
      return;
    }
    state.myConversationId = target.id;
    state.myConversationTitle = target.title;
    savePaneBinding(target.id, target.title);
    state.lastRoutePillsSig = '';
    const res = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: {
        action: 'set_default_conversation',
        conversationId: target.id,
        conversationTitle: target.title,
        force: true,
        lock: true,
      },
    });
    if (res?.structuredContent?.snapshot) {
      renderSnapshot(res.structuredContent.snapshot);
      if (res.structuredContent.snapshot.inbox) maybeAutoForward(res.structuredContent.snapshot.inbox);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '设为本窗';
  }
});

async function toggleNewTopicPolicy() {
  const cur = state.snapshot?.inbox?.newTopicPolicy === 'new_window' ? 'new_window' : 'default';
  const next = cur === 'new_window' ? 'default' : 'new_window';
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: { action: 'set_new_topic_policy', policy: next },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
}

async function handleSetTopicRoute({ topicId, conversationId = '', conversationTitle = '', topicTitle = '' }) {
  if (!topicId) return;
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: {
      action: 'set_topic_route',
      topicId,
      conversationId,
      conversationTitle,
      topicTitle,
    },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
}

els.btnNewTopicPolicy?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleNewTopicPolicy();
});
els.btnPaneNewTopicPolicy?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleNewTopicPolicy();
});

for (const bar of [els.fullTopicRoutes, els.paneTopicRoutes]) {
  bar?.addEventListener('click', (e) => {
    const delBtn = e.target.closest('button[data-unbind-topic]');
    if (!delBtn) return;
    e.stopPropagation();
    handleSetTopicRoute({ topicId: delBtn.dataset.unbindTopic || '', conversationId: '' });
  });
}

els.btnAutoForward.addEventListener('click', async () => {
  const cur = Boolean(state.snapshot?.inbox?.autoForward ?? true);
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: { action: 'set_auto_forward', enabled: !cur },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
});

els.routePills?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-bind-conv]');
  if (!btn) return;
  handleBindConversation(btn.dataset.bindConv || '');
});

els.paneRoutePills?.addEventListener('click', (e) => {
  e.stopPropagation();
  const btn = e.target.closest('button[data-bind-conv]');
  if (!btn) return;
  handleBindConversation(btn.dataset.bindConv || '');
});

async function syncConversationsFromServer(btn, idleLabel) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '同步中…';
  try {
    const res = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: { action: 'sync_conversations' },
    });
    if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
  } finally {
    btn.disabled = false;
    btn.textContent = idleLabel;
  }
}

els.btnPaneSyncConvs?.addEventListener('click', (e) => {
  e.stopPropagation();
  syncConversationsFromServer(els.btnPaneSyncConvs, '🔄 刷新');
});

els.btnFullSyncConvs?.addEventListener('click', (e) => {
  e.stopPropagation();
  syncConversationsFromServer(els.btnFullSyncConvs, '🔄 刷新');
});

els.btnPaneAddConvToggle?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!els.paneAddConvForm) return;
  els.paneAddConvForm.hidden = !els.paneAddConvForm.hidden;
  if (!els.paneAddConvForm.hidden) {
    if (els.inpPaneConvId && !els.inpPaneConvId.value && state.myConversationId) {
      els.inpPaneConvId.value = state.myConversationId;
    }
    els.inpPaneConvId?.focus();
  }
});

els.paneAddConvForm?.addEventListener('click', (e) => e.stopPropagation());

els.paneAddConvForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  const convId = (els.inpPaneConvId?.value || '').trim();
  const convTitle = (els.inpPaneConvTitle?.value || '').trim();
  if (convId.length < 4) {
    els.inpPaneConvId?.focus();
    return;
  }
  if (els.btnPaneAddConvSave) els.btnPaneAddConvSave.disabled = true;
  try {
    const res = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: {
        action: 'register_conversation',
        conversationId: convId,
        conversationTitle: convTitle || convId.slice(0, 8),
      },
    });
    if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
    handleBindConversation(convId);
    if (els.inpPaneConvId) els.inpPaneConvId.value = '';
    if (els.inpPaneConvTitle) els.inpPaneConvTitle.value = '';
    els.paneAddConvForm.hidden = true;
  } finally {
    if (els.btnPaneAddConvSave) els.btnPaneAddConvSave.disabled = false;
  }
});

els.btnSetDefaultConv?.addEventListener('click', async () => {
  if (!state.myConversationId) return;
  const inbox = state.snapshot?.inbox || {};
  const curDefault = inbox.defaultConversationId || '';
  const isLocked = Boolean(inbox.defaultLocked && curDefault);
  const nextId = curDefault === state.myConversationId ? '' : state.myConversationId;

  if (isLocked && nextId !== curDefault) {
    const now = Date.now();
    if (now > state.confirmDefaultSwitchUntil) {
      state.confirmDefaultSwitchUntil = now + 6000;
      renderInbox(inbox);
      return;
    }
    state.confirmDefaultSwitchUntil = 0;
  }

  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: {
      action: 'set_default_conversation',
      conversationId: nextId,
      conversationTitle: nextId ? state.myConversationTitle : '',
      force: isLocked,
    },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
});

els.btnLockDefaultConv?.addEventListener('click', async () => {
  const curLocked = Boolean(state.snapshot?.inbox?.defaultLocked);
  state.confirmDefaultSwitchUntil = 0;
  const res = await appInstance.callServerTool({
    name: 'vcp_inbox_action',
    arguments: { action: 'set_default_lock', locked: !curLocked },
  });
  if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
});

els.inboxList.addEventListener('click', async (e) => {
  const toggleProcBtn = e.target.closest('button[data-toggle-processed]');
  if (toggleProcBtn) {
    state.processedExpanded = !state.processedExpanded;
    if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
    return;
  }
  const menuBtn = e.target.closest('button[data-inbox-menu]');
  if (menuBtn) {
    e.stopPropagation();
    const id = menuBtn.dataset.inboxMenu;
    if (state.openMenuMsgIds.has(id)) state.openMenuMsgIds.delete(id);
    else state.openMenuMsgIds.add(id);
    if (state.snapshot?.inbox) renderInbox(state.snapshot.inbox);
    return;
  }
  const bindTopicBtn = e.target.closest('button[data-bind-topic]');
  if (bindTopicBtn) {
    e.stopPropagation();
    if (!state.myConversationId) return;
    await handleSetTopicRoute({
      topicId: bindTopicBtn.dataset.bindTopic || '',
      conversationId: state.myConversationId,
      conversationTitle: state.myConversationTitle || '',
      topicTitle: bindTopicBtn.dataset.bindTopicTitle || '',
    });
    return;
  }
  const unbindTopicBtn = e.target.closest('button[data-unbind-topic]');
  if (unbindTopicBtn) {
    e.stopPropagation();
    await handleSetTopicRoute({
      topicId: unbindTopicBtn.dataset.unbindTopic || '',
      conversationId: '',
    });
    return;
  }
  const sendBtn = e.target.closest('button[data-inbox-send]');
  if (sendBtn) {
    e.stopPropagation();
    const id = sendBtn.dataset.inboxSend;
    const item = state.snapshot?.inbox?.items?.find((it) => it.msgId === id);
    if (item) await dispatchInboxItem(item, false);
    return;
  }
  const readBtn = e.target.closest('button[data-inbox-read]');
  if (readBtn) {
    e.stopPropagation();
    const res = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: { action: 'mark_read', msgId: readBtn.dataset.inboxRead },
    });
    if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
    return;
  }
  const hideBtn = e.target.closest('button[data-inbox-hide]');
  if (hideBtn) {
    e.stopPropagation();
    const res = await appInstance.callServerTool({
      name: 'vcp_inbox_action',
      arguments: { action: 'hide_item', msgId: hideBtn.dataset.inboxHide },
    });
    if (res?.structuredContent?.snapshot) renderSnapshot(res.structuredContent.snapshot);
    return;
  }
  const card = e.target.closest('.inbox-card[data-inbox-card]');
  if (card) {
    const id = card.dataset.inboxCard;
    if (state.expandedMsgIds.has(id)) state.expandedMsgIds.delete(id);
    else state.expandedMsgIds.add(id);
    card.classList.toggle('expanded');
  }
});

els.feedList?.addEventListener('click', (e) => {
  const grp = e.target.closest('.feed-group-row[data-feed-group]');
  if (!grp) return;
  const id = grp.dataset.feedGroup;
  if (state.expandedFeedGroups.has(id)) state.expandedFeedGroups.delete(id);
  else state.expandedFeedGroups.add(id);
  if (state.snapshot) renderSnapshot(state.snapshot);
});

els.previewBar?.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-preview]');
  if (!btn) return;
  const val = btn.dataset.preview;
  state.previewOverride = val === 'auto' ? null : val;
  for (const b of els.previewBar.querySelectorAll('button[data-preview]')) {
    b.classList.toggle('active', b === btn);
  }
  syncHeroStateAppearance();
});

(async () => {
  try {
    await appInstance.connect();
    state.canSendMessage = Boolean(appInstance.getHostCapabilities()?.message);
    state.viewMode = state.canSendMessage ? 'pane' : 'full';
    document.body.dataset.viewMode = state.viewMode;
    const ctx = appInstance.getHostContext();
    const hostConvId = ctx?.conversationId || ctx?.conversation?.id || '';
    if (hostConvId && !state.myConversationId) {
      state.myConversationId = hostConvId;
      state.myConversationTitle = ctx?.conversation?.annotations?.title || ctx?.conversation?.title || '';
      savePaneBinding(state.myConversationId, state.myConversationTitle);
    } else if (!state.myConversationId) {
      const saved = loadPaneBinding();
      if (saved.id) {
        state.myConversationId = saved.id;
        state.myConversationTitle = saved.title;
      }
    }
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    await loadAvatarPack(appInstance);
    if (!state.snapshot) await runPoll(appInstance, 'poll');
    else renderSnapshot(state.snapshot);
    setInterval(() => { if (!state.paused && !document.hidden) runPoll(appInstance, 'poll'); }, POLL_INTERVAL_MS);
  } catch (err) {
    console.warn('[vcp-status-app] connect failed:', err);
  }
})();
