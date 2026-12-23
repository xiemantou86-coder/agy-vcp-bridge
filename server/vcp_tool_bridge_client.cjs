'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const { readUserConfig, loadVcpApiKey } = require('./vcp_config.cjs');

const DEFAULT_BASE_URL = 'http://127.0.0.1:6005';
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_MANIFEST_TIMEOUT_MS = 15000;
const DEFAULT_EXEC_TIMEOUT_MS = 60000;
const DEFAULT_INITIAL_RECEIPT_TIMEOUT_MS = 30000;
const MAX_STATUS_EVENTS = 50;

const runtimeRequire = createRequire(__filename);

function redactSecretText(text, secret) {
  let out = String(text ?? '').replace(/VCP_Key=[^&\s"'/]+/g, 'VCP_Key=<REDACTED>');
  if (typeof secret === 'string' && secret.length > 0) {
    out = out.split(secret).join('<REDACTED>');
  }
  return out;
}

function redactSecretValue(value, secret, depth = 0) {
  if (depth > 4) return '[MaxDepth]';
  if (typeof value === 'string') return redactSecretText(value, secret);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactSecretValue(item, secret, depth + 1));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = redactSecretValue(val, secret, depth + 1);
  }
  return out;
}

const isPending = (r) => /^(submitted|accepted|queued|pending|processing|running|in_progress)$/i.test(String(r?.status || '').trim());

function extractAsyncTaskId(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  if (typeof result.taskId !== 'string') return '';
  if (result.taskId.length === 0 || result.taskId.length > 256 || /\p{Cc}/u.test(result.taskId)) return '';
  return result.taskId.trim().length > 0 ? result.taskId : '';
}

function extractBusinessFailure(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const statusStr = typeof payload.status === 'string' ? payload.status.trim() : '';
  const hasFailedStatus = /^(error|fail|failed|failure|cancelled|canceled|rejected)$/i.test(statusStr);
  const hasFalseOk = payload.ok === false;
  const hasFalseSuccess = payload.success === false;
  const hasErrorStr = typeof payload.error === 'string' && payload.error.trim().length > 0;
  const hasErrorObj = Boolean(payload.error && typeof payload.error === 'object');
  const hasPluginErr = typeof payload.plugin_error === 'string' && payload.plugin_error.trim().length > 0;
  const hasPluginExecErr = typeof payload.plugin_execution_error === 'string' && payload.plugin_execution_error.trim().length > 0;

  if (!hasFailedStatus && !hasFalseOk && !hasFalseSuccess && !hasErrorStr && !hasErrorObj && !hasPluginErr && !hasPluginExecErr) {
    return null;
  }

  if (hasPluginErr) return payload.plugin_error.trim();
  if (hasPluginExecErr) return payload.plugin_execution_error.trim();
  if (hasErrorStr) return payload.error.trim();
  if (hasErrorObj) {
    if (typeof payload.error.message === 'string' && payload.error.message.trim()) {
      return payload.error.message.trim();
    }
    try {
      return JSON.stringify(payload.error);
    } catch {
      return 'structured error object';
    }
  }
  if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim();
  if (statusStr) return `status=${statusStr}`;
  if (hasFalseOk) return 'ok=false';
  return 'success=false';
}

function createBridgeError(message, details = {}, secret = '') {
  const err = new Error(redactSecretText(message, secret));
  err.code = details.code || 'VCP_BRIDGE_ERROR';
  err.outcome = details.outcome || 'failed';
  err.retryable = false;
  err.doNotRetry = true;
  if (details.phase !== undefined) err.phase = details.phase;
  if (details.requestId !== undefined) err.requestId = details.requestId;
  if (details.taskId !== undefined) err.taskId = details.taskId;
  if (details.initialReceipt !== undefined) err.initialReceipt = redactSecretValue(details.initialReceipt, secret);
  if (details.result !== undefined) err.result = redactSecretValue(details.result, secret);
  if (details.statusEvents !== undefined) err.statusEvents = details.statusEvents;
  return err;
}

function formatBridgeContext(phase, requestId, taskId) {
  const parts = [];
  if (phase) parts.push(`phase=${phase}`);
  if (requestId) parts.push(`requestId=${requestId}`);
  if (taskId) parts.push(`taskId=${taskId}`);
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

function buildBridgeWsUrl({ baseUrl, wsUrl, vcpKey } = {}) {
  if (typeof wsUrl === 'string' && wsUrl.trim()) {
    const parsed = new URL(wsUrl.trim());
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error(`Unsupported VCPToolBridge WebSocket protocol: ${parsed.protocol}`);
    }
    if (parsed.pathname.includes('/vcp-distributed-server/VCP_Key=')) {
      return parsed.toString();
    }
    if (!vcpKey) {
      throw new Error('VCPToolBridge vcpKey is required to build distributed WebSocket URL');
    }
    const cleanOrigin = `${parsed.protocol}//${parsed.host}`;
    return `${cleanOrigin}/vcp-distributed-server/VCP_Key=${vcpKey}`;
  }

  const rawBase = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  const parsed = new URL(rawBase);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Unsupported VCP baseUrl protocol: ${parsed.protocol}`);
  }
  if (!vcpKey) {
    throw new Error('VCPToolBridge vcpKey is required');
  }
  const wsOrigin = rawBase.replace(/^http/i, 'ws');
  return `${wsOrigin}/vcp-distributed-server/VCP_Key=${vcpKey}`;
}

function readVcpKeyFromOfficialTrustVault(toolboxRoot) {
  if (!toolboxRoot || typeof toolboxRoot !== 'string' || !toolboxRoot.trim()) return '';
  try {
    const root = path.resolve(toolboxRoot.trim());
    const { trustPaths } = runtimeRequire(path.join(root, 'modules', 'trustRuntime.js'));
    const { readLocalTrust } = runtimeRequire(path.join(root, 'modules', 'localTrustVault.js'));
    const vault = readLocalTrust(trustPaths(root));
    return typeof vault?.VCP_Key === 'string' ? vault.VCP_Key.trim() : '';
  } catch {
    return '';
  }
}

function resolveVcpKey(options = {}) {
  if (typeof options.vcpKey === 'string' && options.vcpKey.trim()) {
    return options.vcpKey.trim();
  }
  if (typeof options.keyResolver === 'function') {
    const resolved = String(options.keyResolver() || '').trim();
    if (resolved) return resolved;
  }
  const envKey = String(process.env.VCP_TOOL_BRIDGE_KEY || process.env.VCP_KEY || '').trim();
  if (envKey) return envKey;

  const userCfg = readUserConfig();
  if (userCfg.vcpToolBridgeKey) return userCfg.vcpToolBridgeKey;

  const toolboxRoot = options.toolboxRoot
    || process.env.VCP_TOOLBOX_ROOT
    || process.env.VCP_TOOLBOX_DIR
    || userCfg.vcpToolboxDir
    || '';
  const vaultKey = readVcpKeyFromOfficialTrustVault(toolboxRoot);
  if (vaultKey) return vaultKey;

  if (options.allowConfigEnvFallback !== false) {
    const configEnvKey = loadVcpApiKey(userCfg);
    if (configEnvKey) return configEnvKey;
  }

  throw new Error(
    'VCPToolBridge key unavailable: set VCP_TOOL_BRIDGE_KEY / VCP_KEY, configure vcpToolboxDir via setup.cjs, or ensure VCPToolBox local trust vault is accessible.'
  );
}

function extractCallToolName(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return '';
  if (Array.isArray(call.tool_calls) && call.tool_calls.length === 1) {
    return extractCallToolName(call.tool_calls[0]);
  }
  const fn = call.function && typeof call.function === 'object' ? call.function : call;
  if (typeof fn.name === 'string' && fn.name.trim()) {
    if (fn.name.trim() === 'vcptools') {
      let args = fn.arguments;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = null; }
      }
      if (args && typeof args === 'object' && typeof args.tool_name === 'string') {
        return args.tool_name.trim();
      }
    }
    return fn.name.trim();
  }
  return '';
}

function summarizePlugin(plugin) {
  const commands = Array.isArray(plugin?.capabilities?.invocationCommands)
    ? plugin.capabilities.invocationCommands.map((cmd) => (
      cmd?.commandIdentifier || cmd?.command || cmd?.invocation?.command || ''
    )).filter(Boolean)
    : [];
  const item = {
    name: plugin?.name || '',
    displayName: plugin?.displayName || plugin?.name || '',
    description: plugin?.description || '',
    version: plugin?.version || '1.0.0',
    pluginType: plugin?.pluginType || null,
    commandCount: commands.length,
    commands,
  };
  if (plugin?.agentCallable === false) item.agentCallable = false;
  if (plugin?.communication && typeof plugin.communication === 'object') {
    item.communication = plugin.communication;
  }
  if (Array.isArray(plugin?.capabilities?.contextMacros)) {
    item.contextMacroCount = plugin.capabilities.contextMacros.length;
  }
  return item;
}

function createVcpToolBridgeClient(options = {}) {
  const WebSocketCtor = options.WebSocketImpl || globalThis.WebSocket;
  const connectTimeoutMs = Number.isInteger(options.connectTimeoutMs) && options.connectTimeoutMs > 0
    ? options.connectTimeoutMs
    : DEFAULT_CONNECT_TIMEOUT_MS;
  const manifestTimeoutMs = Number.isInteger(options.manifestTimeoutMs) && options.manifestTimeoutMs > 0
    ? options.manifestTimeoutMs
    : DEFAULT_MANIFEST_TIMEOUT_MS;
  const defaultExecTimeoutMs = Number.isInteger(options.defaultExecTimeoutMs) && options.defaultExecTimeoutMs > 0
    ? options.defaultExecTimeoutMs
    : DEFAULT_EXEC_TIMEOUT_MS;
  const initialReceiptTimeoutMs = Number.isInteger(options.initialReceiptTimeoutMs) && options.initialReceiptTimeoutMs > 0
    ? options.initialReceiptTimeoutMs
    : DEFAULT_INITIAL_RECEIPT_TIMEOUT_MS;
  const defaultAsyncTimeoutMs = Number.isInteger(options.defaultAsyncTimeoutMs) && options.defaultAsyncTimeoutMs > 0
    ? options.defaultAsyncTimeoutMs
    : defaultExecTimeoutMs;

  let ws = null;
  let connectPromise = null;
  let activeKey = '';
  let serverMeta = null;
  let manifestCache = null;
  const pendingByRequestId = new Map();
  const pendingByTaskId = new Map();

  function cleanupEntry(entry) {
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.requestId && pendingByRequestId.get(entry.requestId) === entry) {
      pendingByRequestId.delete(entry.requestId);
    }
    if (entry.taskId && pendingByTaskId.get(entry.taskId) === entry) {
      pendingByTaskId.delete(entry.taskId);
    }
  }

  function rejectUnknownExec(entry, code, reason) {
    const ctx = formatBridgeContext(entry.phase, entry.requestId, entry.taskId);
    entry.reject(createBridgeError(
      `VCPToolBridge outcome=unknown (do not auto-retry): ${reason}${ctx}`,
      {
        code,
        outcome: 'unknown',
        phase: entry.phase,
        requestId: entry.requestId,
        taskId: entry.taskId || null,
        initialReceipt: entry.initialReceipt,
        statusEvents: entry.statusEvents.slice(),
      },
      activeKey,
    ));
  }

  function failAllPending(reason, { closedByClient = false } = {}) {
    const safeReason = redactSecretText(reason || 'VCPToolBridge WebSocket disconnected', activeKey);
    const entries = new Set([...pendingByRequestId.values(), ...pendingByTaskId.values()]);
    pendingByRequestId.clear();
    pendingByTaskId.clear();
    for (const entry of entries) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.kind === 'exec') {
        rejectUnknownExec(
          entry,
          closedByClient ? 'VCP_BRIDGE_CLIENT_CLOSED_UNKNOWN' : 'VCP_BRIDGE_DISCONNECTED_UNKNOWN',
          safeReason,
        );
      } else {
        entry.reject(new Error(safeReason));
      }
    }
  }

  function handleToolStatus(data) {
    const statusTaskId = data?.job_id || data?.taskId;
    if (!statusTaskId || !pendingByTaskId.has(statusTaskId)) return;
    const entry = pendingByTaskId.get(statusTaskId);
    const safeData = redactSecretValue(data, activeKey);
    if (entry.statusEvents.length < MAX_STATUS_EVENTS) {
      entry.statusEvents.push(safeData);
    }
    if (typeof entry.onStatus === 'function') {
      try {
        entry.onStatus(safeData);
      } catch { /* ignore listener errors */ }
    }
  }

  function handleExecResult(msgData) {
    const incomingId = msgData?.requestId;
    if (!incomingId) return;

    const taskMatchedEntry = pendingByTaskId.get(incomingId) || null;
    const entry = taskMatchedEntry || pendingByRequestId.get(incomingId);
    if (!entry || entry.kind !== 'exec') return;

    const elapsedMs = Math.max(1, Date.now() - entry.startedAt);

    if (entry.phase === 'awaiting_async_result') {
      if (!taskMatchedEntry) {
        // Mirrors official VCPToolBridge duplicate-taskId collision error sent to previous.requestId.
        if (msgData?.status === 'error') {
          cleanupEntry(entry);
          const errText = msgData?.error || 'VCPToolBridge async task failed';
          const ctx = formatBridgeContext(entry.phase, entry.requestId, entry.taskId);
          entry.reject(createBridgeError(
            `VCPToolBridge business failure (do not auto-retry): ${errText}${ctx}`,
            {
              code: 'VCP_BRIDGE_TOOL_ERROR',
              outcome: 'failed',
              phase: entry.phase,
              requestId: entry.requestId,
              taskId: entry.taskId,
              initialReceipt: entry.initialReceipt,
              statusEvents: entry.statusEvents.slice(),
            },
            activeKey,
          ));
        }
        return;
      }

      const r = msgData.result;
      if (msgData.status === 'success' && r?.taskId && r.taskId !== entry.taskId) return;
      if (msgData.status === 'success' && !extractBusinessFailure(r) &&
          (r == null || r === '' || isPending(r) || (typeof r === 'object' && Object.keys(r).every((k) => k === 'taskId')))) return;
      cleanupEntry(entry);
      if (msgData?.status !== 'success') {
        const errText = msgData?.error || 'VCPToolBridge async tool execution failed';
        const ctx = formatBridgeContext(entry.phase, entry.requestId, entry.taskId);
        entry.reject(createBridgeError(
          `VCPToolBridge business failure (do not auto-retry): ${errText}${ctx}`,
          {
            code: 'VCP_BRIDGE_TOOL_ERROR',
            outcome: 'failed',
            phase: entry.phase,
            requestId: entry.requestId,
            taskId: entry.taskId,
            initialReceipt: entry.initialReceipt,
            statusEvents: entry.statusEvents.slice(),
          },
          activeKey,
        ));
        return;
      }

      const bizFailure = extractBusinessFailure(msgData.result);
      if (bizFailure) {
        const ctx = formatBridgeContext(entry.phase, entry.requestId, entry.taskId);
        entry.reject(createBridgeError(
          `VCPToolBridge business failure (do not auto-retry): ${bizFailure}${ctx}`,
          {
            code: 'VCP_BRIDGE_BUSINESS_FAILURE',
            outcome: 'failed',
            phase: entry.phase,
            requestId: entry.requestId,
            taskId: entry.taskId,
            initialReceipt: entry.initialReceipt,
            result: msgData.result,
            statusEvents: entry.statusEvents.slice(),
          },
          activeKey,
        ));
        return;
      }

      entry.resolve({
        toolName: entry.toolName || null,
        status: 'success',
        mode: 'async',
        requestId: entry.requestId,
        taskId: entry.taskId,
        initialReceipt: entry.initialReceipt,
        result: msgData.result,
        statusEvents: entry.statusEvents.slice(),
        elapsedMs,
      });
      return;
    }

    // Stage 1: awaiting_initial_receipt matched by original requestId.
    if (msgData?.status !== 'success') {
      cleanupEntry(entry);
      const errText = msgData?.error || 'VCPToolBridge tool execution failed';
      const ctx = formatBridgeContext(entry.phase, entry.requestId, null);
      entry.reject(createBridgeError(
        `VCPToolBridge business failure (do not auto-retry): ${errText}${ctx}`,
        {
          code: 'VCP_BRIDGE_TOOL_ERROR',
          outcome: 'failed',
          phase: entry.phase,
          requestId: entry.requestId,
          taskId: null,
        },
        activeKey,
      ));
      return;
    }

    const taskId = extractAsyncTaskId(msgData.result);
    const bizFailure = extractBusinessFailure(msgData.result);
    if (bizFailure || !taskId || taskId === entry.requestId) {
      cleanupEntry(entry);
      if (bizFailure) {
        const ctx = formatBridgeContext(entry.phase, entry.requestId, taskId || null);
        entry.reject(createBridgeError(
          `VCPToolBridge business failure (do not auto-retry): ${bizFailure}${ctx}`,
          {
            code: 'VCP_BRIDGE_BUSINESS_FAILURE',
            outcome: 'failed',
            phase: entry.phase,
            requestId: entry.requestId,
            taskId: taskId || null,
            result: msgData.result,
          },
          activeKey,
        ));
        return;
      }
      if (isPending(msgData.result) || msgData.result?.taskId != null) {
        return rejectUnknownExec(entry, 'VCP_BRIDGE_INVALID_RECEIPT', 'missing or invalid taskId');
      }
      entry.resolve({
        toolName: entry.toolName || null,
        status: 'success',
        mode: 'sync',
        requestId: entry.requestId,
        result: msgData.result,
        elapsedMs,
      });
      return;
    }

    // Async Stage 1 receipt carrying taskId.
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (pendingByTaskId.has(taskId)) {
      const existing = pendingByTaskId.get(taskId);
      cleanupEntry(existing);
      cleanupEntry(entry);
      const reason = 'VCP 异步任务 ID 重复，无法确定结果归属';
      existing.reject(createBridgeError(
        `VCPToolBridge business failure (do not auto-retry): ${reason}${formatBridgeContext('awaiting_async_result', existing.requestId, taskId)}`,
        {
          code: 'VCP_BRIDGE_TASK_ID_COLLISION',
          outcome: 'failed',
          phase: 'awaiting_async_result',
          requestId: existing.requestId,
          taskId,
          initialReceipt: existing.initialReceipt,
          statusEvents: existing.statusEvents.slice(),
        },
        activeKey,
      ));
      entry.reject(createBridgeError(
        `VCPToolBridge business failure (do not auto-retry): ${reason}${formatBridgeContext('awaiting_async_result', entry.requestId, taskId)}`,
        {
          code: 'VCP_BRIDGE_TASK_ID_COLLISION',
          outcome: 'failed',
          phase: 'awaiting_async_result',
          requestId: entry.requestId,
          taskId,
          initialReceipt: msgData.result,
          statusEvents: [],
        },
        activeKey,
      ));
      return;
    }

    if (entry.waitForAsync === false) {
      cleanupEntry(entry);
      entry.resolve({
        toolName: entry.toolName || null,
        status: 'accepted',
        mode: 'async',
        requestId: entry.requestId,
        taskId,
        initialReceipt: msgData.result,
        result: msgData.result,
        elapsedMs,
      });
      return;
    }

    // Transition synchronously to Stage 2 while keeping entry indexed by requestId for server collision errors.
    entry.phase = 'awaiting_async_result';
    entry.taskId = taskId;
    entry.initialReceipt = msgData.result;
    pendingByTaskId.set(taskId, entry);
    entry.timer = setTimeout(() => {
      cleanupEntry(entry);
      rejectUnknownExec(
        entry,
        'VCP_BRIDGE_TIMEOUT_UNKNOWN',
        `async tool result timed out after ${entry.asyncTimeoutMs}ms`,
      );
    }, entry.asyncTimeoutMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  function handleIncomingText(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'connection_ack' && msg.data) {
      serverMeta = {
        serverId: msg.data.serverId || null,
        clientId: msg.data.clientId || null,
        capabilities: msg.data.capabilities || null,
      };
      return;
    }

    if (msg.type === 'vcp_tool_status') {
      handleToolStatus(msg.data);
      return;
    }

    if (msg.type === 'vcp_tool_result') {
      handleExecResult(msg.data);
      return;
    }

    const requestId = msg.data?.requestId;
    if (!requestId || !pendingByRequestId.has(requestId)) return;
    const entry = pendingByRequestId.get(requestId);
    if (entry.kind !== 'manifest') return;
    if (entry.expectedType && msg.type !== entry.expectedType) return;

    cleanupEntry(entry);
    if (msg.type === 'vcp_manifest_response') {
      entry.resolve(msg.data || {});
      return;
    }
    entry.resolve(msg.data);
  }

  function decodeMessageData(raw) {
    if (typeof raw === 'string') return raw;
    if (Buffer.isBuffer(raw)) return raw.toString('utf8');
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
    if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
    return String(raw ?? '');
  }

  function attachSocketListeners(socket, { onOpen, onError, onClose, onMessage }) {
    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', () => onOpen());
      socket.addEventListener('message', (ev) => onMessage(decodeMessageData(ev?.data)));
      socket.addEventListener('error', (ev) => onError(ev?.error || new Error(ev?.message || 'WebSocket error')));
      socket.addEventListener('close', (ev) => onClose(ev?.code, ev?.reason));
      return;
    }
    socket.on('open', () => onOpen());
    socket.on('message', (data) => onMessage(decodeMessageData(data)));
    socket.on('error', (err) => onError(err));
    socket.on('close', (code, reason) => onClose(code, reason));
  }

  async function ensureConnected() {
    if (ws && ws.readyState === 1) return ws;
    if (connectPromise) return connectPromise;
    if (typeof WebSocketCtor !== 'function') {
      throw new Error('WebSocket implementation is unavailable in this Node runtime.');
    }

    const userCfg = readUserConfig();
    const vcpKey = resolveVcpKey(options);
    activeKey = vcpKey;
    const url = buildBridgeWsUrl({
      baseUrl: options.baseUrl || userCfg.vcpBaseUrl || DEFAULT_BASE_URL,
      wsUrl: options.wsUrl || userCfg.vcpToolBridgeWsUrl || '',
      vcpKey,
    });

    connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      let socket;
      try {
        socket = new WebSocketCtor(url);
      } catch (err) {
        connectPromise = null;
        reject(new Error(redactSecretText(err?.message || 'Failed to create WebSocket', vcpKey)));
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        connectPromise = null;
        try { socket.close(); } catch { /* ignore close error */ }
        reject(new Error(`VCPToolBridge WebSocket connect timed out after ${connectTimeoutMs}ms`));
      }, connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      attachSocketListeners(socket, {
        onOpen() {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ws = socket;
          connectPromise = null;
          resolve(socket);
        },
        onMessage(text) {
          handleIncomingText(text);
        },
        onError(err) {
          const safeMsg = redactSecretText(err?.message || 'VCPToolBridge WebSocket connection error', vcpKey);
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            connectPromise = null;
            reject(new Error(safeMsg));
            return;
          }
          if (ws === socket) ws = null;
          failAllPending(safeMsg);
        },
        onClose(code, reason) {
          const detail = reason ? ` (${decodeMessageData(reason)})` : '';
          const closeMsg = `VCPToolBridge WebSocket closed: code=${code ?? 'unknown'}${detail}`;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            connectPromise = null;
            reject(new Error(redactSecretText(closeMsg, vcpKey)));
            return;
          }
          if (ws === socket) ws = null;
          failAllPending(closeMsg);
        },
      });
    });

    return connectPromise;
  }

  async function sendManifestRequest(timeoutMs) {
    const socket = await ensureConnected();
    const requestId = crypto.randomUUID();
    const payload = { type: 'get_vcp_manifests', data: { requestId } };

    return new Promise((resolve, reject) => {
      const entry = {
        kind: 'manifest',
        requestId,
        expectedType: 'vcp_manifest_response',
        resolve,
        reject,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        cleanupEntry(entry);
        reject(new Error(`VCPToolBridge request "get_vcp_manifests" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();

      pendingByRequestId.set(requestId, entry);

      try {
        socket.send(JSON.stringify(payload));
      } catch (err) {
        cleanupEntry(entry);
        reject(new Error(redactSecretText(err?.message || 'Failed to send WebSocket message', activeKey)));
      }
    });
  }

  async function sendExecRequest(data, execMeta) {
    const socket = await ensureConnected();
    const requestId = crypto.randomUUID();
    const payload = { type: 'execute_vcp_tool', data: { ...data, requestId } };
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      const entry = {
        kind: 'exec',
        phase: 'awaiting_initial_receipt',
        requestId,
        taskId: null,
        toolName: execMeta.toolName,
        waitForAsync: execMeta.waitForAsync,
        asyncTimeoutMs: execMeta.asyncTimeoutMs,
        onStatus: execMeta.onStatus,
        initialReceipt: null,
        statusEvents: [],
        startedAt,
        resolve,
        reject,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        cleanupEntry(entry);
        rejectUnknownExec(
          entry,
          'VCP_BRIDGE_TIMEOUT_UNKNOWN',
          `initial receipt timed out after ${execMeta.initialTimeoutMs}ms`,
        );
      }, execMeta.initialTimeoutMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();

      pendingByRequestId.set(requestId, entry);

      try {
        socket.send(JSON.stringify(payload));
      } catch (err) {
        cleanupEntry(entry);
        rejectUnknownExec(
          entry,
          'VCP_BRIDGE_DISCONNECTED_UNKNOWN',
          err?.message || 'Failed to send WebSocket message',
        );
      }
    });
  }

  async function getManifests({ refresh = false, timeoutMs } = {}) {
    if (!refresh && manifestCache) return manifestCache;
    const effectiveTimeout = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : manifestTimeoutMs;
    const data = await sendManifestRequest(effectiveTimeout);
    manifestCache = {
      plugins: Array.isArray(data?.plugins) ? data.plugins : [],
      features: Array.isArray(data?.features) ? data.features : [],
      vcpVersion: data?.vcpVersion || null,
      fetchedAt: Date.now(),
    };
    return manifestCache;
  }

  async function listTools({ query, refresh = false, timeoutMs } = {}) {
    const manifest = await getManifests({ refresh: Boolean(refresh), timeoutMs });
    const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const filtered = manifest.plugins.filter((plugin) => {
      if (!q) return true;
      const haystack = [
        plugin?.name,
        plugin?.displayName,
        plugin?.description,
        ...(Array.isArray(plugin?.capabilities?.invocationCommands)
          ? plugin.capabilities.invocationCommands.flatMap((c) => [c?.commandIdentifier, c?.command, c?.description])
          : []),
      ].filter(Boolean).join(' ').toLowerCase();
      return haystack.includes(q);
    });
    return {
      vcpVersion: manifest.vcpVersion,
      features: manifest.features,
      total: manifest.plugins.length,
      returned: filtered.length,
      plugins: filtered.map(summarizePlugin),
    };
  }

  async function getSchema(toolName, { refresh = false, timeoutMs } = {}) {
    const name = typeof toolName === 'string' ? toolName.trim() : '';
    if (!name) throw new Error('toolName is required');
    const manifest = await getManifests({ refresh: Boolean(refresh), timeoutMs });
    const plugin = manifest.plugins.find((p) => p?.name === name);
    if (!plugin) {
      throw new Error(`VCPToolBridge plugin not found: ${name}`);
    }
    return {
      vcpVersion: manifest.vcpVersion,
      features: manifest.features,
      plugin,
    };
  }

  async function execTool(args = {}) {
    const hasCall = Object.prototype.hasOwnProperty.call(args, 'call') && args.call !== undefined;
    const hasToolName = typeof args.toolName === 'string' && args.toolName.trim().length > 0;
    const hasToolArgs = Object.prototype.hasOwnProperty.call(args, 'toolArgs') && args.toolArgs !== undefined;

    if (hasCall && (hasToolName || hasToolArgs)) {
      throw new Error('Ambiguous bridge call: use call or toolName/toolArgs.');
    }
    if (!hasCall && !hasToolName) {
      throw new Error('toolName or call is required');
    }

    const manifest = await getManifests({ refresh: false });
    const resolvedName = hasCall ? extractCallToolName(args.call) : args.toolName.trim();
    const pluginManifest = resolvedName ? manifest.plugins.find((p) => p?.name === resolvedName) : null;
    const manifestTimeout = pluginManifest?.communication?.timeout;
    const declaredTimeout = Number.isSafeInteger(manifestTimeout) && manifestTimeout > 0 ? manifestTimeout : null;
    const explicitTimeout = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : null;
    const isDeclaredAsync = pluginManifest?.pluginType === 'asynchronous';

    const initialTimeoutMs = Number.isInteger(args.initialTimeoutMs) && args.initialTimeoutMs > 0
      ? args.initialTimeoutMs
      : (isDeclaredAsync
        ? (explicitTimeout ? Math.min(explicitTimeout, initialReceiptTimeoutMs) : initialReceiptTimeoutMs)
        : (explicitTimeout || declaredTimeout || defaultExecTimeoutMs));
    const asyncTimeoutMs = Number.isInteger(args.asyncTimeoutMs) && args.asyncTimeoutMs > 0
      ? args.asyncTimeoutMs
      : (explicitTimeout || declaredTimeout || defaultAsyncTimeoutMs);

    let data;
    if (hasCall) {
      data = { call: args.call };
    } else {
      const toolArgs = args.toolArgs === undefined ? {} : args.toolArgs;
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        throw new Error('toolArgs must be a JSON object');
      }
      if (manifest.features.includes('functionCall')) {
        data = { call: { name: resolvedName, arguments: toolArgs } };
      } else {
        data = { toolName: resolvedName, toolArgs };
      }
    }

    return sendExecRequest(data, {
      toolName: resolvedName || null,
      waitForAsync: args.waitForAsync !== false,
      initialTimeoutMs,
      asyncTimeoutMs,
      onStatus: typeof args.onStatus === 'function' ? args.onStatus : null,
    });
  }

  function close() {
    failAllPending('VCPToolBridge client closed', { closedByClient: true });
    manifestCache = null;
    serverMeta = null;
    connectPromise = null;
    if (ws) {
      const current = ws;
      ws = null;
      try { current.close(1000, 'client_close'); } catch { /* ignore close error */ }
    }
  }

  return {
    getManifests,
    listTools,
    getSchema,
    execTool,
    close,
    getServerMeta: () => serverMeta,
    isConnected: () => Boolean(ws && ws.readyState === 1),
  };
}

module.exports = {
  buildBridgeWsUrl,
  resolveVcpKey,
  redactSecretText,
  extractAsyncTaskId,
  extractBusinessFailure,
  createVcpToolBridgeClient,
};
