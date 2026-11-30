'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readUserConfig } = require('./vcp_config.cjs');

function clampInt(val, fallback, min, max) {
  const n = Number.parseInt(val, 10);
  if (!Number.isSafeInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeDiaries(list, defaultDiaries, blockedDiaries) {
  const blockedSet = new Set(Array.isArray(blockedDiaries) ? blockedDiaries : []);
  const source = Array.isArray(list) ? list : (Array.isArray(defaultDiaries) ? defaultDiaries : []);
  const cleaned = [...new Set(source.map((s) => String(s || '').trim()).filter((s) => s && !blockedSet.has(s)))];
  if (cleaned.length > 0) return cleaned;
  return (Array.isArray(defaultDiaries) ? defaultDiaries : []).filter((s) => !blockedSet.has(s));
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
      associate: false,
      k: 5,
      maxChars: 4200,
      timeoutMs: 5000,
      historyMessages: 6,
      messageChars: 2000,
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
      associate: typeof raw.associate === 'boolean' ? raw.associate : def.associate,
      k: clampInt(raw.k, def.k, 1, 20),
      maxChars: clampInt(raw.maxChars, def.maxChars, 500, 4500),
      timeoutMs: clampInt(raw.timeoutMs, def.timeoutMs, 1000, 10000),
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
};
