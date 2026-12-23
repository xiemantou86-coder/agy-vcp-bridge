'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const CLIENT_PATH = process.env.VCP_TOOL_BRIDGE_CLIENT_PATH
  ? path.resolve(process.env.VCP_TOOL_BRIDGE_CLIENT_PATH)
  : path.resolve(__dirname, '..', 'server', 'vcp_tool_bridge_client.cjs');

const {
  createVcpToolBridgeClient,
  buildBridgeWsUrl,
  redactSecretText,
} = require(CLIENT_PATH);

const { adaptBridgeExecResult } = require('../server/vcp_bridge_mcp.cjs');

function createMockSocketHarness({
  features = ['functionCall'],
  plugins = [],
  onExecute = null,
} = {}) {
  const sockets = [];
  const sent = [];

  class MockWebSocket extends EventEmitter {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = 0;
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => {
        if (this.closed) return;
        this.readyState = 1;
        this.emit('open');
        this.receive({
          type: 'connection_ack',
          data: { serverId: 'dist-mock', clientId: 'mock-client', capabilities: features },
        });
      });
    }

    send(raw) {
      const msg = JSON.parse(raw);
      sent.push(msg);
      if (msg.type === 'get_vcp_manifests') {
        queueMicrotask(() => {
          if (this.closed) return;
          this.receive({
            type: 'vcp_manifest_response',
            data: {
              requestId: msg.data.requestId,
              plugins,
              features,
              vcpVersion: '1.0.0',
            },
          });
        });
        return;
      }
      if (msg.type === 'execute_vcp_tool' && typeof onExecute === 'function') {
        queueMicrotask(() => onExecute(this, msg));
      }
    }

    receive(packet) {
      if (this.closed) return;
      this.emit('message', JSON.stringify(packet));
    }

    close(code = 1000, reason = '') {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.emit('close', code, reason);
    }

    crash(code = 1006, reason = 'mock_drop') {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.emit('close', code, reason);
    }
  }

  return {
    WebSocketImpl: MockWebSocket,
    sockets,
    sent,
    execSentCount: () => sent.filter((m) => m.type === 'execute_vcp_tool').length,
  };
}

function makePlugin(name, overrides = {}) {
  return {
    name,
    displayName: name,
    description: `${name} plugin`,
    version: '1.0.0',
    pluginType: 'synchronous',
    capabilities: { invocationCommands: [{ command: 'Run', description: 'run' }] },
    ...overrides,
  };
}

function createClient(harness, options = {}) {
  return createVcpToolBridgeClient({
    baseUrl: 'http://127.0.0.1:6005',
    vcpKey: 'TEST_SECRET_KEY_123456',
    WebSocketImpl: harness.WebSocketImpl,
    ...options,
  });
}

test('1. sync success compatibility (functionCall mode and legacy toolName/toolArgs fallback)', async () => {
  const h1 = createMockSocketHarness({
    features: ['functionCall'],
    plugins: [makePlugin('SciCalculator')],
    onExecute(sock, msg) {
      assert.deepEqual(msg.data.call, { name: 'SciCalculator', arguments: { expression: 'sqrt(81)' } });
      assert.equal(Object.hasOwn(msg.data, 'toolName'), false);
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: '9' },
      });
    },
  });
  const c1 = createClient(h1);
  const r1 = await c1.execTool({ toolName: 'SciCalculator', toolArgs: { expression: 'sqrt(81)' } });
  assert.equal(r1.status, 'success');
  assert.equal(r1.mode, 'sync');
  assert.equal(r1.toolName, 'SciCalculator');
  assert.equal(r1.result, '9');
  assert.ok(r1.requestId);
  assert.ok(r1.elapsedMs >= 1);
  c1.close();

  const h2 = createMockSocketHarness({
    features: [],
    plugins: [makePlugin('LegacyCalc')],
    onExecute(sock, msg) {
      assert.equal(msg.data.toolName, 'LegacyCalc');
      assert.deepEqual(msg.data.toolArgs, { x: 1 });
      assert.equal(Object.hasOwn(msg.data, 'call'), false);
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { status: 'ok', value: 42, error: null } },
      });
    },
  });
  const c2 = createClient(h2);
  const r2 = await c2.execTool({ toolName: 'LegacyCalc', toolArgs: { x: 1 } });
  assert.equal(r2.status, 'success');
  assert.equal(r2.mode, 'sync');
  assert.deepEqual(r2.result, { status: 'ok', value: 42, error: null });
  c2.close();
});

test('2. sync server error and sync structured business failure reject without retry', async () => {
  const h1 = createMockSocketHarness({
    plugins: [makePlugin('SyncErr')],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'error', error: 'boom_sync' },
      });
    },
  });
  const c1 = createClient(h1);
  await assert.rejects(
    () => c1.execTool({ toolName: 'SyncErr', toolArgs: {} }),
    (err) => {
      assert.equal(err.outcome, 'failed');
      assert.equal(err.retryable, false);
      assert.match(err.message, /boom_sync/);
      return true;
    },
  );
  assert.equal(h1.execSentCount(), 1);
  c1.close();

  const h2 = createMockSocketHarness({
    plugins: [makePlugin('SyncBizFail')],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: {
          requestId: msg.data.requestId,
          status: 'success',
          result: { status: 'error', error: 'bad input payload' },
        },
      });
    },
  });
  const c2 = createClient(h2);
  await assert.rejects(
    () => c2.execTool({ toolName: 'SyncBizFail', toolArgs: {} }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_BUSINESS_FAILURE');
      assert.equal(err.outcome, 'failed');
      assert.equal(err.retryable, false);
      assert.match(err.message, /business failure/i);
      assert.match(err.message, /bad input payload/);
      return true;
    },
  );
  assert.equal(h2.execSentCount(), 1);
  c2.close();
});

test('3. async two-stage success: requestId receipt, vcp_tool_status progress, taskId terminal result', async () => {
  const seenStatuses = [];
  const h = createMockSocketHarness({
    plugins: [makePlugin('RenderJob', { pluginType: 'asynchronous', communication: { timeout: 5000 } })],
    onExecute(sock, msg) {
      const reqId = msg.data.requestId;
      sock.receive({
        type: 'vcp_tool_result',
        data: {
          requestId: reqId,
          status: 'success',
          result: { taskId: 'job-async-001', message: 'queued' },
        },
      });
      setTimeout(() => {
        sock.receive({
          type: 'vcp_tool_status',
          data: { job_id: 'job-async-001', stage: 'rendering', progress: 50, bridgeType: 'log' },
        });
      }, 15);
      setTimeout(() => {
        sock.receive({
          type: 'vcp_tool_result',
          data: {
            requestId: 'job-async-001',
            status: 'success',
            result: { status: 'Succeed', output: 'artifact.png' },
          },
        });
      }, 35);
    },
  });
  const c = createClient(h);
  const res = await c.execTool({
    toolName: 'RenderJob',
    toolArgs: { scene: 'hero' },
    onStatus: (ev) => seenStatuses.push(ev),
  });
  assert.equal(res.status, 'success');
  assert.equal(res.mode, 'async');
  assert.equal(res.taskId, 'job-async-001');
  assert.ok(res.requestId && res.requestId !== res.taskId);
  assert.deepEqual(res.initialReceipt, { taskId: 'job-async-001', message: 'queued' });
  assert.deepEqual(res.result, { status: 'Succeed', output: 'artifact.png' });
  assert.equal(res.statusEvents.length, 1);
  assert.equal(seenStatuses.length, 1);
  assert.equal(seenStatuses[0].progress, 50);
  assert.equal(h.execSentCount(), 1);
  c.close();
});

test('4. async waitForAsync:false resolves immediately on Stage 1 initial receipt', async () => {
  const h = createMockSocketHarness({
    plugins: [makePlugin('BgJob', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { taskId: 'job-no-wait' } },
      });
    },
  });
  const c = createClient(h);
  const res = await c.execTool({ toolName: 'BgJob', toolArgs: {}, waitForAsync: false });
  assert.equal(res.status, 'accepted');
  assert.equal(res.mode, 'async');
  assert.equal(res.taskId, 'job-no-wait');
  assert.deepEqual(res.result, { taskId: 'job-no-wait' });
  assert.deepEqual(res.initialReceipt, { taskId: 'job-no-wait' });
  c.close();
});

test('5. async Stage 2 business failure wrapped in official outer status=success rejects without retry', async () => {
  const cases = [
    { status: 'Failed', error: 'quota exceeded' },
    { ok: false, message: 'invalid input' },
    { success: false, plugin_error: 'upstream rejected' },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const bizPayload = cases[i];
    const taskId = `job-biz-fail-${i}`;
    const h = createMockSocketHarness({
      plugins: [makePlugin('AsyncBiz', { pluginType: 'asynchronous' })],
      onExecute(sock, msg) {
        sock.receive({
          type: 'vcp_tool_result',
          data: { requestId: msg.data.requestId, status: 'success', result: { taskId } },
        });
        setTimeout(() => {
          sock.receive({
            type: 'vcp_tool_result',
            data: { requestId: taskId, status: 'success', result: bizPayload },
          });
        }, 15);
      },
    });
    const c = createClient(h);
    await assert.rejects(
      () => c.execTool({ toolName: 'AsyncBiz', toolArgs: { i } }),
      (err) => {
        assert.equal(err.code, 'VCP_BRIDGE_BUSINESS_FAILURE');
        assert.equal(err.outcome, 'failed');
        assert.equal(err.retryable, false);
        assert.equal(err.doNotRetry, true);
        assert.equal(err.taskId, taskId);
        assert.ok(err.requestId);
        assert.deepEqual(err.result, bizPayload);
        assert.match(err.message, /business failure/i);
        return true;
      },
    );
    assert.equal(h.execSentCount(), 1);
    c.close();
  }
});

test('6. async Stage 2 server error keyed by taskId rejects with outcome=failed and no retry', async () => {
  const h = createMockSocketHarness({
    plugins: [makePlugin('AsyncSrvErr', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { taskId: 'job-srv-err' } },
      });
      setTimeout(() => {
        sock.receive({
          type: 'vcp_tool_result',
          data: { requestId: 'job-srv-err', status: 'error', error: 'worker crashed' },
        });
      }, 15);
    },
  });
  const c = createClient(h);
  await assert.rejects(
    () => c.execTool({ toolName: 'AsyncSrvErr', toolArgs: {} }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_TOOL_ERROR');
      assert.equal(err.outcome, 'failed');
      assert.equal(err.taskId, 'job-srv-err');
      assert.equal(err.retryable, false);
      assert.match(err.message, /worker crashed/);
      return true;
    },
  );
  assert.equal(h.execSentCount(), 1);
  c.close();
});

test('7. official duplicate-taskId collision error on original requestId settles waiter cleanly', async () => {
  const h = createMockSocketHarness({
    plugins: [makePlugin('CollisionJob', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      const reqId = msg.data.requestId;
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: reqId, status: 'success', result: { taskId: 'shared-task-id' } },
      });
      setTimeout(() => {
        sock.receive({
          type: 'vcp_tool_result',
          data: { requestId: reqId, status: 'error', error: 'VCP 异步任务 ID 重复，无法确定结果归属' },
        });
      }, 15);
    },
  });
  const c = createClient(h);
  await assert.rejects(
    () => c.execTool({ toolName: 'CollisionJob', toolArgs: {}, asyncTimeoutMs: 500 }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_TOOL_ERROR');
      assert.equal(err.outcome, 'failed');
      assert.equal(err.taskId, 'shared-task-id');
      assert.equal(err.retryable, false);
      assert.match(err.message, /重复/);
      return true;
    },
  );
  assert.equal(h.execSentCount(), 1);
  c.close();
});

test('8. Stage 1 timeout before initial receipt rejects outcome=unknown with no auto-retry', async () => {
  const h = createMockSocketHarness({
    plugins: [makePlugin('SlowReceipt', { pluginType: 'asynchronous' })],
    onExecute() {},
  });
  const c = createClient(h, { initialReceiptTimeoutMs: 60 });
  await assert.rejects(
    () => c.execTool({ toolName: 'SlowReceipt', toolArgs: {}, asyncTimeoutMs: 500 }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_TIMEOUT_UNKNOWN');
      assert.equal(err.outcome, 'unknown');
      assert.equal(err.phase, 'awaiting_initial_receipt');
      assert.equal(err.retryable, false);
      assert.equal(err.doNotRetry, true);
      assert.ok(err.requestId);
      assert.match(err.message, /outcome=unknown/);
      assert.match(err.message, /do not auto-retry/i);
      assert.ok(err.message.includes(err.requestId));
      return true;
    },
  );
  assert.equal(h.execSentCount(), 1);
  c.close();
});

test('9. Stage 2 timeout after taskId receipt uses separate async timer and rejects outcome=unknown', async () => {
  const h = createMockSocketHarness({
    plugins: [makePlugin('SlowAsync', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { taskId: 'job-timeout-s2' } },
      });
    },
  });
  const c = createClient(h, { initialReceiptTimeoutMs: 40 });
  const t0 = Date.now();
  await assert.rejects(
    () => c.execTool({ toolName: 'SlowAsync', toolArgs: {}, asyncTimeoutMs: 120 }),
    (err) => {
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 100, `expected Stage 2 timer ~120ms, got ${elapsed}ms`);
      assert.equal(err.code, 'VCP_BRIDGE_TIMEOUT_UNKNOWN');
      assert.equal(err.outcome, 'unknown');
      assert.equal(err.phase, 'awaiting_async_result');
      assert.equal(err.taskId, 'job-timeout-s2');
      assert.deepEqual(err.initialReceipt, { taskId: 'job-timeout-s2' });
      assert.equal(err.retryable, false);
      assert.equal(err.doNotRetry, true);
      assert.match(err.message, /outcome=unknown/);
      assert.ok(err.message.includes(err.requestId));
      assert.ok(err.message.includes('job-timeout-s2'));
      return true;
    },
  );
  assert.equal(h.execSentCount(), 1);
  c.close();
});

test('10. WebSocket disconnect in Stage 1 and Stage 2 rejects outcome=unknown without reconnect or retry', async () => {
  const h1 = createMockSocketHarness({
    plugins: [makePlugin('DropS1')],
    onExecute(sock) {
      setTimeout(() => sock.crash(1006, 'net_reset_s1'), 15);
    },
  });
  const c1 = createClient(h1);
  await assert.rejects(
    () => c1.execTool({ toolName: 'DropS1', toolArgs: {} }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_DISCONNECTED_UNKNOWN');
      assert.equal(err.outcome, 'unknown');
      assert.equal(err.phase, 'awaiting_initial_receipt');
      assert.equal(err.retryable, false);
      assert.equal(err.doNotRetry, true);
      assert.ok(err.requestId);
      assert.match(err.message, /outcome=unknown/);
      return true;
    },
  );
  assert.equal(h1.sockets.length, 1);
  assert.equal(h1.execSentCount(), 1);

  const h2 = createMockSocketHarness({
    plugins: [makePlugin('DropS2', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { taskId: 'job-drop-s2' } },
      });
      setTimeout(() => {
        sock.receive({ type: 'vcp_tool_status', data: { taskId: 'job-drop-s2', step: 1 } });
      }, 10);
      setTimeout(() => sock.crash(1006, 'net_reset_s2'), 25);
    },
  });
  const c2 = createClient(h2);
  await assert.rejects(
    () => c2.execTool({ toolName: 'DropS2', toolArgs: {} }),
    (err) => {
      assert.equal(err.code, 'VCP_BRIDGE_DISCONNECTED_UNKNOWN');
      assert.equal(err.outcome, 'unknown');
      assert.equal(err.phase, 'awaiting_async_result');
      assert.equal(err.taskId, 'job-drop-s2');
      assert.equal(err.statusEvents.length, 1);
      assert.equal(err.retryable, false);
      assert.equal(err.doNotRetry, true);
      assert.match(err.message, /outcome=unknown/);
      assert.match(err.message, /job-drop-s2/);
      return true;
    },
  );
  assert.equal(h2.sockets.length, 1);
  assert.equal(h2.execSentCount(), 1);
});

test('11. secret redaction in unknown/error messages and outer MCP adapter compatibility', async () => {
  const secret = 'SUPER_SECRET_TOKEN_XYZ';
  assert.equal(
    redactSecretText(`ws://127.0.0.1:6005/vcp-distributed-server/VCP_Key=${secret} key=${secret}`, secret),
    'ws://127.0.0.1:6005/vcp-distributed-server/VCP_Key=<REDACTED> key=<REDACTED>',
  );
  assert.match(buildBridgeWsUrl({ baseUrl: 'http://127.0.0.1:6005', vcpKey: secret }), new RegExp(`VCP_Key=${secret}$`));

  const h = createMockSocketHarness({
    plugins: [makePlugin('LeakGuard', { pluginType: 'asynchronous' })],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: { taskId: 'job-redact' } },
      });
      setTimeout(() => {
        sock.crash(1006, `url=http://127.0.0.1:6005?VCP_Key=${secret}&raw=${secret}`);
      }, 15);
    },
  });
  const c = createClient(h, { vcpKey: secret });
  await assert.rejects(
    () => c.execTool({ toolName: 'LeakGuard', toolArgs: {} }),
    (err) => {
      assert.equal(err.message.includes(secret), false);
      assert.match(err.message, /<REDACTED>/);
      assert.match(err.message, /outcome=unknown/);
      assert.match(err.message, /job-redact/);
      return true;
    },
  );

  // Verify outer MCP adaptBridgeExecResult contract for text, image data URL, and JSON fallback.
  const hMcp = createMockSocketHarness({
    plugins: [makePlugin('McpText')],
    onExecute(sock, msg) {
      sock.receive({
        type: 'vcp_tool_result',
        data: { requestId: msg.data.requestId, status: 'success', result: 'ok-text' },
      });
    },
  });
  const cMcp = createClient(hMcp);
  const execRes = await cMcp.execTool({ toolName: 'McpText', toolArgs: {} });
  assert.deepEqual(adaptBridgeExecResult(execRes).content, [{ type: 'text', text: 'ok-text' }]);
  cMcp.close();

  const imgAdapted = adaptBridgeExecResult({
    toolName: 'ImgTool',
    elapsedMs: 12,
    result: {
      content: [
        { type: 'text', text: 'caption' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      ],
    },
  });
  assert.deepEqual(imgAdapted.content, [
    { type: 'text', text: 'caption' },
    { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
  ]);

  const jsonAdapted = adaptBridgeExecResult({
    toolName: 'JsonTool',
    elapsedMs: 5,
    result: { ok: true, count: 3 },
  });
  assert.deepEqual(JSON.parse(jsonAdapted.content[0].text), { ok: true, count: 3 });
});
