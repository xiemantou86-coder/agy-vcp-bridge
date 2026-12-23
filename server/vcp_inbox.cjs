'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readUserConfig } = require('./vcp_config.cjs');

const COOLDOWN_MS = 15 * 1000;
const WINDOW_MS = 5 * 60 * 1000;
const MAX_AUTO_PER_WINDOW = 4;
const DEFAULT_AUTO_WAKE_TTL_SEC = 1800;
const CACHE_FALLBACK_MS = 10 * 1000;
const MAX_TOPIC_ROUTES = 60;
const PANE_HEARTBEAT_TTL_MS = 6000;
const WATCH_SPAWN_DEBOUNCE_MS = 250;

function sanitizeNewTopicPolicy(raw) {
  return raw === 'new_window' ? 'new_window' : 'default';
}

function sanitizeTopicRoutes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [k, v] of Object.entries(raw)) {
    const topicId = sanitizeMsgId(k);
    const convId = sanitizeConversationId(v?.conversationId || '');
    if (!topicId || !convId || convId === 'new') continue;
    entries.push([
      topicId,
      {
        conversationId: convId,
        conversationTitle: clampText(v?.conversationTitle || convId.slice(0, 8), 60),
        topicTitle: clampText(v?.topicTitle || '', 60),
        updatedAt: Number(v?.updatedAt || 0) || Date.now(),
      },
    ]);
  }
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(entries.slice(0, MAX_TOPIC_ROUTES));
}

function resolveEffectiveTarget(item, cfg = {}) {
  const explicit = item?.targetConversationId || '';
  if (explicit === 'new') {
    return { targetId: 'new', routeSource: 'explicit_new' };
  }
  if (explicit && explicit !== cfg?.defaultConversationId) {
    return { targetId: explicit, routeSource: 'explicit' };
  }
  const sourceTopicId = sanitizeMsgId(item?.sourceTopicId || '');
  const bound = sourceTopicId && cfg?.topicRoutes?.[sourceTopicId];
  if (bound?.conversationId) {
    return { targetId: bound.conversationId, routeSource: 'topic_route' };
  }
  if (
    cfg?.newTopicPolicy === 'new_window'
    && sourceTopicId
    && (!explicit || explicit === cfg?.defaultConversationId)
  ) {
    return { targetId: 'new', routeSource: 'new_topic_auto' };
  }
  if (explicit) {
    return { targetId: explicit, routeSource: 'explicit' };
  }
  return { targetId: '', routeSource: cfg?.defaultConversationId ? 'default' : 'unrouted' };
}

function sanitizeMsgId(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s === '.' || s === '..' || s.length > 96) return null;
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : null;
}

function sanitizeConversationId(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (s.toLowerCase() === 'new') return 'new';
  if (s.length < 4 || s.length > 96 || s === '.' || s === '..') return '';
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : '';
}

function fallbackMsgIdFromFilename(filename) {
  const stem = path.basename(filename, path.extname(filename))
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72);
  return stem || `msg_${Date.now()}`;
}

function parseTimestampMs(rawTs, fallbackMs) {
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs < 1e12 ? rawTs * 1000 : rawTs;
  }
  if (typeof rawTs === 'string' && rawTs.trim()) {
    const num = Number(rawTs);
    if (Number.isFinite(num)) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function clampText(str, maxLen) {
  const s = String(str ?? '').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function createVcpInbox(options = {}) {
  const initialCfg = readUserConfig();
  const inboxDir = path.resolve(options.inboxDir || initialCfg.inboxDir);
  const outboxDir = path.join(inboxDir, 'outbox');
  const receiptsDir = path.join(inboxDir, 'receipts');
  const configPath = path.join(inboxDir, 'inbox_config.json');
  const topicPathCache = new Map();
  const historyCache = new Map();
  const paneHeartbeats = new Map();
  const fetchFn = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const autoSpawnOnWatch = options.autoSpawnOnWatch !== false;

  let inboxRev = 1;
  let watchActive = false;
  let cacheDirty = true;
  let itemsCache = null;
  let itemsCacheAt = 0;
  let autoSpawnInFlight = false;
  let watchSpawnTimer = null;
  const watchers = [];

  function resolveChatSettings() {
    const liveCfg = readUserConfig();
    return {
      chatAppDataDir: options.chatAppDataDir ? path.resolve(options.chatAppDataDir) : liveCfg.chatAppDataDir,
      selfAgentId: String(options.selfAgentId !== undefined ? options.selfAgentId : liveCfg.selfAgentId || '').trim(),
    };
  }

  function hasAntigravityServerEnv() {
    const addr = String(options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = String(options.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    return Boolean(addr && csrf);
  }

  function getAntigravityServerCreds() {
    return {
      addr: String(options.lsAddress || process.env.ANTIGRAVITY_LS_ADDRESS || '').trim(),
      csrf: String(options.csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim(),
      projectId: String(options.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '').trim(),
    };
  }

  function recordPaneHeartbeat(conversationId, now = Date.now()) {
    const cleanId = sanitizeConversationId(conversationId);
    if (!cleanId || cleanId === 'new') return false;
    paneHeartbeats.set(cleanId, now);
    return true;
  }

  function getOnlinePaneIds(now = Date.now()) {
    const online = [];
    for (const [id, ts] of paneHeartbeats.entries()) {
      if (now - ts <= PANE_HEARTBEAT_TTL_MS) online.push(id);
      else paneHeartbeats.delete(id);
    }
    return online;
  }

  function scheduleWatchAutoSpawn() {
    if (!autoSpawnOnWatch || !hasAntigravityServerEnv()) return;
    if (watchSpawnTimer) clearTimeout(watchSpawnTimer);
    watchSpawnTimer = setTimeout(() => {
      watchSpawnTimer = null;
      processPendingNewTopics().catch(() => {});
    }, WATCH_SPAWN_DEBOUNCE_MS);
    watchSpawnTimer.unref?.();
  }

  function invalidateCache() {
    cacheDirty = true;
    inboxRev += 1;
  }

  function ensureDirs() {
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.mkdirSync(receiptsDir, { recursive: true });
  }

  function startWatchers() {
    ensureDirs();
    if (watchers.length > 0) return;
    let activeCount = 0;
    for (const dir of [outboxDir, receiptsDir]) {
      try {
        const isOutbox = dir === outboxDir;
        const w = fs.watch(dir, { persistent: false }, () => {
          invalidateCache();
          if (isOutbox) scheduleWatchAutoSpawn();
        });
        w.on('error', () => {});
        watchers.push(w);
        activeCount += 1;
      } catch {}
    }
    watchActive = activeCount > 0;
  }

  function close() {
    if (watchSpawnTimer) {
      clearTimeout(watchSpawnTimer);
      watchSpawnTimer = null;
    }
    while (watchers.length > 0) {
      const w = watchers.pop();
      try { w.close(); } catch {}
    }
    watchActive = false;
  }

  function readConfig() {
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const knownConversations = Array.isArray(parsed?.knownConversations)
          ? parsed.knownConversations
              .map((c) => {
                const id = sanitizeConversationId(c?.id || '');
                if (!id || id === 'new') return null;
                return { id, title: clampText(c?.title || id.slice(0, 8), 60) };
              })
              .filter(Boolean)
              .slice(0, 30)
          : [];
        const defId = sanitizeConversationId(parsed?.defaultConversationId || '');
        const cleanDefId = defId && defId !== 'new' ? defId : '';
        const lastActiveId = sanitizeConversationId(parsed?.lastActiveConversationId || '');
        const cleanLastActiveId = lastActiveId && lastActiveId !== 'new' ? lastActiveId : '';
        const lastActiveTitle = clampText(parsed?.lastActiveConversationTitle || '', 60);
        return {
          autoForward: typeof parsed?.autoForward === 'boolean' ? parsed.autoForward : true,
          defaultConversationId: cleanDefId,
          defaultLocked: Boolean(cleanDefId && parsed?.defaultLocked),
          newTopicPolicy: sanitizeNewTopicPolicy(parsed?.newTopicPolicy),
          topicRoutes: sanitizeTopicRoutes(parsed?.topicRoutes),
          lastActiveConversationId: cleanLastActiveId,
          lastActiveConversationTitle: lastActiveTitle,
          lastActiveAt: Number(parsed?.lastActiveAt || 0) || null,
          knownConversations,
          updatedAt: parsed?.updatedAt || null,
        };
      }
    } catch {}
    return {
      autoForward: true,
      defaultConversationId: '',
      defaultLocked: false,
      newTopicPolicy: 'default',
      topicRoutes: {},
      lastActiveConversationId: '',
      lastActiveConversationTitle: '',
      lastActiveAt: null,
      knownConversations: [],
      updatedAt: null,
    };
  }

  function writeConfig(next) {
    ensureDirs();
    const tmp = path.join(inboxDir, `.inbox_config.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, configPath);
    invalidateCache();
    return next;
  }

  function upsertKnownList(list, conversationId, conversationTitle) {
    const cleanId = sanitizeConversationId(conversationId);
    if (!cleanId || cleanId === 'new') return { list, changed: false };
    const cleanTitle = clampText(conversationTitle || '', 60);
    const nextList = Array.isArray(list) ? [...list] : [];
    const idx = nextList.findIndex((c) => c.id === cleanId);
    if (idx === -1) {
      nextList.unshift({ id: cleanId, title: cleanTitle || cleanId.slice(0, 8) });
      return { list: nextList.slice(0, 30), changed: true };
    }
    if (cleanTitle && nextList[idx].title !== cleanTitle) {
      nextList[idx] = { id: cleanId, title: cleanTitle };
      return { list: nextList, changed: true };
    }
    return { list: nextList, changed: false };
  }

  function setAutoForward(enabled) {
    const cur = readConfig();
    return writeConfig({
      ...cur,
      autoForward: Boolean(enabled),
      updatedAt: Date.now(),
    });
  }

  function registerConversation({ conversationId, conversationTitle = '' } = {}) {
    const cur = readConfig();
    const cleanId = sanitizeConversationId(conversationId);
    if (!cleanId || cleanId === 'new') return { ok: false, config: cur };
    const { list, changed } = upsertKnownList(cur.knownConversations, cleanId, conversationTitle);
    const next = changed ? writeConfig({ ...cur, knownConversations: list, updatedAt: Date.now() }) : cur;
    return { ok: true, config: next };
  }

  function recordActiveConversation({ conversationId, conversationTitle = '' } = {}) {
    const cur = readConfig();
    const cleanId = sanitizeConversationId(conversationId);
    if (!cleanId || cleanId === 'new') return { ok: false, config: cur };
    const { list, changed: listChanged } = upsertKnownList(cur.knownConversations, cleanId, conversationTitle);
    const knownMatch = list.find((c) => c.id === cleanId);
    const resolvedTitle = clampText(conversationTitle || knownMatch?.title || cleanId.slice(0, 8), 60);
    const changed = listChanged
      || cur.lastActiveConversationId !== cleanId
      || (resolvedTitle && cur.lastActiveConversationTitle !== resolvedTitle);
    const next = changed
      ? writeConfig({
          ...cur,
          knownConversations: list,
          lastActiveConversationId: cleanId,
          lastActiveConversationTitle: resolvedTitle,
          lastActiveAt: Date.now(),
          updatedAt: Date.now(),
        })
      : cur;
    return {
      ok: true,
      lastActiveConversationId: cleanId,
      lastActiveConversationTitle: resolvedTitle,
      config: next,
    };
  }

  function syncKnownConversations(entries = []) {
    const cur = readConfig();
    const seen = new Set();
    const nextList = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const id = sanitizeConversationId(entry?.id || '');
      if (!id || id === 'new' || seen.has(id)) continue;
      seen.add(id);
      nextList.push({ id, title: clampText(entry?.title || id.slice(0, 8), 60) });
    }
    for (const existing of cur.knownConversations || []) {
      if (!existing?.id || seen.has(existing.id)) continue;
      seen.add(existing.id);
      nextList.push({ id: existing.id, title: clampText(existing.title || existing.id.slice(0, 8), 60) });
    }
    let bounded = nextList.slice(0, 30);
    if (cur.defaultConversationId && !bounded.some((c) => c.id === cur.defaultConversationId)) {
      const defEntry = (cur.knownConversations || []).find((c) => c.id === cur.defaultConversationId)
        || { id: cur.defaultConversationId, title: cur.defaultConversationId.slice(0, 8) };
      bounded = [...bounded.slice(0, 29), defEntry];
    }
    const changed = JSON.stringify(bounded) !== JSON.stringify(cur.knownConversations || []);
    const next = changed ? writeConfig({ ...cur, knownConversations: bounded, updatedAt: Date.now() }) : cur;
    return { ok: true, changed, count: bounded.length, config: next };
  }

  async function syncFromAntigravityServer({ pageSize = 15, timeoutMs = 800 } = {}) {
    const { addr, csrf } = getAntigravityServerCreds();
    if (!addr || !csrf) {
      return { ok: false, skipped: true, reason: 'env_unavailable', config: readConfig() };
    }
    try {
      const res = await fetchFn(`http://${addr}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize, includeArchived: false }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return { ok: false, reason: `http_${res.status}`, config: readConfig() };
      }
      const data = await res.json();
      const rawList = Array.isArray(data?.conversations) ? data.conversations : [];
      const mapped = rawList
        .filter((c) => c && typeof c.id === 'string' && !c.metadata?.parentConversationId)
        .map((c) => ({
          id: c.id,
          title: c.annotations?.title || c.state?.summary || c.id.slice(0, 8),
        }));
      const synced = syncKnownConversations(mapped);
      return { ok: true, syncedCount: mapped.length, changed: synced.changed, config: synced.config };
    } catch {
      return { ok: false, reason: 'fetch_failed', config: readConfig() };
    }
  }

  function setDefaultConversation({ conversationId = '', conversationTitle = '', force = false, lock } = {}) {
    const cur = readConfig();
    const raw = String(conversationId || '').trim();
    if (!raw) {
      if (cur.defaultLocked && cur.defaultConversationId && !force) {
        return {
          ok: false,
          reason: 'default_locked',
          lockedConversationId: cur.defaultConversationId,
          config: cur,
        };
      }
      const next = writeConfig({
        ...cur,
        defaultConversationId: '',
        defaultLocked: false,
        updatedAt: Date.now(),
      });
      return { ok: true, defaultConversationId: '', defaultLocked: false, config: next };
    }
    const cleanId = sanitizeConversationId(raw);
    if (!cleanId || cleanId === 'new') return { ok: false, reason: 'invalid_conversation_id' };
    if (cur.defaultLocked && cur.defaultConversationId && cleanId !== cur.defaultConversationId && !force) {
      return {
        ok: false,
        reason: 'default_locked',
        lockedConversationId: cur.defaultConversationId,
        config: cur,
      };
    }
    const { list } = upsertKnownList(cur.knownConversations, cleanId, conversationTitle);
    const nextLocked = typeof lock === 'boolean' ? lock : Boolean(cur.defaultLocked);
    const next = writeConfig({
      ...cur,
      defaultConversationId: cleanId,
      defaultLocked: nextLocked,
      knownConversations: list,
      updatedAt: Date.now(),
    });
    return { ok: true, defaultConversationId: cleanId, defaultLocked: nextLocked, config: next };
  }

  function setDefaultLock({ locked } = {}) {
    const cur = readConfig();
    const nextLocked = Boolean(locked);
    if (nextLocked && !cur.defaultConversationId) {
      return { ok: false, reason: 'no_default_conversation', config: cur };
    }
    const next = writeConfig({
      ...cur,
      defaultLocked: nextLocked,
      updatedAt: Date.now(),
    });
    return { ok: true, defaultLocked: nextLocked, config: next };
  }

  function setNewTopicPolicy(policy) {
    const cur = readConfig();
    const nextPolicy = sanitizeNewTopicPolicy(policy);
    const next = writeConfig({
      ...cur,
      newTopicPolicy: nextPolicy,
      updatedAt: Date.now(),
    });
    return { ok: true, newTopicPolicy: nextPolicy, config: next };
  }

  function setTopicRoute({ topicId, conversationId = '', conversationTitle = '', topicTitle = '' } = {}) {
    const cleanTopicId = sanitizeMsgId(topicId);
    if (!cleanTopicId) return { ok: false, reason: 'invalid_topic_id', config: readConfig() };
    const cur = readConfig();
    const nextRoutes = { ...(cur.topicRoutes || {}) };
    const rawConv = String(conversationId || '').trim();
    if (!rawConv) {
      delete nextRoutes[cleanTopicId];
      const next = writeConfig({
        ...cur,
        topicRoutes: sanitizeTopicRoutes(nextRoutes),
        updatedAt: Date.now(),
      });
      return { ok: true, removed: true, topicId: cleanTopicId, config: next };
    }
    const cleanConvId = sanitizeConversationId(rawConv);
    if (!cleanConvId || cleanConvId === 'new') {
      return { ok: false, reason: 'invalid_conversation_id', config: cur };
    }
    const knownMatch = (cur.knownConversations || []).find((c) => c.id === cleanConvId);
    const resolvedTitle = clampText(conversationTitle || knownMatch?.title || cleanConvId.slice(0, 8), 60);
    const { list } = upsertKnownList(cur.knownConversations, cleanConvId, resolvedTitle);
    const prevRoute = nextRoutes[cleanTopicId];
    nextRoutes[cleanTopicId] = {
      conversationId: cleanConvId,
      conversationTitle: resolvedTitle,
      topicTitle: clampText(topicTitle || prevRoute?.topicTitle || '', 60),
      updatedAt: Date.now(),
    };
    const next = writeConfig({
      ...cur,
      knownConversations: list,
      topicRoutes: sanitizeTopicRoutes(nextRoutes),
      updatedAt: Date.now(),
    });
    return { ok: true, topicId: cleanTopicId, conversationId: cleanConvId, config: next };
  }

  async function renameConversationOnServer(conversationId, title, { timeoutMs = 800 } = {}) {
    const cleanId = sanitizeConversationId(conversationId);
    const cleanTitle = clampText(title || '', 60);
    const { addr, csrf } = getAntigravityServerCreds();
    if (!cleanId || cleanId === 'new' || !cleanTitle || !addr || !csrf) {
      return { ok: false, skipped: true };
    }
    try {
      const res = await fetchFn(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({
          conversationId: cleanId,
          annotations: { title: cleanTitle },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: res.ok, status: res.status };
    } catch {
      return { ok: false, reason: 'fetch_failed' };
    }
  }

  async function createConversationOnServer({
    title = '',
    promptText = '',
    tags = ['vcp-inbox'],
    model = '',
    projectId = '',
    timeoutMs = 5000,
  } = {}) {
    const { addr, csrf, projectId: defaultProjectId } = getAntigravityServerCreds();
    if (!addr || !csrf) return { ok: false, skipped: true, error: 'env_unavailable' };
    const cleanPrompt = String(promptText || '').trim();
    if (!cleanPrompt) return { ok: false, error: 'empty_prompt' };

    const body = {
      title: clampText(title || 'VCP 新话题', 60),
      tags: Array.isArray(tags) ? [...new Set(tags.map((t) => clampText(t, 48)).filter(Boolean))].slice(0, 6) : ['vcp-inbox'],
      prompt: [{ text: cleanPrompt }],
    };
    const finalProjectId = String(projectId || defaultProjectId || '').trim();
    if (finalProjectId) body.projectId = finalProjectId;
    const finalModel = String(model || process.env.VCP_NEW_TOPIC_MODEL || '').trim();
    if (finalModel) body.model = finalModel;

    try {
      const res = await fetchFn(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return { ok: false, error: `CreateConversation HTTP ${res.status}` };
      }
      const data = await res.json();
      const conversationId = sanitizeConversationId(data?.conversation?.id || '');
      if (!conversationId || conversationId === 'new') {
        return { ok: false, error: 'CreateConversation missing conversation.id' };
      }
      return { ok: true, conversationId, title: body.title };
    } catch (err) {
      return { ok: false, error: err?.name === 'TimeoutError' ? 'CreateConversation 超时' : (err?.message || 'CreateConversation 异常') };
    }
  }

  function readReceipt(msgId) {
    const id = sanitizeMsgId(msgId);
    if (!id) return null;
    const fp = path.join(receiptsDir, `${id}.json`);
    if (!fs.existsSync(fp)) return null;
    try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
  }

  function writeReceipt(msgId, data) {
    const id = sanitizeMsgId(msgId);
    if (!id) throw new Error(`Invalid msgId: ${msgId}`);
    ensureDirs();
    const fp = path.join(receiptsDir, `${id}.json`);
    const tmp = path.join(receiptsDir, `.${id}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ msgId: id, ...data }, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    invalidateCache();
  }

  function readAllReceipts() {
    if (!fs.existsSync(receiptsDir)) return [];
    const out = [];
    try {
      for (const ent of fs.readdirSync(receiptsDir, { withFileTypes: true })) {
        if (!ent.isFile() || ent.name.startsWith('.') || !ent.name.endsWith('.json')) continue;
        try {
          const obj = JSON.parse(fs.readFileSync(path.join(receiptsDir, ent.name), 'utf8'));
          if (obj && obj.msgId) out.push(obj);
        } catch {}
      }
    } catch {}
    return out;
  }

  function parseOutboxFile(filePath, fileName) {
    const st = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    let obj = null;
    if (/\.json$/i.test(fileName)) {
      try { obj = JSON.parse(raw); } catch {}
    }

    const msgId = sanitizeMsgId(obj?.msg_id) || fallbackMsgIdFromFilename(fileName);
    const ts = parseTimestampMs(obj?.ts, st.mtimeMs);
    const fromAgent = clampText(obj?.from_agent || 'VCP', 40) || 'VCP';
    const sourceTopicId = clampText(obj?.source_topic_id || '', 120);
    const title = clampText(
      obj?.title || (obj ? 'VCP 新消息' : path.basename(fileName, path.extname(fileName))),
      120
    );
    const body = clampText(obj ? (obj.body ?? raw) : raw, 4000);
    const expectReply = obj ? Boolean(obj.expect_reply) : false;
    const autoWake = obj && typeof obj.auto_wake === 'boolean' ? obj.auto_wake : true;
    const targetConversationId = sanitizeConversationId(obj?.target_conversation_id || obj?.target_conversation || '');
    const priority = obj?.priority === 'urgent' ? 'urgent' : 'normal';

    const rawTtl = Number(obj?.ttl_sec);
    const ttlSec = Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : null;
    let expiresAtMs = obj?.expires_at ? parseTimestampMs(obj.expires_at, 0) : 0;
    if (!expiresAtMs && ttlSec !== null) {
      expiresAtMs = ts + ttlSec * 1000;
    } else if (!expiresAtMs && autoWake === true) {
      expiresAtMs = ts + DEFAULT_AUTO_WAKE_TTL_SEC * 1000;
    }
    const expired = Boolean(expiresAtMs && Date.now() > expiresAtMs);

    const formattedPrompt = [
      `[VCP来信 · 来自 ${fromAgent}] ${title}`,
      `来源话题: ${sourceTopicId || '未指定'} | 期望回信: ${expectReply ? '是（处理完可经话题工具回复来源话题）' : '否（仅通知，无需回信）'} | msg_id: ${msgId}`,
      '---',
      body,
    ].join('\n');

    return {
      msgId,
      fileName,
      ts,
      fromAgent,
      sourceTopicId,
      title,
      body,
      expectReply,
      autoWake,
      targetConversationId,
      priority,
      expiresAtMs,
      ttlSec,
      expired,
      formattedPrompt,
    };
  }

  function findTopicHistoryPath(topicId) {
    const cleanId = sanitizeMsgId(topicId);
    const { chatAppDataDir } = resolveChatSettings();
    if (!cleanId || !chatAppDataDir) return null;
    const cached = topicPathCache.get(cleanId);
    if (cached) {
      if (cached.path && fs.existsSync(cached.path)) return cached.path;
      if (!cached.path && Date.now() - cached.checkedAt < 10000) return null;
    }

    const roots = [
      { dir: path.join(chatAppDataDir, 'UserData'), skip: new Set(['attachments', 'backups']) },
      { dir: path.join(chatAppDataDir, 'AgentGroups'), skip: new Set() },
    ];
    let found = null;
    for (const root of roots) {
      if (!fs.existsSync(root.dir)) continue;
      let ents;
      try { ents = fs.readdirSync(root.dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of ents) {
        if (!ent.isDirectory() || root.skip.has(ent.name)) continue;
        const candidate = path.join(root.dir, ent.name, 'topics', cleanId, 'history.json');
        if (fs.existsSync(candidate)) {
          found = candidate;
          break;
        }
      }
      if (found) break;
    }

    topicPathCache.set(cleanId, { path: found, checkedAt: Date.now() });
    return found;
  }

  function readSelfReplies(historyPath, selfAgentId) {
    if (!selfAgentId) return [];
    try {
      const mtimeMs = fs.statSync(historyPath).mtimeMs;
      const cached = historyCache.get(historyPath);
      if (cached && cached.mtimeMs === mtimeMs && cached.selfAgentId === selfAgentId) return cached.selfReplies;
      const raw = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
      const selfReplies = Array.isArray(raw)
        ? raw
            .filter((m) => m && (m.agentId === selfAgentId || m.senderId === selfAgentId))
            .map((m) => ({
              id: m.id || null,
              timestamp: parseTimestampMs(m.timestamp, 0),
              content: typeof m.content === 'string' ? m.content : '',
            }))
        : [];
      historyCache.set(historyPath, { mtimeMs, selfAgentId, selfReplies });
      return selfReplies;
    } catch {
      return [];
    }
  }

  function detectTopicReply(topicId, sinceMs, msgId) {
    const { chatAppDataDir, selfAgentId } = resolveChatSettings();
    if (!chatAppDataDir || !selfAgentId) return null;
    const historyPath = findTopicHistoryPath(topicId);
    if (!historyPath) return null;
    const replies = readSelfReplies(historyPath, selfAgentId);
    if (!replies.length) return null;
    const minTs = Number(sinceMs || 0);
    if (msgId) {
      const exactAfter = replies.find((r) => r.timestamp >= minTs && r.content.includes(msgId));
      if (exactAfter) return exactAfter;
      const exactAny = replies.find((r) => r.content.includes(msgId));
      if (exactAny) return exactAny;
    }
    return replies.find((r) => r.timestamp >= minTs) || null;
  }

  function scanOutboxItems() {
    ensureDirs();
    const out = [];
    for (const ent of fs.readdirSync(outboxDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (ent.name.startsWith('.') || /\.(tmp|part|bak)$/i.test(ent.name)) continue;
      try {
        const parsed = parseOutboxFile(path.join(outboxDir, ent.name), ent.name);
        const receipt = readReceipt(parsed.msgId);
        const status = receipt?.status || 'pending';
        const attempts = Number(receipt?.attempts || 0);
        const autoForwarded = Boolean(receipt?.autoForwarded);
        const lastAttemptAt = receipt?.lastAttemptAt || null;
        const lastSentAt = receipt?.lastSentAt || null;
        const lastError = receipt?.lastError || null;
        const hidden = Boolean(receipt?.hidden);
        const deliveredConversationId = receipt?.deliveredConversationId || null;
        const deliveredConversationTitle = receipt?.deliveredConversationTitle || null;
        let repliedAt = receipt?.repliedAt || null;
        let replyMessageId = receipt?.replyMessageId || null;

        if (parsed.expectReply && !repliedAt && parsed.sourceTopicId && (status === 'sent' || status === 'read')) {
          const matched = detectTopicReply(parsed.sourceTopicId, parsed.ts, parsed.msgId);
          if (matched) {
            repliedAt = matched.timestamp || Date.now();
            replyMessageId = matched.id || null;
            writeReceipt(parsed.msgId, {
              ...(receipt || {}),
              status,
              attempts,
              autoForwarded,
              lastAttemptAt,
              lastSentAt,
              lastError,
              hidden,
              deliveredConversationId,
              deliveredConversationTitle,
              repliedAt,
              replyMessageId,
            });
          }
        }

        out.push({
          ...parsed,
          status,
          attempts,
          autoForwarded,
          lastAttemptAt,
          lastSentAt,
          lastError,
          hidden,
          deliveredConversationId,
          deliveredConversationTitle,
          repliedAt,
          replyMessageId,
        });
      } catch {}
    }
    out.sort((a, b) => b.ts - a.ts);
    return out;
  }

  function listAllItems() {
    const now = Date.now();
    if (!cacheDirty && itemsCache && (now - itemsCacheAt <= CACHE_FALLBACK_MS)) {
      return itemsCache.map((it) => ({
        ...it,
        expired: Boolean(it.expiresAtMs && now > it.expiresAtMs),
      }));
    }
    const fresh = scanOutboxItems();
    itemsCache = fresh;
    itemsCacheAt = now;
    cacheDirty = false;
    return fresh;
  }

  function computeBrakes(now = Date.now()) {
    const receipts = readAllReceipts();
    let recentAutoCount = 0;
    let lastAutoAt = 0;
    for (const r of receipts) {
      if (!r.autoForwarded || !r.lastAttemptAt) continue;
      if (r.lastAttemptAt >= now - WINDOW_MS) recentAutoCount += 1;
      if (r.lastAttemptAt > lastAutoAt) lastAutoAt = r.lastAttemptAt;
    }
    const cooldownRemainingMs = lastAutoAt ? Math.max(0, COOLDOWN_MS - (now - lastAutoAt)) : 0;
    const rateLimited = recentAutoCount >= MAX_AUTO_PER_WINDOW;
    return { recentAutoCount, cooldownRemainingMs, rateLimited, maxAutoPerWindow: MAX_AUTO_PER_WINDOW };
  }

  function beginDispatch({
    msgId,
    isAuto = false,
    callerConversationId = '',
    callerConversationTitle = '',
    isBackendSpawn = false,
  } = {}) {
    const id = sanitizeMsgId(msgId);
    if (!id) return { allowed: false, reason: 'invalid_msg_id' };
    invalidateCache();
    const items = listAllItems();
    const target = items.find((it) => it.msgId === id);
    if (!target) return { allowed: false, reason: 'not_found' };

    const now = Date.now();
    const cfg = readConfig();
    const brakes = computeBrakes(now);
    const rawCaller = sanitizeConversationId(callerConversationId);
    const callerId = rawCaller && rawCaller !== 'new' ? rawCaller : '';
    const callerTitle = clampText(callerConversationTitle || '', 60);

    if (callerId && callerTitle) {
      const { list, changed } = upsertKnownList(cfg.knownConversations, callerId, callerTitle);
      if (changed) writeConfig({ ...cfg, knownConversations: list, updatedAt: now });
    }

    if (isAuto) {
      if (!cfg.autoForward) return { allowed: false, reason: 'auto_forward_disabled' };
      if (target.status !== 'pending') return { allowed: false, reason: 'already_processed' };
      if (target.autoWake === false || target.expired) return { allowed: false, reason: 'auto_wake_skipped' };

      const eff = resolveEffectiveTarget(target, cfg);
      if (eff.targetId === 'new') {
        if (!isBackendSpawn && (!cfg.defaultConversationId || callerId !== cfg.defaultConversationId)) {
          return { allowed: false, reason: 'target_conversation_mismatch', requiredTarget: cfg.defaultConversationId || '' };
        }
      } else if (eff.targetId) {
        if (!callerId || callerId !== eff.targetId) {
          return { allowed: false, reason: 'target_conversation_mismatch', requiredTarget: eff.targetId };
        }
      } else {
        if (!(cfg.defaultLocked === true && cfg.defaultConversationId && callerId === cfg.defaultConversationId)) {
          return { allowed: false, reason: 'untargeted_requires_locked_default', requiredTarget: cfg.defaultConversationId || '' };
        }
      }

      if (brakes.rateLimited) return { allowed: false, reason: 'rate_limited' };
      if (brakes.cooldownRemainingMs > 0) return { allowed: false, reason: 'cooldown' };
    }

    const prev = readReceipt(id) || {};
    writeReceipt(id, {
      status: 'dispatching',
      attempts: Number(prev.attempts || 0) + 1,
      autoForwarded: Boolean(isAuto) || Boolean(prev.autoForwarded),
      lastAttemptAt: now,
      lastSentAt: prev.lastSentAt || null,
      lastError: null,
      hidden: false,
      deliveredConversationId: callerId || prev.deliveredConversationId || null,
      deliveredConversationTitle: callerTitle || prev.deliveredConversationTitle || null,
      repliedAt: prev.repliedAt || null,
      replyMessageId: prev.replyMessageId || null,
    });
    return { allowed: true, msgId: id };
  }

  function finishDispatch({
    msgId,
    ok = true,
    errorText = '',
    deliveredConversationId = '',
    deliveredConversationTitle = '',
    createdNew = false,
    topicTitle = '',
  } = {}) {
    const id = sanitizeMsgId(msgId);
    if (!id) return { ok: false };
    const now = Date.now();
    const prev = readReceipt(id) || {};
    const item = listAllItems().find((it) => it.msgId === id) || null;
    const sourceTopicId = sanitizeMsgId(item?.sourceTopicId || '');
    const resolvedTopicTitle = clampText(topicTitle || item?.title || '', 60);
    const cleanDelivId = sanitizeConversationId(deliveredConversationId);
    const finalDelivId = (cleanDelivId && cleanDelivId !== 'new' ? cleanDelivId : '') || prev.deliveredConversationId || null;
    let finalDelivTitle = clampText(deliveredConversationTitle || '', 60) || prev.deliveredConversationTitle || null;
    let autoRenameTitle = '';

    if (ok && finalDelivId && createdNew) {
      autoRenameTitle = clampText(`[VCP] ${resolvedTopicTitle || finalDelivId.slice(0, 8)}`, 48);
      finalDelivTitle = autoRenameTitle;
    }

    writeReceipt(id, {
      status: ok ? 'sent' : 'error',
      attempts: Number(prev.attempts || 1),
      autoForwarded: Boolean(prev.autoForwarded),
      lastAttemptAt: prev.lastAttemptAt || now,
      lastSentAt: ok ? now : (prev.lastSentAt || null),
      lastError: ok ? null : clampText(errorText || '宿主拒收或发送失败', 200),
      hidden: false,
      deliveredConversationId: finalDelivId,
      deliveredConversationTitle: finalDelivTitle,
      repliedAt: prev.repliedAt || null,
      replyMessageId: prev.replyMessageId || null,
    });

    if (ok && finalDelivId) {
      if (createdNew) {
        registerConversation({ conversationId: finalDelivId, conversationTitle: finalDelivTitle });
        if (sourceTopicId) {
          setTopicRoute({
            topicId: sourceTopicId,
            conversationId: finalDelivId,
            conversationTitle: finalDelivTitle,
            topicTitle: resolvedTopicTitle,
          });
        }
      } else if (!prev.autoForwarded && sourceTopicId) {
        setTopicRoute({
          topicId: sourceTopicId,
          conversationId: finalDelivId,
          conversationTitle: finalDelivTitle || '',
          topicTitle: resolvedTopicTitle,
        });
      }
    }

    return {
      ok: true,
      status: ok ? 'sent' : 'error',
      deliveredConversationId: finalDelivId,
      autoRenameTitle,
    };
  }

  function confirmDeliveryFromHook({
    msgId,
    sourceTopicId = '',
    conversationId = '',
    conversationTitle = '',
  } = {}) {
    const id = sanitizeMsgId(msgId);
    const cleanConvId = sanitizeConversationId(conversationId);
    if (!id || !cleanConvId || cleanConvId === 'new') return { ok: false };
    const prev = readReceipt(id);
    if (!prev) return { ok: false };
    const cleanTitle = clampText(conversationTitle || '', 60);
    let updated = false;
    if (!prev.deliveredConversationId) {
      writeReceipt(id, {
        ...prev,
        deliveredConversationId: cleanConvId,
        deliveredConversationTitle: cleanTitle || prev.deliveredConversationTitle || null,
      });
      updated = true;
    }
    const cleanTopicId = sanitizeMsgId(sourceTopicId || '');
    if (cleanTopicId && !prev.autoForwarded) {
      const item = listAllItems().find((it) => it.msgId === id) || null;
      setTopicRoute({
        topicId: cleanTopicId,
        conversationId: cleanConvId,
        conversationTitle: cleanTitle,
        topicTitle: item?.title || '',
      });
      updated = true;
    }
    return { ok: true, updated };
  }

  function markRead({ msgId } = {}) {
    const id = sanitizeMsgId(msgId);
    if (!id) return { ok: false };
    const prev = readReceipt(id) || {};
    writeReceipt(id, {
      ...prev,
      status: 'read',
      lastError: null,
      readAt: Date.now(),
      hidden: false,
    });
    return { ok: true };
  }

  function hideItem({ msgId } = {}) {
    const id = sanitizeMsgId(msgId);
    if (!id) return { ok: false };
    const prev = readReceipt(id) || {};
    writeReceipt(id, { ...prev, status: prev.status || 'read', hidden: true });
    return { ok: true };
  }

  async function processPendingNewTopics() {
    if (autoSpawnInFlight) return { ok: true, spawned: false, reason: 'in_flight' };
    if (!hasAntigravityServerEnv()) return { ok: false, spawned: false, reason: 'env_unavailable' };
    const cfg = readConfig();
    if (!cfg.autoForward) return { ok: true, spawned: false, reason: 'auto_forward_disabled' };
    const brakes = computeBrakes(Date.now());
    if (brakes.rateLimited || brakes.cooldownRemainingMs > 0) {
      return { ok: true, spawned: false, reason: brakes.rateLimited ? 'rate_limited' : 'cooldown' };
    }

    invalidateCache();
    const items = listAllItems();
    const candidate = [...items].reverse().find((it) => {
      if (it.status !== 'pending' || it.autoWake === false || it.expired) return false;
      const eff = resolveEffectiveTarget(it, cfg);
      return eff.targetId === 'new';
    });
    if (!candidate) return { ok: true, spawned: false, reason: 'none' };

    autoSpawnInFlight = true;
    try {
      const claim = beginDispatch({
        msgId: candidate.msgId,
        isAuto: true,
        isBackendSpawn: true,
      });
      if (!claim.allowed) {
        return { ok: true, spawned: false, reason: claim.reason || 'claim_denied' };
      }

      const autoTitle = clampText(`[VCP] ${candidate.title || candidate.msgId}`, 48);
      const tags = ['vcp-inbox'];
      if (candidate.sourceTopicId) tags.push(candidate.sourceTopicId);
      const res = await createConversationOnServer({
        title: autoTitle,
        promptText: candidate.formattedPrompt,
        tags,
      });

      const ok = Boolean(res.ok && res.conversationId);
      finishDispatch({
        msgId: candidate.msgId,
        ok,
        errorText: ok ? '' : (res.error || 'CreateConversation 失败'),
        deliveredConversationId: ok ? res.conversationId : '',
        deliveredConversationTitle: ok ? autoTitle : '',
        createdNew: ok,
        topicTitle: candidate.title || '',
      });
      return {
        ok,
        spawned: ok,
        msgId: candidate.msgId,
        conversationId: res.conversationId || '',
        title: autoTitle,
        error: ok ? '' : (res.error || ''),
      };
    } finally {
      autoSpawnInFlight = false;
    }
  }

  function getSnapshot({ limit = 15 } = {}) {
    const cfg = readConfig();
    const now = Date.now();
    const brakes = computeBrakes(now);
    const onlinePaneIds = getOnlinePaneIds(now);
    const onlineSet = new Set(onlinePaneIds);
    const visible = listAllItems()
      .filter((it) => !it.hidden)
      .map((it) => {
        const eff = resolveEffectiveTarget(it, cfg);
        let targetOnline = null;
        if (eff.targetId && eff.targetId !== 'new') {
          targetOnline = onlineSet.has(eff.targetId);
        } else if (!eff.targetId && cfg.defaultConversationId) {
          targetOnline = onlineSet.has(cfg.defaultConversationId);
        }
        return {
          ...it,
          effectiveTargetId: eff.targetId,
          routeSource: eff.routeSource,
          targetOnline,
        };
      });
    const unreadCount = visible.filter((it) => it.status === 'pending' || it.status === 'error').length;
    return {
      inboxDir: inboxDir.replace(/\\/g, '/'),
      outboxDir: outboxDir.replace(/\\/g, '/'),
      autoForward: cfg.autoForward,
      defaultConversationId: cfg.defaultConversationId || '',
      defaultLocked: cfg.defaultLocked,
      newTopicPolicy: cfg.newTopicPolicy || 'default',
      topicRoutes: cfg.topicRoutes || {},
      backendAutoSpawnReady: hasAntigravityServerEnv(),
      onlinePaneIds,
      lastActiveConversationId: cfg.lastActiveConversationId || '',
      lastActiveConversationTitle: cfg.lastActiveConversationTitle || '',
      lastActiveAt: cfg.lastActiveAt || null,
      knownConversations: cfg.knownConversations || [],
      inboxRev,
      watchActive,
      unreadCount,
      ...brakes,
      items: visible.slice(0, limit),
    };
  }

  if (options.watch !== false) startWatchers();
  return {
    inboxDir,
    outboxDir,
    receiptsDir,
    readConfig,
    setAutoForward,
    setNewTopicPolicy,
    setTopicRoute,
    renameConversationOnServer,
    createConversationOnServer,
    processPendingNewTopics,
    recordPaneHeartbeat,
    getOnlinePaneIds,
    registerConversation,
    recordActiveConversation,
    syncKnownConversations,
    syncFromAntigravityServer,
    setDefaultConversation,
    setDefaultLock,
    beginDispatch,
    finishDispatch,
    confirmDeliveryFromHook,
    markRead,
    hideItem,
    getSnapshot,
    close,
  };
}

module.exports = { createVcpInbox, resolveEffectiveTarget };
