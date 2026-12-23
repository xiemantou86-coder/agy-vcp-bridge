'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MONITOR_PORTS = '6005:VCPToolBox:核心工具/记忆,6006:Admin 面板:管理后台,6007:HumanTool:本地工具端口,3000:NewAPI 网关:模型路由';

function getBridgeHome() {
  return path.resolve(process.env.VCP_BRIDGE_HOME || path.join(os.homedir(), '.vcp-bridge'));
}

function getUserConfigPath(bridgeHome = getBridgeHome()) {
  return path.join(bridgeHome, 'config.json');
}

function cleanStringList(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((s) => String(s || '').trim()).filter(Boolean))];
}

function parseCsvList(raw) {
  return [...new Set(String(raw || '').split(',').map((s) => s.trim()).filter(Boolean))];
}

function sanitizeHookRoutes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let i = 0; i < raw.length && out.length < 20; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const pathPattern = String(entry.pathPattern || '').trim();
    const queryPattern = String(entry.queryPattern || '').trim();
    if (!pathPattern && !queryPattern) continue;
    const id = String(entry.id || `route_${out.length + 1}`).trim() || `route_${out.length + 1}`;
    const label = String(entry.label || id).trim() || id;
    out.push({
      id,
      label,
      pathPattern,
      queryPattern,
      diaries: cleanStringList(entry.diaries),
      coreTags: cleanStringList(entry.coreTags),
    });
  }
  return out;
}

function readEnvValueFromFile(filePath, key) {
  if (!filePath || !fs.existsSync(filePath)) return '';
  try {
    for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0 || trimmed.slice(0, eq).trim() !== key) continue;
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      return val;
    }
  } catch {}
  return '';
}

function readAuthorizedDiariesFromConfigEnv(configEnvPath) {
  try {
    const rawVal = readEnvValueFromFile(configEnvPath, 'MEMORY_READ_GRANTS');
    if (!rawVal) return null;
    const parsed = JSON.parse(rawVal);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const firstList = Object.values(parsed)[0];
    if (!Array.isArray(firstList)) return null;
    return cleanStringList(firstList);
  } catch {
    return null;
  }
}

function resolveOptionalDir(rawPath) {
  const s = String(rawPath || '').trim();
  return s ? path.resolve(s) : '';
}

function readUserConfig() {
  const bridgeHome = getBridgeHome();
  const userConfigPath = getUserConfigPath(bridgeHome);
  let fileCfg = {};
  try {
    if (fs.existsSync(userConfigPath)) {
      const parsed = JSON.parse(fs.readFileSync(userConfigPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        fileCfg = parsed;
      }
    }
  } catch {}

  const vcpBaseUrl = String(process.env.VCP_BASE_URL || fileCfg.vcpBaseUrl || 'http://127.0.0.1:6005')
    .trim()
    .replace(/\/+$/, '');
  const vcpToolboxDir = resolveOptionalDir(process.env.VCP_TOOLBOX_DIR || fileCfg.vcpToolboxDir || '');
  const configEnvPath = resolveOptionalDir(
    process.env.VCP_CONFIG_ENV
    || fileCfg.configEnvPath
    || (vcpToolboxDir ? path.join(vcpToolboxDir, 'config.env') : '')
  );
  const dailynoteDir = resolveOptionalDir(
    process.env.VCP_DAILYNOTE_DIR
    || fileCfg.dailynoteDir
    || (vcpToolboxDir ? path.join(vcpToolboxDir, 'dailynote') : '')
  );
  const chatAppDataDir = resolveOptionalDir(
    process.env.VCP_CHAT_APPDATA_DIR || fileCfg.chatAppDataDir || ''
  );
  const rivermemoTokenFile = path.resolve(
    process.env.VCP_RIVERMEMO_TOKEN_FILE
    || fileCfg.rivermemoTokenFile
    || path.join(bridgeHome, 'rivermemo_read_token.txt')
  );
  const humanToolTokenFile = path.resolve(
    process.env.VCP_HUMAN_TOOL_TOKEN_FILE
    || fileCfg.humanToolTokenFile
    || path.join(bridgeHome, 'human_tool_token.txt')
  );
  const rivermemoToken = String(process.env.VCP_RIVERMEMO_TOKEN || fileCfg.rivermemoToken || '').trim();
  const agentDisplayName = String(
    process.env.VCP_AGENT_DISPLAY_NAME || fileCfg.agentDisplayName || 'VCP 助手'
  ).trim() || 'VCP 助手';
  const defaultMaid = String(
    process.env.VCP_MAID_NAME || fileCfg.defaultMaid || 'Antigravity'
  ).trim() || 'Antigravity';
  const defaultAgentName = String(
    process.env.VCP_DEFAULT_AGENT_NAME || fileCfg.defaultAgentName || ''
  ).trim();
  const selfAgentId = String(
    process.env.VCP_SELF_AGENT_ID || fileCfg.selfAgentId || ''
  ).trim();

  const envDiaries = process.env.VCP_DEFAULT_DIARIES ? parseCsvList(process.env.VCP_DEFAULT_DIARIES) : null;
  const fileDiaries = Array.isArray(fileCfg.defaultDiaries) ? cleanStringList(fileCfg.defaultDiaries) : null;
  const blockedDiaries = cleanStringList(fileCfg.blockedDiaries);
  const blockedSet = new Set(blockedDiaries);

  let defaultDiaries = [];
  if (envDiaries && envDiaries.length > 0) {
    defaultDiaries = envDiaries;
  } else if (fileDiaries && fileDiaries.length > 0) {
    defaultDiaries = fileDiaries;
  } else if (configEnvPath) {
    const detected = readAuthorizedDiariesFromConfigEnv(configEnvPath);
    if (detected && detected.length > 0) {
      defaultDiaries = detected.filter((d) => !blockedSet.has(d));
    }
  }

  const metaThinkingPool = String(
    process.env.VCP_META_THINKING_POOL || fileCfg.metaThinkingPool || ''
  ).trim();
  const workspaceCoreTags = fileCfg.workspaceCoreTags && typeof fileCfg.workspaceCoreTags === 'object' && !Array.isArray(fileCfg.workspaceCoreTags)
    ? fileCfg.workspaceCoreTags
    : {};
  const monitorPorts = String(
    process.env.VCP_MONITOR_PORTS || fileCfg.monitorPorts || DEFAULT_MONITOR_PORTS
  ).trim() || DEFAULT_MONITOR_PORTS;
  const inboxDir = path.resolve(
    process.env.VCP_INBOX_DIR || fileCfg.inboxDir || path.join(bridgeHome, 'inbox')
  );
  const hookConfigPath = path.resolve(
    process.env.VCP_HOOK_CONFIG || fileCfg.hookConfigPath || path.join(bridgeHome, 'hook_config.json')
  );
  const activityFile = path.resolve(
    process.env.VCP_ACTIVITY_FILE || fileCfg.activityFile || path.join(bridgeHome, 'activity.jsonl')
  );
  const activePersonaFile = path.resolve(
    process.env.VCP_ACTIVE_PERSONA_FILE || fileCfg.activePersonaFile || path.join(bridgeHome, 'active_persona.json')
  );
  const timelineAgent = String(
    process.env.VCP_TIMELINE_AGENT || fileCfg.timelineAgent || ''
  ).trim();
  const vcpToolBridgeWsUrl = String(
    process.env.VCP_TOOL_BRIDGE_WS_URL || fileCfg.vcpToolBridgeWsUrl || ''
  ).trim();
  const vcpToolBridgeKey = String(
    process.env.VCP_TOOL_BRIDGE_KEY || process.env.VCP_KEY || fileCfg.vcpToolBridgeKey || ''
  ).trim();
  const hookRoutes = sanitizeHookRoutes(fileCfg.hookRoutes);

  return {
    bridgeHome,
    userConfigPath,
    vcpBaseUrl,
    vcpToolboxDir,
    configEnvPath,
    dailynoteDir,
    chatAppDataDir,
    rivermemoTokenFile,
    humanToolTokenFile,
    rivermemoToken,
    agentDisplayName,
    defaultMaid,
    defaultAgentName,
    selfAgentId,
    defaultDiaries,
    blockedDiaries,
    metaThinkingPool,
    workspaceCoreTags,
    monitorPorts,
    inboxDir,
    hookConfigPath,
    activityFile,
    activePersonaFile,
    timelineAgent,
    vcpToolBridgeWsUrl,
    vcpToolBridgeKey,
    hookRoutes,
  };
}

function loadRiverMemoToken(cfg = readUserConfig()) {
  if (cfg.rivermemoToken) return cfg.rivermemoToken;
  try {
    if (cfg.rivermemoTokenFile && fs.existsSync(cfg.rivermemoTokenFile)) {
      return fs.readFileSync(cfg.rivermemoTokenFile, 'utf8').trim();
    }
  } catch {}
  return '';
}

function loadVcpApiKey(cfg = readUserConfig()) {
  const envKey = typeof process.env.VCP_API_KEY === 'string' ? process.env.VCP_API_KEY.trim() : '';
  if (envKey) return envKey;
  if (cfg.configEnvPath) return readEnvValueFromFile(cfg.configEnvPath, 'Key');
  return '';
}

function loadHumanToolToken(cfg = readUserConfig(), { allowLegacyFallback = true } = {}) {
  const envToolKey = typeof process.env.VCP_TOOL_KEY === 'string' ? process.env.VCP_TOOL_KEY.trim() : '';
  if (envToolKey) return { token: envToolKey, source: 'env:VCP_TOOL_KEY', dedicated: true };
  try {
    if (cfg.humanToolTokenFile && fs.existsSync(cfg.humanToolTokenFile)) {
      const fileToken = fs.readFileSync(cfg.humanToolTokenFile, 'utf8').trim();
      if (fileToken) return { token: fileToken, source: 'file:human_tool_token', dedicated: true };
    }
  } catch {}
  if (allowLegacyFallback && process.env.VCP_STRICT_TOOL_KEY !== '1') {
    const legacy = loadVcpApiKey(cfg);
    if (legacy) return { token: legacy, source: 'legacy:api_key', dedicated: false };
  }
  return { token: '', source: 'none', dedicated: false };
}

function getActivityFile() {
  return readUserConfig().activityFile;
}

module.exports = {
  DEFAULT_MONITOR_PORTS,
  getBridgeHome,
  getUserConfigPath,
  readUserConfig,
  loadRiverMemoToken,
  loadVcpApiKey,
  loadHumanToolToken,
  readAuthorizedDiariesFromConfigEnv,
  getActivityFile,
};
