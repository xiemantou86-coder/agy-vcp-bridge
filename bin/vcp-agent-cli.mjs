import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  readUserConfig,
  loadRiverMemoToken,
  loadVcpApiKey,
} = require('../server/vcp_config.cjs');
const telemetry = require('../server/vcp_activity_telemetry.cjs');

const TIER3_BLOCKED_TOOLS = new Set([
  'powershellexecutor',
  'serverpowershellexecutor',
  'linuxshellexecutor',
  'ptyshellexecutor',
  'fileoperator',
  'serverfileoperator',
  'pluginmanager',
  'agentassistant',
  'promptsponsor',
  'dynamictoolbridge',
  'skillbridge',
  'onering',
  'vcptavern',
  'tuanjiebridge',
  'screenpilot',
  'desktopremote',
  'qqbridge',
  'vtrade',
  'ragdiaryplugin',
  'vcpbridgeserver',
  'vcptoolbridge',
]);

const EXCLUSIVE_GUI_BRIDGES = new Set([
  'godotbridge',
  'blenderbridge',
  'chromebridge',
  'desktopvisionbridge',
]);

const COMFY_READ_COMMANDS = new Set([
  'status',
  'catalog',
  'nodes',
  'models',
  'queue',
  'history',
  'task',
  'image',
]);

function assertToolAllowed(toolName, params = {}) {
  const cleanName = typeof toolName === 'string' ? toolName.trim() : '';
  if (!cleanName) {
    const err = new Error('toolName is required');
    err.httpStatus = 400;
    throw err;
  }
  const norm = cleanName.toLowerCase();
  if (TIER3_BLOCKED_TOOLS.has(norm)) {
    const err = new Error(`Tool "${cleanName}" is blocked by Tier-3 safety policy.`);
    err.httpStatus = 403;
    err.code = 'TIER3_BLOCKED';
    throw err;
  }
  if (EXCLUSIVE_GUI_BRIDGES.has(norm) && process.env.VCP_ALLOW_GUI_BRIDGE !== '1') {
    const err = new Error(`GUI bridge "${cleanName}" requires VCP_ALLOW_GUI_BRIDGE=1 (exclusive GUI guard).`);
    err.httpStatus = 403;
    err.code = 'TIER3_BLOCKED';
    throw err;
  }
  if (norm === 'comfyuibridge') {
    const cmd = String(params?.command || 'status').trim().toLowerCase();
    const confirmed = params?.confirm === true || params?.confirm === 'true';
    if (!COMFY_READ_COMMANDS.has(cmd) && !confirmed) {
      const err = new Error(`ComfyUIBridge write command "${cmd}" requires confirm=true.`);
      err.httpStatus = 403;
      err.code = 'TIER3_BLOCKED';
      throw err;
    }
  }
}

function localDateYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function buildVcpBlock(toolName, params = {}) {
  const S = '<<<[' + 'TOOL_REQUEST]>>>';
  const E = '<<<[' + 'END_TOOL_REQUEST]>>>';
  const B1 = '「' + '始ESCAPE」';
  const B2 = '「' + '末ESCAPE」';
  const lines = [S, `tool_name:${B1}${toolName}${B2},`];
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) lines.push(`${k}:${B1}${String(v)}${B2},`);
  }
  lines.push(E);
  return lines.join('\n');
}

function describeVcpToolCall(toolName, params = {}) {
  if (toolName === 'LightMemo') return { actionLabel: '冷库 TDB 检索', summary: String(params.query || '').slice(0, 64) };
  if (toolName === 'DailyNote') {
    const cmd = params.command || 'create';
    return {
      actionLabel: cmd === 'update' ? '修订日记' : '写阶段日记',
      summary: `${params.folder || '默认日记'}${params.fileName ? ` · ${params.fileName}` : ''}`,
    };
  }
  const k = ['query', 'SearchTopic', 'url', 'repoName', 'topic_id', 'command'].find((x) => params[x] != null);
  return { actionLabel: '直调 VCP 插件', summary: k ? `${k}=${String(params[k]).slice(0, 52)}` : '调用插件' };
}

async function withTelemetry(meta, fn, summarizeResult) {
  const act = telemetry?.startActivity({ channel: 'CLI', ...meta });
  try {
    const out = await fn();
    const resMeta = summarizeResult ? summarizeResult(out) : { status: 'ok', resultBrief: '完成' };
    telemetry?.finishActivity(act, resMeta);
    return out;
  } catch (err) {
    telemetry?.finishActivity(act, {
      status: err?.httpStatus === 403 ? '403' : 'error',
      resultBrief: err?.httpStatus ? `HTTP ${err.httpStatus}` : (err?.message || 'call_failed').slice(0, 48),
    });
    throw err;
  }
}

function parseCsvList(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export async function searchMemory(query, diaries, k = 5, opts = {}) {
  const cfg = readUserConfig();
  const cleanDiaries = Array.isArray(diaries) && diaries.length > 0
    ? [...new Set(diaries.map((d) => String(d || '').trim()).filter(Boolean))]
    : [...cfg.defaultDiaries];
  if (cleanDiaries.length === 0) {
    throw new Error("No default diaries configured. Pass diaries CSV as 2nd argument or run 'node setup.cjs'.");
  }
  const brief = cleanDiaries.length
    ? `[${cleanDiaries.slice(0, 3).join(',')}${cleanDiaries.length > 3 ? `+${cleanDiaries.length - 3}` : ''}] `
    : '';
  const body = { query, diaries: cleanDiaries, k: Number(k) || 5 };
  if (Array.isArray(opts.conversation) && opts.conversation.length > 0) {
    body.conversation = opts.conversation;
  }
  if (Array.isArray(opts.coreTags) && opts.coreTags.length > 0) {
    body.coreTags = opts.coreTags;
  }
  if (typeof opts.associate === 'boolean') {
    body.associate = opts.associate;
  }
  if (opts.metaThinking === true || (opts.metaThinking && typeof opts.metaThinking === 'object' && !Array.isArray(opts.metaThinking))) {
    body.metaThinking = opts.metaThinking;
  }
  return withTelemetry(
    { tool: 'memory/search', actionLabel: '热库语义检索', summary: `${brief}${String(query || '').slice(0, 48)}` },
    async () => {
      const token = loadRiverMemoToken(cfg);
      if (!token) {
        const err = new Error("RiverMemo read token unavailable. Run 'node setup.cjs' or set VCP_RIVERMEMO_TOKEN / VCP_RIVERMEMO_TOKEN_FILE.");
        err.httpStatus = 401;
        throw err;
      }
      const res = await fetch(`${cfg.vcpBaseUrl}/v1/memory/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = new Error(`memory/search HTTP ${res.status}`);
        err.httpStatus = res.status;
        throw err;
      }
      return res.json();
    },
    (data) => ({ status: 'ok', resultBrief: `命中 ${Array.isArray(data?.direct) ? data.direct.length : 0} 条` })
  );
}

export async function callVcpTool(toolName, params = {}) {
  const cfg = readUserConfig();
  return withTelemetry(
    { tool: toolName, ...describeVcpToolCall(toolName, params) },
    async () => {
      assertToolAllowed(toolName, params);
      const key = loadVcpApiKey(cfg);
      if (!key) {
        const err = new Error("VCP API Key unavailable for /v1/human/tool. Set VCP_API_KEY or configure vcpToolboxDir/configEnvPath via 'node setup.cjs'.");
        err.httpStatus = 401;
        throw err;
      }
      const useLegacy = process.env.VCP_HUMAN_TOOL_LEGACY === '1';
      const payloadParams = { maid: cfg.defaultMaid, ...(params && typeof params === 'object' ? params : {}) };
      const headers = {
        'Content-Type': useLegacy ? 'text/plain;charset=UTF-8' : 'application/json',
        Authorization: `Bearer ${key}`,
      };
      const body = useLegacy
        ? buildVcpBlock(toolName, payloadParams)
        : JSON.stringify({ name: toolName, arguments: payloadParams });
      const res = await fetch(`${cfg.vcpBaseUrl}/v1/human/tool`, {
        method: 'POST',
        headers,
        body,
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
      if (!res.ok) {
        const err = new Error(`human/tool HTTP ${res.status}: ${JSON.stringify(data)}`);
        err.httpStatus = res.status;
        throw err;
      }
      return data;
    },
    (data) => {
      const st = data && typeof data === 'object' && data.status ? String(data.status) : 'ok';
      return { status: st === 'error' ? 'error' : 'ok', resultBrief: st === 'error' ? '插件返回 error' : '调用成功' };
    }
  );
}

function parseSearchCliArgs(args) {
  const pos = [];
  const opts = {};
  for (const arg of args) {
    if (arg === '--associate') {
      opts.associate = true;
    } else if (arg === '--meta') {
      opts.metaThinking = true;
    } else if (arg.startsWith('--meta=')) {
      const pool = arg.slice('--meta='.length).trim();
      opts.metaThinking = pool ? { pool, group: false } : true;
    } else if (arg.startsWith('--core-tags=')) {
      const tags = parseCsvList(arg.slice('--core-tags='.length));
      if (tags.length) opts.coreTags = tags;
    } else {
      pos.push(arg);
    }
  }
  return { query: pos[0], diaries: parseCsvList(pos[1]), k: pos[2] || 5, opts };
}

function printUsage() {
  console.log([
    'Usage: node bin/vcp-agent-cli.mjs <command> [args...]',
    '',
    'Commands:',
    '  search "<query>" ["diary1,diary2"] [k] [--associate] [--meta[=pool]] [--core-tags=a,b]',
    '  cold   "<query>" "[knowledgeBase]" [k]',
    '  note   "<folder>" "<content>" "[Tag1, Tag2]" "[fileNameSuffix]"',
    '  tool   <ToolName> \'{"json":"args"}\'',
    '  status',
    '',
    'Run "node setup.cjs" in the plugin root to configure VCP paths and read-only token.',
  ].join('\n'));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [cmd, arg1, arg2, arg3, arg4] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    process.exit(0);
  } else if (cmd === 'search') {
    const parsed = parseSearchCliArgs(process.argv.slice(3));
    console.log(JSON.stringify(await searchMemory(parsed.query, parsed.diaries, parsed.k, parsed.opts), null, 2));
  } else if (cmd === 'cold') {
    console.log(JSON.stringify(await callVcpTool('LightMemo', {
      query: `[知识库:${arg2 || 'VCP百科全书'}] ${arg1}`,
      k: arg3 || 3,
    }), null, 2));
  } else if (cmd === 'note') {
    const extra = {};
    if (arg3) extra.Tag = arg3;
    if (arg4) extra.fileName = arg4;
    console.log(JSON.stringify(await callVcpTool('DailyNote', {
      command: 'create',
      folder: arg1,
      Date: localDateYmd(),
      Content: arg2,
      ...extra,
    }), null, 2));
  } else if (cmd === 'tool') {
    console.log(JSON.stringify(await callVcpTool(arg1, JSON.parse(arg2 || '{}')), null, 2));
  } else if (cmd === 'status') {
    const snap = telemetry ? telemetry.readActivitySnapshot({ limit: 10 }) : { activeCalls: [], recentCalls: [], totalRecorded: 0 };
    console.log(JSON.stringify(snap, null, 2));
  } else {
    printUsage();
    process.exit(1);
  }
}
