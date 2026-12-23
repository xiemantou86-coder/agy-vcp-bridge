#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const {
  readUserConfig,
  loadRiverMemoToken,
  readAuthorizedDiariesFromConfigEnv,
} = require('./server/vcp_config.cjs');
const { createHookConfigStore } = require('./server/vcp_hook_config.cjs');

function probePort(urlStr, timeoutMs = 600) {
  let host = '127.0.0.1';
  let port = 6005;
  try {
    const u = new URL(urlStr);
    host = u.hostname || host;
    port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  } catch {}
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve({ host, port, online: ok });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

function writeAtomicJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function parseCsv(raw) {
  return [...new Set(String(raw || '').split(',').map((s) => s.trim()).filter(Boolean))];
}

function normalizePathInput(raw, fallback = '') {
  const s = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return fallback;
  return path.resolve(s).replace(/\\/g, '/');
}

async function runCheck() {
  const cfg = readUserConfig();
  const hookCfg = createHookConfigStore().readConfig();
  const tokenPresent = Boolean(loadRiverMemoToken(cfg));
  const envDiaries = cfg.configEnvPath ? readAuthorizedDiariesFromConfigEnv(cfg.configEnvPath) : null;
  const probe = await probePort(cfg.vcpBaseUrl);

  const report = {
    bridgeHome: cfg.bridgeHome.replace(/\\/g, '/'),
    userConfigFile: cfg.userConfigPath.replace(/\\/g, '/'),
    userConfigExists: fs.existsSync(cfg.userConfigPath),
    hookConfigFile: cfg.hookConfigPath.replace(/\\/g, '/'),
    hookConfigExists: fs.existsSync(cfg.hookConfigPath),
    inboxDir: cfg.inboxDir.replace(/\\/g, '/'),
    vcpBaseUrl: cfg.vcpBaseUrl,
    vcpEndpointOnline: probe.online,
    vcpToolboxDir: cfg.vcpToolboxDir ? cfg.vcpToolboxDir.replace(/\\/g, '/') : null,
    dailynoteDirExists: Boolean(cfg.dailynoteDir && fs.existsSync(cfg.dailynoteDir)),
    configEnvExists: Boolean(cfg.configEnvPath && fs.existsSync(cfg.configEnvPath)),
    chatAppDataDir: cfg.chatAppDataDir ? cfg.chatAppDataDir.replace(/\\/g, '/') : null,
    chatAppDataExists: Boolean(cfg.chatAppDataDir && fs.existsSync(cfg.chatAppDataDir)),
    rivermemoTokenFile: cfg.rivermemoTokenFile.replace(/\\/g, '/'),
    rivermemoTokenReady: tokenPresent,
    authorizedDiariesInConfigEnv: Array.isArray(envDiaries) ? envDiaries.length : null,
    configuredDefaultDiaries: hookCfg.diaries,
    passiveRecall: hookCfg.passiveRecall,
    passiveMetaThinking: hookCfg.passiveMetaThinking,
    metaThinkingGroup: hookCfg.metaThinkingGroup,
    routingMode: hookCfg.routingMode,
    minScore: hookCfg.minScore,
    metaThinkingPool: cfg.metaThinkingPool || null,
    timelineAgent: cfg.timelineAgent || null,
    hookRoutesCount: cfg.hookRoutes.length,
    toolBridgeTrustVaultPresent: Boolean(
      cfg.vcpToolboxDir && fs.existsSync(path.join(cfg.vcpToolboxDir, 'modules', 'localTrustVault.js'))
    ),
    agentDisplayName: cfg.agentDisplayName,
    defaultMaid: cfg.defaultMaid,
  };

  console.log(JSON.stringify(report, null, 2));
}

async function runInteractive() {
  const cur = readUserConfig();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  const ask = async (label, defVal = '') => {
    const suffix = defVal ? ` [${defVal}]` : '';
    const ans = await rl.question(`${label}${suffix}: `);
    const trimmed = ans.trim();
    return trimmed === '' ? defVal : trimmed;
  };

  try {
    console.log('====================================================');
    console.log('  vcp-bridge 配置向导 (Antigravity <-> VCP 生态)');
    console.log(`  数据目录: ${cur.bridgeHome}`);
    console.log('====================================================\n');

    const vcpBaseUrl = (await ask('1. VCPToolBox 服务地址', cur.vcpBaseUrl)).replace(/\/+$/, '');
    const toolboxInput = await ask(
      '2. VCPToolBox 根目录 (可选，用于只读日记检索与读取 MEMORY_READ_GRANTS)',
      cur.vcpToolboxDir ? cur.vcpToolboxDir.replace(/\\/g, '/') : ''
    );
    const vcpToolboxDir = normalizePathInput(toolboxInput, '');
    const configEnvPath = vcpToolboxDir ? path.join(vcpToolboxDir, 'config.env').replace(/\\/g, '/') : '';
    const dailynoteDir = vcpToolboxDir ? path.join(vcpToolboxDir, 'dailynote').replace(/\\/g, '/') : '';

    if (vcpToolboxDir) {
      console.log(`   -> dailynote: ${fs.existsSync(dailynoteDir) ? '已找到' : '未找到 (请稍后确认路径)'}`);
      console.log(`   -> config.env: ${fs.existsSync(configEnvPath) ? '已找到' : '未找到 (请稍后确认路径)'}`);
    }

    const chatInput = await ask(
      '3. VCPChat AppData 目录 (可选，用于只读查看角色与话题，如 .../VCPChat/AppData)',
      cur.chatAppDataDir ? cur.chatAppDataDir.replace(/\\/g, '/') : ''
    );
    const chatAppDataDir = normalizePathInput(chatInput, '');
    if (chatAppDataDir) {
      const agentsOk = fs.existsSync(path.join(chatAppDataDir, 'Agents'));
      console.log(`   -> Agents 目录: ${agentsOk ? '已找到' : '未找到 (请稍后确认路径)'}`);
    }

    const detectedDiaries = configEnvPath ? readAuthorizedDiariesFromConfigEnv(configEnvPath) : null;
    const suggestedDiaries = (cur.defaultDiaries.length ? cur.defaultDiaries : (detectedDiaries || [])).join(', ');
    const diariesInput = await ask(
      '4. 默认允许检索的日记本白名单 (逗号分隔，需与 VCPToolBox MEMORY_READ_GRANTS 一致)',
      suggestedDiaries
    );
    const defaultDiaries = parseCsv(diariesInput);

    const blockedInput = await ask(
      '5. 客户端额外屏蔽的私密日记本 (逗号分隔，可选)',
      cur.blockedDiaries.join(', ')
    );
    const blockedDiaries = parseCsv(blockedInput);

    const metaThinkingPool = await ask(
      '6. 默认元思考星池名称 (可选，留空则按通用开关处理)',
      cur.metaThinkingPool || ''
    );
    const agentDisplayName = await ask('7. 监控面板显示的助手称呼', cur.agentDisplayName || 'VCP 助手');
    const defaultMaid = await ask('8. DailyNote 写日记默认署名 (maid)', cur.defaultMaid || 'Antigravity');
    const defaultAgentName = await ask('9. VCPChat 默认读取话题的角色名 (可选)', cur.defaultAgentName || '');
    const timelineAgent = await ask('10. VCPTimeLine 月度时间线角色名 (可选，留空不请求时间线)', cur.timelineAgent || '');

    let rivermemoTokenFile = cur.rivermemoTokenFile.replace(/\\/g, '/');
    let generatedGrantLine = '';
    const existingToken = loadRiverMemoToken(cur);

    console.log('\n11. RiverMemo 独立只读令牌配置 (推荐与主 Key 分离):');
    console.log('    [1] 自动生成新的随机只读令牌并保存到数据目录');
    console.log('    [2] 使用已有令牌文件或粘贴已有令牌');
    console.log('    [3] 暂不修改令牌配置');
    const tokenChoice = await ask('    请选择 (1/2/3)', existingToken ? '3' : '1');

    if (tokenChoice === '1') {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const digest = crypto.createHash('sha256').update(rawToken).digest('hex');
      fs.mkdirSync(path.dirname(rivermemoTokenFile), { recursive: true });
      fs.writeFileSync(rivermemoTokenFile, `${rawToken}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(rivermemoTokenFile, 0o600); } catch {}
      const grantMap = { [`sha256:${digest}`]: defaultDiaries };
      generatedGrantLine = `MEMORY_READ_GRANTS='${JSON.stringify(grantMap)}'`;
      console.log(`\n   ✅ 已生成只读令牌文件: ${rivermemoTokenFile}`);
    } else if (tokenChoice === '2') {
      const pasted = await ask('    请输入已有只读令牌文件路径，或直接输入令牌字符串', rivermemoTokenFile);
      if (fs.existsSync(pasted) && fs.statSync(pasted).isFile()) {
        rivermemoTokenFile = path.resolve(pasted).replace(/\\/g, '/');
      } else if (pasted && pasted !== rivermemoTokenFile) {
        fs.mkdirSync(path.dirname(rivermemoTokenFile), { recursive: true });
        fs.writeFileSync(rivermemoTokenFile, `${pasted.trim()}\n`, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(rivermemoTokenFile, 0o600); } catch {}
        const digest = crypto.createHash('sha256').update(pasted.trim()).digest('hex');
        const grantMap = { [`sha256:${digest}`]: defaultDiaries };
        generatedGrantLine = `MEMORY_READ_GRANTS='${JSON.stringify(grantMap)}'`;
      }
    }

    const nextUserCfg = {
      vcpBaseUrl,
      vcpToolboxDir,
      configEnvPath,
      dailynoteDir,
      chatAppDataDir,
      rivermemoTokenFile,
      agentDisplayName,
      defaultMaid,
      defaultAgentName,
      selfAgentId: cur.selfAgentId || '',
      defaultDiaries,
      blockedDiaries,
      metaThinkingPool,
      timelineAgent,
      hookRoutes: cur.hookRoutes || [],
      activePersonaFile: cur.activePersonaFile.replace(/\\/g, '/'),
      workspaceCoreTags: cur.workspaceCoreTags || {},
      monitorPorts: cur.monitorPorts,
      inboxDir: cur.inboxDir.replace(/\\/g, '/'),
      hookConfigPath: cur.hookConfigPath.replace(/\\/g, '/'),
      activityFile: cur.activityFile.replace(/\\/g, '/'),
      updatedAt: Date.now(),
    };

    writeAtomicJson(cur.userConfigPath, nextUserCfg);
    fs.mkdirSync(path.join(cur.inboxDir, 'outbox'), { recursive: true });
    fs.mkdirSync(path.join(cur.inboxDir, 'receipts'), { recursive: true });
    createHookConfigStore().updateConfig({ diaries: defaultDiaries });

    const probe = await probePort(vcpBaseUrl);
    console.log('\n==================== 配置完成 ====================');
    console.log(`配置文件已写入: ${cur.userConfigPath}`);
    console.log(`Hook 配置已同步: ${cur.hookConfigPath}`);
    console.log(`VCP 服务连通探针 (${probe.host}:${probe.port}): ${probe.online ? '🟢 在线' : '🔴 离线 (请确认 VCPToolBox 已启动)'}`);

    if (generatedGrantLine) {
      console.log('\n⚠️  请手动将下面这行配置添加到你的 VCPToolBox/config.env 并重启 VCPToolBox：');
      console.log('----------------------------------------------------');
      console.log(generatedGrantLine);
      console.log('----------------------------------------------------');
    }
    console.log('\n接下来可在 Antigravity 右侧边栏 "+" 菜单打开「VCP 状态监控」面板！');
  } finally {
    rl.close();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--check') || args.has('-c')) {
    await runCheck();
    return;
  }
  await runInteractive();
}

main().catch((err) => {
  console.error('[vcp-bridge setup] error:', err?.message || err);
  process.exit(1);
});
