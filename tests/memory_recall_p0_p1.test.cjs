'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  createHookConfigStore,
  resolvePersonaDiaries,
} = require('../server/vcp_hook_config.cjs');

const {
  resolveRecallRoute,
  formatHookInjection,
  parseTranscriptLine,
  readConversationTail,
  hasP1SearchFields,
  stripP1SearchFields,
  extractAssistantAnchors,
  mergeCoreTags,
  shouldRequestTimeline,
  loadTimelineInjectedMap,
  recordTimelineInjected,
  extractContextSummarySig,
  loadSeenFilesSet,
  recordSeenFilesTurn,
} = require('../hooks/vcp_memory_recall_hook.cjs');

const {
  buildMemorySearchBody,
  hasP1MemoryFields,
  stripP1MemoryFields,
  postMemorySearchWithFallback,
} = require('../server/vcp_bridge_mcp.cjs');

const { createVcpInbox, resolveEffectiveTarget } = require('../server/vcp_inbox.cjs');

const HOOK_SCRIPT = path.resolve(__dirname, '..', 'hooks', 'vcp_memory_recall_hook.cjs');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-bridge-test-'));
}

function writeBridgeUserConfig(bridgeHome, overrides = {}) {
  const cfgPath = path.join(bridgeHome, 'config.json');
  const base = {
    vcpBaseUrl: 'http://127.0.0.1:6005',
    defaultDiaries: ['DevNotes', 'OpsNotes', 'PublicNotes'],
    blockedDiaries: ['Blocked的小本本'],
    metaThinkingPool: 'MethodPool',
    timelineAgent: 'TestAgent',
    hookRoutes: [
      {
        id: 'dev',
        label: 'Dev',
        pathPattern: 'game-repo|shader',
        queryPattern: 'shader|render|build',
        diaries: ['DevNotes', 'PublicNotes', 'Private的小本本'],
        coreTags: ['GameDev', 'Rendering'],
      },
      {
        id: 'ops',
        label: 'Ops',
        pathPattern: 'ops-repo|vcp-bridge',
        queryPattern: 'rivermemo|hook|deploy',
        diaries: ['OpsNotes', 'PublicNotes', 'Private的小本本'],
        coreTags: ['Ops', 'RiverMemo'],
      },
    ],
    ...overrides,
  };
  fs.mkdirSync(bridgeHome, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(base, null, 2), 'utf8');
  return cfgPath;
}

async function withMockSearchServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      requests.push({ method: req.method, url: req.url, body });
      handler({ req, res, body, requests });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function runHookCli({ bridgeHome, baseUrl, hookConfigPath, personaPath, stateDir, payload }) {
  const env = {
    ...process.env,
    VCP_BRIDGE_HOME: bridgeHome,
    VCP_BASE_URL: baseUrl,
    VCP_RIVERMEMO_TOKEN: 'unit-test-dummy-token-000000',
    VCP_INBOX_DIR: path.join(stateDir, 'inbox'),
    VCP_HOOK_CONFIG: hookConfigPath,
    VCP_ACTIVE_PERSONA_FILE: personaPath,
    VCP_HOOK_DEDUP_FILE: path.join(stateDir, 'dedup.json'),
    VCP_HOOK_COOLDOWN_FILE: path.join(stateDir, 'cooldown.json'),
    VCP_HOOK_CONV_SYNC_FILE: path.join(stateDir, 'conv_sync.json'),
    VCP_HOOK_TIMELINE_FILE: path.join(stateDir, 'timeline.json'),
    VCP_HOOK_SEEN_FILES_FILE: path.join(stateDir, 'seen_files.json'),
    VCP_TELEMETRY_MODULE: path.join(stateDir, 'nonexistent_telemetry.cjs'),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Hook timed out after 12000ms. stderr=${stderr}`));
    }, 12000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0, `Hook exited with ${code}: ${stderr}`);
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test('T1: Config defaults, clamping, blocked diaries, and persona private diary isolation', () => {
  const tmp = makeTempDir();
  const prevHome = process.env.VCP_BRIDGE_HOME;
  try {
    process.env.VCP_BRIDGE_HOME = tmp;
    writeBridgeUserConfig(tmp);
    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    fs.writeFileSync(personaPath, JSON.stringify({
      personaId: 'agent-a',
      privateDiaries: ['Private的小本本', 'Blocked的小本本'],
    }));

    const store = createHookConfigStore({ configPath: cfgPath });
    const def = store.readConfig();
    assert.equal(def.k, 5);
    assert.equal(def.maxChars, 4800);
    assert.equal(def.timeoutMs, 12000);
    assert.equal(def.historyMessages, 4);
    assert.equal(def.messageChars, 800);
    assert.equal(def.associate, false);
    assert.equal(def.routingMode, 'auto');
    assert.equal(def.metaThinkingGroup, true);
    assert.equal(def.minScore, 0);

    const clamped = store.updateConfig({
      maxChars: 25000,
      timeoutMs: 25000,
      minScore: 1.5,
      diaries: ['PublicNotes', 'Blocked的小本本', 'DevNotes'],
    });
    assert.equal(clamped.maxChars, 20000);
    assert.equal(clamped.timeoutMs, 14000);
    assert.equal(clamped.minScore, 1);
    assert.ok(clamped.diaries.includes('PublicNotes'));
    assert.equal(clamped.diaries.includes('Blocked的小本本'), false);

    const resolved = resolvePersonaDiaries(['PublicNotes', 'Other的小本本'], {
      activePersonaPath: personaPath,
      blockedDiaries: ['Blocked的小本本'],
    });
    assert.ok(resolved.diaries.includes('Private的小本本'));
    assert.equal(resolved.diaries.includes('Other的小本本'), false);
    assert.equal(resolved.diaries.includes('Blocked的小本本'), false);
  } finally {
    if (prevHome === undefined) delete process.env.VCP_BRIDGE_HOME;
    else process.env.VCP_BRIDGE_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T2: Hook omits systemMessage.metadata and respects 800/500 hit clipping', async () => {
  const longDirect = 'A'.repeat(1000);
  const longAssoc = 'B'.repeat(700);
  const tmp = makeTempDir();
  try {
    writeBridgeUserConfig(tmp);
    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(personaPath, JSON.stringify({ personaId: 'agent-a', privateDiaries: ['Private的小本本'] }));
    createHookConfigStore({ configPath: cfgPath, defaultDiaries: ['PublicNotes'] }).readConfig();

    await withMockSearchServer(({ res }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        direct: [{ rank: 1, diary: 'PublicNotes', file: 'note1.txt', score: 0.881, text: longDirect }],
        associated: [{ rank: 1, diary: 'DevNotes', file: 'assoc1.txt', seedCount: 2, text: longAssoc }],
        metaFormula: 'Meta(X)',
        timelineSummary: { agentName: 'TestAgent', months: [{ month: '2026-12', summary: 'Shipped v2.1.0 recall upgrade' }] },
        recentDiaries: [{ diary: 'DevNotes', file: '2026-12-10-test.txt', date: '2026-12-10' }],
      }));
    }, async ({ baseUrl }) => {
      const out = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t2',
          lastUserInput: '最近做了什么修复任务？',
        },
      });
      assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
      const sysMsgObj = out.injectSteps[0].systemMessage;
      assert.equal(Object.prototype.hasOwnProperty.call(sysMsgObj, 'metadata'), false);
      assert.match(sysMsgObj.systemMessage, /\[VCP 被动记忆召回/);
      assert.match(sysMsgObj.systemMessage, /\[月度时间线/);
      assert.match(sysMsgObj.systemMessage, /\[近期日记目录\]/);
      assert.ok(sysMsgObj.systemMessage.includes('[元思考公式]\nMeta(X)'));
      assert.ok(sysMsgObj.systemMessage.indexOf('[元思考公式]') < sysMsgObj.systemMessage.indexOf('#1|'));
      assert.ok(sysMsgObj.systemMessage.includes(`${'A'.repeat(799)}…`));
      assert.equal(sysMsgObj.systemMessage.includes('A'.repeat(805)), false);
      assert.ok(sysMsgObj.systemMessage.includes(`${'B'.repeat(499)}…`));
      assert.equal(sysMsgObj.systemMessage.includes('B'.repeat(505)), false);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T3: Hook exits silently with {} when invocationNum > 0', async () => {
  const tmp = makeTempDir();
  try {
    writeBridgeUserConfig(tmp);
    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(personaPath, JSON.stringify({ personaId: 'agent-a', privateDiaries: [] }));

    await withMockSearchServer(({ res }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ direct: [{ rank: 1, diary: 'PublicNotes', file: 'x.txt', score: 0.9, text: 'hello' }] }));
    }, async ({ baseUrl, requests }) => {
      const out = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 1,
          conversationId: 'conv-t3',
          lastUserInput: 'check tool loop invocation guard',
        },
      });
      assert.deepEqual(out, {});
      assert.equal(requests.length, 0);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T4: Transcript noise cleaning and assistant [@anchor] inheritance', () => {
  const tmp = makeTempDir();
  try {
    const tPath = path.join(tmp, 'transcript.jsonl');
    const lines = [
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n[VCP来信 · 来自 VCP] 测试\n来源话题: topic_1 | msg_id: m1\n---\n排查被动记忆召回问题\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n[VCP来信 · 来自 VCP] 测试\n来源话题: topic_1 | msg_id: m1\n---\n排查被动记忆召回问题\n</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n[VCP来信 · 来自 VCP] 纯头无正文</USER_REQUEST>' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已核对 [@ProjectAlpha] 与 [@!ShaderCore] 和 [@Engine4]，顺便标记 [@ExtraFourth] 以及 [@Engine4]。' }),
    ];
    fs.writeFileSync(tPath, lines.join('\n'), 'utf8');

    assert.equal(parseTranscriptLine(lines[0], 2000), null);
    assert.equal(parseTranscriptLine(lines[3], 2000), null);
    const tail = readConversationTail(tPath, 6, 2000);
    assert.equal(tail.length, 2);
    assert.equal(tail[0].role, 'user');
    assert.equal(tail[0].content, '排查被动记忆召回问题');
    assert.equal(tail[1].role, 'assistant');

    const anchors = extractAssistantAnchors(tail, 3);
    assert.deepEqual(anchors, ['ProjectAlpha', 'ShaderCore', 'Engine4']);

    const merged = mergeCoreTags(['GameDev', 'Rendering', 'Ops', 'RiverMemo'], anchors, 6);
    assert.deepEqual(merged, ['GameDev', 'Rendering', 'Ops', 'RiverMemo', 'ProjectAlpha', 'ShaderCore']);
    assert.ok(merged.length <= 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T5: Hook HTTP 400 auto-downgrades P1 fields and does not mark timeline injected', async () => {
  const tmp = makeTempDir();
  try {
    writeBridgeUserConfig(tmp);
    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(personaPath, JSON.stringify({ personaId: 'agent-a', privateDiaries: ['Private的小本本'] }));
    createHookConfigStore({ configPath: cfgPath, defaultDiaries: ['DevNotes', 'PublicNotes'] }).readConfig();

    await withMockSearchServer(({ res, body }) => {
      if (hasP1SearchFields(body)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown P1 fields' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        direct: [{ rank: 1, diary: 'DevNotes', file: 'fallback.txt', score: 0.77, text: 'legacy fallback hit' }],
      }));
    }, async ({ baseUrl, requests }) => {
      const out = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t5',
          lastUserInput: '最近做了什么兼容性改动？',
        },
      });
      assert.equal(requests.length, 2);
      assert.equal(hasP1SearchFields(requests[0].body), true);
      assert.equal(hasP1SearchFields(requests[1].body), false);
      assert.equal(hasP1SearchFields(stripP1SearchFields(requests[0].body)), false);
      assert.ok(Array.isArray(out.injectSteps) && out.injectSteps.length === 1);
      assert.equal(Object.prototype.hasOwnProperty.call(out.injectSteps[0].systemMessage, 'metadata'), false);
      assert.match(out.injectSteps[0].systemMessage.systemMessage, /旧后端降级/);

      const tlMap = loadTimelineInjectedMap(Date.now(), path.join(stateDir, 'timeline.json'));
      assert.equal(Boolean(tlMap['conv-t5']), false);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T6: Timeline injects once per conversation on fresh/recent queries and stays skipped on repeat', async () => {
  const tmp = makeTempDir();
  try {
    writeBridgeUserConfig(tmp, { timelineAgent: 'TestAgent' });
    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    const stateDir = path.join(tmp, 'state');
    const tPath = path.join(tmp, 'transcript.jsonl');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(personaPath, JSON.stringify({ personaId: 'agent-a', privateDiaries: ['Private的小本本'] }));
    fs.writeFileSync(tPath, [
      JSON.stringify({ type: 'USER_INPUT', content: 'u1' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'a1' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'u2' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'a2' }),
    ].join('\n'), 'utf8');
    createHookConfigStore({ configPath: cfgPath, defaultDiaries: ['DevNotes'] }).readConfig();

    await withMockSearchServer(({ res, body }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const resp = {
        direct: [{ rank: 1, diary: 'DevNotes', file: 'ok.txt', score: 0.85, text: 'hit body' }],
      };
      if (body.timelineAgent) {
        resp.timelineSummary = { agentName: body.timelineAgent, months: [{ month: '2026-12', summary: 'monthly digest' }] };
        resp.recentDiaries = [{ diary: 'PublicNotes', file: 'today.txt', date: '2026-12-10' }];
      }
      res.end(JSON.stringify(resp));
    }, async ({ baseUrl, requests }) => {
      const out1 = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t6',
          transcriptPath: tPath,
          lastUserInput: '近期项目进度如何？',
        },
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].body.timelineAgent, 'TestAgent');
      assert.equal(requests[0].body.recentLimit, 5);
      assert.equal(requests[0].body.isFreshStart, true);
      assert.match(out1.injectSteps[0].systemMessage.systemMessage, /\[月度时间线/);

      const out2 = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t6',
          transcriptPath: tPath,
          lastUserInput: '最近还有别的进展吗？',
        },
      });
      assert.equal(requests.length, 2);
      assert.equal(requests[1].body.timelineAgent, undefined);
      assert.equal(requests[1].body.recentLimit, undefined);
      assert.equal(requests[1].body.isFreshStart, undefined);
      assert.equal(out2.injectSteps[0].systemMessage.systemMessage.includes('[月度时间线'), false);

      const tlMap = {};
      assert.equal(shouldRequestTimeline({ conversationId: 'conv-new', history: [], query: 'hello', injectedMap: tlMap }), true);
      recordTimelineInjected(tlMap, 'conv-new', Date.now(), path.join(stateDir, 'tl2.json'));
      assert.equal(shouldRequestTimeline({ conversationId: 'conv-new', history: [], query: '最近呢', injectedMap: tlMap }), false);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T7: Active tool vcp_memory_search P1 body builder and 400 auto-downgrade', async () => {
  const reqBody = buildMemorySearchBody(
    {
      query: '近期进展',
      recentLimit: 5,
      timelineAgent: 'TestAgent',
      isFreshStart: true,
      metaThinking: true,
    },
    ['DevNotes', 'PublicNotes'],
    8,
    { metaThinkingPool: 'MethodPool' },
    { metaThinkingGroup: true }
  );
  assert.equal(reqBody.useGroup, true);
  assert.equal(reqBody.timeAware, true);
  assert.equal(reqBody.isFreshStart, true);
  assert.equal(reqBody.recentLimit, 5);
  assert.equal(reqBody.timelineAgent, 'TestAgent');
  assert.deepEqual(reqBody.metaThinking, { pool: 'MethodPool', group: true });
  assert.equal(hasP1MemoryFields(reqBody), true);
  assert.equal(hasP1MemoryFields(stripP1MemoryFields(reqBody)), false);

  await withMockSearchServer(({ res, body }) => {
    if (hasP1MemoryFields(body)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'legacy 400' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ direct: [{ rank: 1, diary: 'DevNotes', file: 'legacy.txt', score: 0.9, text: 'ok' }] }));
  }, async ({ baseUrl, requests }) => {
    const { res, downgradedFromP1 } = await postMemorySearchWithFallback(
      fetch,
      `${baseUrl}/v1/memory/search`,
      'dummy-token',
      reqBody,
      5000
    );
    assert.equal(res.status, 200);
    assert.equal(downgradedFromP1, true);
    assert.equal(requests.length, 2);
    assert.equal(hasP1MemoryFields(requests[0].body), true);
    assert.equal(hasP1MemoryFields(requests[1].body), false);
  });

  const fmt = formatHookInjection({ direct: [{ rank: 1, diary: 'PublicNotes', file: 'a.txt', score: 0.8, text: 'hi' }] }, 4800, 120);
  assert.ok(fmt && fmt.systemMessage.includes('PublicNotes'));
});

test('T8: Configurable hookRoutes and recent-6-turn seen-files dedup with /compact and CONTEXT_SUMMARY reset', async () => {
  const tmp = makeTempDir();
  try {
    writeBridgeUserConfig(tmp);
    const userCfg = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    const opsRoute = resolveRecallRoute({
      query: 'check rivermemo deploy hook',
      cfg: { routingMode: 'auto', diaries: ['DevNotes', 'OpsNotes', 'PublicNotes'] },
      userCfg,
    });
    assert.equal(opsRoute.route, 'ops');
    assert.ok(opsRoute.resolvedDiaries.diaries.includes('OpsNotes'));

    const mixedRoute = resolveRecallRoute({
      query: 'check shader render and rivermemo hook',
      cfg: { routingMode: 'auto', diaries: ['DevNotes', 'OpsNotes', 'PublicNotes'] },
      userCfg,
    });
    assert.equal(mixedRoute.route, 'mixed');
    assert.ok(mixedRoute.resolvedDiaries.diaries.includes('DevNotes'));
    assert.ok(mixedRoute.resolvedDiaries.diaries.includes('OpsNotes'));

    const cfgPath = path.join(tmp, 'hook_config.json');
    const personaPath = path.join(tmp, 'active_persona.json');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(personaPath, JSON.stringify({ personaId: 'agent-a', privateDiaries: ['Private的小本本'] }));
    createHookConfigStore({ configPath: cfgPath, defaultDiaries: ['DevNotes', 'OpsNotes', 'PublicNotes'] }).readConfig();

    const longBody = '重复正文内容测试'.repeat(60);
    await withMockSearchServer(({ res }) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        direct: [{ rank: 1, diary: 'DevNotes', file: 'same_doc.txt', score: 0.91, text: longBody }],
      }));
    }, async ({ baseUrl }) => {
      const out1 = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t8',
          lastUserInput: '第一轮查询 render shader 细节',
        },
      });
      assert.ok(out1.injectSteps[0].systemMessage.systemMessage.includes('重复正文内容测试'));
      assert.equal(out1.injectSteps[0].systemMessage.systemMessage.includes('近6轮已注入'), false);

      const out2 = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t8',
          lastUserInput: '第二轮继续追问 render build 问题',
        },
      });
      assert.ok(out2.injectSteps[0].systemMessage.systemMessage.includes('[近6轮已注入，需原文调 vcp_read_diary]'));
      assert.equal(out2.injectSteps[0].systemMessage.systemMessage.includes('重复正文内容测试'), false);

      const outCompact = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t8',
          lastUserInput: '/compact',
        },
      });
      assert.deepEqual(outCompact, {});

      const out3 = await runHookCli({
        bridgeHome: tmp,
        baseUrl,
        hookConfigPath: cfgPath,
        personaPath,
        stateDir,
        payload: {
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          conversationId: 'conv-t8',
          lastUserInput: '压缩后再查一次 deploy hook 状态',
        },
      });
      assert.ok(out3.injectSteps[0].systemMessage.systemMessage.includes('重复正文内容测试'));
      assert.equal(out3.injectSteps[0].systemMessage.systemMessage.includes('近6轮已注入'), false);

      const seenPath = path.join(stateDir, 'seen_files.json');
      const sig1 = extractContextSummarySig('<CONTEXT_SUMMARY>summary v1</CONTEXT_SUMMARY>');
      const sig2 = extractContextSummarySig('<CONTEXT_SUMMARY>summary v2</CONTEXT_SUMMARY>');
      assert.notEqual(sig1, sig2);
      recordSeenFilesTurn('conv-sig', ['DevNotes/x.txt'], Date.now(), sig1, seenPath);
      assert.equal(loadSeenFilesSet('conv-sig', Date.now(), sig1, seenPath).has('DevNotes/x.txt'), true);
      assert.equal(loadSeenFilesSet('conv-sig', Date.now(), sig2, seenPath).size, 0);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('T9: Inbox A+B topic routing, auto-spawn new window, hook delivery confirm, and pane heartbeat', async () => {
  const tmp = makeTempDir();
  const calls = [];
  const inbox = createVcpInbox({
    inboxDir: path.join(tmp, 'inbox'),
    watch: false,
    lsAddress: '127.0.0.1:45678',
    csrfToken: 'dummy-csrf-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        async json() {
          return { conversation: { id: 'conv-spawn-001' } };
        },
      };
    },
  });
  try {
    assert.deepEqual(
      resolveEffectiveTarget(
        { sourceTopicId: 'topic_a', targetConversationId: '' },
        { defaultConversationId: 'conv-def', newTopicPolicy: 'new_window', topicRoutes: {} }
      ),
      { targetId: 'new', routeSource: 'new_topic_auto' }
    );
    assert.deepEqual(
      resolveEffectiveTarget(
        { sourceTopicId: 'topic_a', targetConversationId: '' },
        {
          defaultConversationId: 'conv-def',
          newTopicPolicy: 'new_window',
          topicRoutes: { topic_a: { conversationId: 'conv-bound' } },
        }
      ),
      { targetId: 'conv-bound', routeSource: 'topic_route' }
    );

    assert.equal(inbox.recordPaneHeartbeat('conv-live-01', 1000), true);
    assert.deepEqual(inbox.getOnlinePaneIds(2500), ['conv-live-01']);
    assert.deepEqual(inbox.getOnlinePaneIds(8000), []);

    inbox.setNewTopicPolicy('new_window');
    fs.writeFileSync(
      path.join(inbox.outboxDir, 'msg_auto_1.json'),
      JSON.stringify({
        msg_id: 'msg_auto_1',
        from_agent: 'VCP',
        source_topic_id: 'topic_auto_1',
        title: 'Fresh Task',
        body: 'Start work in isolated window',
        auto_wake: true,
        ts: Date.now(),
      }),
      'utf8'
    );

    const spawned = await inbox.processPendingNewTopics();
    assert.equal(spawned.ok, true);
    assert.equal(spawned.spawned, true);
    assert.equal(spawned.conversationId, 'conv-spawn-001');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/CreateConversation$/);
    assert.equal(inbox.readConfig().topicRoutes.topic_auto_1.conversationId, 'conv-spawn-001');

    // Manual dispatch followed by hook delivery confirmation fills missing deliveredConversationId and binds route.
    fs.writeFileSync(
      path.join(inbox.outboxDir, 'msg_hook_1.json'),
      JSON.stringify({
        msg_id: 'msg_hook_1',
        from_agent: 'VCP',
        source_topic_id: 'topic_hook_1',
        title: 'Hook Confirm Test',
        body: 'Confirm route binding',
        auto_wake: false,
        ts: Date.now(),
      }),
      'utf8'
    );
    const begin = inbox.beginDispatch({ msgId: 'msg_hook_1', isAuto: false });
    assert.equal(begin.allowed, true);
    const confirmed = inbox.confirmDeliveryFromHook({
      msgId: 'msg_hook_1',
      sourceTopicId: 'topic_hook_1',
      conversationId: 'conv-hook-01',
      conversationTitle: 'Hook Window',
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.updated, true);
    assert.equal(inbox.readConfig().topicRoutes.topic_hook_1.conversationId, 'conv-hook-01');

    inbox.recordPaneHeartbeat('conv-hook-01', Date.now());
    const snap = inbox.getSnapshot({ limit: 10 });
    assert.equal(snap.newTopicPolicy, 'new_window');
    assert.equal(snap.backendAutoSpawnReady, true);
    assert.ok(snap.onlinePaneIds.includes('conv-hook-01'));
    const hookItem = snap.items.find((it) => it.msgId === 'msg_hook_1');
    assert.equal(hookItem.routeSource, 'topic_route');
    assert.equal(hookItem.effectiveTargetId, 'conv-hook-01');
    assert.equal(hookItem.targetOnline, true);

    inbox.setTopicRoute({ topicId: 'topic_hook_1', conversationId: '' });
    assert.equal(inbox.readConfig().topicRoutes.topic_hook_1, undefined);
  } finally {
    inbox.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
