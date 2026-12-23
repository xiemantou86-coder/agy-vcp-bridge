'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readUserConfig } = require('./vcp_config.cjs');

const PRIVATE_DIARY_RE = /的小本本$/;

function clampInt(val, fallback, min, max) {
  const n = Number.parseInt(val, 10);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampFloat(val, fallback, min, max) {
  const n = typeof val === 'number' ? val : Number.parseFloat(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeRoutingMode(val, fallback = 'auto') {
  return val === 'auto' || val === 'static' ? val : fallback;
}

function sanitizeDiaries(list, defaultDiaries, blockedDiaries) {
  const blockedSet = new Set(Array.isArray(blockedDiaries) ? blockedDiaries : []);
  const source = Array.isArray(list) ? list : (Array.isArray(defaultDiaries) ? defaultDiaries : []);
  const cleaned = [...new Set(source.map((s) => String(s || '').trim()).filter((s) => s && !blockedSet.has(s)))];
  if (cleaned.length > 0) return cleaned;
  return (Array.isArray(defaultDiaries) ? defaultDiaries : []).filter((s) => !blockedSet.has(s));
}

function readActivePersona(filePath, blockedDiaries) {
  try {
    const cfg = readUserConfig();
    const target = path.resolve(filePath || cfg.activePersonaFile);
    const blockedSet = new Set(Array.isArray(blockedDiaries) ? blockedDiaries : cfg.blockedDiaries);
    if (fs.existsSync(target)) {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const privateDiaries = Array.isArray(parsed.privateDiaries)
          ? [...new Set(parsed.privateDiaries.map((s) => String(s || '').trim()).filter((s) => s && !blockedSet.has(s)))]
          : [];
        return {
          personaId: String(parsed.personaId || '').trim() || 'default',
          privateDiaries,
        };
      }
    }
  } catch {}
  return null;
}

function resolvePersonaDiaries(baseDiaries, options = {}) {
  const cfg = readUserConfig();
  const blockedDiaries = Array.isArray(options.blockedDiaries) ? options.blockedDiaries : cfg.blockedDiaries;
  const cleaned = sanitizeDiaries(baseDiaries, baseDiaries, blockedDiaries);
  const sharedDiaries = cleaned.filter((d) => !PRIVATE_DIARY_RE.test(d));
  const active = readActivePersona(options.activePersonaPath, blockedDiaries);
  const privateDiaries = active
    ? active.privateDiaries
    : cleaned.filter((d) => PRIVATE_DIARY_RE.test(d));
  const diaries = [...new Set([...sharedDiaries, ...privateDiaries])];
  return {
    personaId: active ? active.personaId : null,
    sharedDiaries,
    privateDiaries,
    diaries: diaries.length > 0 ? diaries : cleaned,
  };
}

function createHookConfigStore(options = {}) {
  function resolvePathsAndDefaults() {
    const cfg = readUserConfig();
    const configPath = path.resolve(options.configPath || cfg.hookConfigPath);
    const defaultDiaries = Array.isArray(options.defaultDiaries) ? options.defaultDiaries : cfg.defaultDiaries;
    const blockedDiaries = Array.isArray(options.blockedDiaries) ? options.blockedDiaries : cfg.blockedDiaries;
    return {
      configPath,
      defaultDiaries,
      blockedDiaries,
      metaThinkingPool: cfg.metaThinkingPool || '',
    };
  }

  function defaults() {
    const { defaultDiaries, blockedDiaries } = resolvePathsAndDefaults();
    return {
      passiveRecall: true,
      passiveMetaThinking: false,
      metaThinkingGroup: true,
      associate: false,
      routingMode: 'auto',
      minScore: 0,
      k: 5,
      maxChars: 4800,
      timeoutMs: 12000,
      historyMessages: 4,
      messageChars: 800,
      diaries: sanitizeDiaries(defaultDiaries, defaultDiaries, blockedDiaries),
      updatedAt: null,
    };
  }

  function normalizeConfig(raw = {}) {
    const { defaultDiaries, blockedDiaries } = resolvePathsAndDefaults();
    const def = defaults();
    const hasExplicitDiaries = Array.isArray(raw.diaries) && raw.diaries.length > 0;
    return {
      passiveRecall: typeof raw.passiveRecall === 'boolean' ? raw.passiveRecall : def.passiveRecall,
      passiveMetaThinking: typeof raw.passiveMetaThinking === 'boolean' ? raw.passiveMetaThinking : def.passiveMetaThinking,
      metaThinkingGroup: typeof raw.metaThinkingGroup === 'boolean' ? raw.metaThinkingGroup : def.metaThinkingGroup,
      associate: typeof raw.associate === 'boolean' ? raw.associate : def.associate,
      routingMode: normalizeRoutingMode(raw.routingMode, def.routingMode),
      minScore: clampFloat(raw.minScore, def.minScore, 0, 1),
      k: clampInt(raw.k, def.k, 1, 20),
      maxChars: clampInt(raw.maxChars, def.maxChars, 500, 20000),
      timeoutMs: clampInt(raw.timeoutMs, def.timeoutMs, 1000, 14000),
      historyMessages: clampInt(raw.historyMessages, def.historyMessages, 0, 20),
      messageChars: clampInt(raw.messageChars, def.messageChars, 200, 6000),
      diaries: sanitizeDiaries(hasExplicitDiaries ? raw.diaries : defaultDiaries, defaultDiaries, blockedDiaries),
      updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    };
  }

  function readConfig() {
    const { configPath } = resolvePathsAndDefaults();
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return normalizeConfig(parsed);
        }
      }
    } catch {}
    return defaults();
  }

  function updateConfig(patch = {}) {
    const { configPath } = resolvePathsAndDefaults();
    const cur = readConfig();
    const merged = normalizeConfig({
      ...cur,
      ...(patch && typeof patch === 'object' ? patch : {}),
      updatedAt: Date.now(),
    });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const tmp = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, configPath);
    return merged;
  }

  return {
    get configPath() {
      return resolvePathsAndDefaults().configPath;
    },
    readConfig,
    updateConfig,
  };
}

module.exports = {
  createHookConfigStore,
  readActivePersona,
  resolvePersonaDiaries,
  PRIVATE_DIARY_RE,
};
