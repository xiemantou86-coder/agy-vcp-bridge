#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { readUserConfig, loadRiverMemoToken } = require('../server/vcp_config.cjs');
const { createHookConfigStore } = require('../server/vcp_hook_config.cjs');
const { createVcpInbox } = require('../server/vcp_inbox.cjs');
const telemetry = require('../server/vcp_activity_telemetry.cjs');

const DEDUP_FILE = process.env.VCP_HOOK_DEDUP_FILE || path.join(os.tmpdir(), 'vcp-agy-recall-dedup.json');
const COOLDOWN_FILE = process.env.VCP_HOOK_COOLDOWN_FILE || path.join(os.tmpdir(), 'vcp-agy-recall-cooldown.json');
const CONV_SYNC_FILE = process.env.VCP_HOOK_CONV_SYNC_FILE || path.join(os.tmpdir(), 'vcp-agy-conv-sync.json');
const CONV_SYNC_INTERVAL_MS = 15 * 1000;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const DEDUP_MAX_ENTRIES = 60;
const COOLDOWN_MS = 30 * 1000;
const SHORT_ACK_RE = /^(好|好的|好哒|行|行吧|嗯|嗯嗯|收到|收到啦|谢谢|感谢|继续|开始|开始吧|ok|okay|yes|no|go|done|thanks|thx|1)[!！。.~～?？\s]*$/i;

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
    const content = normalizePrompt(obj.content, messageChars);
    return content ? { role: 'user', content } : null;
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
  for (let i = lines.length - 1; i >= 0 && collected.length < maxMessages; i -= 1) {
    const msg = parseTranscriptLine(lines[i], messageChars);
    if (!msg) continue;
    collected.unshift(msg);
  }
  return collected.filter(
    (msg, idx) => idx === 0 || msg.content !== collected[idx - 1].content || msg.role !== collected[idx - 1].role
  );
}

function inferCoreTags(cwd, workspacePaths, workspaceCoreTags) {
  if (!workspaceCoreTags || typeof workspaceCoreTags !== 'object') return [];
  const joined = [cwd, ...(Array.isArray(workspacePaths) ? workspacePaths : [])]
    .map((p) => String(p || ''))
    .join(' ');
  if (!joined.trim()) return [];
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

function formatHookInjection(result, maxChars, elapsedMs, metaPoolLabel) {
  const cap = Math.min(Number(maxChars || 4200), 4500);
  const direct = Array.isArray(result?.direct) ? result.direct : [];
  const associated = Array.isArray(result?.associated) ? result.associated : [];
  const metaFormula = typeof result?.metaFormula === 'string' ? result.metaFormula.trim() : '';
  if (!direct.length && !associated.length && !metaFormula) return null;

  const lines = [];
  const pushLine = (line) => {
    const used = lines.join('\n').length + (lines.length ? 1 : 0);
    const budget = cap - used;
    if (budget <= 0) return false;
    lines.push(line.length <= budget ? line : `${line.slice(0, Math.max(0, budget - 1))}…`);
    return line.length <= budget;
  };

  pushLine('[VCP 被动记忆召回 · 仅作参考，请以当前工作区实测文件与代码为准]');
  for (const hit of direct) {
    const clean = String(hit?.text || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const clipped = clean.length > 900 ? `${clean.slice(0, 899)}…` : clean;
    const scoreStr = typeof hit.score === 'number' ? hit.score.toFixed(3) : '0.000';
    if (!pushLine(`#${hit.rank || '?'}|${hit.diary || ''}|${hit.file || ''} (${scoreStr})\n${clipped}`)) break;
  }
  for (const hit of associated) {
    const clean = String(hit?.text || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const clipped = clean.length > 650 ? `${clean.slice(0, 649)}…` : clean;
    if (!pushLine(`#A${hit.rank || '?'}|${hit.diary || ''}|${hit.file || ''} (assoc x${hit.seedCount || 1})\n${clipped}`)) break;
  }
  if (metaFormula) {
    pushLine(`[元思考公式]\n${metaFormula}`);
  }

  const systemMessage = lines.join('\n');
  if (!systemMessage) return null;

  const totalHits = direct.length + associated.length;
  const diaryNames = [...new Set([...direct, ...associated].map((h) => h?.diary).filter(Boolean))].slice(0, 4);
  const topScore = direct.reduce((m, h) => (typeof h?.score === 'number' && h.score > m ? h.score : m), 0);
  const sourcesText = diaryNames.length ? diaryNames.map((d) => `\`${d}\``).join(', ') : '无';
  let userMarkdown = `> 🧠 **VCP 被动记忆已召回**（${totalHits} 条命中 · ${elapsedMs}ms · 源：${sourcesText} · 最高分 ${topScore.toFixed(3)}）`;
  if (metaFormula) userMarkdown += ` · ✨ ${metaPoolLabel || '元思考'}`;

  return { systemMessage, userMarkdown, totalHits };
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
    const now = Date.now();
    const cache = readJsonSafe(CONV_SYNC_FILE);
    const lastSyncAt = Number(cache?.lastSyncAt || 0);
    const knownIds = Array.isArray(cache?.knownIds) ? cache.knownIds : [];
    const lastActiveId = typeof cache?.lastActiveId === 'string' ? cache.lastActiveId : '';
    const needFullSync = (convId.length >= 4 && !knownIds.includes(convId))
      || (now - lastSyncAt) >= CONV_SYNC_INTERVAL_MS;
    const needActiveRecord = convId.length >= 4 && lastActiveId !== convId;
    if (!needFullSync && !needActiveRecord) return;

    const inbox = createVcpInbox({ watch: false });
    let finalKnown = inbox.readConfig().knownConversations || [];
    let nextLastSyncAt = lastSyncAt;
    if (needFullSync) {
      const res = await inbox.syncFromAntigravityServer({ pageSize: 15, timeoutMs: 600 });
      if (res?.config?.knownConversations) finalKnown = res.config.knownConversations;
      nextLastSyncAt = Date.now();
    }
    if (convId.length >= 4) {
      const existing = finalKnown.find((c) => c.id === convId);
      let title = existing?.title || '';
      if (!title) {
        const cleanPreview = normalizePrompt(payload.lastUserInput || '', 24);
        title = cleanPreview && !cleanPreview.startsWith('/') ? cleanPreview.slice(0, 18) : convId.slice(0, 8);
      }
      const rec = inbox.recordActiveConversation({ conversationId: convId, conversationTitle: title });
      if (rec?.config?.knownConversations) finalKnown = rec.config.knownConversations;
    }
    writeJsonSafe(CONV_SYNC_FILE, {
      lastSyncAt: nextLastSyncAt,
      lastActiveId: convId || lastActiveId,
      knownIds: finalKnown.map((c) => c.id).slice(0, 30),
    });
  } catch {}
}

async function main() {
  const watchdog = setTimeout(() => silentExit(), 9500);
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

  await autoSyncActiveConversation(payload);

  const userCfg = readUserConfig();
  const hookCfg = createHookConfigStore().readConfig();
  if (!hookCfg.passiveRecall) return silentExit();
  if (!Array.isArray(hookCfg.diaries) || hookCfg.diaries.length === 0) return silentExit();
  if (!endpointAllowed(userCfg.vcpBaseUrl)) return silentExit();

  const token = loadRiverMemoToken(userCfg);
  if (!token) return silentExit();

  const query = normalizePrompt(payload.lastUserInput || '', hookCfg.messageChars);
  if (!query || query.startsWith('/') || query.length < 4 || SHORT_ACK_RE.test(query)) {
    return silentExit();
  }

  const now = Date.now();
  if (inCooldown(now)) return silentExit();

  const dedupKey = crypto.createHash('sha256').update(`${payload.conversationId || 'global'}::${query}`).digest('hex');
  const dedupMap = loadDedupMap(now);
  if (dedupMap[dedupKey]) return silentExit();

  const history = readConversationTail(payload.transcriptPath, hookCfg.historyMessages, hookCfg.messageChars);
  while (history.length && history[history.length - 1].role === 'user' && history[history.length - 1].content === query) {
    history.pop();
  }

  const body = {
    query,
    diaries: hookCfg.diaries,
    k: hookCfg.k,
    associate: Boolean(hookCfg.associate),
  };
  if (history.length > 0) {
    body.conversation = [...history, { role: 'user', content: query }];
  }
  const coreTags = inferCoreTags(payload.cwd, payload.workspacePaths, userCfg.workspaceCoreTags);
  if (coreTags.length > 0) {
    body.coreTags = coreTags;
  }
  if (hookCfg.passiveMetaThinking === true) {
    body.metaThinking = userCfg.metaThinkingPool
      ? { pool: userCfg.metaThinkingPool, group: false }
      : true;
  }

  const act = telemetry.startActivity({
    channel: 'HOOK',
    tool: 'memory/search',
    actionLabel: '被动记忆召回',
    summary: query.slice(0, 56),
  });

  const t0 = Date.now();
  try {
    const res = await fetch(`${userCfg.vcpBaseUrl}/v1/memory/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(hookCfg.timeoutMs),
    });

    const elapsedMs = Math.max(1, Date.now() - t0);
    if (!res.ok) {
      markCooldown(Date.now());
      telemetry.finishActivity(act, {
        status: res.status === 403 ? '403' : 'error',
        resultBrief: `HTTP ${res.status}`,
      });
      return silentExit();
    }

    const result = await res.json();
    clearCooldown();
    recordDedupKey(dedupMap, dedupKey, Date.now());

    const formatted = formatHookInjection(result, hookCfg.maxChars, elapsedMs, userCfg.metaThinkingPool);
    if (!formatted) {
      telemetry.finishActivity(act, { status: 'ok', resultBrief: '无高相关命中' });
      return silentExit();
    }

    telemetry.finishActivity(act, {
      status: 'ok',
      resultBrief: `注入 ${formatted.totalHits} 条 (${elapsedMs}ms)`,
    });

    process.stdout.write(`${JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatted.systemMessage,
            metadata: { user_markdown: formatted.userMarkdown },
          },
        },
      ],
      terminationBehavior: '',
    })}\n`);
  } catch (err) {
    markCooldown(Date.now());
    telemetry.finishActivity(act, {
      status: 'error',
      resultBrief: String(err?.name === 'TimeoutError' ? '请求超时' : (err?.message || 'hook_error')).slice(0, 48),
    });
    return silentExit();
  }
}

main().catch(() => silentExit());
