#!/usr/bin/env node
'use strict';
/**
 * 零打断旁路插话引擎离线单元测试：
 * 使用临时 mock ACP 子进程与临时 SQLite 数据库，零外部依赖、零真实库写入。
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const sideMod = require('../server/side-question-engine');
const teamRoles = require('../server/team-roles-engine');

const MOCK_ACP_SCRIPT = `
'use strict';
const fs = require('node:fs');
const logPath = process.env.MOCK_ACP_LOG;
const mode = process.env.MOCK_ACP_MODE || 'normal';
let buf = '';
let sidSeq = 1;
const permissionReplies = [];

function record(ev) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify(ev) + '\\n', 'utf8');
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf('\\n');
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    record({ dir: 'in', msg });

    // 收到引擎对反向权限请求的回应
    if (msg.id !== undefined && !msg.method && String(msg.id).startsWith('perm_')) {
      permissionReplies.push(msg.result);
      record({ dir: 'perm_reply', id: msg.id, result: msg.result });
      continue;
    }

    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, capabilities: {} } });
    } else if (msg.method === 'session/fork') {
      if (mode === 'fork_fail') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'fork unsupported' } });
      } else {
        const sid = 'fork_sid_' + (sidSeq++);
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
      }
    } else if (msg.method === 'session/new') {
      const sid = 'new_sid_' + (sidSeq++);
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
    } else if (msg.method === 'session/set_model') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    } else if (msg.method === 'session/set_config_option') {
      if (mode === 'config_unsupported') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'set_config_option unsupported' } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      }
    } else if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: { closed: true } });
    } else if (msg.method === 'session/cancel') {
      // 取消通知，不回复
    } else if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId;
      if (mode === 'permission') {
        send({
          jsonrpc: '2.0',
          id: 'perm_1',
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { title: 'rm -rf something' },
            options: [
              { optionId: 'opt_allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'opt_reject', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
        send({
          jsonrpc: '2.0',
          id: 'perm_2',
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { title: 'write file' },
            options: [
              { optionId: 'opt_allow2', kind: 'allow_once', name: 'Allow' },
            ],
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '已拦截危险工具并完成只读回答' },
              },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 60);
      } else if (mode === 'slow_cancel') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '流式开始…' } },
          },
        });
        // 故意挂起等待 session/cancel
      } else if (mode === 'fork_fail') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: [{ type: 'text', text: '降级快照回答' }] },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，' } },
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '旁路回答完成。' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 30);
      }
    }
  }
});
`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForStatus(engine, jobId, doneStatuses, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = engine.getInterjectStatus(jobId);
    if (st.ok && doneStatuses.includes(st.status)) return st;
    await sleep(20);
  }
  return engine.getInterjectStatus(jobId);
}

function readLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function createTempDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      extra TEXT NOT NULL,
      model TEXT,
      status TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE acp_session (
      conversation_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      session_id TEXT,
      session_status TEXT NOT NULL,
      session_config TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      msg_id TEXT,
      conversation_id TEXT NOT NULL,
      type TEXT NOT NULL,
      position TEXT,
      hidden INTEGER DEFAULT 0,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE mailbox (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      from_agent_id TEXT NOT NULL,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      summary TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE team_tasks (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      status TEXT NOT NULL,
      owner TEXT,
      updated_at INTEGER NOT NULL
    );
  `);

  const now = Date.now();
  db.prepare(
    'INSERT INTO conversations (id, name, type, extra, model, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'conv_agy_1',
    '主控验证对话',
    'antigravity',
    JSON.stringify({ workspace: 'D:/mock-ws', teamId: 'team_1' }),
    'gemini-4-neon-high',
    'running',
    now,
  );
  db.prepare(
    'INSERT INTO acp_session (conversation_id, agent_id, session_id, session_status, session_config) VALUES (?, ?, ?, ?, ?)',
  ).run(
    'conv_agy_1',
    'a9f3c21e',
    'orig_agy_sess_1234',
    'active',
    JSON.stringify({ runtime: { config_selections: { model: 'gemini-4-neon-high' } } }),
  );
  db.prepare(
    'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m1', 'm1', 'conv_agy_1', 'text', 'right', 0, JSON.stringify({ content: '帮我检查接口超时 data:image/png;base64,AAAA1111BBBB2222' }), now - 5000);
  db.prepare(
    'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m2', 'm2', 'conv_agy_1', 'thinking', 'left', 0, JSON.stringify({ content: '先排查请求链路与缓存命中情况，然后汇总给用户' }), now - 4000);
  db.prepare(
    'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m3', 'm3', 'conv_agy_1', 'tool_call', 'left', 0, JSON.stringify({ title: '读取 server.js', status: 'completed' }), now - 3000);
  db.prepare(
    'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m4', 'm4', 'conv_agy_1', 'text', 'left', 1, JSON.stringify({ content: '这条隐藏消息不应出现' }), now - 2000);
  db.prepare(
    'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('m5', 'm5', 'conv_agy_1', 'text', 'left', 0, JSON.stringify({ content: '已定位到上游超时阈值偏低。' }), now - 1000);
  db.prepare(
    'INSERT INTO mailbox (id, team_id, to_agent_id, from_agent_id, type, content, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('mb1', 'team_1', 'lead', 'worker_a', 'message', '详细正文内容', '子任务 A 已完成校验', now - 800);
  db.prepare(
    'INSERT INTO team_tasks (id, team_id, subject, status, owner, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('t1', 'team_1', '修复旁路流式超时', 'in_progress', 'worker_a', now - 500);
  db.close();
}

function makeMockSpawn(mockScriptPath, logPath, mode) {
  return (_cmd, _args, options) => {
    assert.equal(options.windowsHide, true, 'spawn 必须显式设置 windowsHide: true');
    return spawn(process.execPath, [mockScriptPath], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        MOCK_ACP_LOG: logPath,
        MOCK_ACP_MODE: mode,
      },
    });
  };
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-side-q-'));
  const mockScriptPath = path.join(tmpDir, 'mock-acp.js');
  const dbPath = path.join(tmpDir, 'test-aionui.db');
  fs.writeFileSync(mockScriptPath, MOCK_ACP_SCRIPT, 'utf8');
  createTempDb(dbPath);

  const dbBeforeBuf = fs.readFileSync(dbPath);
  const dbBeforeMtime = fs.statSync(dbPath).mtimeMs;

  try {
    // 1. 测试 inputPrefs 校验扩展（允许 smart，默认 queue，非法回退 queue）
    const trOpts = {
      dataHome: tmpDir,
      storePath: path.join(tmpDir, 'team-roles.json'),
      guardScriptPath: path.join(tmpDir, 'team-roles-guard.py'),
      cursorHooksPath: path.join(tmpDir, '.cursor', 'hooks.json'),
      antigravityHooksPath: path.join(tmpDir, '.gemini', 'antigravity', 'hooks.json'),
      aionUiDbPath: dbPath,
      assistantRulesBase: path.join(tmpDir, 'rules'),
      homedir: tmpDir,
      appDataDir: path.join(tmpDir, 'appdata'),
      syncLocalHooks: false,
      syncAssistantRules: false,
    };
    const stInit = teamRoles.saveGlobalConfig({ globalDefaults: { inputPrefs: null } }, trOpts);
    assert.equal(stInit.ok, true);
    assert.deepEqual(stInit.config.globalDefaults.inputPrefs, { followUpMode: 'queue', sendKey: 'enter' });
    const stSmart = teamRoles.saveGlobalConfig({
      globalDefaults: { inputPrefs: { followUpMode: 'smart', sendKey: 'ctrl_enter' } },
    }, trOpts);
    assert.equal(stSmart.ok, true);
    assert.deepEqual(stSmart.config.globalDefaults.inputPrefs, { followUpMode: 'smart', sendKey: 'ctrl_enter' });
    const stBad = teamRoles.saveGlobalConfig({
      globalDefaults: { inputPrefs: { followUpMode: 'invalid_val', sendKey: 'enter' } },
    }, trOpts);
    assert.equal(stBad.ok, true);
    assert.deepEqual(stBad.config.globalDefaults.inputPrefs, { followUpMode: 'queue', sendKey: 'enter' });

    // 2. 验证只读上下文包（剔除图片 base64、排除 hidden=1、含 mailbox/task/liveSummary）
    const fakeLive = () => ({
      ok: true,
      available: true,
      running: true,
      phaseLabel: '执行中',
      explicitFocus: '正在核对路由超时',
      stepsSummary: { total: 4, done: 2, inProgress: 1, currentStep: '补充单元测试' },
      actions: [{ verb: '跑校验', summary: 'eslint', status: 'running' }],
      workers: [{ role: '后端检查', task: '静态分析', status: 'running' }],
    });
    const ctx = sideMod.buildLiveContextPacket({
      conversationId: 'conv_agy_1',
      dbPath,
      liveActivityFn: fakeLive,
    });
    assert.equal(ctx.type, 'antigravity');
    assert.equal(ctx.agentId, 'a9f3c21e');
    assert.equal(ctx.sessionId, 'orig_agy_sess_1234');
    assert.ok(ctx.contextText.includes('[已省略图片数据]'), '应剔除图片 base64');
    assert.ok(!ctx.contextText.includes('AAAA1111BBBB2222'), '不应保留 base64 原串');
    assert.ok(!ctx.contextText.includes('这条隐藏消息不应出现'), '应排除 hidden=1 消息');
    assert.ok(ctx.contextText.includes('子任务 A 已完成校验'), '应包含 mailbox 摘要');
    assert.ok(ctx.contextText.includes('修复旁路流式超时'), '应包含 in_progress 团队任务');
    assert.ok(ctx.liveSummary.includes('正在核对路由超时'), '应包含实时焦点');
    assert.ok(ctx.contextText.length <= 6000, '总上下文包必须 <= 6000 字');

    // 3. Antigravity 空闲对话优先 session/fork + 流式累加 + 连续追问复用 + shutdown 发送 session/close
    const idleFakeLive = () => ({ ...fakeLive(), running: false, phaseLabel: '待命中' });
    const log1 = path.join(tmpDir, 'log1.jsonl');
    const engine1 = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, log1, 'normal'),
      dbPath,
      liveActivityFn: idleFakeLive,
      shutdownGraceMs: 120,
    });

    // 空问题与超长问题校验
    const badEmpty = engine1.startInterject({ conversationId: 'conv_agy_1', question: '   ' });
    assert.equal(badEmpty.ok, false);
    assert.equal(badEmpty.error, 'INVALID_QUESTION');
    const badLong = engine1.startInterject({ conversationId: 'conv_agy_1', question: 'x'.repeat(4001) });
    assert.equal(badLong.ok, false);
    assert.equal(badLong.error, 'INVALID_QUESTION');
    assert.equal(engine1.getInterjectStatus('ij_nonexistent').error, 'JOB_NOT_FOUND');

    const j1 = engine1.startInterject({ conversationId: 'conv_agy_1', question: '现在进度如何？' });
    assert.equal(j1.ok, true);
    assert.equal(j1.status, 'running');
    const s1 = await waitForStatus(engine1, j1.jobId, ['done', 'error']);
    assert.equal(s1.status, 'done');
    assert.equal(s1.engine, 'agy_fork');
    assert.equal(s1.reused, false);
    assert.equal(s1.text, '你好，旁路回答完成。');

    const j2 = engine1.startInterject({ conversationId: 'conv_agy_1', question: '那下一步呢？' });
    const s2 = await waitForStatus(engine1, j2.jobId, ['done', 'error']);
    assert.equal(s2.status, 'done');
    assert.equal(s2.engine, 'agy_fork');
    assert.equal(s2.reused, true, '连续追问同一对话必须复用旁路会话');

    await engine1.shutdown();
    const inMsgs1 = readLog(log1).filter((e) => e.dir === 'in').map((e) => e.msg);
    const events1 = inMsgs1.map((m) => m.method);
    assert.equal(events1.filter((m) => m === 'session/fork').length, 1, '连续追问不应重复 fork');
    assert.equal(events1.filter((m) => m === 'session/new').length, 0);
    assert.equal(events1.filter((m) => m === 'session/set_model').length, 1, '新建/分叉会话应尝试设置模型');
    const cfgMsgs1 = inMsgs1.filter((m) => m.method === 'session/set_config_option');
    assert.deepEqual(
      cfgMsgs1.map((m) => ({ configId: m.params.configId, value: m.params.value })),
      [
        { configId: 'thought_level', value: 'low' },
        { configId: 'mode', value: 'plan' },
      ],
      '分叉旁路会话应仅发送一次 thought_level=low 与 mode=plan',
    );
    assert.ok(events1.indexOf('session/set_model') < events1.indexOf('session/set_config_option'), 'set_config_option 应在 set_model 之后');
    assert.ok(events1.lastIndexOf('session/set_config_option') < events1.indexOf('session/prompt'), 'set_config_option 应在首个 prompt 之前');
    assert.ok(events1.includes('session/close'), 'shutdown 应发出 session/close');

    // 4. fork 失败自动降级 session/new -> engine=live_snapshot 且包含上下文
    const log2 = path.join(tmpDir, 'log2.jsonl');
    const engine2 = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, log2, 'fork_fail'),
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 120,
    });
    const j3 = engine2.startInterject({ conversationId: 'conv_agy_1', question: '总结刚才的排查' });
    const s3 = await waitForStatus(engine2, j3.jobId, ['done', 'error']);
    assert.equal(s3.status, 'done');
    assert.equal(s3.engine, 'live_snapshot');
    assert.equal(s3.text, '降级快照回答');
    await engine2.shutdown();
    const inMsgs2 = readLog(log2).filter((e) => e.dir === 'in').map((e) => e.msg);
    const prompt2 = inMsgs2.find((m) => m.method === 'session/prompt');
    assert.ok(prompt2 && prompt2.params.prompt[0].text.includes('修复旁路流式超时'), '降级首轮 prompt 应注入实时上下文');
    const cfgMsgs2 = inMsgs2.filter((m) => m.method === 'session/set_config_option');
    assert.deepEqual(
      cfgMsgs2.map((m) => ({ configId: m.params.configId, value: m.params.value })),
      [
        { configId: 'thought_level', value: 'low' },
        { configId: 'mode', value: 'plan' },
      ],
      '降级新建旁路会话同样应发送 thought_level=low 与 mode=plan',
    );

    // 5. 严格只读硬拦截：服务端请求权限时一律自动拒绝
    const log3 = path.join(tmpDir, 'log3.jsonl');
    const engine3 = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, log3, 'permission'),
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 120,
    });
    const j4 = engine3.startInterject({ conversationId: 'conv_agy_1', question: '执行一下清理' });
    const s4 = await waitForStatus(engine3, j4.jobId, ['done', 'error']);
    assert.equal(s4.status, 'done');
    assert.equal(s4.text, '已拦截危险工具并完成只读回答');
    await engine3.shutdown();
    const permReplies = readLog(log3).filter((e) => e.dir === 'perm_reply');
    assert.equal(permReplies.length, 2, '两次权限请求都必须回复');
    assert.deepEqual(permReplies[0].result, { outcome: { outcome: 'selected', optionId: 'opt_reject' } });
    assert.deepEqual(permReplies[1].result, { outcome: { outcome: 'cancelled' } });

    // 6. cancelInterject 发出 session/cancel 并标 cancelled
    const log4 = path.join(tmpDir, 'log4.jsonl');
    const engine4 = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, log4, 'slow_cancel'),
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 120,
    });
    const j5 = engine4.startInterject({ conversationId: 'conv_agy_1', question: '长任务测试' });
    // 等到收到首个流式块并绑定 sessionId 后取消
    const waitStart = Date.now();
    while (Date.now() - waitStart < 3000) {
      const cur = engine4.getInterjectStatus(j5.jobId);
      if (cur.text && cur.text.includes('流式开始')) break;
      await sleep(15);
    }
    const cancelRes = engine4.cancelInterject(j5.jobId);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(engine4.getInterjectStatus(j5.jobId).status, 'cancelled');
    await sleep(40);
    await engine4.shutdown();
    const cancelEv = readLog(log4).find((e) => e.dir === 'in' && e.msg.method === 'session/cancel');
    assert.ok(cancelEv, 'cancelInterject 必须向 ACP 发送 session/cancel');

    // 7. 确认 SQLite 数据库文件严格零写入（字节内容与 mtime 完全未变）
    const dbAfterBuf = fs.readFileSync(dbPath);
    const dbAfterMtime = fs.statSync(dbPath).mtimeMs;
    assert.equal(Buffer.compare(dbBeforeBuf, dbAfterBuf), 0, 'SQLite 内容必须完全未变化');
    assert.equal(dbAfterMtime, dbBeforeMtime, 'SQLite mtime 必须完全未变化');

    // 8. 全队实时进展聚合：空闲 lead + 运行中 teammate（含 teams 表、messages 工具/文本、liveActivityFn 实时态）
    const teamDbPath = path.join(tmpDir, 'test-team-aionui.db');
    {
      const tdb = new DatabaseSync(teamDbPath);
      tdb.exec(`
        CREATE TABLE conversations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          extra TEXT NOT NULL,
          model TEXT,
          status TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          msg_id TEXT,
          conversation_id TEXT NOT NULL,
          type TEXT NOT NULL,
          position TEXT,
          hidden INTEGER DEFAULT 0,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE mailbox (
          id TEXT PRIMARY KEY,
          team_id TEXT NOT NULL,
          to_agent_id TEXT NOT NULL,
          from_agent_id TEXT NOT NULL,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          summary TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE teams (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          lead_agent_id TEXT,
          agents TEXT NOT NULL
        );
      `);
      const now = Date.now();
      const insConv = tdb.prepare(
        'INSERT INTO conversations (id, name, type, extra, model, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insConv.run('conv_lead', '总控会话', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'idle', now);
      insConv.run('conv_mate_1', '后端核查队友', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'running', now);
      insConv.run('conv_mate_2', '备用队友2', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'idle', now);
      insConv.run('conv_mate_3', '备用队友3', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'idle', now);
      insConv.run('conv_mate_4', '备用队友4', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'idle', now);
      insConv.run('conv_mate_5', '超限队友5', 'antigravity', JSON.stringify({ teamId: 'team_agg' }), 'gemini-4-neon-high', 'idle', now);

      tdb.prepare('INSERT INTO teams (id, name, lead_agent_id, agents) VALUES (?, ?, ?, ?)').run(
        'team_agg',
        '聚合测试队',
        'slot_lead',
        JSON.stringify([
          { slot_id: 'slot_lead', role: 'lead', agentName: '总控', conversation_id: 'conv_lead' },
          { slot_id: 'slot_m1', role: 'worker', agentName: '执行队友甲', conversation_id: 'conv_mate_1' },
          { slot_id: 'slot_m2', role: 'worker', agentName: '执行队友乙', conversation_id: 'conv_mate_2' },
          { slot_id: 'slot_m3', role: 'worker', agentName: '执行队友丙', conversation_id: 'conv_mate_3' },
          { slot_id: 'slot_m4', role: 'worker', agentName: '执行队友丁', conversation_id: 'conv_mate_4' },
          { slot_id: 'slot_m5', role: 'worker', agentName: '超限队友戊', conversation_id: 'conv_mate_5' },
        ]),
      );

      const insMsg = tdb.prepare(
        'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insMsg.run('lm1', 'lm1', 'conv_lead', 'text', 'right', 0, JSON.stringify({ content: '帮我盯一下团队进度' }), now - 4000);
      insMsg.run('mm1', 'mm1', 'conv_mate_1', 'tool_call', 'left', 0, JSON.stringify({ title: '检查接口超时日志', status: 'in_progress' }), now - 2500);
      insMsg.run('mm2', 'mm2', 'conv_mate_1', 'text', 'left', 0, JSON.stringify({ content: `正在汇总异常栈：${'详'.repeat(260)}` }), now - 1500);
      insMsg.run('mm3', 'mm3', 'conv_mate_1', 'text', 'left', 1, JSON.stringify({ content: '队友隐藏消息不应泄露' }), now - 500);
      insMsg.run('mm2_1', 'mm2_1', 'conv_mate_2', 'text', 'left', 0, JSON.stringify({ content: '队友乙待命中' }), now - 1000);
      insMsg.run('mm3_1', 'mm3_1', 'conv_mate_3', 'text', 'left', 0, JSON.stringify({ content: '队友丙待命中' }), now - 1000);
      insMsg.run('mm4_1', 'mm4_1', 'conv_mate_4', 'text', 'left', 0, JSON.stringify({ content: '队友丁待命中' }), now - 1000);
      insMsg.run('mm5_1', 'mm5_1', 'conv_mate_5', 'text', 'left', 0, JSON.stringify({ content: '超限队友戊不应出现' }), now - 1000);

      tdb.prepare(
        'INSERT INTO mailbox (id, team_id, to_agent_id, from_agent_id, type, content, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('tmb1', 'team_agg', 'slot_lead', 'slot_m1', 'message', '正文', '早前已发开工确认', now - 3000);
      tdb.close();
    }
    const teamDbBeforeBuf = fs.readFileSync(teamDbPath);
    const teamDbBeforeMtime = fs.statSync(teamDbPath).mtimeMs;

    const teamLiveFn = ({ conversationId }) => {
      if (conversationId === 'conv_lead') {
        return {
          ok: true,
          available: true,
          running: false,
          phaseLabel: '待命中',
          explicitFocus: '等待队友回执',
        };
      }
      if (conversationId === 'conv_mate_1') {
        return {
          ok: true,
          available: true,
          running: true,
          phaseLabel: '执行中',
          explicitFocus: '正在排查重试链路',
          stepsSummary: { total: 5, done: 2, inProgress: 1, currentStep: '补充边界测试' },
          actions: [{ verb: '运行检查', summary: 'unit-test', status: 'running' }],
          workers: [{ role: '子核查', task: '扫描超时配置', status: 'running' }],
        };
      }
      if (conversationId === 'conv_mate_3') {
        throw new Error('模拟单个队友状态读取失败');
      }
      return { ok: true, available: true, running: false, phaseLabel: '待命中' };
    };

    const teamCtx = sideMod.buildLiveContextPacket({
      conversationId: 'conv_lead',
      dbPath: teamDbPath,
      liveActivityFn: teamLiveFn,
    });
    assert.equal(teamCtx.running, false, 'lead 自身应为空闲');
    assert.equal(teamCtx.teamAnyRunning, true, '任一队友运行中时 teamAnyRunning 应为 true');
    assert.ok(teamCtx.contextText.includes('## 团队其他成员实时进展'), '应包含团队其他成员实时进展段落');
    const idxLive = teamCtx.contextText.indexOf('## 实时现场');
    const idxTeam = teamCtx.contextText.indexOf('## 团队其他成员实时进展');
    const idxMail = teamCtx.contextText.indexOf('## 最近团队邮件');
    assert.ok(idxLive >= 0 && idxTeam > idxLive && idxMail > idxTeam, '段落顺序必须在实时现场之后、最近团队邮件之前');
    assert.ok(teamCtx.contextText.includes('执行队友甲'), '应包含运行中队友名称');
    assert.ok(teamCtx.contextText.includes('正在排查重试链路'), '应包含队友实时焦点');
    assert.ok(teamCtx.contextText.includes('2/5，进行中：补充边界测试'), '应包含队友步骤进度');
    assert.ok(teamCtx.contextText.includes('运行检查 unit-test'), '应包含队友运行中工具');
    assert.ok(teamCtx.contextText.includes('子核查（扫描超时配置）'), '应包含队友运行中子代理');
    assert.ok(teamCtx.contextText.includes('检查接口超时日志（in_progress）'), '应包含队友最新工具消息');
    assert.ok(teamCtx.contextText.includes('正在汇总异常栈：'), '应包含队友最新文本消息');
    assert.ok(!teamCtx.contextText.includes('详'.repeat(210)), '队友单条消息必须截断 <= 200 字');
    assert.ok(!teamCtx.contextText.includes('队友隐藏消息不应泄露'), '应排除队友 hidden=1 消息');
    assert.ok(teamCtx.contextText.includes('队友丙待命中'), '单个队友 liveActivityFn 抛错不应中断其消息采集');
    assert.ok(!teamCtx.contextText.includes('超限队友戊'), '最多采集 4 个其他队友');
    assert.ok(!teamCtx.contextText.includes('超限队友戊不应出现'), '第 5 个队友消息不应采集');
    assert.ok(teamCtx.contextText.length <= 6000, '总上下文包必须 <= 6000 字');

    // 验证 agy_fork 首次与复用追问同样注入团队其他成员实时进展
    const logTeam = path.join(tmpDir, 'log-team.jsonl');
    const engineTeam = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, logTeam, 'fork_fail'),
      dbPath: teamDbPath,
      liveActivityFn: teamLiveFn,
      shutdownGraceMs: 120,
    });
    const tj1 = engineTeam.startInterject({ conversationId: 'conv_lead', question: '队友做到哪了？' });
    const ts1 = await waitForStatus(engineTeam, tj1.jobId, ['done', 'error']);
    assert.equal(ts1.status, 'done');
    const tj2 = engineTeam.startInterject({ conversationId: 'conv_lead', question: '再确认一下步骤' });
    const ts2 = await waitForStatus(engineTeam, tj2.jobId, ['done', 'error']);
    assert.equal(ts2.status, 'done');
    assert.equal(ts2.reused, true);
    await engineTeam.shutdown();
    const teamPrompts = readLog(logTeam).filter((e) => e.dir === 'in' && e.msg.method === 'session/prompt');
    assert.equal(teamPrompts.length, 2);
    assert.ok(teamPrompts[0].msg.params.prompt[0].text.includes('正在排查重试链路'), '首轮 prompt 应含队友焦点');
    assert.ok(teamPrompts[0].msg.params.prompt[0].text.includes('团队其他成员实时进展'), '系统提示与上下文应含队友进度指引');
    assert.ok(teamPrompts[1].msg.params.prompt[0].text.includes('2/5，进行中：补充边界测试'), '追问 prompt 应含最新队友步骤');

    const teamDbAfterBuf = fs.readFileSync(teamDbPath);
    const teamDbAfterMtime = fs.statSync(teamDbPath).mtimeMs;
    assert.equal(Buffer.compare(teamDbBeforeBuf, teamDbAfterBuf), 0, '团队测试 SQLite 内容必须完全未变化');
    assert.equal(teamDbAfterMtime, teamDbBeforeMtime, '团队测试 SQLite mtime 必须完全未变化');

    // 9. mock 返回不支持 session/set_config_option 时优雅忽略、不阻塞回答
    const logCfgErr = path.join(tmpDir, 'log-cfg-err.jsonl');
    const engineCfgErr = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, logCfgErr, 'config_unsupported'),
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 120,
    });
    const jCfg = engineCfgErr.startInterject({ conversationId: 'conv_agy_1', question: '配置项不支持测试' });
    const sCfg = await waitForStatus(engineCfgErr, jCfg.jobId, ['done', 'error']);
    assert.equal(sCfg.status, 'done', 'set_config_option 报错时应优雅忽略并正常完成');
    assert.equal(sCfg.text, '你好，旁路回答完成。');
    await engineCfgErr.shutdown();
    const cfgErrMsgs = readLog(logCfgErr).filter((e) => e.dir === 'in' && e.msg.method === 'session/set_config_option');
    assert.deepEqual(
      cfgErrMsgs.map((e) => ({ configId: e.msg.params.configId, value: e.msg.params.value })),
      [
        { configId: 'thought_level', value: 'low' },
        { configId: 'mode', value: 'plan' },
      ],
      '第一条 config_option 报错后仍应继续尝试第二条',
    );

    // 10. resolveAgyBin + tips/已完成步骤/耗时/后台等待改写 + 连续追问增量上下文
    assert.equal(sideMod.resolveAgyBin('C:/custom/agy.exe'), 'C:/custom/agy.exe');
    const prevAgyEnv = process.env.CLAUDEBRIDGE_AGY_BIN;
    try {
      process.env.CLAUDEBRIDGE_AGY_BIN = mockScriptPath;
      assert.equal(sideMod.resolveAgyBin(''), mockScriptPath);
    } finally {
      if (prevAgyEnv === undefined) delete process.env.CLAUDEBRIDGE_AGY_BIN;
      else process.env.CLAUDEBRIDGE_AGY_BIN = prevAgyEnv;
    }

    const richDbPath = path.join(tmpDir, 'test-rich.db');
    createTempDb(richDbPath);
    {
      const rdb = new DatabaseSync(richDbPath);
      const tNow = Date.now();
      rdb.prepare(
        'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'm_tip_bg',
        'm_tip_bg',
        'conv_agy_1',
        'tips',
        'left',
        0,
        JSON.stringify({ type: 'error', content: 'root agent idle; waiting up to 1h0m0s for 1 background task(s)' }),
        tNow + 100,
      );
      rdb.prepare(
        'INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'm_tip_real',
        'm_tip_real',
        'conv_agy_1',
        'tips',
        'left',
        0,
        JSON.stringify({ type: 'error', content: 'TLS handshake timeout' }),
        tNow + 200,
      );
      rdb.close();
    }
    const richLive = () => ({
      ok: true,
      available: true,
      running: true,
      elapsedSec: 135,
      phaseLabel: '执行中',
      explicitFocus: '跑回归套件',
      phaseDetail: '正在校验第 3 组场景',
      actions: [
        { verb: '读取', summary: 'world.gd', status: 'completed' },
        { verb: '运行', summary: 'lint', status: 'done' },
        { verb: '跑命令', summary: 'regression', status: 'running' },
      ],
      lastError: 'root agent idle; waiting up to 1h0m0s for 1 background task(s)',
    });
    const richCtx = sideMod.buildLiveContextPacket({
      conversationId: 'conv_agy_1',
      dbPath: richDbPath,
      liveActivityFn: richLive,
    });
    assert.ok(richCtx.liveSummary.includes('已运行 2分15秒'), 'liveSummary should include elapsed duration');
    assert.ok(richCtx.liveSummary.includes('当前细节：正在校验第 3 组场景'), 'liveSummary should include phaseDetail');
    assert.ok(richCtx.liveSummary.includes('刚完成步骤：读取 world.gd；运行 lint'), 'liveSummary should include recent done actions');
    assert.ok(richCtx.liveSummary.includes('上一轮后台等待被打断（非上游故障）'), 'liveSummary should rewrite bg wait log');
    assert.ok(richCtx.contextText.includes('[状态提示] 上一轮后台等待被打断（非模型故障）'), 'tips bg wait should be rewritten');
    assert.ok(richCtx.contextText.includes('[异常提示] TLS handshake timeout'), 'real tips error should be kept');
    assert.ok(Array.isArray(richCtx.recentMessagesTail) && richCtx.recentMessagesTail.length > 0, 'recentMessagesTail expected');
    assert.ok(Array.isArray(richCtx.recentToolsTail) && richCtx.recentToolsTail.length > 0, 'recentToolsTail expected');

    const logDelta = path.join(tmpDir, 'log-delta.jsonl');
    const engineDelta = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, logDelta, 'fork_fail'),
      dbPath: richDbPath,
      liveActivityFn: richLive,
      shutdownGraceMs: 120,
    });
    const dj1 = engineDelta.startInterject({ conversationId: 'conv_agy_1', question: '先看现场' });
    assert.equal((await waitForStatus(engineDelta, dj1.jobId, ['done', 'error'])).status, 'done');
    const dj2 = engineDelta.startInterject({ conversationId: 'conv_agy_1', question: '最新消息是什么' });
    const ds2 = await waitForStatus(engineDelta, dj2.jobId, ['done', 'error']);
    assert.equal(ds2.status, 'done');
    assert.equal(ds2.reused, true);
    await engineDelta.shutdown();
    const deltaPrompts = readLog(logDelta).filter((e) => e.dir === 'in' && e.msg.method === 'session/prompt');
    assert.equal(deltaPrompts.length, 2);
    assert.ok(deltaPrompts[1].msg.params.prompt[0].text.includes('【最新动态增量】'), 'reused prompt should carry incremental tail');
    assert.ok(deltaPrompts[1].msg.params.prompt[0].text.includes('TLS handshake timeout'), 'reused prompt delta should contain latest tips message');

    // 11. 忙碌 Antigravity 跳过 fork + 本地现场速报兜底 + 结构化 compact-handoff 摘要
    const logBusySkip = path.join(tmpDir, 'log-busy-skip.jsonl');
    const engineBusySkip = sideMod.createSideQuestionEngine({
      spawnImpl: makeMockSpawn(mockScriptPath, logBusySkip, 'normal'),
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 120,
    });
    const jBusy = engineBusySkip.startInterject({ conversationId: 'conv_agy_1', question: '忙碌跳过分叉验证' });
    const sBusy = await waitForStatus(engineBusySkip, jBusy.jobId, ['done', 'error']);
    assert.equal(sBusy.status, 'done');
    assert.equal(sBusy.engine, 'live_snapshot', 'running:true Antigravity must skip session/fork');
    await engineBusySkip.shutdown();
    assert.equal(readLog(logBusySkip).filter((e) => e.dir === 'in' && e.msg.method === 'session/fork').length, 0);

    const engineFallback = sideMod.createSideQuestionEngine({
      spawnImpl: () => { const e = new Error('spawn agy.exe ENOENT'); e.code = 'ENOENT'; throw e; },
      dbPath,
      liveActivityFn: fakeLive,
      shutdownGraceMs: 60,
    });
    const jFb = engineFallback.startInterject({ conversationId: 'conv_agy_1', question: '现在进度咋样了？' });
    const sFb = await waitForStatus(engineFallback, jFb.jobId, ['done', 'error']);
    assert.equal(sFb.status, 'done', 'ENOENT must fall back cleanly to local live summary');
    assert.equal(sFb.engine, 'local_fallback');
    assert.ok(sFb.text.includes('正在核对路由超时'), 'local fallback must contain live focus');
    await engineFallback.shutdown();

    const handoff = sideMod.buildCompactHandoffSummary({
      conversationId: 'conv_agy_1',
      dbPath,
      liveActivityFn: fakeLive,
    });
    assert.equal(handoff.ok, true);
    assert.ok(handoff.handoffMarkdown.includes('<context_handoff>'), 'handoff must include XML checkpoint block');
    assert.ok(handoff.retentionHint && handoff.retentionHint.length > 0, 'retentionHint must be non-empty');
    assert.ok(handoff.taskStats && handoff.taskStats.inProgress >= 1, 'taskStats should count in_progress tasks');

    console.log(JSON.stringify({ ok: true, tests: 11 }));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
