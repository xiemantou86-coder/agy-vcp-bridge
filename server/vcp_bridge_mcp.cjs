#!/usr/bin/env node
'use strict';

// Keep stdout strictly reserved for MCP JSON-RPC framing.
const { Console } = require('node:console');
global.console = new Console({ stdout: process.stderr, stderr: process.stderr });

const fs = require('node:fs');
const path = require('node:path');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { readUserConfig, loadRiverMemoToken } = require('./vcp_config.cjs');
const telemetry = require('./vcp_activity_telemetry.cjs');
const { createHookConfigStore } = require('./vcp_hook_config.cjs');
const { createVcpInbox } = require('./vcp_inbox.cjs');
const { createStatusMonitor } = require('./vcp_status_monitor.cjs');
const { createVcpToolBridgeClient } = require('./vcp_tool_bridge_client.cjs');

const APP_RESOURCE_URI = 'ui://vcp-status/app.html';
const APP_HTML_PATH = path.resolve(process.env.VCP_STATUS_APP_HTML || path.join(__dirname, 'vcp_status_app.html'));

const inbox = createVcpInbox({ watch: require.main === module });
const hookConfigStore = createHookConfigStore();
const statusMonitor = createStatusMonitor({ inbox, hookConfigStore });
let customToolBridge = null;
let toolBridge = null;
let toolBridgeSig = '';
let pingToggle = false;

function getToolBridge() {
  if (customToolBridge) return customToolBridge;
  const cfg = readUserConfig();
  const sig = `${cfg.vcpBaseUrl}|${cfg.vcpToolBridgeWsUrl || ''}|${cfg.vcpToolboxDir || ''}`;
  if (!toolBridge || toolBridgeSig !== sig) {
    if (toolBridge && typeof toolBridge.close === 'function') {
      try { toolBridge.close(); } catch {}
    }
    toolBridge = createVcpToolBridgeClient({
      baseUrl: cfg.vcpBaseUrl,
      wsUrl: cfg.vcpToolBridgeWsUrl || undefined,
      toolboxRoot: cfg.vcpToolboxDir || undefined,
    });
    toolBridgeSig = sig;
  }
  return toolBridge;
}

function setToolBridgeClient(nextClient) {
  if (customToolBridge && typeof customToolBridge.close === 'function' && customToolBridge !== nextClient) {
    try { customToolBridge.close(); } catch {}
  }
  if (toolBridge && typeof toolBridge.close === 'function' && toolBridge !== nextClient && toolBridge !== customToolBridge) {
    try { toolBridge.close(); } catch {}
  }
  customToolBridge = nextClient || null;
  toolBridge = nextClient || null;
  toolBridgeSig = '';
}

function isWithinDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSafe(baseDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('Path must be a non-empty relative path');
  const cleaned = relPath.trim();
  if (cleaned.includes('\0') || path.isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Path must be relative inside base directory: ${relPath}`);
  }
  const resolved = path.resolve(baseDir, cleaned);
  if (!isWithinDir(baseDir, resolved)) throw new Error(`Path escapes allowed directory: ${relPath}`);
  return resolved;
}

function readJsonSafe(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function requireDailynoteDir(cfg) {
  if (!cfg.dailynoteDir || !fs.existsSync(cfg.dailynoteDir)) {
    throw new Error(
      "VCP dailynote directory is not configured or missing. Run 'node setup.cjs' or set VCP_TOOLBOX_DIR / VCP_DAILYNOTE_DIR."
    );
  }
  return cfg.dailynoteDir;
}

function requireChatAppDataDir(cfg) {
  if (!cfg.chatAppDataDir || !fs.existsSync(cfg.chatAppDataDir)) {
    throw new Error(
      "VCPChat AppData directory is not configured or missing. Run 'node setup.cjs' or set VCP_CHAT_APPDATA_DIR."
    );
  }
  return cfg.chatAppDataDir;
}

function loadAllAgents(chatAppDataDir) {
  if (!chatAppDataDir) return [];
  const agentsRoot = path.join(chatAppDataDir, 'Agents');
  if (!fs.existsSync(agentsRoot)) return [];
  const results = [];
  for (const ent of fs.readdirSync(agentsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cfgPath = path.join(agentsRoot, ent.name, 'config.json');
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const agentCfg = readJsonSafe(cfgPath);
      const topics = Array.isArray(agentCfg.topics) ? agentCfg.topics : [];
      results.push({
        agentId: ent.name,
        name: agentCfg.name || ent.name,
        topicsCount: topics.length,
        currentTopicId: agentCfg.current_topic_id || null,
        topics,
      });
    } catch {}
  }
  return results;
}

function findAgent(cfg, { agentId, agentName } = {}) {
  const chatAppDataDir = requireChatAppDataDir(cfg);
  const agents = loadAllAgents(chatAppDataDir);
  if (agents.length === 0) {
    throw new Error(`No agents found under: ${path.join(chatAppDataDir, 'Agents')}`);
  }
  if (agentId) {
    const exact = agents.find((a) => a.agentId === agentId);
    if (exact) return { agent: exact, chatAppDataDir };
    throw new Error(`Agent not found by agentId: ${agentId}`);
  }
  const requested = String(agentName || cfg.defaultAgentName || '').trim().toLowerCase();
  if (!requested) {
    return { agent: agents[0], chatAppDataDir };
  }
  const match = agents.find((a) => String(a.name || '').trim().toLowerCase() === requested)
    || agents.find((a) => String(a.name || '').toLowerCase().includes(requested) || a.agentId.toLowerCase().includes(requested));
  if (!match) throw new Error(`Agent not found by agentName: ${agentName || cfg.defaultAgentName}`);
  return { agent: match, chatAppDataDir };
}

function formatTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p?.text || (p?.type ? `[${p.type}]` : ''))).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object') {
    try { return JSON.stringify(content); } catch { return String(content); }
  }
  return '';
}

function truncateText(text, maxChars) {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function listFilesRecursive(dir, maxFiles = 2000) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0 && out.length < maxFiles) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) out.push(full);
    }
  }
  return out;
}

const TOOLS = [
  {
    name: 'vcp_open_status',
    title: 'VCP 状态监控',
    description: '打开「VCP 状态监控」实时侧栏面板，查看本机 VCP 服务在线状态、白名单记忆库就绪情况、被动 Hook 双开关、收件箱与最近调用时间线。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional owning Antigravity conversation ID to bind the status pane.' },
        conversationTitle: { type: 'string', description: 'Optional human-readable title for the owning conversation.' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'VCP 状态监控' },
          { type: 'global', title: 'VCP 状态监控' },
        ],
      },
    },
  },
  {
    name: 'vcp_status_poll',
    title: 'Poll VCP Status',
    description: 'App-only live polling and action endpoint for the VCP Status MCP App.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['poll', 'clear_history', 'test_ping'], description: 'Optional UI action.' },
        conversationId: { type: 'string', description: 'Optional bound side-pane conversation ID heartbeat.' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'vcp_load_avatar_pack',
    title: 'Load Avatar Frames',
    description: 'App-only endpoint returning fallback portraits and chunked custom animation assets from assets/avatar_frames.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['idle', 'working', 'working_write', 'working_laptop', 'offline'] },
        offset: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 65536, maximum: 716800 },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'vcp_inbox_action',
    title: 'VCP Inbox Action',
    description: 'App-only inbox and passive-hook control endpoint for auto-forward toggle, default lock/routing, dispatch receipts, read marks, and hook switches.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'set_auto_forward',
            'begin_dispatch',
            'finish_dispatch',
            'mark_read',
            'hide_item',
            'set_default_conversation',
            'set_default_lock',
            'set_new_topic_policy',
            'set_topic_route',
            'register_conversation',
            'sync_conversations',
            'set_hook_config',
          ],
        },
        enabled: { type: 'boolean' },
        msgId: { type: 'string' },
        isAuto: { type: 'boolean' },
        ok: { type: 'boolean' },
        errorText: { type: 'string' },
        conversationId: { type: 'string' },
        conversationTitle: { type: 'string' },
        callerConversationId: { type: 'string' },
        callerConversationTitle: { type: 'string' },
        deliveredConversationId: { type: 'string' },
        deliveredConversationTitle: { type: 'string' },
        createdNew: { type: 'boolean' },
        policy: { type: 'string' },
        topicId: { type: 'string' },
        topicTitle: { type: 'string' },
        force: { type: 'boolean' },
        lock: { type: 'boolean' },
        locked: { type: 'boolean' },
        passiveRecall: { type: 'boolean' },
        passiveMetaThinking: { type: 'boolean' },
        associate: { type: 'boolean' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'vcp_list_agents',
    description: 'List all Agents in local VCPChat (read-only), including agentId, display name, topic count, and current active topicId.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'vcp_list_topics',
    description: 'List or search topics for a VCPChat Agent (read-only), sorted newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        agentName: { type: 'string', description: 'Agent display name (defaults to configured defaultAgentName or first available agent).' },
        agentId: { type: 'string', description: 'Optional exact agentId directory name.' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter on topic name or id.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max topics to return (default: 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_read_topic',
    description: 'Read recent messages from a VCPChat Agent topic history.json (strictly read-only; never modifies VCPChat files).',
    inputSchema: {
      type: 'object',
      properties: {
        agentName: { type: 'string', description: 'Agent display name (defaults to configured defaultAgentName or first available agent).' },
        agentId: { type: 'string', description: 'Optional exact agentId directory name.' },
        topicId: { type: 'string', description: 'Topic ID to read. If omitted, uses the agent current_topic_id.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Number of most recent messages to return (default: 10).' },
        maxCharsPerMsg: { type: 'integer', minimum: 200, maximum: 16000, description: 'Max characters per message (default: 2000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_list_diaries',
    description: 'List VCPToolBox dailynote notebooks, or list recent diary files inside a specific notebook (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        notebook: { type: 'string', description: 'Optional notebook folder name under dailynote.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max items to return (default: 30).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_search_diaries',
    description: 'Full-text case-insensitive keyword search across VCPToolBox dailynote files (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword or phrase.' },
        notebook: { type: 'string', description: 'Optional notebook subfolder to restrict search.' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 50, description: 'Max file matches to return (default: 15).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_memory_search',
    description: 'Semantic RiverMemo V5 read-only memory search over authorized VCP hot diary notebooks via POST /v1/memory/search using the isolated read-only token (never uses main VCP Key; unauthorized notebooks return HTTP 403). Supports SemanticGroup ::Group (useGroup, default true), ::Time dual-path + fresh-start supplement (timeAware, default true; isFreshStart), recentDiaries/timelineSummary optional indices with automatic HTTP 400 downgrade, conversation context, coreTags, associate co-occurrence, and metaThinking star-pool injection.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Semantic search query text.' },
        diaries: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 20,
          description: 'Optional list of authorized diary folder names (defaults to configured diaries from setup/hook_config).',
        },
        k: { type: 'integer', minimum: 1, maximum: 20, description: 'Max memory chunks to return (default: 5).' },
        maxCharsPerHit: { type: 'integer', minimum: 200, maximum: 12000, description: 'Max characters per hit snippet (default: 3000).' },
        conversation: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              content: { type: 'string' },
            },
            required: ['role', 'content'],
            additionalProperties: false,
          },
          description: 'Optional recent conversation context for RiverMemo shotgunHistory.',
        },
        coreTags: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 16,
          description: 'Optional 1-3 high-specificity ghost tags.',
        },
        associate: { type: 'boolean', description: 'Enable associative co-occurrence recall (default: false).' },
        useGroup: { type: 'boolean', description: 'Enable SemanticGroup ::Group query enhancement (default: true).' },
        timeAware: { type: 'boolean', description: 'Enable ::Time 80/20 semantic+time dual-path recall (default: true).' },
        isFreshStart: { type: 'boolean', description: 'Force fresh-conversation recent diary supplement when timeAware=true (default: false).' },
        recentLimit: { type: 'integer', minimum: 0, maximum: 10, description: 'Optional count (0-10) of recent authorized diary index entries to return.' },
        timelineAgent: { type: 'string', description: 'Optional VCPTimeLine agent name to return authorized monthly timeline summaries.' },
        metaThinking: {
          description: 'Enable meta-thinking star-pool injection: true or { pool, group }.',
          oneOf: [
            { type: 'boolean' },
            {
              type: 'object',
              properties: {
                pool: { type: 'string' },
                group: { type: 'boolean' },
              },
              additionalProperties: false,
            },
          ],
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_read_diary',
    description: 'Read a specific diary file under VCPToolBox dailynote (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        relativePath: { type: 'string', description: 'Path relative to dailynote root, e.g. "MyNotes/entry.txt".' },
        maxChars: { type: 'integer', minimum: 500, maximum: 50000, description: 'Max characters to return (default: 12000).' },
      },
      required: ['relativePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_bridge_list',
    description: 'Discover local plugins exported by VCPToolBridge via official get_vcp_manifests (lazy-loaded on demand; preserves official plugin metadata and command names).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional case-insensitive substring filter on plugin name, displayName, description, or command names.' },
        refresh: { type: 'boolean', description: 'Force refresh of cached VCPToolBridge manifests (default: false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_bridge_schema',
    description: 'Inspect the verbatim official VCPToolBridge manifest for a specific plugin, including description, pluginType, communication.timeout, capabilities.invocationCommands, and capabilities.contextMacros.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Exact plugin name from vcp_bridge_list.' },
        refresh: { type: 'boolean', description: 'Force refresh of cached VCPToolBridge manifests before lookup (default: false).' },
      },
      required: ['toolName'],
      additionalProperties: false,
    },
  },
  {
    name: 'vcp_bridge_exec',
    description: 'Execute a VCPToolBridge exported local plugin via official execute_vcp_tool protocol (passes through toolName/toolArgs or official call JSON verbatim; adapts result and preserves error text).',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Exact plugin name from vcp_bridge_list (mutually exclusive with call).' },
        toolArgs: { type: 'object', description: 'JSON argument object passed verbatim to the plugin (mutually exclusive with call).' },
        call: { type: 'object', description: 'Optional official HumanTool single-call JSON object (e.g. { name, arguments } or { function: { name, arguments } } or single-item tool_calls; mutually exclusive with toolName/toolArgs).' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 1800000, description: 'Optional timeout override in milliseconds; defaults to plugin communication.timeout or 60000ms.' },
      },
      additionalProperties: false,
    },
  },
];

function okResult(payload, brief) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: 'text', text }], _brief: brief };
}

function adaptBridgeExecResult(execRes) {
  const raw = execRes?.result;
  const brief = `${execRes?.toolName || 'bridge'} (${execRes?.elapsedMs || 1}ms)`;
  if (typeof raw === 'string') {
    return { content: [{ type: 'text', text: raw }], _brief: brief };
  }
  if (raw && typeof raw === 'object' && Array.isArray(raw.content)) {
    const blocks = [];
    for (const part of raw.content) {
      if (!part || typeof part !== 'object') {
        blocks.push({ type: 'text', text: String(part ?? '') });
        continue;
      }
      if (part.type === 'text') {
        blocks.push({ type: 'text', text: String(part.text ?? '') });
        continue;
      }
      if (part.type === 'image_url') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]*)$/.exec(url || '');
        if (match && (match[1].startsWith('image/') || match[1].startsWith('audio/'))) {
          blocks.push({
            type: match[1].startsWith('image/') ? 'image' : 'audio',
            mimeType: match[1],
            data: match[2].replace(/\s/g, ''),
          });
          continue;
        }
      }
      blocks.push({ type: 'text', text: JSON.stringify(part) });
    }
    return {
      content: blocks.length ? blocks : [{ type: 'text', text: JSON.stringify(raw, null, 2) }],
      _brief: brief,
    };
  }
  return okResult(raw ?? null, brief);
}

const P1_MEMORY_KEYS = ['useGroup', 'timeAware', 'isFreshStart', 'recentLimit', 'timelineAgent'];

function hasP1MemoryFields(body) {
  return Boolean(body && P1_MEMORY_KEYS.some((k) => Object.prototype.hasOwnProperty.call(body, k)));
}

function stripP1MemoryFields(body) {
  const next = { ...(body || {}) };
  for (const key of P1_MEMORY_KEYS) delete next[key];
  return next;
}

function buildMemorySearchBody(args = {}, diaries = [], k = 5, cfg = {}, hookCfg = {}) {
  const query = String(args.query || '').trim();
  const reqBody = {
    query,
    diaries,
    k,
    useGroup: typeof args.useGroup === 'boolean' ? args.useGroup : true,
    timeAware: typeof args.timeAware === 'boolean' ? args.timeAware : true,
  };
  if (typeof args.isFreshStart === 'boolean') {
    reqBody.isFreshStart = args.isFreshStart;
  }
  if (args.recentLimit !== undefined && Number.isFinite(Number(args.recentLimit))) {
    reqBody.recentLimit = Math.min(Math.max(Math.trunc(Number(args.recentLimit)), 0), 10);
  }
  if (typeof args.timelineAgent === 'string' && args.timelineAgent.trim()) {
    reqBody.timelineAgent = args.timelineAgent.trim().slice(0, 100);
  }
  if (typeof args.associate === 'boolean') {
    reqBody.associate = args.associate;
  }
  if (Array.isArray(args.coreTags) && args.coreTags.length > 0) {
    const cleanTags = args.coreTags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 16);
    if (cleanTags.length) reqBody.coreTags = cleanTags;
  }
  if (Array.isArray(args.conversation) && args.conversation.length > 0) {
    const conv = args.conversation
      .filter((m) => m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .map((m) => ({ role: m.role, content: m.content }));
    if (conv.length > 0) {
      const last = conv[conv.length - 1];
      if (last.role !== 'user' || last.content !== query) {
        conv.push({ role: 'user', content: query });
      }
      reqBody.conversation = conv.slice(-200);
    }
  }
  if (args.metaThinking === true) {
    reqBody.metaThinking = cfg.metaThinkingPool
      ? { pool: cfg.metaThinkingPool, group: hookCfg?.metaThinkingGroup !== false }
      : true;
  } else if (args.metaThinking && typeof args.metaThinking === 'object' && !Array.isArray(args.metaThinking)) {
    const mt = {};
    if (typeof args.metaThinking.pool === 'string' && args.metaThinking.pool.trim()) {
      mt.pool = args.metaThinking.pool.trim();
    } else if (cfg.metaThinkingPool) {
      mt.pool = cfg.metaThinkingPool;
    }
    if (typeof args.metaThinking.group === 'boolean') {
      mt.group = args.metaThinking.group;
    }
    reqBody.metaThinking = mt;
  }
  return reqBody;
}

async function postMemorySearchWithFallback(fetchFn, url, token, reqBody, timeoutMs = 15000) {
  const send = (payloadBody) => fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payloadBody),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let res = await send(reqBody);
  let downgradedFromP1 = false;
  if (res.status === 400 && hasP1MemoryFields(reqBody)) {
    res = await send(stripP1MemoryFields(reqBody));
    downgradedFromP1 = true;
  }
  return { res, downgradedFromP1 };
}

function describeToolTelemetry(name, args = {}) {
  const map = {
    vcp_memory_search: () => ({
      actionLabel: args.metaThinking ? '热库+星池检索' : '热库语义检索',
      summary: `${Array.isArray(args.diaries) && args.diaries.length ? `[${args.diaries.slice(0, 2).join(',')}${args.diaries.length > 2 ? `+${args.diaries.length - 2}` : ''}] ` : '[默认库] '}${String(args.query || '').slice(0, 46)}`,
    }),
    vcp_search_diaries: () => ({ actionLabel: '日记全文检索', summary: `${args.notebook ? `[${args.notebook}] ` : ''}${String(args.query || '').slice(0, 48)}` }),
    vcp_list_diaries: () => ({ actionLabel: '浏览日记本', summary: args.notebook ? `目录: ${args.notebook}` : '列出全部日记本' }),
    vcp_read_diary: () => ({ actionLabel: '读取日记原文', summary: String(args.relativePath || '').slice(0, 60) }),
    vcp_list_agents: () => ({ actionLabel: '枚举 VChat 角色', summary: '读取本地 Agents 列表' }),
    vcp_list_topics: () => ({ actionLabel: '查询话题列表', summary: `${args.agentName || args.agentId || '默认角色'}${args.query ? ` · ${args.query}` : ''}` }),
    vcp_read_topic: () => ({ actionLabel: '读取话题消息', summary: `${args.agentName || '默认角色'} · ${args.topicId || '当前活跃话题'}` }),
    vcp_bridge_list: () => ({ actionLabel: '发现 VCP 桥接工具', summary: args.query ? `筛选: ${String(args.query).slice(0, 48)}` : '拉取 VCPToolBridge 清单' }),
    vcp_bridge_schema: () => ({ actionLabel: '查看 VCP 工具说明', summary: String(args.toolName || '').slice(0, 60) }),
    vcp_bridge_exec: () => ({ actionLabel: '执行 VCP 桥接工具', summary: String(args.toolName || args.call?.name || args.call?.function?.name || 'call').slice(0, 60) }),
  };
  return map[name] ? map[name]() : { actionLabel: 'MCP 调用', summary: name };
}

async function executeBusinessTool(name, args = {}) {
  const cfg = readUserConfig();

  switch (name) {
    case 'vcp_list_agents': {
      const agents = loadAllAgents(cfg.chatAppDataDir).map(({ agentId, name: n, topicsCount, currentTopicId }) => ({
        agentId,
        name: n,
        topicsCount,
        currentTopicId,
      }));
      return okResult(
        {
          configured: Boolean(cfg.chatAppDataDir),
          appDataDir: cfg.chatAppDataDir || null,
          count: agents.length,
          agents,
        },
        `${agents.length} 个角色`
      );
    }
    case 'vcp_list_topics': {
      const { agent } = findAgent(cfg, args);
      const q = (args.query || '').trim().toLowerCase();
      const limit = Math.min(Math.max(Number(args.limit || 20), 1), 100);
      const topics = agent.topics
        .filter((t) => !q || String(t.name || '').toLowerCase().includes(q) || String(t.id || '').toLowerCase().includes(q))
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .slice(0, limit)
        .map((t) => ({
          id: t.id,
          name: t.name,
          createdAt: t.createdAt ? new Date(t.createdAt).toISOString() : null,
          unread: Boolean(t.unread),
          locked: Boolean(t.locked),
          isCurrent: t.id === agent.currentTopicId,
        }));
      return okResult(
        {
          agentId: agent.agentId,
          agentName: agent.name,
          currentTopicId: agent.currentTopicId,
          totalTopics: agent.topicsCount,
          returned: topics.length,
          topics,
        },
        `返回 ${topics.length} 个话题`
      );
    }
    case 'vcp_read_topic': {
      const { agent, chatAppDataDir } = findAgent(cfg, args);
      const topicId = args.topicId || agent.currentTopicId;
      if (!topicId) throw new Error(`No topicId provided and agent ${agent.name} has no current_topic_id.`);
      const historyPath = path.join(resolveSafe(path.join(chatAppDataDir, 'UserData', agent.agentId, 'topics'), topicId), 'history.json');
      if (!fs.existsSync(historyPath)) throw new Error(`Topic history not found: ${historyPath}`);
      const history = readJsonSafe(historyPath);
      if (!Array.isArray(history)) throw new Error('Unexpected history.json format (expected JSON array)');
      const limit = Math.min(Math.max(Number(args.limit || 10), 1), 50);
      const maxChars = Math.min(Math.max(Number(args.maxCharsPerMsg || 2000), 200), 16000);
      const topicMeta = agent.topics.find((t) => t.id === topicId);
      const messages = history.slice(-limit).map((m, idx) => ({
        index: history.length - Math.min(limit, history.length) + idx,
        role: m.role || 'unknown',
        name: m.name || m.agentName || null,
        timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : null,
        content: truncateText(formatTextContent(m.content), maxChars),
      }));
      return okResult(
        {
          agentId: agent.agentId,
          agentName: agent.name,
          topicId,
          topicName: topicMeta?.name || null,
          totalMessages: history.length,
          returned: messages.length,
          messages,
        },
        `读取 ${messages.length} 条消息`
      );
    }
    case 'vcp_list_diaries': {
      const dailynoteDir = requireDailynoteDir(cfg);
      const limit = Math.min(Math.max(Number(args.limit || 30), 1), 100);
      if (!args.notebook) {
        const notebooks = fs.readdirSync(dailynoteDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => {
            let entries = 0;
            try { entries = fs.readdirSync(path.join(dailynoteDir, d.name)).length; } catch {}
            return { notebook: d.name, entries };
          })
          .sort((a, b) => b.entries - a.entries)
          .slice(0, limit);
        return okResult({ dailynoteDir, count: notebooks.length, notebooks }, `${notebooks.length} 个日记本`);
      }
      const targetDir = resolveSafe(dailynoteDir, args.notebook);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        throw new Error(`Notebook directory not found: ${args.notebook}`);
      }
      const files = listFilesRecursive(targetDir, 1000)
        .map((full) => {
          const st = fs.statSync(full);
          return {
            relativePath: path.relative(dailynoteDir, full).replace(/\\/g, '/'),
            sizeBytes: st.size,
            modifiedAt: st.mtime.toISOString(),
            mtimeMs: st.mtimeMs,
          };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, limit)
        .map(({ mtimeMs, ...rest }) => rest);
      return okResult({ notebook: args.notebook, returned: files.length, files }, `${files.length} 篇日记`);
    }
    case 'vcp_search_diaries': {
      const dailynoteDir = requireDailynoteDir(cfg);
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query is required');
      const qLower = query.toLowerCase();
      const maxMatches = Math.min(Math.max(Number(args.maxMatches || 15), 1), 50);
      const root = args.notebook ? resolveSafe(dailynoteDir, args.notebook) : dailynoteDir;
      if (!fs.existsSync(root)) throw new Error(`Search directory not found: ${root}`);
      const matches = [];
      for (const file of listFilesRecursive(root, 3000).filter((f) => /\.(txt|md|json|log)$/i.test(f))) {
        if (matches.length >= maxMatches) break;
        const rel = path.relative(dailynoteDir, file).replace(/\\/g, '/');
        let text = '';
        try {
          if (fs.statSync(file).size > 2 * 1024 * 1024) continue;
          text = fs.readFileSync(file, 'utf8');
        } catch { continue; }
        const nameHit = rel.toLowerCase().includes(qLower);
        const idx = text.toLowerCase().indexOf(qLower);
        if (!nameHit && idx === -1) continue;
        const start = idx !== -1 ? Math.max(0, idx - 120) : 0;
        const end = idx !== -1 ? Math.min(text.length, idx + query.length + 240) : 240;
        matches.push({ relativePath: rel, matchedInFilename: nameHit, snippet: text.slice(start, end).replace(/\r?\n/g, ' ') });
      }
      return okResult({ query, notebook: args.notebook || null, matchCount: matches.length, matches }, `命中 ${matches.length} 处`);
    }
    case 'vcp_memory_search': {
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query is required');
      const hookCfg = hookConfigStore.readConfig();
      const fallbackDiaries = hookCfg.diaries.length > 0 ? hookCfg.diaries : cfg.defaultDiaries;
      const diaries = Array.isArray(args.diaries) && args.diaries.length > 0
        ? [...new Set(args.diaries.map((d) => String(d || '').trim()).filter(Boolean))]
        : [...fallbackDiaries];
      if (!diaries.length) {
        throw new Error("No default diaries configured. Pass 'diaries' explicitly or run 'node setup.cjs' to configure default diaries.");
      }
      const k = Math.min(Math.max(Number(args.k || 5), 1), 20);
      const maxChars = Math.min(Math.max(Number(args.maxCharsPerHit || 3000), 200), 12000);
      const reqBody = buildMemorySearchBody(args, diaries, k, cfg, hookCfg);

      const token = loadRiverMemoToken(cfg);
      if (!token) {
        throw new Error("RiverMemo read token unavailable. Run 'node setup.cjs' or set VCP_RIVERMEMO_TOKEN / VCP_RIVERMEMO_TOKEN_FILE.");
      }

      const t0 = Date.now();
      const { res, downgradedFromP1 } = await postMemorySearchWithFallback(
        fetch,
        `${cfg.vcpBaseUrl}/v1/memory/search`,
        token,
        reqBody,
        15000
      );
      if (!res.ok) {
        if (res.status === 401) throw new Error('RiverMemo auth failed (HTTP 401): isolated read token rejected.');
        if (res.status === 403) {
          const err = new Error(`RiverMemo permission denied (HTTP 403): requested diaries [${diaries.join(', ')}] or metaThinking star pool include unauthorized notebook(s).`);
          err.httpStatus = 403;
          throw err;
        }
        if (res.status === 503) throw new Error('RiverMemo unavailable (HTTP 503): VCPToolBox memory bridge is not ready.');
        throw new Error(`RiverMemo search failed (HTTP ${res.status}).`);
      }
      const payload = await res.json();
      const elapsedMs = Math.max(1, Date.now() - t0);
      const hits = (Array.isArray(payload?.direct) ? payload.direct : []).map((row, idx) => ({
        rank: row.rank || idx + 1,
        diary: row.diary || null,
        file: row.file || null,
        score: typeof row.score === 'number' ? row.score : null,
        scoreSource: row.scoreSource || 'retrieval',
        text: truncateText(String(row.text || ''), maxChars),
      }));
      const associated = (Array.isArray(payload?.associated) ? payload.associated : []).map((row, idx) => ({
        rank: row.rank || idx + 1,
        diary: row.diary || null,
        file: row.file || null,
        seedCount: typeof row.seedCount === 'number' ? row.seedCount : 1,
        text: truncateText(String(row.text || ''), maxChars),
      }));
      const metaFormula = typeof payload?.metaFormula === 'string' && payload.metaFormula.trim() ? payload.metaFormula.trim() : null;
      const recentDiaries = Array.isArray(payload?.recentDiaries) ? payload.recentDiaries : undefined;
      const timelineSummary = payload?.timelineSummary !== undefined ? payload.timelineSummary : undefined;
      const briefParts = [`命中 ${hits.length} 条`];
      if (associated.length > 0) briefParts.push(`联想 ${associated.length}`);
      if (metaFormula) briefParts.push('含星池');
      if (downgradedFromP1) briefParts.push('降级');
      const resultObj = {
        query,
        diaries,
        k,
        hitCount: hits.length,
        hits,
        associatedCount: associated.length,
        associated,
        metaFormula,
        elapsedMs,
      };
      if (recentDiaries !== undefined) resultObj.recentDiaries = recentDiaries;
      if (timelineSummary !== undefined) resultObj.timelineSummary = timelineSummary;
      if (downgradedFromP1) resultObj.downgradedFromP1 = true;
      return okResult(resultObj, briefParts.join(' · '));
    }
    case 'vcp_read_diary': {
      const dailynoteDir = requireDailynoteDir(cfg);
      const target = resolveSafe(dailynoteDir, args.relativePath);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`Diary file not found: ${args.relativePath}`);
      const content = fs.readFileSync(target, 'utf8');
      return okResult(truncateText(content, Math.min(Math.max(Number(args.maxChars || 12000), 500), 50000)), `${content.length} 字符`);
    }
    case 'vcp_bridge_list': {
      const list = await getToolBridge().listTools({ query: args.query, refresh: Boolean(args.refresh) });
      return okResult(list, `${list.returned}/${list.total} 个插件`);
    }
    case 'vcp_bridge_schema': {
      const schema = await getToolBridge().getSchema(args.toolName, { refresh: Boolean(args.refresh) });
      return okResult(schema, schema.plugin?.name || String(args.toolName || ''));
    }
    case 'vcp_bridge_exec': {
      const execRes = await getToolBridge().execTool({
        toolName: args.toolName,
        toolArgs: args.toolArgs,
        call: args.call,
        timeoutMs: args.timeoutMs,
      });
      return adaptBridgeExecResult(execRes);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function runInstrumentedBusinessTool(name, args = {}) {
  const act = telemetry.startActivity({ channel: 'MCP', tool: name, ...describeToolTelemetry(name, args) });
  try {
    const res = await executeBusinessTool(name, args);
    const brief = res._brief || '完成';
    delete res._brief;
    telemetry.finishActivity(act, { status: 'ok', resultBrief: brief });
    return res;
  } catch (err) {
    const is403 = err?.httpStatus === 403 || /HTTP 403/.test(String(err?.message || ''));
    telemetry.finishActivity(act, {
      status: is403 ? '403' : 'error',
      resultBrief: is403 ? '权限拦截 (403)' : String(err?.message || 'error').slice(0, 48),
    });
    throw err;
  }
}

function resolveMetaConversation(meta = null) {
  const raw = meta && typeof meta === 'object'
    ? (meta['antigravity.google/conversation_id'] || meta['com.google.antigravity/conversation_id'] || '')
    : '';
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || id.length < 4) return null;
  const known = inbox.readConfig().knownConversations || [];
  const match = known.find((c) => c.id === id);
  return {
    conversationId: id,
    conversationTitle: match?.title || id.slice(0, 8),
    authoritative: true,
  };
}

async function handleToolCall(name, args = {}, reqMeta = null) {
  const metaPane = resolveMetaConversation(reqMeta);
  if (metaPane?.conversationId) {
    inbox.recordPaneHeartbeat(metaPane.conversationId);
  }
  if (name === 'vcp_open_status') {
    const convId = (typeof args.conversationId === 'string' && args.conversationId.trim())
      || metaPane?.conversationId
      || '';
    const convTitle = (typeof args.conversationTitle === 'string' && args.conversationTitle.trim())
      || metaPane?.conversationTitle
      || '';
    if (convId) {
      try { inbox.registerConversation({ conversationId: convId, conversationTitle: convTitle }); } catch {}
    }
    try { await inbox.syncFromAntigravityServer({ pageSize: 15, timeoutMs: 800 }); } catch {}
    const snap = await statusMonitor.buildStatusSnapshot(telemetry);
    if (convId) {
      const refreshedKnown = snap?.inbox?.knownConversations || [];
      const match = refreshedKnown.find((c) => c.id === convId);
      snap.paneIdentity = {
        conversationId: convId,
        conversationTitle: match?.title || convTitle || convId.slice(0, 8),
        authoritative: Boolean(metaPane?.conversationId === convId || args.conversationId),
      };
    }
    const onlineSummary = snap.services.map((s) => `${s.name}(:${s.port})=${s.online ? `${s.latencyMs}ms` : 'OFFLINE'}`).join(', ');
    const grantsText = snap.authorizedCount != null ? `${snap.authorizedCount} 本` : '未配置';
    return {
      content: [{ type: 'text', text: `${snap.heroTitle} | 服务: ${onlineSummary} | 白名单记忆库: ${grantsText} | 最近调用: ${snap.recentCalls.length} 条` }],
      structuredContent: snap,
    };
  }
  if (name === 'vcp_status_poll') {
    const action = args.action || 'poll';
    const pollConvId = metaPane?.conversationId || (typeof args.conversationId === 'string' ? args.conversationId.trim() : '');
    if (pollConvId) {
      inbox.recordPaneHeartbeat(pollConvId);
    }
    if (action === 'clear_history') telemetry.clearActivityHistory();
    else if (action === 'test_ping') {
      pingToggle = !pingToggle;
      try {
        const cfg = readUserConfig();
        const hookCfg = hookConfigStore.readConfig();
        const probeDiaries = hookCfg.diaries.length > 0 ? hookCfg.diaries : cfg.defaultDiaries;
        if (pingToggle && probeDiaries.length > 0 && loadRiverMemoToken(cfg)) {
          await runInstrumentedBusinessTool('vcp_memory_search', { query: 'VCP 状态面板连通性探针', diaries: [probeDiaries[0]], k: 1 });
        } else if (cfg.dailynoteDir && fs.existsSync(cfg.dailynoteDir)) {
          await runInstrumentedBusinessTool('vcp_list_diaries', { limit: 10 });
        } else {
          await runInstrumentedBusinessTool('vcp_list_agents', {});
        }
      } catch {}
    }
    inbox.processPendingNewTopics().catch(() => {});
    const snap = await statusMonitor.buildStatusSnapshot(telemetry);
    if (metaPane?.conversationId) {
      const known = snap?.inbox?.knownConversations || [];
      const match = known.find((c) => c.id === metaPane.conversationId);
      snap.paneIdentity = {
        conversationId: metaPane.conversationId,
        conversationTitle: match?.title || metaPane.conversationTitle,
        authoritative: true,
      };
    }
    return { content: [{ type: 'text', text: snap.heroTitle }], structuredContent: snap };
  }
  if (name === 'vcp_load_avatar_pack') {
    const pack = statusMonitor.buildAvatarPackResponse(args);
    return { content: [{ type: 'text', text: `Avatar pack rev=${pack.rev}` }], structuredContent: pack };
  }
  if (name === 'vcp_inbox_action') {
    let actionResult = { ok: false };
    switch (args.action) {
      case 'set_auto_forward':
        actionResult = inbox.setAutoForward(args.enabled !== false);
        if (args.enabled !== false) inbox.processPendingNewTopics().catch(() => {});
        break;
      case 'begin_dispatch':
        actionResult = inbox.beginDispatch({
          msgId: args.msgId,
          isAuto: Boolean(args.isAuto),
          callerConversationId: args.callerConversationId || metaPane?.conversationId || '',
          callerConversationTitle: args.callerConversationTitle || metaPane?.conversationTitle || '',
        });
        break;
      case 'finish_dispatch':
        actionResult = inbox.finishDispatch({
          msgId: args.msgId,
          ok: args.ok !== false,
          errorText: args.errorText,
          deliveredConversationId: args.deliveredConversationId || metaPane?.conversationId || '',
          deliveredConversationTitle: args.deliveredConversationTitle || metaPane?.conversationTitle || '',
          createdNew: Boolean(args.createdNew),
          topicTitle: args.topicTitle || '',
        });
        if (actionResult?.autoRenameTitle && actionResult?.deliveredConversationId) {
          try {
            await inbox.renameConversationOnServer(
              actionResult.deliveredConversationId,
              actionResult.autoRenameTitle,
              { timeoutMs: 800 }
            );
          } catch {}
        }
        break;
      case 'mark_read':
        actionResult = inbox.markRead({ msgId: args.msgId });
        break;
      case 'hide_item':
        actionResult = inbox.hideItem({ msgId: args.msgId });
        break;
      case 'set_default_conversation':
        actionResult = inbox.setDefaultConversation({
          conversationId: args.conversationId || '',
          conversationTitle: args.conversationTitle || '',
          force: Boolean(args.force),
          lock: typeof args.lock === 'boolean' ? args.lock : undefined,
        });
        break;
      case 'set_default_lock':
        actionResult = inbox.setDefaultLock({ locked: Boolean(args.locked) });
        break;
      case 'set_new_topic_policy':
        actionResult = inbox.setNewTopicPolicy(args.policy);
        if (actionResult?.newTopicPolicy === 'new_window') inbox.processPendingNewTopics().catch(() => {});
        break;
      case 'set_topic_route':
        actionResult = inbox.setTopicRoute({
          topicId: args.topicId || '',
          conversationId: args.conversationId || '',
          conversationTitle: args.conversationTitle || '',
          topicTitle: args.topicTitle || '',
        });
        break;
      case 'register_conversation':
        actionResult = inbox.registerConversation({
          conversationId: args.conversationId || '',
          conversationTitle: args.conversationTitle || '',
        });
        break;
      case 'sync_conversations':
        actionResult = await inbox.syncFromAntigravityServer({ pageSize: 15, timeoutMs: 1200 });
        break;
      case 'set_hook_config': {
        const patch = {};
        if (typeof args.passiveRecall === 'boolean') patch.passiveRecall = args.passiveRecall;
        if (typeof args.passiveMetaThinking === 'boolean') patch.passiveMetaThinking = args.passiveMetaThinking;
        if (typeof args.associate === 'boolean') patch.associate = args.associate;
        actionResult = { ok: true, config: hookConfigStore.updateConfig(patch) };
        break;
      }
      default:
        throw new Error(`Unknown inbox action: ${args.action}`);
    }
    const snapshot = await statusMonitor.buildStatusSnapshot(telemetry);
    if (metaPane?.conversationId) {
      const known = snapshot?.inbox?.knownConversations || [];
      const match = known.find((c) => c.id === metaPane.conversationId);
      snapshot.paneIdentity = {
        conversationId: metaPane.conversationId,
        conversationTitle: match?.title || metaPane.conversationTitle,
        authoritative: true,
      };
    }
    return {
      content: [{ type: 'text', text: `Inbox ${args.action} ok` }],
      structuredContent: { actionResult, snapshot },
    };
  }
  return runInstrumentedBusinessTool(name, args);
}

async function main() {
  const server = new Server(
    { name: 'vcp-bridge', version: '2.1.0' },
    {
      capabilities: { tools: {}, resources: {} },
      instructions:
        'Use vcp_memory_search for semantic RiverMemo V5 search over authorized VCP diaries (supports useGroup/timeAware/isFreshStart/recentLimit/timelineAgent/conversation/coreTags/associate/metaThinking with automatic HTTP 400 downgrade), vcp_bridge_list/vcp_bridge_schema/vcp_bridge_exec for on-demand discovery and execution of VCPToolBridge exported local plugins, vcp_open_status to open the live VCP Status & Inbox side-pane app, vcp_search_diaries / vcp_list_diaries / vcp_read_diary for read-only literal diary access, and vcp_list_agents / vcp_list_topics / vcp_read_topic for read-only VCPChat inspection. Never modify VCPChat AppData or VCPToolBox dailynote files directly.',
    }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{
      uri: APP_RESOURCE_URI,
      name: 'VCP 状态监控',
      description: 'VCP 实时连接、被动 Hook 开关与收件箱监控面板（支持自定义序列帧/Spritesheet/GIF 热加载与分话题路由）',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    }],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params?.uri !== APP_RESOURCE_URI) throw new Error(`Unknown resource URI: ${request.params?.uri}`);
    if (!fs.existsSync(APP_HTML_PATH)) throw new Error(`MCP App HTML bundle missing at: ${APP_HTML_PATH}`);
    return {
      contents: [{ uri: APP_RESOURCE_URI, mimeType: 'text/html;profile=mcp-app', text: fs.readFileSync(APP_HTML_PATH, 'utf8'), _meta: { ui: { prefersBorder: false } } }],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      return await handleToolCall(request.params.name, request.params.arguments || {}, request?.params?._meta || null);
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err?.message || String(err)}` }], isError: true };
    }
  });

  await server.connect(new StdioServerTransport());

  setTimeout(() => { inbox.processPendingNewTopics().catch(() => {}); }, 1000).unref();
  setInterval(() => { inbox.processPendingNewTopics().catch(() => {}); }, 3000).unref();
}

module.exports = {
  TOOLS,
  P1_MEMORY_KEYS,
  hasP1MemoryFields,
  stripP1MemoryFields,
  buildMemorySearchBody,
  postMemorySearchWithFallback,
  adaptBridgeExecResult,
  executeBusinessTool,
  handleToolCall,
  setToolBridgeClient,
};

if (require.main === module) {
  main().catch((err) => {
    console.error('[vcp-bridge-mcp] fatal:', err);
    process.exit(1);
  });
}
