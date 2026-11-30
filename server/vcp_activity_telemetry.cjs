'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getActivityFile } = require('./vcp_config.cjs');

const MAX_LINES_BEFORE_COMPACT = 180;
const KEEP_COMPLETED_ON_COMPACT = 60;
const STALE_RUNNING_MS = 90 * 1000;

function activityFilePath() {
  return getActivityFile();
}

function sanitizeText(input, maxLen = 72) {
  if (input === undefined || input === null) return '';
  let s = String(input).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|vcp|rk|pk)-[A-Za-z0-9._-]{10,}\b/gi, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[REDACTED]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[REDACTED_HEX]');
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function foldEvents(now = Date.now()) {
  const filePath = activityFilePath();
  if (!fs.existsSync(filePath)) return { lineCount: 0, byId: new Map(), active: [], history: [] };
  let lines = [];
  try {
    lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return { lineCount: 0, byId: new Map(), active: [], history: [] };
  }

  const byId = new Map();
  for (const line of lines) {
    try {
      const evt = JSON.parse(line);
      if (!evt || !evt.id) continue;
      const prev = byId.get(evt.id);
      byId.set(
        evt.id,
        prev && evt.phase === 'end'
          ? { ...prev, ...evt, startTs: evt.startTs || prev.ts }
          : (prev || evt)
      );
    } catch {}
  }

  const active = [];
  const history = [];
  for (const item of byId.values()) {
    const base = {
      id: item.id,
      channel: item.channel || 'MCP',
      tool: item.tool,
      actionLabel: item.actionLabel || '',
      summary: item.summary || '',
    };
    if (item.phase === 'start') {
      const ageMs = Math.max(0, now - (item.ts || now));
      if (ageMs <= STALE_RUNNING_MS) {
        active.push({ ...base, startTs: item.ts, elapsedMs: ageMs, status: 'running' });
      } else {
        history.push({
          ...base,
          startTs: item.ts,
          endTs: item.ts + STALE_RUNNING_MS,
          durationMs: STALE_RUNNING_MS,
          status: 'stale',
          resultBrief: '超时未收尾',
        });
      }
    } else {
      history.push({
        ...base,
        startTs: item.startTs || item.ts,
        endTs: item.ts,
        durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0,
        status: item.status || 'ok',
        resultBrief: item.resultBrief || '',
      });
    }
  }

  active.sort((a, b) => b.startTs - a.startTs);
  history.sort((a, b) => (b.endTs || 0) - (a.endTs || 0));
  return { lineCount: lines.length, byId, active, history };
}

function maybeCompact() {
  try {
    const filePath = activityFilePath();
    const { lineCount, byId } = foldEvents(Date.now());
    if (lineCount <= MAX_LINES_BEFORE_COMPACT) return;
    const now = Date.now();
    const activeStarts = [];
    const completedEnds = [];
    for (const item of byId.values()) {
      if (item.phase === 'start' && now - (item.ts || now) <= STALE_RUNNING_MS) activeStarts.push(item);
      else if (item.phase === 'end') completedEnds.push(item);
    }
    completedEnds.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const kept = [...completedEnds.slice(0, KEEP_COMPLETED_ON_COMPACT).reverse(), ...activeStarts];
    fs.writeFileSync(filePath, kept.length ? `${kept.map((e) => JSON.stringify(e)).join('\n')}\n` : '', 'utf8');
  } catch {}
}

function appendEventSafe(evt) {
  try {
    const filePath = activityFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.appendFileSync(filePath, `${JSON.stringify(evt)}\n`, 'utf8');
    maybeCompact();
  } catch {}
}

function startActivity({ channel = 'MCP', tool = 'unknown', actionLabel = '', summary = '' } = {}) {
  const startTs = Date.now();
  const handle = {
    id: `${startTs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    startTs,
    channel: sanitizeText(channel, 12),
    tool: sanitizeText(tool, 48),
    actionLabel: sanitizeText(actionLabel, 32),
    summary: sanitizeText(summary, 80),
  };
  appendEventSafe({ ...handle, phase: 'start', ts: startTs });
  return handle;
}

function finishActivity(handle, { status = 'ok', resultBrief = '', summaryOverride = '' } = {}) {
  if (!handle || !handle.id) return;
  const endTs = Date.now();
  appendEventSafe({
    id: handle.id,
    phase: 'end',
    ts: endTs,
    startTs: handle.startTs || endTs,
    durationMs: Math.max(0, endTs - (handle.startTs || endTs)),
    status: sanitizeText(status, 16),
    channel: handle.channel || 'MCP',
    tool: handle.tool || 'unknown',
    actionLabel: handle.actionLabel || '',
    summary: summaryOverride ? sanitizeText(summaryOverride, 80) : (handle.summary || ''),
    resultBrief: sanitizeText(resultBrief, 64),
  });
}

function readActivitySnapshot({ limit = 25, now = Date.now() } = {}) {
  const { active, history } = foldEvents(now);
  return {
    activeCalls: active,
    recentCalls: history.slice(0, limit),
    totalRecorded: history.length + active.length,
  };
}

function clearActivityHistory() {
  try {
    const filePath = activityFilePath();
    if (fs.existsSync(filePath)) fs.writeFileSync(filePath, '', 'utf8');
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  get ACTIVITY_FILE() {
    return activityFilePath();
  },
  sanitizeText,
  startActivity,
  finishActivity,
  readActivitySnapshot,
  clearActivityHistory,
};
