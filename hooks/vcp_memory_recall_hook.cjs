#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { readUserConfig, loadRiverMemoToken } = require('../server/vcp_config.cjs');
const { createHookConfigStore, resolvePersonaDiaries } = require('../server/vcp_hook_config.cjs');
const { createVcpInbox } = require('../server/vcp_inbox.cjs');

let telemetry = null;
try {
  telemetry = process.env.VCP_TELEMETRY_MODULE
    ? require(path.resolve(process.env.VCP_TELEMETRY_MODULE))
    : require('../server/vcp_activity_telemetry.cjs');
} catch {
  telemetry = null;
}

const DEDUP_FILE = process.env.VCP_HOOK_DEDUP_FILE || path.join(os.tmpdir(), 'vcp-agy-recall-dedup.json');
const COOLDOWN_FILE = process.env.VCP_HOOK_COOLDOWN_FILE || path.join(os.tmpdir(), 'vcp-agy-recall-cooldown.json');
const CONV_SYNC_FILE = process.env.VCP_HOOK_CONV_SYNC_FILE || path.join(os.tmpdir(), 'vcp-agy-conv-sync.json');
const TIMELINE_INJECTED_FILE = process.env.VCP_HOOK_TIMELINE_FILE || path.join(os.tmpdir(), 'vcp-agy-timeline-injected.json');
const SEEN_FILES_FILE = process.env.VCP_HOOK_SEEN_FILES_FILE || path.join(os.tmpdir(), 'vcp-agy-recall-seen-files.json');

const SEEN_FILES_WINDOW_TURNS = 6;
const SEEN_FILES_TTL_MS = 2 * 60 * 60 * 1000;
const SEEN_FILES_MAX_CONVS = 60;
const CONV_SYNC_INTERVAL_MS = 15 * 1000;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX_ENTRIES = 60;
const TIMELINE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TIMELINE_MAX_ENTRIES = 200;
const COOLDOWN_MS = 30 * 1000;

const RECENT_TIME_QUERY_RE = /最近|近期|近况|这几天|前几天|前阵子|recent/i;
const P1_SEARCH_KEYS = ['useGroup', 'timeAware', 'isFreshStart', 'recentLimit', 'timelineAgent'];
const SHORT_ACK_RE = /^(好|好的|好哒|好嘞|行|行吧|行嘞|嗯|嗯嗯|收到|收到啦|知道了|明白|谢谢|感谢|继续|开始|开始吧|ok|ok了|okay|yes|no|go|done|thanks|thx|1)[!！。.~～?？\s]*$/i;

const ROUTE_LABELS = {
  mixed: '双域',
  static: '静态',
  default: '默认',
};

function silentExit() {
  try {
    process.stdout.write('{}\n');
  } catch {}
  process.exit(0);
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
  } catch {}
}

function endpointAllowed(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

function unwrapUserContent(raw) {
  const text = String(raw || '');
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text);
  if (reqMatch) return reqMatch[1];
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '');
}

function normalizePrompt(rawText, maxChars = 2000) {
  const unwrapped = unwrapUserContent(rawText);
  const clean = unwrapped.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function parseTranscriptLine(line, messageChars) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
    let unwrapped = unwrapUserContent(obj.content).trim();
    if (!unwrapped || unwrapped.startsWith('/')) return null;
    if (/^\[VCP来信/.test(unwrapped)) {
      const sepMatch = /^\[VCP来信[\s\S]*?(?:\r?\n\s*---\s*\r?\n|\s+---\s+)([\s\S]*)$/.exec(unwrapped);
      if (!sepMatch) return null;
      unwrapped = sepMatch[1].trim();
      if (!unwrapped || unwrapped.startsWith('/')) return null;
    }
    const clean = unwrapped.replace(/\s+/g, ' ').trim();
    if (!clean) return null;
    const content = clean.length <= messageChars ? clean : `${clean.slice(0, Math.max(1, messageChars - 1))}…`;
    return { role: 'user', content };
  }
  if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
    const content = normalizePrompt(obj.content, messageChars);
    return content ? { role: 'assistant', content } : null;
  }
  return null;
}

function readConversationTail(transcriptPath, maxMessages, messageChars) {
  if (!transcriptPath || maxMessages <= 0) return [];
  let tail = '';
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return [];
    const slice = Math.min(stat.size, 256 * 1024);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(slice);
      fs.readSync(fd, buf, 0, slice, stat.size - slice);
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }

  const lines = tail.split(/\r?\n/).filter((l) => l.trim());
  const collected = [];
  const seen = new Set();
  for (let i = lines.length - 1; i >= 0 && collected.length < maxMessages; i -= 1) {
    const msg = parseTranscriptLine(lines[i], messageChars);
    if (!msg) continue;
    const dedupStr = `${msg.role}\0${msg.content}`;
    if (seen.has(dedupStr)) continue;
    seen.add(dedupStr);
    collected.unshift(msg);
  }
  return collected;
}

function joinWorkspaceStrings(cwd, workspacePaths) {
  return [cwd, ...(Array.isArray(workspacePaths) ? workspacePaths : [])]
    .map((p) => String(p || '').trim())
    .filter(Boolean)
    .join(' ');
}

function inferCoreTags(cwd, workspacePaths, workspaceCoreTags) {
  if (!workspaceCoreTags || typeof workspaceCoreTags !== 'object') return [];
  const joined = joinWorkspaceStrings(cwd, workspacePaths);
  if (!joined) return [];
  const tags = [];
  for (const [pattern, mappedTags] of Object.entries(workspaceCoreTags)) {
    if (!pattern || !Array.isArray(mappedTags)) continue;
    try {
      const re = new RegExp(pattern, 'i');
      if (re.test(joined)) {
        for (const t of mappedTags) {
          const clean = String(t || '').trim();
          if (clean) tags.push(clean);
        }
      }
    } catch {}
  }
  return [...new Set(tags)].slice(0, 4);
}

function safeRegexTest(pattern, text) {
  if (!pattern || !text) return false;
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return false;
  }
}

function resolveRecallRoute({ cwd, workspacePaths, query, cfg, userCfg, activePersonaPath } = {}) {
  const safeCfg = cfg || {};
  const safeUserCfg = userCfg || readUserConfig();
  const joinedPaths = joinWorkspaceStrings(cwd, workspacePaths);
  const queryStr = String(query || '').trim();
  const blockedDiaries = safeUserCfg.blockedDiaries;
  const fallbackDiaries = Array.isArray(safeCfg.diaries) && safeCfg.diaries.length > 0
    ? safeCfg.diaries
    : (Array.isArray(safeUserCfg.defaultDiaries) ? safeUserCfg.defaultDiaries : []);
  const wsCoreTags = inferCoreTags(cwd, workspacePaths, safeUserCfg.workspaceCoreTags);
  const customRoutes = Array.isArray(safeUserCfg.hookRoutes) ? safeUserCfg.hookRoutes : [];

  if (safeCfg.routingMode === 'static') {
    return {
      route: 'static',
      routeLabel: ROUTE_LABELS.static,
      resolvedDiaries: resolvePersonaDiaries(fallbackDiaries, { activePersonaPath, blockedDiaries }),
      coreTags: wsCoreTags,
    };
  }

  let matched = [];
  if (customRoutes.length > 0) {
    if (queryStr) {
      matched = customRoutes.filter((r) => safeRegexTest(r.queryPattern, queryStr));
    }
    if (matched.length === 0 && joinedPaths) {
      matched = customRoutes.filter((r) => safeRegexTest(r.pathPattern, joinedPaths));
    }
  }

  let route = 'default';
  let routeLabel = ROUTE_LABELS.default;
  let rawDiaries = fallbackDiaries;
  let coreTags = wsCoreTags;

  if (matched.length === 1) {
    const picked = matched[0];
    route = picked.id || 'custom';
    routeLabel = picked.label || route;
    rawDiaries = Array.isArray(picked.diaries) && picked.diaries.length > 0 ? picked.diaries : fallbackDiaries;
    coreTags = Array.isArray(picked.coreTags) && picked.coreTags.length > 0 ? picked.coreTags : wsCoreTags;
  } else if (matched.length > 1) {
    route = 'mixed';
    routeLabel = ROUTE_LABELS.mixed;
    rawDiaries = [...new Set(matched.flatMap((r) => (
      Array.isArray(r.diaries) && r.diaries.length > 0 ? r.diaries : fallbackDiaries
    )))];
    coreTags = [...new Set([...matched.flatMap((r) => (Array.isArray(r.coreTags) ? r.coreTags : [])), ...wsCoreTags])];
  }

  return {
    route,
    routeLabel,
    resolvedDiaries: resolvePersonaDiaries(rawDiaries, { activePersonaPath, blockedDiaries }),
    coreTags: [...new Set(coreTags)].slice(0, 4),
  };
}

function filterHitsByScore(hits, minScore) {
  const list = Array.isArray(hits) ? hits : [];
  const threshold = typeof minScore === 'number' && Number.isFinite(minScore) ? minScore : 0;
  if (threshold <= 0) return list;
  return list.filter((hit) => {
    const src = String(hit?.scoreSource || '').toLowerCase();
    if (src === 'rrf') return true;
    const score = typeof hit?.score === 'number' && Number.isFinite(hit.score) ? hit.score : null;
    if (score === null) return true;
    return score >= threshold;
  });
}

function inCooldown(now) {
  const st = readJsonSafe(COOLDOWN_FILE);
  return Boolean(st && Number.isFinite(st.failedAt) && (now - st.failedAt) < COOLDOWN_MS);
}

function markCooldown(now) {
  writeJsonSafe(COOLDOWN_FILE, { failedAt: now });
}

function clearCooldown() {
  try { fs.rmSync(COOLDOWN_FILE, { force: true }); } catch {}
}

function loadDedupMap(now) {
  const raw = readJsonSafe(DEDUP_FILE);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, ts] of Object.entries(raw)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && (now - ts) < DEDUP_TTL_MS) {
      out[k] = ts;
    }
  }
  return out;
}

function recordDedupKey(dedupMap, key, now) {
  dedupMap[key] = now;
  const entries = Object.entries(dedupMap)
    .sort((a, b) => b[1] - a[1])
    .slice(0, DEDUP_MAX_ENTRIES);
  writeJsonSafe(DEDUP_FILE, Object.fromEntries(entries));
}

function hasP1SearchFields(body) {
  return Boolean(body && P1_SEARCH_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body, k)));
}

function stripP1SearchFields(body) {
  const next = { ...(body || {}) };
  for (const key of P1_SEARCH_KEYS) delete next[key];
  return next;
}

function loadTimelineInjectedMap(now, filePath = TIMELINE_INJECTED_FILE) {
  const raw = readJsonSafe(filePath);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, ts] of Object.entries(raw)) {
    if (typeof ts === 'number' && Number.isFinite(ts) && (now - ts) < TIMELINE_TTL_MS) {
      out[k] = ts;
    }
  }
  return out;
}

function recordTimelineInjected(map, conversationId, now, filePath = TIMELINE_INJECTED_FILE) {
  const convKey = String(conversationId || '').trim();
  if (!convKey) return;
  map[convKey] = now;
  const entries = Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TIMELINE_MAX_ENTRIES);
  writeJsonSafe(filePath, Object.fromEntries(entries));
}

function extractContextSummarySig(rawText) {
  const match = /<CONTEXT_SUMMARY>([\s\S]*?)<\/CONTEXT_SUMMARY>/i.exec(String(rawText || ''));
  if (!match || !match[1].trim()) return '';
  return crypto.createHash('sha256').update(match[1].trim()).digest('hex').slice(0, 16);
}

function loadSeenFilesMap(now, filePath = SEEN_FILES_FILE) {
  const raw = readJsonSafe(filePath);
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const updatedAt = Number(entry.updatedAt);
    if (!Number.isFinite(updatedAt) || (now - updatedAt) >= SEEN_FILES_TTL_MS) continue;
    const turns = Array.isArray(entry.turns)
      ? entry.turns
        .filter((t) => Array.isArray(t))
        .map((t) => [...new Set(t.map((x) => String(x || '').trim()).filter(Boolean))])
        .slice(-SEEN_FILES_WINDOW_TURNS)
      : [];
    out[k] = {
      updatedAt,
      summarySig: typeof entry.summarySig === 'string' ? entry.summarySig : '',
      turns,
    };
  }
  return out;
}

function writeSeenFilesMap(map, filePath = SEEN_FILES_FILE) {
  const entries = Object.entries(map || {})
    .sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0))
    .slice(0, SEEN_FILES_MAX_CONVS);
  writeJsonSafe(filePath, Object.fromEntries(entries));
}

function loadSeenFilesSet(convId, now, summarySig = '', filePath = SEEN_FILES_FILE) {
  const convKey = String(convId || '').trim();
  if (!convKey) return new Set();
  const map = loadSeenFilesMap(now, filePath);
  const entry = map[convKey];
  if (!entry) return new Set();
  if (summarySig && entry.summarySig && entry.summarySig !== summarySig) {
    delete map[convKey];
    writeSeenFilesMap(map, filePath);
    return new Set();
  }
  if (summarySig && !entry.summarySig) {
    delete map[convKey];
    writeSeenFilesMap(map, filePath);
    return new Set();
  }
  const set = new Set();
  for (const turn of entry.turns) {
    for (const key of turn) set.add(key);
  }
  return set;
}

function recordSeenFilesTurn(convId, newFiles, now, summarySig = '', filePath = SEEN_FILES_FILE) {
  const convKey = String(convId || '').trim();
  if (!convKey) return;
  const cleaned = [...new Set((Array.isArray(newFiles) ? newFiles : []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (!cleaned.length) return;
  const map = loadSeenFilesMap(now, filePath);
  const cur = map[convKey];
  const sig = typeof summarySig === 'string' ? summarySig : '';
  const reset = !cur || (sig && cur.summarySig !== sig);
  const turns = reset ? [] : cur.turns.slice(-(SEEN_FILES_WINDOW_TURNS - 1));
  turns.push(cleaned);
  map[convKey] = {
    updatedAt: now,
    summarySig: sig || (cur?.summarySig || ''),
    turns: turns.slice(-SEEN_FILES_WINDOW_TURNS),
  };
  writeSeenFilesMap(map, filePath);
}

function clearSeenFilesForConv(convId, filePath = SEEN_FILES_FILE) {
  const convKey = String(convId || '').trim();
  if (!convKey) return;
  const raw = readJsonSafe(filePath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  if (Object.prototype.hasOwnProperty.call(raw, convKey)) {
    delete raw[convKey];
    writeSeenFilesMap(raw, filePath);
  }
}

function shouldRequestTimeline({ conversationId, history, query, injectedMap } = {}) {
  const convKey = String(conversationId || '').trim();
  if (!convKey) return false;
  if (injectedMap && injectedMap[convKey]) return false;
  const isFresh = !Array.isArray(history) || history.length < 4;
  const isRecentQuery = RECENT_TIME_QUERY_RE.test(String(query || ''));
  return isFresh || isRecentQuery;
}

function extractAssistantAnchors(history, maxAnchors = 3) {
  if (!Array.isArray(history) || history.length === 0 || maxAnchors <= 0) return [];
  let lastAssistantText = '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (msg && msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()) {
      lastAssistantText = msg.content;
      break;
    }
  }
  if (!lastAssistantText) return [];
  const anchors = [];
  const re = /\[@!?([^\]】\r\n]+)(?:\]|】)/g;
  let match;
  while ((match = re.exec(lastAssistantText)) !== null) {
    const tag = String(match[1] || '').trim();
    if (!tag || tag.length > 60) continue;
    if (!anchors.includes(tag)) anchors.push(tag);
    if (anchors.length >= maxAnchors) break;
  }
  return anchors;
}

function mergeCoreTags(routeTags, assistantAnchors, maxTotal = 6) {
  return [...new Set([...(Array.isArray(routeTags) ? routeTags : []), ...(Array.isArray(assistantAnchors) ? assistantAnchors : [])])]
    .slice(0, maxTotal);
}

async function executeSearchWithFallback(postSearch, body, resolvedDiaries) {
  let curBody = { ...(body || {}) };
  let downgraded400 = false;
  let res = await postSearch(curBody);

  if (res.status === 400 && hasP1SearchFields(curBody)) {
    curBody = stripP1SearchFields(curBody);
    downgraded400 = true;
    res = await postSearch(curBody);
  }

  if (res.status === 403 && curBody.timelineAgent) {
    const nextBody = { ...curBody };
    delete nextBody.timelineAgent;
    curBody = nextBody;
    res = await postSearch(curBody);
    if (res.status === 400 && hasP1SearchFields(curBody)) {
      curBody = stripP1SearchFields(curBody);
      downgraded400 = true;
      res = await postSearch(curBody);
    }
  }

  if (
    res.status === 403
    && resolvedDiaries?.privateDiaries?.length > 0
    && resolvedDiaries?.sharedDiaries?.length > 0
  ) {
    const sharedSet = new Set(resolvedDiaries.sharedDiaries);
    if (Array.isArray(curBody.diaries) && curBody.diaries.some((d) => !sharedSet.has(d))) {
      curBody = { ...curBody, diaries: [...resolvedDiaries.sharedDiaries] };
      res = await postSearch(curBody);
      if (res.status === 400 && hasP1SearchFields(curBody)) {
        curBody = stripP1SearchFields(curBody);
        downgraded400 = true;
        res = await postSearch(curBody);
      }
    }
  }

  return { res, downgraded400, finalBody: curBody };
}

function formatHookInjection(result, maxChars, elapsedMs, options = {}) {
  const cap = Math.min(Number(maxChars || 4800), 20000);
  const seenFiles = options.seenFiles instanceof Set ? options.seenFiles : null;
  const newlyInjectedFiles = [];
  const direct = filterHitsByScore(result?.direct, options.minScore);
  const associated = Array.isArray(result?.associated) ? result.associated : [];
  const metaFormula = typeof result?.metaFormula === 'string' ? result.metaFormula.trim() : '';
  const timelineMonths = Array.isArray(result?.timelineSummary?.months)
    ? result.timelineSummary.months.filter((m) => m && m.month && String(m.summary || '').trim())
    : [];
  const recentDiaries = Array.isArray(result?.recentDiaries)
    ? result.recentDiaries.filter((r) => r && r.diary && r.file)
    : [];
  if (!direct.length && !associated.length && !metaFormula && !timelineMonths.length && !recentDiaries.length) return null;

  const lines = [];
  const pushLine = (line) => {
    const used = lines.join('\n').length + (lines.length ? 1 : 0);
    const budget = cap - used;
    if (budget <= 0) return false;
    lines.push(line.length <= budget ? line : `${line.slice(0, Math.max(0, budget - 1))}…`);
    return line.length <= budget;
  };

  const totalHits = direct.length + associated.length;
  const diaryNames = [...new Set([...direct, ...associated].map((h) => h?.diary).filter(Boolean))].slice(0, 6);
  const topScore = direct.reduce((m, h) => (typeof h?.score === 'number' && h.score > m ? h.score : m), 0);
  const sourcesPlain = diaryNames.length ? diaryNames.join(', ') : '无';
  const headerFlags = [
    `${totalHits}条命中`,
    `${elapsedMs}ms`,
    `路由:${options.routeLabel || '默认'}`,
    `源:${sourcesPlain}`,
  ];
  if (topScore > 0) headerFlags.push(`最高分:${topScore.toFixed(3)}`);
  if (metaFormula) headerFlags.push(options.metaPoolLabel || '元思考');
  if (timelineMonths.length) headerFlags.push('含月度时间线');
  if (recentDiaries.length) headerFlags.push(`近期${recentDiaries.length}篇`);
  if (options.downgraded400) headerFlags.push('旧后端降级');
  headerFlags.push('仅作参考，请以当前工作区实测文件与代码为准');

  pushLine(`[VCP 被动记忆召回 · ${headerFlags.join(' · ')}]`);

  if (timelineMonths.length > 0) {
    const agentLabel = result?.timelineSummary?.agentName || options.timelineAgent || 'Agent';
    pushLine(`[月度时间线 · ${agentLabel}]`);
    for (const item of timelineMonths) {
      const cleanSummary = String(item.summary || '').replace(/\s+/g, ' ').trim();
      if (!pushLine(`- ${item.month}: ${cleanSummary}`)) break;
    }
  }
  if (recentDiaries.length > 0) {
    pushLine('[近期日记目录]');
    for (const item of recentDiaries) {
      if (!pushLine(`- ${item.date || '未知日期'} | ${item.diary}/${item.file}`)) break;
    }
  }
  if (metaFormula) {
    pushLine(`[元思考公式]\n${metaFormula}`);
  }

  for (const hit of direct) {
    const clean = String(hit?.text || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const scoreStr = typeof hit.score === 'number' ? hit.score.toFixed(3) : '0.000';
    const fileKey = hit.diary && hit.file ? `${hit.diary}/${hit.file}` : '';
    if (fileKey && seenFiles?.has(fileKey)) {
      if (!pushLine(`#${hit.rank || '?'}|${hit.diary}|${hit.file} (${scoreStr}) [近6轮已注入，需原文调 vcp_read_diary]`)) break;
      continue;
    }
    const clipped = clean.length > 800 ? `${clean.slice(0, 799)}…` : clean;
    const pushed = pushLine(`#${hit.rank || '?'}|${hit.diary || ''}|${hit.file || ''} (${scoreStr})\n${clipped}`);
    if (fileKey) newlyInjectedFiles.push(fileKey);
    if (!pushed) break;
  }
  for (const hit of associated) {
    const clean = String(hit?.text || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const fileKey = hit.diary && hit.file ? `${hit.diary}/${hit.file}` : '';
    if (fileKey && seenFiles?.has(fileKey)) {
      if (!pushLine(`#A${hit.rank || '?'}|${hit.diary}|${hit.file} (assoc x${hit.seedCount || 1}) [近6轮已注入，需原文调 vcp_read_diary]`)) break;
      continue;
    }
    const clipped = clean.length > 500 ? `${clean.slice(0, 499)}…` : clean;
    const pushed = pushLine(`#A${hit.rank || '?'}|${hit.diary || ''}|${hit.file || ''} (assoc x${hit.seedCount || 1})\n${clipped}`);
    if (fileKey) newlyInjectedFiles.push(fileKey);
    if (!pushed) break;
  }

  const systemMessage = lines.join('\n');
  if (!systemMessage) return null;

  return {
    systemMessage,
    totalHits,
    hasTimelinePayload: timelineMonths.length > 0 || recentDiaries.length > 0,
    newlyInjectedFiles: [...new Set(newlyInjectedFiles)],
  };
}

async function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
    setTimeout(() => resolve(data), timeoutMs).unref();
  });
}

async function autoSyncActiveConversation(payload) {
  try {
    const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : '';
    const rawInputText = unwrapUserContent(payload?.lastUserInput || '');
    const vcpMailMatch = /\[VCP来信[^\n]*\][\s\S]*?来源话题:\s*([^\s|]+)[\s\S]*?msg_id:\s*([A-Za-z0-9._-]+)/.exec(rawInputText);
    const now = Date.now();
    const cache = readJsonSafe(CONV_SYNC_FILE);
    const lastSyncAt = Number(cache?.lastSyncAt || 0);
    const knownIds = Array.isArray(cache?.knownIds) ? cache.knownIds : [];
    const lastActiveId = typeof cache?.lastActiveId === 'string' ? cache.lastActiveId : '';
    const needFullSync = (convId.length >= 4 && !knownIds.includes(convId))
      || (now - lastSyncAt) >= CONV_SYNC_INTERVAL_MS;
    const needActiveRecord = convId.length >= 4 && lastActiveId !== convId;
    if (!needFullSync && !needActiveRecord && !vcpMailMatch) return;

    const inbox = createVcpInbox({ watch: false });
    let finalKnown = inbox.readConfig().knownConversations || [];
    let nextLastSyncAt = lastSyncAt;
    if (needFullSync) {
      const res = await inbox.syncFromAntigravityServer({ pageSize: 15, timeoutMs: 600 });
      if (res?.config?.knownConversations) finalKnown = res.config.knownConversations;
      nextLastSyncAt = Date.now();
    }
    let resolvedTitle = '';
    if (convId.length >= 4) {
      const existing = finalKnown.find((c) => c.id === convId);
      let title = existing?.title || '';
      if (!title) {
        const cleanPreview = normalizePrompt(payload.lastUserInput || '', 24);
        title = cleanPreview && !cleanPreview.startsWith('/') ? cleanPreview.slice(0, 18) : convId.slice(0, 8);
      }
      resolvedTitle = title;
      const rec = inbox.recordActiveConversation({ conversationId: convId, conversationTitle: title });
      if (rec?.config?.knownConversations) finalKnown = rec.config.knownConversations;
    }
    if (vcpMailMatch && convId.length >= 4) {
      const sourceTopicId = vcpMailMatch[1] === '未指定' ? '' : vcpMailMatch[1];
      const msgId = vcpMailMatch[2];
      inbox.confirmDeliveryFromHook({
        msgId,
        sourceTopicId,
        conversationId: convId,
        conversationTitle: resolvedTitle,
      });
    }
    writeJsonSafe(CONV_SYNC_FILE, {
      lastSyncAt: nextLastSyncAt,
      lastActiveId: convId || lastActiveId,
      knownIds: finalKnown.map((c) => c.id).slice(0, 30),
    });
  } catch {}
}

async function main() {
  const watchdog = setTimeout(() => silentExit(), 13800);
  watchdog.unref();

  const rawInput = await readStdin(2000);
  let payload;
  try {
    payload = JSON.parse(rawInput);
  } catch {
    return silentExit();
  }
  if (!payload || typeof payload !== 'object') return silentExit();
  if (payload.hookEventName && payload.hookEventName !== 'PreInvocation') return silentExit();
  if (Number.isFinite(payload.invocationNum) && payload.invocationNum > 0) return silentExit();

  await autoSyncActiveConversation(payload);

  const rawUserInput = String(payload.lastUserInput || '');
  const summarySig = extractContextSummarySig(rawUserInput);
  const unwrappedRaw = unwrapUserContent(rawUserInput).trim();
  if (/^\/compact\b/i.test(unwrappedRaw)) {
    clearSeenFilesForConv(payload.conversationId);
    return silentExit();
  }

  const userCfg = readUserConfig();
  const hookCfg = createHookConfigStore().readConfig();
  if (!hookCfg.passiveRecall) return silentExit();
  if (!endpointAllowed(userCfg.vcpBaseUrl)) return silentExit();

  const token = loadRiverMemoToken(userCfg);
  if (!token) return silentExit();

  const query = normalizePrompt(rawUserInput, hookCfg.messageChars);
  if (!query || query.startsWith('/') || query.length < 4 || SHORT_ACK_RE.test(query)) {
    return silentExit();
  }

  const now = Date.now();
  if (inCooldown(now)) return silentExit();

  const dedupKey = crypto.createHash('sha256').update(`${payload.conversationId || 'global'}::${query}`).digest('hex');
  const dedupMap = loadDedupMap(now);
  if (dedupMap[dedupKey]) return silentExit();

  const seenFiles = loadSeenFilesSet(payload.conversationId, now, summarySig);

  const history = readConversationTail(payload.transcriptPath, hookCfg.historyMessages, hookCfg.messageChars);
  while (history.length && history[history.length - 1].role === 'user' && history[history.length - 1].content === query) {
    history.pop();
  }

  const routeInfo = resolveRecallRoute({
    cwd: payload.cwd,
    workspacePaths: payload.workspacePaths,
    query,
    cfg: hookCfg,
    userCfg,
  });
  const resolvedDiaries = routeInfo.resolvedDiaries;
  if (!Array.isArray(resolvedDiaries.diaries) || resolvedDiaries.diaries.length === 0) {
    return silentExit();
  }

  const body = {
    query,
    diaries: resolvedDiaries.diaries,
    k: hookCfg.k,
    associate: Boolean(hookCfg.associate),
    useGroup: true,
    timeAware: true,
  };
  if (history.length > 0) {
    body.conversation = [...history, { role: 'user', content: query }];
  }
  const assistantAnchors = extractAssistantAnchors(history, 3);
  const coreTags = mergeCoreTags(routeInfo.coreTags, assistantAnchors, 6);
  if (coreTags.length > 0) {
    body.coreTags = coreTags;
  }
  if (hookCfg.passiveMetaThinking === true) {
    body.metaThinking = userCfg.metaThinkingPool
      ? { pool: userCfg.metaThinkingPool, group: hookCfg.metaThinkingGroup !== false }
      : true;
  }
  const timelineMap = loadTimelineInjectedMap(now);
  const wantTimeline = shouldRequestTimeline({
    conversationId: payload.conversationId,
    history,
    query,
    injectedMap: timelineMap,
  });
  if (wantTimeline) {
    body.isFreshStart = true;
    body.recentLimit = 5;
    if (userCfg.timelineAgent) {
      body.timelineAgent = userCfg.timelineAgent;
    }
  }

  const act = telemetry?.startActivity({
    channel: 'HOOK',
    tool: 'memory/search',
    actionLabel: '被动记忆召回',
    summary: `[${routeInfo.routeLabel}] ${query.slice(0, 48)}`,
  });

  const t0 = Date.now();
  try {
    const postSearch = (payloadBody) => fetch(`${userCfg.vcpBaseUrl}/v1/memory/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payloadBody),
      redirect: 'error',
      signal: AbortSignal.timeout(hookCfg.timeoutMs),
    });

    const { res, downgraded400 } = await executeSearchWithFallback(postSearch, body, resolvedDiaries);

    const elapsedMs = Math.max(1, Date.now() - t0);
    if (!res.ok) {
      markCooldown(Date.now());
      telemetry?.finishActivity(act, {
        status: res.status === 403 ? '403' : 'error',
        resultBrief: `HTTP ${res.status}`,
      });
      return silentExit();
    }

    const result = await res.json();
    clearCooldown();
    recordDedupKey(dedupMap, dedupKey, Date.now());

    const formatted = formatHookInjection(result, hookCfg.maxChars, elapsedMs, {
      minScore: hookCfg.minScore,
      routeLabel: routeInfo.routeLabel,
      metaPoolLabel: userCfg.metaThinkingPool || '元思考',
      timelineAgent: userCfg.timelineAgent || '',
      downgraded400,
      seenFiles,
    });
    if (!formatted) {
      telemetry?.finishActivity(act, { status: 'ok', resultBrief: '无高相关命中' });
      return silentExit();
    }

    if (payload.conversationId && formatted.newlyInjectedFiles.length > 0) {
      recordSeenFilesTurn(payload.conversationId, formatted.newlyInjectedFiles, Date.now(), summarySig);
    }

    if (wantTimeline && !downgraded400 && formatted.hasTimelinePayload && payload.conversationId) {
      recordTimelineInjected(timelineMap, String(payload.conversationId).trim(), Date.now());
    }

    telemetry?.finishActivity(act, {
      status: 'ok',
      resultBrief: `注入 ${formatted.totalHits} 条 [${routeInfo.routeLabel}]${downgraded400 ? '(降级)' : ''} (${elapsedMs}ms)`,
    });

    process.stdout.write(`${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatted.systemMessage,
          },
        },
      ],
      terminationBehavior: '',
    })}\n`);
  } catch (err) {
    markCooldown(Date.now());
    telemetry?.finishActivity(act, {
      status: 'error',
      resultBrief: String(err?.name === 'TimeoutError' ? '请求超时' : (err?.message || 'hook_error')).slice(0, 48),
    });
    return silentExit();
  }
}

module.exports = {
  P1_SEARCH_KEYS,
  resolveRecallRoute,
  inferCoreTags,
  filterHitsByScore,
  formatHookInjection,
  parseTranscriptLine,
  readConversationTail,
  hasP1SearchFields,
  stripP1SearchFields,
  loadTimelineInjectedMap,
  recordTimelineInjected,
  extractContextSummarySig,
  loadSeenFilesSet,
  recordSeenFilesTurn,
  clearSeenFilesForConv,
  shouldRequestTimeline,
  extractAssistantAnchors,
  mergeCoreTags,
  executeSearchWithFallback,
};

if (require.main === module) {
  main().catch(() => silentExit());
}
