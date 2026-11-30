'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  readUserConfig,
  loadRiverMemoToken,
  readAuthorizedDiariesFromConfigEnv,
} = require('./vcp_config.cjs');

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};
const STATES = ['idle', 'working', 'working_write', 'working_laptop', 'offline'];

function parsePortsSpec(spec) {
  return String(spec || '')
    .split(',')
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [portStr, name, role] = chunk.split(':');
      const port = Number(portStr);
      if (!Number.isInteger(port) || port <= 0) return null;
      return { port, name: (name || `Port ${port}`).trim(), role: (role || '服务端口').trim() };
    })
    .filter(Boolean);
}

function probeTcpPort(port, host = '127.0.0.1', timeoutMs = 450) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const sock = new net.Socket();
    let settled = false;
    const done = (online) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve({ online, latencyMs: online ? Math.max(1, Math.round(performance.now() - t0)) : null });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

function parsePrimaryEndpoint(vcpBaseUrl, defaultPort = 6005) {
  try {
    const u = new URL(vcpBaseUrl);
    const host = u.hostname || '127.0.0.1';
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    return { host, port };
  } catch {
    return { host: '127.0.0.1', port: defaultPort };
  }
}

function listSortedFrameFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true })
      .filter((e) => e.isFile() && IMAGE_EXT_MIME[path.extname(e.name).toLowerCase()])
      .map((e) => path.join(dirPath, e.name))
      .sort((a, b) => path.basename(a).localeCompare(path.basename(b), undefined, { numeric: true, sensitivity: 'base' }));
  } catch {
    return [];
  }
}

function fileToDataUrl(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const buf = fs.readFileSync(filePath);
  return {
    dataUrl: `data:${IMAGE_EXT_MIME[ext] || 'image/png'};base64,${buf.toString('base64')}`,
    bytes: buf.length,
  };
}

function resolveFallbackFile(fallbackDir, key) {
  for (const ext of ['.png', '.webp', '.svg', '.jpg', '.jpeg']) {
    const candidate = path.join(fallbackDir, `${key}${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function pickWorkingVariant(toolName) {
  return /memory|diary|diaries|note|memo/i.test(String(toolName || ''))
    ? 'working_write'
    : 'working_laptop';
}

function createStatusMonitor(options = {}) {
  const framesDir = path.resolve(
    options.framesDir
    || process.env.VCP_AVATAR_FRAMES_DIR
    || path.join(__dirname, '..', 'assets', 'avatar_frames')
  );
  const fallbackDir = path.resolve(
    options.fallbackDir || path.join(__dirname, '..', 'assets', 'avatar_fallback')
  );

  function readAuthorizedGrantCountSafe(cfg, hookConfig) {
    if (cfg.configEnvPath) {
      const list = readAuthorizedDiariesFromConfigEnv(cfg.configEnvPath);
      if (Array.isArray(list)) return list.length;
    }
    if (hookConfig && Array.isArray(hookConfig.diaries) && hookConfig.diaries.length > 0) {
      return hookConfig.diaries.length;
    }
    if (Array.isArray(cfg.defaultDiaries) && cfg.defaultDiaries.length > 0) {
      return cfg.defaultDiaries.length;
    }
    return null;
  }

  function readManifestRaw() {
    const manifestPath = path.join(framesDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return {};
    try { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) || {}; } catch { return {}; }
  }

  function normalizeManifest(raw) {
    const fps = raw?.fps || {};
    const clampFps = (v, def) => Math.min(Math.max(Number(v || def), 1), 60);
    return {
      fps: {
        idle: clampFps(fps.idle, 10),
        working: clampFps(fps.working, 10),
        working_write: clampFps(fps.working_write ?? fps.working, 10),
        working_laptop: clampFps(fps.working_laptop ?? fps.working, 10),
        offline: clampFps(fps.offline, 6),
      },
      playback: raw?.playback === 'pingpong' ? 'pingpong' : 'loop',
      fit: raw?.fit === 'contain' ? 'contain' : 'cover',
    };
  }

  function resolveSafeSheetPath(relFile) {
    if (typeof relFile !== 'string' || !relFile.trim()) return null;
    const candidate = path.resolve(framesDir, relFile.trim());
    const rel = path.relative(framesDir, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const ext = path.extname(candidate).toLowerCase();
    return fs.existsSync(candidate) && fs.statSync(candidate).isFile() && IMAGE_EXT_MIME[ext] ? candidate : null;
  }

  function resolveStateDescriptor(state, rawManifest, sharedFiles) {
    const perSheet = rawManifest?.spritesheet?.[state];
    if (perSheet && typeof perSheet === 'object' && perSheet.file) {
      const sheetPath = resolveSafeSheetPath(perSheet.file);
      if (sheetPath) {
        const cols = Math.max(1, Number(perSheet.cols || 1));
        const rows = Math.max(1, Number(perSheet.rows || 1));
        const count = Math.max(1, Math.min(cols * rows, Number(perSheet.count || cols * rows)));
        return { mode: 'spritesheet', sheetFile: sheetPath, cols, rows, count, watched: [sheetPath] };
      }
    }

    const subFiles = listSortedFrameFiles(path.join(framesDir, state));
    if (subFiles.length > 0) {
      const ext = path.extname(subFiles[0]).toLowerCase();
      if (subFiles.length === 1 && (ext === '.gif' || ext === '.webp')) {
        return { mode: 'animated_img', files: subFiles, count: 1, watched: subFiles };
      }
      return { mode: 'sequence', files: subFiles, count: subFiles.length, watched: subFiles };
    }

    if (state === 'working_write' || state === 'working_laptop') {
      return resolveStateDescriptor('working', rawManifest, sharedFiles);
    }

    const rootSheet = rawManifest?.spritesheet;
    if (rootSheet && typeof rootSheet === 'object' && rootSheet.file) {
      const sheetPath = resolveSafeSheetPath(rootSheet.file);
      if (sheetPath) {
        const cols = Math.max(1, Number(rootSheet.cols || 1));
        const rows = Math.max(1, Number(rootSheet.rows || 1));
        const count = Math.max(1, Math.min(cols * rows, Number(rootSheet.count || cols * rows)));
        return { mode: 'spritesheet', sheetFile: sheetPath, cols, rows, count, watched: [sheetPath] };
      }
    }

    if (sharedFiles.length > 0) {
      const ext = path.extname(sharedFiles[0]).toLowerCase();
      if (sharedFiles.length === 1 && (ext === '.gif' || ext === '.webp')) {
        return { mode: 'animated_img', files: sharedFiles, count: 1, watched: sharedFiles };
      }
      return { mode: 'sequence', files: sharedFiles, count: sharedFiles.length, watched: sharedFiles };
    }

    return { mode: 'fallback', files: [], count: 0, watched: [] };
  }

  function signatureOf(desc) {
    if (desc.mode === 'spritesheet') return `sheet:${desc.sheetFile}:${desc.cols}x${desc.rows}:${desc.count}`;
    if (desc.mode === 'animated_img' || desc.mode === 'sequence') return `${desc.mode}:${desc.files.join('|')}`;
    return 'fallback';
  }

  function inspectAvatarPackMeta() {
    const rawManifest = readManifestRaw();
    const manifest = normalizeManifest(rawManifest);
    const sharedFiles = listSortedFrameFiles(framesDir);
    const descriptors = {};
    const counts = {};
    const modes = {};
    const watched = new Set();

    const manifestPath = path.join(framesDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) watched.add(manifestPath);

    for (const st of STATES) {
      const d = resolveStateDescriptor(st, rawManifest, sharedFiles);
      descriptors[st] = d;
      counts[st] = d.count;
      modes[st] = d.mode;
      for (const fp of d.watched) watched.add(fp);
    }

    const hash = crypto.createHash('sha1');
    for (const fp of watched) {
      try {
        const st = fs.statSync(fp);
        hash.update(`${fp}:${st.size}:${Math.round(st.mtimeMs)};`);
      } catch {}
    }

    const hasCustomFrames = STATES.some((st) => modes[st] !== 'fallback');
    return {
      rev: hash.digest('hex').slice(0, 12),
      hasCustomFrames,
      manifest,
      modes,
      counts,
      descriptors,
      framesDir: framesDir.replace(/\\/g, '/'),
    };
  }

  function buildAvatarPackResponse(args = {}) {
    const meta = inspectAvatarPackMeta();
    const maxBytes = Math.min(Math.max(Number(args.maxBytes || 520 * 1024), 64 * 1024), 700 * 1024);

    if (args.state && STATES.includes(args.state)) {
      const desc = meta.descriptors[args.state];
      if (desc.mode === 'spritesheet') {
        const encoded = fileToDataUrl(desc.sheetFile);
        return {
          rev: meta.rev,
          state: args.state,
          mode: 'spritesheet',
          sheetDataUrl: encoded.dataUrl,
          cols: desc.cols,
          rows: desc.rows,
          count: desc.count,
        };
      }
      if (desc.mode === 'animated_img') {
        const encoded = fileToDataUrl(desc.files[0]);
        return {
          rev: meta.rev,
          state: args.state,
          mode: 'animated_img',
          dataUrl: encoded.dataUrl,
        };
      }
      if (desc.mode === 'sequence') {
        const offset = Math.max(0, Number(args.offset || 0));
        const frames = [];
        let usedBytes = 0;
        let idx = offset;
        while (idx < desc.files.length) {
          const encoded = fileToDataUrl(desc.files[idx]);
          if (frames.length > 0 && usedBytes + encoded.bytes > maxBytes) break;
          frames.push({ index: idx, dataUrl: encoded.dataUrl });
          usedBytes += encoded.bytes;
          idx += 1;
        }
        return {
          rev: meta.rev,
          state: args.state,
          mode: 'sequence',
          totalFrames: desc.files.length,
          offset,
          nextOffset: idx < desc.files.length ? idx : null,
          frames,
        };
      }
      return { rev: meta.rev, state: args.state, mode: 'fallback', totalFrames: 0, frames: [] };
    }

    const fallbacks = {};
    for (const key of ['idle', 'working', 'offline']) {
      const fbPath = resolveFallbackFile(fallbackDir, key);
      if (fbPath) fallbacks[key] = fileToDataUrl(fbPath).dataUrl;
    }

    const sigToFirstState = new Map();
    const sharedAs = {};
    for (const st of STATES) {
      const d = meta.descriptors[st];
      if (d.mode === 'fallback') {
        sharedAs[st] = null;
        continue;
      }
      const sig = signatureOf(d);
      if (sigToFirstState.has(sig)) {
        sharedAs[st] = sigToFirstState.get(sig);
      } else {
        sigToFirstState.set(sig, st);
        sharedAs[st] = null;
      }
    }

    return {
      rev: meta.rev,
      hasCustomFrames: meta.hasCustomFrames,
      framesDir: meta.framesDir,
      manifest: meta.manifest,
      modes: meta.modes,
      counts: meta.counts,
      sharedAs,
      fallbacks,
    };
  }

  async function buildStatusSnapshot(telemetry) {
    const cfg = readUserConfig();
    const now = Date.now();
    const agentName = options.agentName || cfg.agentDisplayName || 'VCP 助手';
    const servicesList = options.services || parsePortsSpec(cfg.monitorPorts);
    const primaryEndpoint = parsePrimaryEndpoint(cfg.vcpBaseUrl, servicesList[0]?.port || 6005);

    const portChecks = await Promise.all(
      servicesList.map(async (svc, idx) => {
        const host = idx === 0 ? primaryEndpoint.host : '127.0.0.1';
        return { ...svc, ...(await probeTcpPort(svc.port, host)) };
      })
    );

    const primaryPort = servicesList[0]?.port || primaryEndpoint.port;
    const toolboxOnline = portChecks.some((p) => p.port === primaryPort && p.online);
    const tokenReady = Boolean(loadRiverMemoToken(cfg));

    const hookConfig = options.hookConfigStore ? options.hookConfigStore.readConfig() : null;
    const authorizedCount = readAuthorizedGrantCountSafe(cfg, hookConfig);
    const configured = Boolean(tokenReady || cfg.vcpToolboxDir || cfg.dailynoteDir || cfg.chatAppDataDir);
    const activity = telemetry.readActivitySnapshot({ limit: 25, now });
    const avatarMeta = inspectAvatarPackMeta();

    const latestCall = activity.recentCalls[0] || null;
    const sinceLastMs = latestCall?.endTs ? Math.max(0, now - latestCall.endTs) : null;

    let heroState = 'idle';
    let heroTitle = `VCP 已连接 · ${agentName}待命`;
    let heroSubtitle = configured
      ? '随时准备查记忆或调 VCP 工具'
      : '请运行 node setup.cjs 完成只读令牌与路径配置';

    if (!toolboxOnline) {
      heroState = 'offline';
      heroTitle = `VCP 核心端口离线 (:${primaryPort})`;
      heroSubtitle = 'VCPToolBox 未响应连接，请检查本地服务状态';
    } else if (activity.activeCalls.length > 0) {
      const cur = activity.activeCalls[0];
      heroState = pickWorkingVariant(cur.tool);
      heroTitle = `正在调用 VCP · ${cur.actionLabel || cur.tool}`;
      heroSubtitle = `${cur.tool}${cur.summary ? ` — ${cur.summary}` : ''}`;
    } else if (latestCall && sinceLastMs !== null && sinceLastMs <= 4800) {
      if (latestCall.status === 'ok') {
        heroState = pickWorkingVariant(latestCall.tool);
        heroTitle = `刚调用完 · ${latestCall.actionLabel || latestCall.tool}`;
        heroSubtitle = `${latestCall.tool} (${latestCall.durationMs}ms${latestCall.resultBrief ? ` · ${latestCall.resultBrief}` : ''})`;
      } else {
        heroState = 'offline';
        heroTitle = `调用受阻 · ${latestCall.tool}`;
        heroSubtitle = `${latestCall.resultBrief || latestCall.status} (${latestCall.durationMs}ms)`;
      }
    }

    return {
      serverTime: now,
      agentName,
      configured,
      metaThinkingPool: cfg.metaThinkingPool || '',
      heroState,
      heroTitle,
      heroSubtitle,
      toolboxOnline,
      tokenReady,
      authorizedCount,
      services: portChecks,
      activeCalls: activity.activeCalls,
      recentCalls: activity.recentCalls,
      totalRecorded: activity.totalRecorded,
      avatar: {
        rev: avatarMeta.rev,
        hasCustomFrames: avatarMeta.hasCustomFrames,
        modes: avatarMeta.modes,
        counts: avatarMeta.counts,
        manifest: avatarMeta.manifest,
        framesDir: avatarMeta.framesDir,
      },
      hookConfig,
      inbox: options.inbox ? options.inbox.getSnapshot({ limit: 15 }) : null,
    };
  }

  return {
    probeTcpPort,
    inspectAvatarPackMeta,
    buildAvatarPackResponse,
    buildStatusSnapshot,
  };
}

module.exports = { createStatusMonitor, pickWorkingVariant };
