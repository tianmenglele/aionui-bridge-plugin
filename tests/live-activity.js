#!/usr/bin/env node
'use strict';
/**
 * 隔离测试：全 AI 实时工作透视只读聚合器与 /__takt/team-roles/activity 接口
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const liveReader = require('../server/live-activity-reader');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function waitPort(port, ms = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.end(); resolve(); });
      s.on('error', () => {
        if (Date.now() - start > ms) reject(new Error(`timeout port ${port}`));
        else setTimeout(tryOnce, 120);
      });
    };
    tryOnce();
  });
}

function httpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      const ch = [];
      res.on('data', (d) => ch.push(d));
      res.on('end', () => {
        const text = Buffer.concat(ch).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function testDeThemedRedline() {
  const banned = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'godot', '美术', '数值'];
  for (const rel of ['live-activity-reader.js', 'team-roles-aionui-adapter.js']) {
    const txt = fs.readFileSync(path.join(root, 'server', rel), 'utf8').toLowerCase();
    for (const w of banned) {
      assert.equal(txt.includes(w), false, `${rel} must not contain banned word: ${w}`);
    }
  }
  console.log('live-activity-reader + team-roles-aionui-adapter redline: ok');
}

function testSafeSessionIdTraversalGuard() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-sec-'));
  try {
    assert.equal(liveReader.readAntigravityTranscriptTail('../../etc/passwd', { antigravityBrainRoot: tmp }), null);
    assert.equal(liveReader.readAntigravityTranscriptTail('short', { antigravityBrainRoot: tmp }), null);
    assert.equal(liveReader.readAntigravityTranscriptTail('a/b/c/12345678', { antigravityBrainRoot: tmp }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('sessionId traversal guard: ok');
}

function setupIsolatedDb() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-act-'));
  const home = path.join(base, 'home');
  const dataHome = path.join(home, '.claudebridge');
  const appDataDir = path.join(home, 'AppData', 'Roaming');
  const aionDir = path.join(appDataDir, 'AionUi', 'aionui');
  const brainRoot = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(aionDir, { recursive: true });

  const dbPath = path.join(aionDir, 'aionui-backend.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, lead_agent_id TEXT, agents TEXT);
    CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, msg_id TEXT, conversation_id TEXT, type TEXT, position TEXT, hidden INTEGER, content TEXT, created_at INTEGER);
    CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
  `);

  const sidAgy = '102d9e9c_test_agy_session_01';
  const trLogDir = path.join(brainRoot, sidAgy, '.system_generated', 'logs');
  fs.mkdirSync(trLogDir, { recursive: true });
  const trLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-17T10:00:00Z', content: '排查登录卡顿' }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-17T10:00:04Z',
      model: 'gemini-4-neon-high',
      input_tokens: 1200,
      cache_read_tokens: 340000,
      thinking: '先只读定位防抖钩子，再核对全链路延时来源。',
      tool_calls: [
        { name: 'run_command', args: JSON.stringify({ toolSummary: '执行历史索引脚本', CommandLine: 'node index.js' }) },
        { name: 'run_command', args: JSON.stringify({ toolSummary: '运行日志监听守护', CommandLine: 'node watch.js' }) },
        { name: 'update_steps', args: JSON.stringify({ steps: JSON.stringify([{ status: 'done', title: '核对连接状态' }, { status: 'in_progress', title: '优化轮询频率' }, { status: 'pending', title: '跑回归验证' }]) }) },
        { name: 'exit_plan_mode', args: JSON.stringify({ plan: '# 性能优化执行计划\n\n## 步骤\n- 加上防抖\n- 实测耗时' }) },
        { name: 'update_focus', args: JSON.stringify({ focus: '正在核对轮询节流配置' }) },
      ],
    }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: '2026-12-17T10:00:05Z', content: `Tool is running as a background task with task id: ${sidAgy}/task-101` }),
    JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', created_at: '2026-12-17T10:00:08Z', content: `Task id "${sidAgy}/task-101" finished with result: ok exit code 0` }),
    JSON.stringify({ step_index: 5, type: 'GENERIC', created_at: '2026-12-17T10:00:10Z', content: `Tool is running as a background task with task id: ${sidAgy}/task-102` }),
  ];
  fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${trLines.join('\n')}\n`, 'utf8');

  // 与 transcript.jsonl 保持同一时间纪元（避免跨 56 年触发跨轮孤儿子代理收敛）
  const agyBaseMs = Date.parse('2026-12-17T10:00:00Z');
  // Seed Antigravity conversation (running)
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv-agy-1', 'Antigravity', 'antigravity', 'running',
    JSON.stringify({ teamId: 'team-1', backend: 'antigravity', current_model_id: 'gemini-pro-orchestrator-neon' }),
    agyBaseMs + 100000,
  );
  db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
    'conv-agy-1', 'a9f3c21e', sidAgy, 'running',
    JSON.stringify({ runtime: { current_model_id: 'gemini-pro-orchestrator-neon', context_usage: { used: 99999999 } } }),
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm1', 'm1', 'conv-agy-1', 'text', 'right', 0, JSON.stringify({ content: '帮我加快响应并看进度' }), agyBaseMs,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm2', 'm2', 'conv-agy-1', 'tool_call', 'left', 0,
    JSON.stringify({ call_id: `${sidAgy}-step-10`, name: 'read_file', args: { Path: 'C:\\ws\\src\\app.js', StartLine: 10, EndLine: 40 }, status: 'completed' }),
    agyBaseMs + 1000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm3', 'm3', 'conv-agy-1', 'tool_call', 'left', 0,
    JSON.stringify({ call_id: `${sidAgy}-step-11`, name: 'edit_file', args: { Path: 'C:\\ws\\src\\handler.js' }, status: 'running' }),
    agyBaseMs + 2000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm4', 'm4', 'conv-agy-1', 'tool_call', 'left', 0,
    JSON.stringify({
      call_id: `${sidAgy}-step-12`,
      name: 'subagent: 代码调研员',
      args: JSON.stringify([{ type: 'research', role: '代码调研员', prompt: '核对全部渲染调用点' }]),
      status: 'running',
    }),
    agyBaseMs + 3000,
  );

  // Seed Claude / ACP conversation (running concurrently as teammate in team-1)
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv-claude-1', 'VPS Claude', 'acp', 'running',
    JSON.stringify({ teamId: 'team-1', backend: 'custom', current_model_id: 'opus' }),
    190000,
  );
  db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
    'conv-claude-1', 'vps_claude_cc_remote', 'sess-claude-1', 'running',
    JSON.stringify({ runtime: { current_model_id: 'opus', config_selections: { model: 'claude-fable-5-2', effort: 'high' }, context_usage: { used: 180000, size: 1000000 } } }),
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm1', 'cm1', 'conv-claude-1', 'text', 'right', 0, JSON.stringify({ content: '审校接口契约' }), 150000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm2', 'cm2', 'conv-claude-1', 'thinking', 'left', 0, JSON.stringify({ content: '我先核对路由签名再回复。', status: 'done' }), 151000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm3', 'cm3', 'conv-claude-1', 'acp_tool_call', 'left', 0,
    JSON.stringify({ update: { tool_call_id: 'tc-1', status: 'completed', title: 'TodoWrite', kind: 'execute', raw_input: { todos: [{ content: '检查鉴权头', status: 'completed' }, { content: '核对返回字段', status: 'in_progress' }] } } }),
    152000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm4', 'cm4', 'conv-claude-1', 'acp_tool_call', 'left', 0,
    JSON.stringify({ update: { tool_call_id: 'tc-2', status: 'completed', title: 'Read /workspace/src/route.js', kind: 'read', raw_input: { file_path: '/workspace/src/route.js' } } }),
    153000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm5', 'cm5', 'conv-claude-1', 'acp_tool_call', 'left', 0,
    JSON.stringify({ update: { tool_call_id: 'tc-3', status: 'completed', title: 'mcp__aionui-team__team_send_message', kind: 'execute', raw_input: { to: 's1', message: '[通过]' } } }),
    154000,
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'cm6', 'cm6', 'conv-claude-1', 'acp_tool_call', 'left', 0,
    JSON.stringify({ update: { tool_call_id: 'tc-4', status: 'running', title: 'Agent', kind: 'execute', raw_input: { subagent_type: 'Explore', description: '检查配置依赖' } } }),
    155000,
  );

  db.prepare('INSERT INTO team_tasks VALUES (?, ?, ?, ?, ?)').run(
    'task-1', 'team-1', '验证实时透视任务板显示', 'in_progress', 195000,
  );
  const idleFreshMs = Date.now() - 2 * 60 * 1000;
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
    'conv-agy-2', 'Antigravity Idle', 'antigravity', 'finished',
    JSON.stringify({ teamId: 'team-1', backend: 'antigravity', current_model_id: 'gemini-pro-orchestrator-neon' }),
    idleFreshMs - 1000,
  );
  db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
    'conv-agy-2', 'a9f3c21e', '102d9e9c_test_agy_idle_02', 'idle',
    JSON.stringify({ runtime: { current_model_id: 'gemini-pro-orchestrator-neon' } }),
  );
  db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'm2-1', 'm2-1', 'conv-agy-2', 'text', 'right', 0, JSON.stringify({ content: '等待回应的新提问' }), idleFreshMs,
  );
  db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?)').run(
    'team-1', '研发一组', 's1',
    JSON.stringify([{ slot_id: 's1', conversation_id: 'conv-agy-1', role: 'lead', agentName: 'Antigravity' }, { slot_id: 's2', conversation_id: 'conv-claude-1', role: 'teammate', agentName: 'VPS Claude' }]),
  );

  db.close();
  return { base, home, dataHome, appDataDir, dbPath, brainRoot };
}

function testAntigravityAndAcpAggregation() {
  const ctx = setupIsolatedDb();
  try {
    const agy = liveReader.readConversationLiveActivity({
      conversationId: 'conv-agy-1',
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(agy.ok, true);
    assert.equal(agy.available, true);
    assert.equal(agy.running, true);
    assert.equal(agy.phase, 'executing');
    assert.equal(agy.phaseLabel, '执行中');
    assert.ok(agy.currentFocus.includes('派子代理'));
    assert.ok(agy.currentFocus.includes('代码调研员'));
    assert.equal(agy.liveModelLabel, 'Neon · 高');
    assert.equal(agy.contextTokens, 341200);
    assert.equal(agy.contextLevel, 'ok'); // 341.2K / 1M (34%) is healthy under pct-based 1M grading
    assert.equal(agy.stepsSummary.total, 3);
    assert.equal(agy.stepsSummary.done, 1);
    assert.equal(agy.stepsSummary.pct, 33);
    assert.equal(agy.stepsSummary.currentStep, '优化轮询频率');
    assert.equal(agy.plan && agy.plan.title, '性能优化执行计划');
    assert.ok(agy.thinking.length >= 1 && agy.thinking[0].text.includes('防抖钩子'));
    assert.ok(Array.isArray(agy.timelineThinking) && agy.timelineThinking.length >= 1);
    assert.equal(agy.timelineThinking[0].stepIndex, 2);
    assert.equal(agy.timelineThinking[0].toolCount, 5);
    assert.ok(agy.timelineThinking[0].durationSec >= 1);
    assert.equal(agy.actions[0].verb, '派子代理');
    assert.equal(agy.actions[1].verb, '改文件');
    assert.equal(agy.actions[2].verb, '读文件');
    assert.ok(agy.actions[2].summary.includes('app.js (L10-40)'));
    assert.equal(agy.teamTasks.length, 1);
    assert.ok(agy.toolCallsTotal >= 3, 'toolCallsTotal should be >= 3');
    assert.ok(Array.isArray(agy.changedFiles) && agy.changedFiles.some((f) => f.name === 'handler.js'), 'changedFiles should include handler.js');
    assert.ok(typeof agy.elapsedMs === 'number' && agy.elapsedMs >= 0, 'elapsedMs must be non-negative number');

    // 验证子线程 / 后台任务 / 团队并发汇总
    assert.ok(agy.workersSummary && agy.workersSummary.total >= 4);
    assert.equal(agy.workersSummary.subagents, 1);
    assert.equal(agy.workersSummary.backgroundTasks, 2);
    assert.equal(agy.workersSummary.teammates, 1);
    assert.equal(agy.workersSummary.running, 3);
    assert.equal(agy.workersSummary.done, 1);
    assert.ok(agy.workers.some((w) => w.kind === 'subagent' && w.role === '代码调研员' && w.status === 'running'));
    assert.ok(agy.workers.some((w) => w.kind === 'background' && w.id.endsWith('task-101') && w.status === 'completed'));
    assert.ok(agy.workers.some((w) => w.kind === 'background' && w.id.endsWith('task-102') && w.status === 'running'));
    assert.ok(agy.workers.some((w) => w.kind === 'teammate' && w.role === 'VPS Claude' && w.status === 'running'));

    // 验证全 AI 支持：Claude / ACP
    const claude = liveReader.readConversationLiveActivity({
      conversationId: 'conv-claude-1',
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(claude.ok, true);
    assert.equal(claude.running, true);
    assert.equal(claude.liveModelLabel, 'Fable · 高');
    assert.equal(typeof claude.assistantId, 'string');
    assert.equal(typeof claude.memberRole, 'string');
    assert.ok(claude.memberName, 'memberName must be populated');
    assert.equal(claude.contextTokens, 180000);
    assert.equal(claude.contextLevel, 'ok'); // 180K / 1M (18%) is healthy under pct-based 1M grading
    assert.equal(claude.stepsSummary.total, 2);
    assert.equal(claude.stepsSummary.done, 1);
    assert.ok(claude.thinking[0].text.includes('核对路由签名'));
    assert.ok(Array.isArray(claude.timelineThinking) && claude.timelineThinking.length === 0, 'native SQLite thinking conv must return empty timelineThinking to avoid duplicate blocks');
    assert.equal(claude.actions[0].verb, '派子代理');
    assert.equal(claude.actions[1].verb, '发团队消息');
    assert.equal(claude.actions[2].verb, '读文件');
    assert.ok(claude.workers.some((w) => w.kind === 'subagent' && w.subType === 'Explore' && w.status === 'running'));
    assert.ok(claude.workers.some((w) => w.kind === 'teammate' && w.role === 'Antigravity' && w.status === 'running'));
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('Antigravity + ACP multi-AI live activity aggregation: ok');
}

async function testHttpActivityEndpoint() {
  const ctx = setupIsolatedDb();
  const port = await findFreePort();

  const child = spawn(process.execPath, [path.join(root, 'bin', 'plugin-server.js')], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AIONUI_PLUGIN_PORT: String(port),
      CLAUDEBRIDGE_HOME: ctx.dataHome,
      TAKT_HOME: ctx.dataHome,
      APPDATA: ctx.appDataDir,
      USERPROFILE: ctx.home,
      HOME: ctx.home,
    },
  });

  try {
    await waitPort(port, 20000);
    const health = await httpGet(port, '/health');
    assert.equal(health.status, 200);

    const okRes = await httpGet(port, '/__takt/team-roles/activity?conversationId=conv-agy-1');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json && okRes.json.ok, true);
    assert.equal(okRes.json.liveModelLabel, 'Neon · 高');
    assert.equal(okRes.json.stepsSummary.total, 3);
    assert.ok(okRes.json.plan && okRes.json.plan.markdown.includes('性能优化执行计划'));

    const busyRes = await httpGet(port, '/__takt/team-roles/activity?conversationId=conv-agy-1&uiBusy=1');
    const idleRes = await httpGet(port, '/__takt/team-roles/activity?conversationId=conv-agy-2&uiBusy=0');
    assert.equal(busyRes.status, 200);
    assert.equal(idleRes.status, 200);
    assert.equal(busyRes.json.running, true);
    assert.equal(idleRes.json.running, false);
    assert.equal(idleRes.json.phase, 'waiting');
    assert.equal(idleRes.json.phaseLabel, '等待响应');
    const sameCidBusy = await httpGet(port, '/__takt/team-roles/activity?conversationId=conv-agy-2&uiBusy=1');
    const sameCidIdle = await httpGet(port, '/__takt/team-roles/activity?conversationId=conv-agy-2&uiBusy=0');
    assert.equal(sameCidBusy.json.running, true);
    assert.equal(sameCidIdle.json.running, false, 'uiBusy=0 and uiBusy=1 must not collide in activityCache');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('isolated standalone /__takt/team-roles/activity HTTP endpoint: ok');
}

function testTeamNewTurnRunningAndCrossTurnIsolation() {
  const ctx = setupIsolatedDb();
  try {
    const sid = '102d9e9c_cross_turn_01';
    const baseNow = Date.now();
    const t0 = baseNow - 12 * 60 * 1000;
    const t1 = baseNow - 7 * 60 * 1000;
    const t2 = baseNow - 2 * 60 * 1000;
    const trLogDir = path.join(ctx.brainRoot, sid, '.system_generated', 'logs');
    fs.mkdirSync(trLogDir, { recursive: true });
    const trLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: '第一轮需求' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 2000).toISOString(),
        model: 'gemini-4-neon-high',
        thinking: '上一轮的推理过程，不能当成本轮思考',
        tool_calls: [
          { name: 'enter_plan_mode', args: JSON.stringify({ reason: '上一轮进入规划' }) },
          { name: 'update_focus', args: JSON.stringify({ focus: '上一轮残留焦点' }) },
          { name: 'update_steps', args: JSON.stringify({ steps: [{ status: 'done', title: '步骤1' }, { status: 'done', title: '步骤2' }] }) },
          { name: 'exit_plan_mode', args: JSON.stringify({ plan: '# 上一轮计划 v18.3\n\n- 旧内容' }) },
        ],
      }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: new Date(t2).toISOString(), content: '接近了，需要自然缓慢扭曲并加浓郁效果' }),
    ];
    fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${trLines.join('\n')}\n`, 'utf8');

    const db = new DatabaseSync(ctx.dbPath);
    // 复现截图场景：团队成员 conv.status='finished', acp.status='idle'，新轮刚发出用户消息，暂无工具调用
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-idle-team', 'Antigravity', 'antigravity', 'finished',
      JSON.stringify({ teamId: 'team-1', backend: 'antigravity', current_model_id: 'gemini-pro-orchestrator-neon' }),
      t1,
    );
    db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
      'conv-idle-team', 'a9f3c21e', sid, 'idle',
      JSON.stringify({ runtime: { current_model_id: 'gemini-pro-orchestrator-neon' } }),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'it-1', 'it-1', 'conv-idle-team', 'text', 'right', 0, JSON.stringify({ content: '第一轮需求' }), t0,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'it-2', 'it-2', 'conv-idle-team', 'tool_call', 'left', 0,
      JSON.stringify({ call_id: `${sid}-step-1`, name: 'update_focus', args: { focus: '上一轮数据库焦点' }, status: 'completed' }),
      t0 + 1000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'it-3', 'it-3', 'conv-idle-team', 'tool_call', 'left', 0,
      JSON.stringify({ call_id: `${sid}-step-2`, name: 'enter_plan_mode', args: { reason: 'prev' }, status: 'completed' }),
      t0 + 1500,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'it-4', 'it-4', 'conv-idle-team', 'text', 'left', 0, JSON.stringify({ content: '第一轮已完成并交付。' }), t1,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'it-5', 'it-5', 'conv-idle-team', 'text', 'right', 0, JSON.stringify({ content: '接近了，需要自然缓慢扭曲并加浓郁效果' }), t2,
    );
    db.close();

    // 场景 1：uiBusy=true（前端处理中浮条/停止按钮亮起）
    const busyView = liveReader.readConversationLiveActivity({
      conversationId: 'conv-idle-team',
      uiBusy: true,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(busyView.running, true);
    assert.equal(busyView.phase, 'waiting');
    assert.equal(busyView.phaseLabel, '处理中');
    assert.equal(busyView.stepsFromPrevTurn, true);
    assert.equal(busyView.thinkingFromPrevTurn, true);
    assert.equal(busyView.plan && busyView.plan.fromPrevTurn, true);
    assert.notEqual(busyView.phase, 'planning', 'prev turn enter_plan_mode must not leak into new turn');
    assert.ok(busyView.currentFocus.includes('正在分析指令'), 'focus should be waiting/analyzing notice rather than raw prompt');
    assert.notEqual(busyView.currentFocus, busyView.turnPrompt);
    assert.equal(busyView.currentFocus.includes('上一轮'), false);

    // 场景 2：uiBusy=false 且新轮尚无响应时，绝不能误报绿色「本轮已完成」
    const waitView = liveReader.readConversationLiveActivity({
      conversationId: 'conv-idle-team',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(waitView.running, false);
    assert.equal(waitView.phase, 'waiting');
    assert.equal(waitView.phaseLabel, '等待响应');
    assert.ok(waitView.currentFocus.includes('等待响应'));
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('team new turn running & cross-turn isolation: ok');
}

function testOrphanBackgroundTaskAutoResolve() {
  const ctx = setupIsolatedDb();
  try {
    const sid = '102d9e9c_orphan_bg_01';
    const now = Date.now();
    const trLogDir = path.join(ctx.brainRoot, sid, '.system_generated', 'logs');
    fs.mkdirSync(trLogDir, { recursive: true });
    const trLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 600000).toISOString(), content: '运行验证脚本' }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: new Date(now - 590000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-999`,
      }),
    ];
    fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${trLines.join('\n')}\n`, 'utf8');

    const db = new DatabaseSync(ctx.dbPath);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-orphan-bg', 'Antigravity', 'antigravity', 'finished',
      JSON.stringify({ teamId: 'team-1', backend: 'antigravity', current_model_id: 'gemini-pro-orchestrator-neon' }),
      now - 500000,
    );
    db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
      'conv-orphan-bg', 'a9f3c21e', sid, 'idle',
      JSON.stringify({ runtime: { current_model_id: 'gemini-pro-orchestrator-neon' } }),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ob-1', 'ob-1', 'conv-orphan-bg', 'text', 'right', 0, JSON.stringify({ content: '运行验证脚本' }), now - 600000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ob-2', 'ob-2', 'conv-orphan-bg', 'text', 'left', 0, JSON.stringify({ content: '验证脚本已经跑完并汇总完成。' }), now - 500000,
    );
    db.close();

    const res = liveReader.readConversationLiveActivity({
      conversationId: 'conv-orphan-bg',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(res.running, false, 'finished conversation with final reply must not hang on orphan background task');
    assert.notEqual(res.phaseLabel, '并发执行中');
    const bg = res.workers.find((w) => w.kind === 'background' && w.id.endsWith('task-999'));
    assert.ok(bg && bg.status === 'completed', 'orphan background task after final assistant reply must converge to completed');
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('orphan background task auto-resolve: ok');
}

function testCommandSummaryAndPlanHydration() {
  // 1. 验证无 toolSummary 的命令行可提炼白话摘要
  assert.equal(liveReader.summarizeCommandText("python -c \"subprocess.run([exe,'team','read-messages'])\"", ''), '读取团队消息');
  assert.equal(liveReader.summarizeCommandText('$eb = "C:\\Program Files\\ego-browser.exe"; & $eb nodejs -e "await import(\'file:///C:/scratch/fetch-refs.mjs\')"', ''), '浏览器脚本 fetch-refs.mjs');
  assert.equal(liveReader.summarizeCommandText('python "C:/tmp/scratch/build_preview_board.py"', ''), '运行 build_preview_board.py');

  const act = liveReader.summarizeToolAction('run_command', {
    CommandLine: 'python "C:/tmp/scratch/build_preview_board.py"',
  }, 'completed', 'Duration: 53s\nCommand exited with code 0.', null);
  assert.equal(act.verb, '跑命令');
  assert.equal(act.summary, '运行 build_preview_board.py');

  // 2. 验证 DB 截断的 exit_plan_mode 计划与缺省 args 的 tool_call 可由 transcript 完整补全，并输出 toolSummaries / timelinePlans
  const ctx = setupIsolatedDb();
  try {
    const sid = '102d9e9c_hydrate_01';
    const now = Date.now();
    const trLogDir = path.join(ctx.brainRoot, sid, '.system_generated', 'logs');
    fs.mkdirSync(trLogDir, { recursive: true });
    const fullPlanMd = [
      '### 完整渲染优化与验证计划',
      '',
      '1. 生成网格与高清对照图。',
      '2. 校验配色、光照与材质细节。',
      ...Array.from({ length: 24 }, (_, idx) => `- 检查项目 ${idx + 1}：核查边缘柔和度、层次过渡、帧耗稳定以及多视角完整性表现`),
    ].join('\n');
    const trLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 20000).toISOString(), content: '执行计划并渲染' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 15000).toISOString(),
        model: 'gemini-4-neon-high',
        tool_calls: [
          { name: 'exit_plan_mode', args: JSON.stringify({ plan: fullPlanMd }) },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 10000).toISOString(),
        model: 'gemini-4-neon-high',
        tool_calls: [
          {
            name: 'run_command',
            args: JSON.stringify({
              CommandLine: 'python C:/work/check_render.py',
              toolSummary: '执行脚本校验渲染图',
            }),
          },
        ],
      }),
    ];
    fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${trLines.join('\n')}\n`, 'utf8');

    const db = new DatabaseSync(ctx.dbPath);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-hydrate', 'Antigravity', 'antigravity', 'finished',
      JSON.stringify({ backend: 'antigravity', current_model_id: 'gemini-4-neon-high' }),
      now - 5000,
    );
    db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
      'conv-hydrate', 'a9f3c21e', sid, 'idle',
      JSON.stringify({ runtime: { current_model_id: 'gemini-4-neon-high' } }),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'h-u1', 'h-u1', 'conv-hydrate', 'text', 'right', 0, JSON.stringify({ content: '执行计划并渲染' }), now - 20000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'h-t1', 'h-t1', 'conv-hydrate', 'tool_call', 'left', 0,
      JSON.stringify({ call_id: `${sid}-step-2`, name: 'exit_plan_mode', args: { plan: `${fullPlanMd.slice(0, 120)}…` }, status: 'completed' }),
      now - 15000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'h-t2', 'h-t2', 'conv-hydrate', 'tool_call', 'left', 0,
      JSON.stringify({ call_id: `${sid}-step-3`, name: 'run_command', args: {}, status: 'completed', output: 'Duration: 12s\nCommand exited with code 0.' }),
      now - 10000,
    );
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-hydrate',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.ok(snap.plan && snap.plan.markdown.length > 500, 'truncated DB plan must be hydrated from transcript');
    assert.ok(snap.timelinePlans && snap.timelinePlans.length === 1);
    assert.equal(snap.contextWindow, 1000000, 'Antigravity default contextWindow should be 1000000');
    assert.equal(snap.contextPct, 0);
    assert.equal(typeof snap.totalThinkingSec, 'number');
    assert.equal(typeof snap.phaseStartedAt, 'number');
    const sumEntry = snap.toolSummaries && snap.toolSummaries[`${sid}-step-3`];
    assert.ok(sumEntry && sumEntry.summary === '执行脚本校验渲染图', 'toolSummaries must hydrate summary from transcript step');
    assert.equal(sumEntry.durationText, '12s');
    assert.equal(sumEntry.exitCode, 0);
    assert.ok(Number(sumEntry.at) > 0, 'toolSummaries entry must carry timestamp at');

    // 2b. 验证 transcript.jsonl 中被 <truncated N bytes> 截断的计划自动从同目录 transcript_full.jsonl 补全
    const fullSid = '102d9e9c_full_plan_01';
    const fullLogDir = path.join(ctx.brainRoot, fullSid, '.system_generated', 'logs');
    fs.mkdirSync(fullLogDir, { recursive: true });
    const truncatedPlanTxt = '### 施工方案汇总\n1. 第一阶段改动\n   - 处理主体逻辑\n<truncated 4067 bytes>';
    const untruncatedPlanTxt = '### 施工方案汇总\n1. 第一阶段改动\n   - 处理主体逻辑\n2. 完整收尾验收章节\n   - 全部回归验证及热刷验收标准。';
    fs.writeFileSync(path.join(fullLogDir, 'transcript.jsonl'), `${JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 9000).toISOString(),
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: truncatedPlanTxt } }],
    })}\n`, 'utf8');
    fs.writeFileSync(path.join(fullLogDir, 'transcript_full.jsonl'), `${JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 9000).toISOString(),
      model: 'gemini-4-neon-high',
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: untruncatedPlanTxt } }],
    })}\n`, 'utf8');
    const hydratedTail = liveReader.readAntigravityTranscriptTail(fullSid, { antigravityBrainRoot: ctx.brainRoot });
    assert.ok(hydratedTail && hydratedTail.latestPlan, 'must read transcript with truncated plan');
    assert.ok(!/<truncated/i.test(hydratedTail.latestPlan.markdown), 'latestPlan must be hydrated from transcript_full.jsonl without truncated marker');
    assert.ok(hydratedTail.latestPlan.markdown.includes('完整收尾验收章节'), 'hydrated latestPlan must include tail sections from transcript_full.jsonl');
    assert.ok(hydratedTail.timelinePlans[0] && !/<truncated/i.test(hydratedTail.timelinePlans[0].markdown), 'timelinePlans entry must also be hydrated from transcript_full.jsonl');

    // 3. 验证 unwrapPlanMarkdown 可还原双层 JSON 与紧凑转义并保真 Windows 路径，及 WAL 缓存感知与 200K 上下文水位
    const rawWithWinPath = '### 总计划\n1. 步骤一\n   - 目录 `C:\\Project\\node_test`';
    assert.equal(liveReader.unwrapPlanMarkdown(JSON.stringify(JSON.stringify(rawWithWinPath))), rawWithWinPath);
    const truncatedEscaped = '"1. 第一项\\n   - `C:\\\\new_folder`';
    assert.equal(liveReader.unwrapPlanMarkdown(truncatedEscaped), '1. 第一项\n   - `C:\\new_folder`');

    const walDbPath = path.join(ctx.base, 'wal-test.db');
    const walDb = new DatabaseSync(walDbPath);
    try {
      walDb.exec('PRAGMA journal_mode = WAL;');
      walDb.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
        CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
        CREATE TABLE messages (id TEXT PRIMARY KEY, msg_id TEXT, conversation_id TEXT, type TEXT, position TEXT, hidden INTEGER, content TEXT, created_at INTEGER);
      `);
      walDb.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
        'conv-wal', 'Claude', 'custom', 'finished',
        JSON.stringify({ backend: 'custom', current_model_id: 'sonnet' }),
        now - 4000,
      );
      walDb.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
        'conv-wal', 'claude', 'sess-wal', 'idle',
        JSON.stringify({ runtime: { current_model_id: 'sonnet', context_usage: { used: 170000, size: 200000 } } }),
      );
      walDb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'w-u1', 'w-u1', 'conv-wal', 'text', 'right', 0, JSON.stringify({ content: '第一轮问题' }), now - 4000,
      );
      const firstWalSnap = liveReader.readConversationLiveActivity({ conversationId: 'conv-wal', uiBusy: false, aionUiDbPath: walDbPath, antigravityBrainRoot: ctx.brainRoot });
      assert.equal(firstWalSnap.contextWindow, 200000);
      assert.equal(firstWalSnap.contextPct, 85);
      assert.equal(firstWalSnap.contextLevel, 'critical', '200K window >= 80% must classify as critical');

      walDb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'w-t1', 'w-t1', 'conv-wal', 'tool_call', 'left', 0,
        JSON.stringify({ call_id: 'wal-step-1', name: 'update_focus', args: { focus: 'WAL 增量已命中' }, status: 'running' }),
        now - 1000,
      );
      const secondWalSnap = liveReader.readConversationLiveActivity({ conversationId: 'conv-wal', uiBusy: false, aionUiDbPath: walDbPath, antigravityBrainRoot: ctx.brainRoot });
      assert.ok(String(secondWalSnap.currentFocus || '').includes('WAL 增量已命中'), 'SQLite -wal growth must invalidate 500ms cache immediately');
    } finally {
      try { walDb.close(); } catch { /* ignore */ }
    }
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('command summary & plan hydration: ok');
}

function testTimerScheduleCompletionAndCrossTurnIsolation() {
  const ctx = setupIsolatedDb();
  try {
    const sid = '102d9e9c_timer_bg_01';
    const now = Date.now();
    const trLogDir = path.join(ctx.brainRoot, sid, '.system_generated', 'logs');
    fs.mkdirSync(trLogDir, { recursive: true });
    const trLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 1800000).toISOString(), content: '先启动编辑器并定时核查' }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now - 1790000).toISOString(),
        content: `Created At: 2026-12-18T10:49:57+08:00\nTool is running as a background task with task id: ${sid}/task-5528\nTask Description: Timer: 12s, Prompt: Prev completed timer`,
      }),
      JSON.stringify({
        step_index: 3,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(now - 1775000).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T02:50:09Z sender=${sid}/task-5528 priority=MESSAGE_PRIORITY_HIGH content=Prev completed timer\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now - 1200000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-5527\nTask Description: Timer: 15s, Prompt: Watch render job`,
      }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: new Date(now - 120000).toISOString(), content: '继续山门穿光微调' }),
      JSON.stringify({
        step_index: 6,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(now - 80000).toISOString(),
        content: `Tool is running as a background task with task id: ${sid}/task-5526\nTask Description: Timer: 12s, Prompt: Check godot-ai session_manage`,
      }),
      JSON.stringify({
        step_index: 7,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(now - 65000).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-18T03:18:09Z sender=${sid}/task-5526 priority=MESSAGE_PRIORITY_HIGH content=Check godot-ai session_manage\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 8,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 25000).toISOString(),
        model: 'gemini-4-neon-high',
        thinking: '先核对着色器边界平滑度。',
        tool_calls: [
          { name: 'update_focus', args: JSON.stringify({ focus: '正在核对穿光边界平滑度' }) },
        ],
      }),
    ];
    fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${trLines.join('\n')}\n`, 'utf8');

    const db = new DatabaseSync(ctx.dbPath);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-timer-1', 'Antigravity', 'antigravity', 'running',
      JSON.stringify({ backend: 'antigravity', current_model_id: 'gemini-4-neon-high' }),
      now - 20000,
    );
    db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
      'conv-timer-1', 'a9f3c21e', sid, 'running',
      JSON.stringify({ runtime: { current_model_id: 'gemini-4-neon-high' } }),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'tm-u1', 'tm-u1', 'conv-timer-1', 'text', 'right', 0, JSON.stringify({ content: '先启动编辑器并定时核查' }), now - 1800000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'tm-u2', 'tm-u2', 'conv-timer-1', 'text', 'right', 0, JSON.stringify({ content: '继续山门穿光微调' }), now - 120000,
    );
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-timer-1',
      uiBusy: true,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    const t5528 = snap.workers.find((w) => w.id.endsWith('task-5528'));
    const t5526 = snap.workers.find((w) => w.id.endsWith('task-5526'));
    const t5527 = snap.workers.find((w) => w.id.endsWith('task-5527'));
    assert.ok(!t5528, 'previous turn completed timer must not pollute current turn workers');
    assert.ok(t5526 && t5526.status === 'completed' && t5526.kindLabel === '定时等待', 'SYSTEM_MESSAGE with sender=<sid>/task-id must mark timer completed');
    assert.ok(t5527 && t5527.status === 'completed', 'stale timer across new USER_INPUT turn must resolve to completed');
    assert.notEqual(snap.phaseLabel, '并发执行中', 'resolved timers must not hijack current turn phaseLabel');
    assert.ok(snap.phaseStartedAt >= (now - 125000), 'phaseStartedAt must belong to current turn rather than 30m old timer');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('timer schedule completion & cross-turn isolation: ok');
}

function testImplicitPlanModeAndTeamBoundaryIsolation() {
  const ctx = setupIsolatedDb();
  try {
    const sid = '102d9e9c_impl_plan_01';
    const now = Date.now();
    const trLogDir = path.join(ctx.brainRoot, sid, '.system_generated', 'logs');
    fs.mkdirSync(trLogDir, { recursive: true });
    const baseLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 180000).toISOString(), content: '制作第一轮方案' }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        created_at: new Date(now - 178000).toISOString(),
        content: 'Plan mode is on.',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 170000).toISOString(),
        model: 'gemini-4-neon-high',
        tool_calls: [
          { name: 'exit_plan_mode', args: { plan: '### 第一轮旧方案\n1. 旧步骤' } },
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: '修改旧配置文件', status: 'done' },
                { title: '待独立审稿通过后向用户汇报', status: 'in_progress' },
              ],
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 4,
        type: 'USER_INPUT',
        created_at: new Date(now - 20000).toISOString(),
        content: '<USER_REQUEST>\n## New Messages\n- From reviewer: 审稿回执已返回\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 15000).toISOString(),
        model: 'gemini-4-neon-high',
        thinking: 'Analyzing reviewer suggestions and preparing next plan...',
        tool_calls: [
          { name: 'read_file', args: { Path: 'C:\\Project\\demo\\target.js', StartLine: 1, EndLine: 20 } },
        ],
      }),
    ];
    fs.writeFileSync(path.join(trLogDir, 'transcript.jsonl'), `${baseLines.join('\n')}\n`, 'utf8');

    const db = new DatabaseSync(ctx.dbPath);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-impl-plan', 'Antigravity', 'antigravity', 'running',
      JSON.stringify({ backend: 'antigravity', current_model_id: 'gemini-4-neon-high' }),
      now - 12000,
    );
    db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run(
      'conv-impl-plan', 'a9f3c21e', sid, 'running',
      JSON.stringify({ runtime: { current_model_id: 'gemini-4-neon-high' } }),
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ip-u1', 'ip-u1', 'conv-impl-plan', 'text', 'right', 0, JSON.stringify({ content: '制作第一轮方案' }), now - 180000,
    );
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ip-s1', 'ip-s1', 'conv-impl-plan', 'tool_call', 'left', 0,
      JSON.stringify({
        call_id: `${sid}-step-3`,
        name: 'update_steps',
        args: {
          steps: [
            { title: '修改旧配置文件', status: 'done' },
            { title: '待独立审稿通过后向用户汇报', status: 'in_progress' },
          ],
        },
        status: 'completed',
      }),
      now - 160000,
    );
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-impl-plan',
      uiBusy: true,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(snap.stepsFromPrevTurn, true, 'steps updated before latest transcript USER_INPUT must mark stepsFromPrevTurn');
    assert.equal(snap.phase, 'planning', 'implicit planner turn after USER_INPUT before exit_plan_mode must report planning');
    assert.equal(snap.phaseLabel, '规划中');
    assert.equal(snap.explicitFocus, '', 'explicitFocus must stay empty when no update_focus in new turn');
    assert.ok(!String(snap.currentFocus || '').includes('待独立审稿通过后向用户汇报'), 'currentFocus must not leak previous turn step title');

    // 验证纯文字回复结单后，不再误保持规划中状态
    fs.appendFileSync(path.join(trLogDir, 'transcript.jsonl'), `${JSON.stringify({
      step_index: 6,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(now - 5000).toISOString(),
      model: 'gemini-4-neon-high',
      content: '全部结论已汇总完毕。',
      tool_calls: [],
    })}\n`, 'utf8');
    const tailAfterReply = liveReader.readAntigravityTranscriptTail(sid, { antigravityBrainRoot: ctx.brainRoot });
    assert.equal(tailAfterReply.inPlanMode, false, 'plain text planner reply without exit_plan_mode must end implicit plan mode');
    assert.equal(liveReader.formatLiveModelLabel('gemini-helium-xhigh'), 'Helium · 超高');
    assert.equal(liveReader.formatLiveModelLabel('gemini-helium-medium'), 'Helium · 中');
    assert.equal(liveReader.formatLiveModelLabel('gemini-4-argon-high'), 'Argon · 高');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('implicit plan mode & team boundary isolation: ok');
}

function testCamelCaseRawInputAndInvokeSubagentWorkers() {
  const ctx = setupIsolatedDb();
  try {
    const db = new DatabaseSync(ctx.dbPath);
    const now = Date.now();
    db.prepare('INSERT INTO conversations (id, name, type, status, extra) VALUES (?, ?, ?, ?, ?)').run(
      'conv-sub-compat',
      '子代理兼容测试',
      'acp',
      'running',
      JSON.stringify({ backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote' }),
    );
    const ins = db.prepare('INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run('m-u1', 'u1', 'conv-sub-compat', 'text', 'right', 0, JSON.stringify({ content: '并发核查' }), now - 10000);
    ins.run(
      'm-a1',
      'a1',
      'conv-sub-compat',
      'acp_tool_call',
      'left',
      0,
      JSON.stringify({
        update: {
          tool_call_id: 'tc-camel-1',
          title: 'Agent: Explore routes',
          status: 'running',
          rawInput: { subagent_type: 'Explore', description: '扫描全部路由' },
          _meta: { claudeCode: { toolName: 'Agent' } },
        },
      }),
      now - 8000,
    );
    ins.run(
      'm-a2',
      'a2',
      'conv-sub-compat',
      'acp_tool_call',
      'left',
      0,
      JSON.stringify({
        update: {
          tool_call_id: 'tc-task-create-1',
          title: 'TaskCreate',
          status: 'completed',
          rawInput: { subject: '建任务' },
        },
      }),
      now - 6000,
    );
    ins.run(
      'm-a3',
      'a3',
      'conv-sub-compat',
      'tool_call',
      'left',
      0,
      JSON.stringify({
        call_id: 'tc-wf-1',
        name: 'run_workflow',
        status: 'running',
        args: { Description: '并行扇出核对' },
      }),
      now - 4000,
    );
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-sub-compat',
      uiBusy: true,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.workersSummary.subagents, 2, 'should detect camelCase rawInput Agent and run_workflow, excluding TaskCreate');
    assert.ok(snap.workers.some((w) => w.kind === 'subagent' && w.id === 'tc-camel-1' && w.subType === 'Explore'));
    assert.ok(snap.workers.some((w) => w.kind === 'subagent' && w.id === 'tc-wf-1'));
    assert.ok(!snap.workers.some((w) => w.id === 'tc-task-create-1'));
    assert.ok(snap.actions.some((a) => a.id === 'tc-camel-1' && a.verb === '派子代理'));
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('camelCase rawInput + invoke_subagent/run_workflow workers: ok');
}

function testSubagentOrphanConvergenceAndSqliteBgFinish() {
  const ctx = setupIsolatedDb();
  try {
    const db = new DatabaseSync(ctx.dbPath);
    const now = Date.now();
    const insMsg = db.prepare('INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');

    // 1. 活跃会话中，上一轮残留 subagent 收敛，当前轮 subagent 保持 running
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-sub-cross', '跨轮子代理', 'acp', 'running',
      JSON.stringify({ backend: 'custom' }),
      now - 2000,
    );
    insMsg.run('sc-u1', 'sc-u1', 'conv-sub-cross', 'text', 'right', 0, JSON.stringify({ content: '第一轮' }), now - 70000);
    insMsg.run('sc-a1', 'sc-a1', 'conv-sub-cross', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'sub-prev-1', name: 'invoke_subagent', status: 'running', args: { Role: '旧调研员', Prompt: '旧任务' },
    }), now - 60000);
    insMsg.run('sc-u2', 'sc-u2', 'conv-sub-cross', 'text', 'right', 0, JSON.stringify({ content: '第二轮' }), now - 10000);
    insMsg.run('sc-a2', 'sc-a2', 'conv-sub-cross', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'sub-cur-1', name: 'invoke_subagent', status: 'running', args: { Role: '新调研员', Prompt: '新任务' },
    }), now - 5000);

    // 2. 空闲会话 + 回复后的孤儿 subagent 收敛
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-sub-replied', '已回复子代理', 'acp', 'finished',
      JSON.stringify({ backend: 'custom' }),
      now - 20000,
    );
    insMsg.run('sr-u1', 'sr-u1', 'conv-sub-replied', 'text', 'right', 0, JSON.stringify({ content: '查一下' }), now - 40000);
    insMsg.run('sr-a1', 'sr-a1', 'conv-sub-replied', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'sub-replied-1', name: 'invoke_subagent', status: 'running', args: { Role: '核查员', Prompt: '核查' },
    }), now - 35000);
    insMsg.run('sr-r1', 'sr-r1', 'conv-sub-replied', 'text', 'left', 0, JSON.stringify({ content: '已核查完毕。' }), now - 20000);

    // 3. 空闲会话超 90s 无新观测的孤儿 subagent 收敛
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-sub-stale', '超时孤儿子代理', 'acp', 'finished',
      JSON.stringify({ backend: 'custom' }),
      now - 120000,
    );
    insMsg.run('ss-u1', 'ss-u1', 'conv-sub-stale', 'text', 'right', 0, JSON.stringify({ content: '分析' }), now - 130000);
    insMsg.run('ss-a1', 'ss-a1', 'conv-sub-stale', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'sub-stale-1', name: 'invoke_subagent', status: 'running', args: { Role: '超时子代理', Prompt: '超时' },
    }), now - 120000);

    // 4. 纯 SQLite tool_call / acp_tool_call 中的 BG_TASK_FINISH_RE 识别
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      'conv-sql-bg', 'SQLite后台任务', 'acp', 'running',
      JSON.stringify({ backend: 'custom' }),
      now - 1000,
    );
    insMsg.run('sb-u1', 'sb-u1', 'conv-sql-bg', 'text', 'right', 0, JSON.stringify({ content: '跑构建' }), now - 20000);
    insMsg.run('sb-t1', 'sb-t1', 'conv-sql-bg', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'bg-s1', name: 'run_command', status: 'completed', args: { CommandLine: 'npm test' },
      output: 'Tool is running as a background task with task id: sql/task-ok',
    }), now - 15000);
    insMsg.run('sb-t2', 'sb-t2', 'conv-sql-bg', 'tool_call', 'left', 0, JSON.stringify({
      call_id: 'bg-f1', name: 'manage_task', status: 'completed', args: {},
      output: 'Task id "sql/task-ok" finished with result: done exit code 0',
    }), now - 10000);
    insMsg.run('sb-a1', 'sb-a1', 'conv-sql-bg', 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'acp-bg-1', title: 'Bash', status: 'completed',
        raw_output: 'Tool is running as a background task with task id: acp/task-fail',
      },
    }), now - 9000);
    insMsg.run('sb-a2', 'sb-a2', 'conv-sql-bg', 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'acp-bg-2', title: 'Bash', status: 'completed',
        rawOutput: 'Task id "acp/task-fail" finished with result: failed exit code 2',
      },
    }), now - 5000);
    db.close();

    const crossSnap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-sub-cross', uiBusy: true, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot,
    });
    const prevSub = crossSnap.workers.find((w) => w.id === 'sub-prev-1');
    const curSub = crossSnap.workers.find((w) => w.id === 'sub-cur-1');
    assert.ok(prevSub && prevSub.status === 'completed' && prevSub.outputPreview.includes('上轮结束'), 'previous-turn subagent must converge');
    assert.ok(curSub && curSub.status === 'running', 'current-turn subagent must stay running');

    const repliedSnap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-sub-replied', uiBusy: false, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot,
    });
    const repSub = repliedSnap.workers.find((w) => w.id === 'sub-replied-1');
    assert.ok(repSub && repSub.status === 'completed' && repSub.outputPreview.includes('会话结束'), 'replied idle subagent must converge');

    const staleSnap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-sub-stale', uiBusy: false, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot,
    });
    const staleSub = staleSnap.workers.find((w) => w.id === 'sub-stale-1');
    assert.ok(staleSub && staleSub.status === 'completed' && staleSub.outputPreview.includes('会话结束'), 'idle >90s orphan subagent must converge');

    const sqlBgSnap = liveReader.readConversationLiveActivity({
      conversationId: 'conv-sql-bg', uiBusy: true, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot,
    });
    const bgOk = sqlBgSnap.workers.find((w) => w.kind === 'background' && w.id === 'sql/task-ok');
    const bgFail = sqlBgSnap.workers.find((w) => w.kind === 'background' && w.id === 'acp/task-fail');
    assert.ok(bgOk && bgOk.status === 'completed', 'SQLite tool_call BG_TASK_FINISH_RE must mark completed');
    assert.ok(bgFail && bgFail.status === 'error', 'SQLite acp_tool_call BG_TASK_FINISH_RE non-zero exit must mark error');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('subagent orphan convergence & SQLite BG finish: ok');
}

async function testTeamRosterStreamingWaitingAndAdapterSummary() {
  const { EventEmitter } = require('node:events');
  const adapter = require('../server/team-roles-aionui-adapter');
  const { createLiveEventsHub } = require('../server/live-events-hub');
  const ctx = setupIsolatedDb();
  try {
    const now = Date.now();
    const db = new DatabaseSync(ctx.dbPath);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insAcp = db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)');

    const sidLead = '102d9e9c_roster_lead_01';
    const sidStream = '102d9e9c_roster_stream_02';
    const sidIdle = '102d9e9c_roster_idle_03';
    for (const sid of [sidLead, sidStream, sidIdle]) {
      fs.mkdirSync(path.join(ctx.brainRoot, sid, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(path.join(ctx.brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl'), '', 'utf8');
    }

    // 1. Lead：规范彩色壳回复 + 尾部等待回执（此时队友 streaming 运行中）
    insConv.run('r-lead', '主控成员', 'antigravity', 'finished', JSON.stringify({ teamId: 'team-r1', backend: 'antigravity' }), now - 2000);
    insAcp.run('r-lead', 'a9f3c21e', sidLead, 'idle', JSON.stringify({}));
    insMsg.run('rl-u1', 'rl-u1', 'r-lead', 'text', 'right', 0, JSON.stringify({ content: '派单推进' }), now - 9000);
    insMsg.run('rl-a1', 'rl-a1', 'r-lead', 'text', 'left', 0, JSON.stringify({ content: '### $\\color{#7FC8A0}{\\textbf{已派单}}$\n已派单给协作成员，正在等待回执。' }), now - 2000);

    // 2. Teammate：streaming 状态
    insConv.run('r-stream', '执行成员', 'antigravity', 'streaming', JSON.stringify({ teamId: 'team-r1', backend: 'antigravity' }), now - 1000);
    insAcp.run('r-stream', 'a9f3c21e', sidStream, 'streaming', JSON.stringify({}));
    insMsg.run('rs-u1', 'rs-u1', 'r-stream', 'text', 'right', 0, JSON.stringify({ content: '执行变更' }), now - 3000);

    // 3. Teammate：未回复 teammate_message
    insConv.run('r-wait', '待回复成员', 'acp', 'finished', JSON.stringify({ teamId: 'team-r1', backend: 'custom' }), now - 80000);
    insMsg.run('rw-1', 'rw-1', 'r-wait', 'text', 'left', 0, JSON.stringify({ content: '旧轮已完成' }), now - 90000);
    insMsg.run('rw-2', 'rw-2', 'r-wait', 'text', 'left', 0, JSON.stringify({ content: '新协作消息', teammate_message: true }), now - 80000);

    // 4. Teammate：早期完工（早于主控 turnStartedAt）
    insConv.run('r-done', '早完工成员', 'acp', 'finished', JSON.stringify({ teamId: 'team-r1', backend: 'custom' }), now - 500000);
    insMsg.run('rd-1', 'rd-1', 'r-done', 'text', 'right', 0, JSON.stringify({ content: '查接口' }), now - 510000);
    insMsg.run('rd-2', 'rd-2', 'r-done', 'text', 'left', 0, JSON.stringify({ content: '### $\\color{#7FC8A0}{\\textbf{已完成}}$' }), now - 500000);

    // 5. Teammate：空白待命 + 一个异常成员
    insConv.run('r-idle', '待命成员', 'antigravity', 'finished', JSON.stringify({ teamId: 'team-r1', backend: 'antigravity' }), now - 600000);
    insAcp.run('r-idle', 'a9f3c21e', sidIdle, 'idle', JSON.stringify({}));
    insConv.run('r-err', '异常成员', 'acp', 'error', JSON.stringify({ teamId: 'team-r1', backend: 'custom' }), now - 400000);

    // 6. 单聊：纯彩色壳标题回复 + 需要你决定
    insConv.run('r-color-done', '彩色壳完工', 'acp', 'finished', JSON.stringify({ backend: 'custom' }), now - 1000);
    insMsg.run('rc-u1', 'rc-u1', 'r-color-done', 'text', 'right', 0, JSON.stringify({ content: '校验完成度' }), now - 5000);
    insMsg.run('rc-a1', 'rc-a1', 'r-color-done', 'text', 'left', 0, JSON.stringify({ content: '### $\\color{#7FC8A0}{\\textbf{已完成}}$' }), now - 1000);

    insConv.run('r-confirm', '待确认单聊', 'acp', 'finished', JSON.stringify({ backend: 'custom' }), now - 1000);
    insMsg.run('rk-u1', 'rk-u1', 'r-confirm', 'text', 'right', 0, JSON.stringify({ content: '给我方案' }), now - 5000);
    insMsg.run('rk-a1', 'rk-a1', 'r-confirm', 'text', 'left', 0, JSON.stringify({ content: '### $\\color{#8DB8E8}{\\textbf{需要你决定}}$\n回 1A 或 1B' }), now - 1000);

    db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?)').run(
      'team-r1', '全员团队', 's1',
      JSON.stringify([
        { slot_id: 's1', conversation_id: 'r-lead', role: 'lead', name: '主控一号' },
        { slot_id: 's2', conversation_id: 'r-stream', role: 'teammate', assistant_name: '流式二号', backend: 'antigravity' },
        { slot_id: 's3', conversation_id: 'r-wait', role: 'teammate', name: '待复三号', backend: 'custom' },
        { slot_id: 's4', conversation_id: 'r-done', role: 'teammate', assistant_name: '早完四号', backend: 'custom' },
        { slot_id: 's5', conversation_id: 'r-idle', role: 'teammate', name: '待命五号', backend: 'antigravity' },
        { slot_id: 's6', conversation_id: 'r-err', role: 'teammate', name: '异常六号', backend: 'custom' },
      ]),
    );
    // 非团队单聊，供 adapter runtimeStatus 断言
    insConv.run('solo-stream', '流式单聊', 'acp', 'streaming', JSON.stringify({ backend: 'custom' }), now - 500);
    insConv.run('solo-err', '异常单聊', 'acp', 'failed', JSON.stringify({ backend: 'custom' }), now - 600);
    db.close();

    // 断言 1：teamRoster 保留全部 6 名成员（不因 turnStartedAt 丢弃），并识别 name/assistant_name
    const leadSnap = liveReader.readConversationLiveActivity({
      conversationId: 'r-lead',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(leadSnap.running, false);
    assert.equal(leadSnap.phase, 'waiting');
    assert.equal(leadSnap.phaseLabel, '等待回执');
    assert.equal(leadSnap.teamRoster.length, 6, 'teamRoster must include every team member');
    assert.deepEqual(
      leadSnap.teamRoster.map((m) => [m.name, m.state, m.stateLabel]),
      [
        ['主控一号', 'waiting', '等待回执'],
        ['流式二号', 'working', '工作中'],
        ['待复三号', 'waiting', '等待回复'],
        ['早完四号', 'done', '已完成'],
        ['待命五号', 'idle', '待命'],
        ['异常六号', 'error', '异常'],
      ],
    );
    assert.equal(leadSnap.teamRosterSummary.total, 6);
    assert.equal(leadSnap.teamRosterSummary.working, 1);
    assert.equal(leadSnap.teamRosterSummary.waiting, 2);
    assert.equal(leadSnap.teamRosterSummary.done, 1);
    assert.equal(leadSnap.teamRosterSummary.idle, 1);
    assert.equal(leadSnap.teamRosterSummary.error, 1);
    assert.equal(leadSnap.teamRosterSummary.activeCount, 1);
    assert.ok(leadSnap.workers.some((w) => w.kind === 'teammate' && w.role === '流式二号' && w.status === 'running'), 'readTeamParallelWorkers must recognize streaming and assistant_name');

    // 断言 2：streaming 主会话运行态
    const streamSnap = liveReader.readConversationLiveActivity({
      conversationId: 'r-stream',
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(streamSnap.running, true);

    // 断言 3：纯彩色壳回复不再误判为「等待响应」
    const colorDoneSnap = liveReader.readConversationLiveActivity({
      conversationId: 'r-color-done',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(colorDoneSnap.phase, 'done');
    assert.equal(colorDoneSnap.phaseLabel, '本轮已完成');
    assert.equal(colorDoneSnap.latestNarration, '已完成');
    assert.equal(colorDoneSnap.teamRoster.length, 0);
    assert.equal(colorDoneSnap.teamRosterSummary.total, 0);

    // 断言 4：需要你决定且无其他运行队友 -> 等待确认
    const confirmSnap = liveReader.readConversationLiveActivity({
      conversationId: 'r-confirm',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.equal(confirmSnap.phase, 'waiting');
    assert.equal(confirmSnap.phaseLabel, '等待确认');

    // 断言 5：peekTeamTranscriptPaths 返回去重最多 4 条
    const trPaths = liveReader.peekTeamTranscriptPaths({
      teamId: 'team-r1',
      conversationId: 'r-lead',
      dbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
    });
    assert.ok(Array.isArray(trPaths) && trPaths.length >= 2 && trPaths.length <= 4);

    // 断言 6：adapter.readAionUiSnapshot 附带 team.liveSummary 与单聊 runtimeStatus
    const dbMig = new DatabaseSync(ctx.dbPath);
    dbMig.exec('ALTER TABLE teams ADD COLUMN workspace TEXT; ALTER TABLE teams ADD COLUMN updated_at INTEGER;');
    dbMig.prepare('UPDATE teams SET workspace = ?, updated_at = ? WHERE id = ?').run('/workspace/demo', now, 'team-r1');
    dbMig.close();
    const snapAdapter = adapter.readAionUiSnapshot({ aionUiDbPath: ctx.dbPath });
    assert.equal(snapAdapter.ok, true);
    const teamR1 = snapAdapter.teams.find((t) => t.id === 'team-r1');
    assert.ok(teamR1 && teamR1.liveSummary);
    assert.deepEqual(teamR1.liveSummary, { total: 6, runningCount: 1, errorCount: 1 });
    const soloStream = snapAdapter.conversations.find((c) => c.id === 'solo-stream');
    const soloErr = snapAdapter.conversations.find((c) => c.id === 'solo-err');
    assert.equal(soloStream && soloStream.runtimeStatus, 'running');
    assert.equal(soloErr && soloErr.runtimeStatus, 'error');

    // 断言 7：live-events-hub lastTeamBusy、teamIdleTimer 与额外 transcript watch 清理
    const rtFile = path.join(ctx.base, 'rt.json');
    fs.writeFileSync(rtFile, '{}', 'utf8');
    let dynamicActiveCount = 1;
    let dynamicWaitingCount = 0;
    const trDirs = [0, 1, 2, 3, 4].map((idx) => {
      const d = path.join(ctx.base, `tr-dir-${idx}`);
      fs.mkdirSync(d, { recursive: true });
      const f = path.join(d, 'transcript.jsonl');
      fs.writeFileSync(f, '{}\n', 'utf8');
      return f;
    });
    const eventsOut = [];
    const makeRes = () => {
      const ee = new EventEmitter();
      ee.writableEnded = false;
      ee.destroyed = false;
      ee.writeHead = () => {};
      ee.flushHeaders = () => {};
      ee.write = (chunk) => { eventsOut.push(String(chunk)); return true; };
      ee.end = () => { ee.writableEnded = true; };
      return ee;
    };
    const hub = createLiveEventsHub({
      getDbPath: () => ctx.dbPath,
      getRuntimeFilePath: () => rtFile,
      onRuntimeStateChange: () => () => {},
      listPendingSwitches: () => [],
      peekTranscriptPath: () => trDirs[0],
      peekTeamTranscriptPaths: () => trDirs,
      teamIdlePollMs: 80,
      busyFallbackMs: 250,
      readActivity: () => ({
        ok: true,
        teamId: 'team-r1',
        conversationId: 'r-lead',
        running: false,
        teamRosterSummary: {
          total: 6,
          working: dynamicActiveCount,
          thinking: 0,
          waiting: dynamicWaitingCount,
          done: 5 - dynamicActiveCount,
          idle: 0,
          error: 0,
          activeCount: dynamicActiveCount,
        },
      }),
    });
    const req = new EventEmitter();
    const res = makeRes();
    const client = hub.subscribe(req, res, { teamId: 'team-r1', conversationId: 'r-lead', uiBusy: false });
    assert.equal(client.lastTeamBusy, true, 'idle focused member with working teammate must keep lastTeamBusy=true');
    assert.equal(client.extraTranscriptWatches.size, 3, 'primary + 3 extra transcript watches must cap at 4 total');
    assert.equal(hub.getStats().busyTimerActive, true);
    assert.equal(hub.getStats().teamIdleTimerActive, false);

    // 切换为全队空闲 -> 关闭 busyTimer，开启轻量 teamIdleTimer，追加队友 transcript 触发推送
    dynamicActiveCount = 0;
    dynamicWaitingCount = 0;
    eventsOut.length = 0;
    fs.appendFileSync(trDirs[1], '{"step":2}\n', 'utf8');
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(client.lastTeamBusy, false);
    assert.equal(hub.getStats().busyTimerActive, false);
    assert.equal(hub.getStats().teamIdleTimerActive, true);

    const beforeIdlePoll = eventsOut.length;
    dynamicActiveCount = 1;
    fs.appendFileSync(trDirs[2], '{"step":3}\n', 'utf8');
    await new Promise((r) => setTimeout(r, 220));
    assert.ok(eventsOut.length > beforeIdlePoll, 'teamIdleTimer must push when teammate transcript stat changes');

    // 断连后释放全部额外 watch 与定时器
    req.emit('close');
    const endStats = hub.getStats();
    assert.equal(endStats.activeClients, 0);
    assert.equal(endStats.watchedDirs, 0);
    assert.equal(endStats.busyTimerActive, false);
    assert.equal(endStats.teamIdleTimerActive, false);
    hub.closeAll();
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('team roster, streaming, waiting reply, hub & adapter summary: ok');
}

async function main() {
  testDeThemedRedline();
  testSafeSessionIdTraversalGuard();
  testAntigravityAndAcpAggregation();
  testCamelCaseRawInputAndInvokeSubagentWorkers();
  testSubagentOrphanConvergenceAndSqliteBgFinish();
  testTeamNewTurnRunningAndCrossTurnIsolation();
  testOrphanBackgroundTaskAutoResolve();
  testCommandSummaryAndPlanHydration();
  testTimerScheduleCompletionAndCrossTurnIsolation();
  testImplicitPlanModeAndTeamBoundaryIsolation();
  await testTeamRosterStreamingWaitingAndAdapterSummary();
  testWorkflowSwarmIsolationAndTeammateSubagentVisibility();
  testRateLimitAndFatalErrorClassification();
  testTipsErrorSettledToolAndSidebarStatuses();
  testLeadWaitingForTeammateFeedback();
  testTeammateRecoveryAndOutageMemberEvents();
  testQuotaWindowResetEvent();
  testGeneratingLogTrackerAndSidebarOverride();
  testCompactAndMidTurnToolGapParity();
  testDisabledMemberStalePendingAndCompactNoFalseWake();
  testFullSyncHardeningParity();
  testWaitingRegexAndCompactInheritanceParity();
  testDeepTurnWindowAsyncSubagentsAndLocalJobs();
  testOrphanedPendingToolAndLocalJobSettledAfterReplyAndCrash();
  testCancelSoftWaitAndLargeWindowPct();
  testLongRunningToolBgTaskAndGenMapRosterParity();
  testServerRestartAndCrossTurnZombieBgCleanup();
  await testHttpActivityEndpoint();
  console.log(JSON.stringify({ ok: true, suite: 'live-activity' }));
}

function testWorkflowSwarmIsolationAndTeammateSubagentVisibility() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-hive-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, lead_agent_id TEXT, agents TEXT);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, msg_id TEXT, conversation_id TEXT, type TEXT, position TEXT, hidden INTEGER, content TEXT, created_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, owner TEXT, updated_at INTEGER);
    `);
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('wf-lead', 'Lead Agy', 'antigravity', 'running', '{}', now);
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('wf-mate', 'Claude Mate', 'acp', 'running', '{}', now);
    db.prepare('INSERT INTO teams (id, name, lead_agent_id, agents) VALUES (?, ?, ?, ?)')
      .run('team-hive', 'Hive Team', 's-lead', JSON.stringify([
        { slot_id: 's-lead', conversation_id: 'wf-lead', name: 'Lead Agy', role: 'leader', agentType: 'antigravity' },
        { slot_id: 's-mate', conversation_id: 'wf-mate', name: 'Claude Mate', role: 'teammate', agentType: 'claude' },
      ]));
    db.prepare('INSERT INTO team_tasks (id, team_id, subject, status, owner, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('tk-1', 'team-hive', '波次1：并发排查核心模块', 'in_progress', 'Claude Mate', now);

    const ins = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    ins.run('m1', 'wf-lead', 'm1', 'text', 'right', JSON.stringify({ content: '启动蜂巢全量审查' }), now - 8000);
    ins.run('m2', 'wf-lead', 'm2', 'tool_call', 'left', JSON.stringify({
      call_id: 'wf-call-1',
      name: 'run_workflow',
      status: 'running',
      args: {
        Description: '多模块分片审查',
        Script: 'phase("Discover")\nphase("Review")\nawait parallel(items, fn)',
      },
    }), now - 6000);
    ins.run('m3', 'wf-lead', 'm3', 'tool_call', 'left', JSON.stringify({
      call_id: 'sw-status-1',
      name: 'swarm',
      status: 'completed',
      args: { action: 'status' },
    }), now - 5000);
    ins.run('m4', 'wf-lead', 'm4', 'tool_call', 'left', JSON.stringify({
      call_id: 'sw-add-1',
      name: 'swarm',
      status: 'running',
      args: { action: 'add', name: 'auditor', n: 3, workspace: 'share', brief: '分片审计' },
    }), now - 4000);

    // 队友 Claude 同时在跑 2 路 worktree/Explore 并发子代理
    ins.run('c1', 'wf-mate', 'c1', 'text', 'right', JSON.stringify({ content: '并行扫描并修补' }), now - 7000);
    ins.run('c2', 'wf-mate', 'c2', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        tool_call_id: 'cc-sub-1',
        title: 'Agent',
        status: 'running',
        rawInput: { subagent_type: 'Explore', description: '检索鉴权链路' },
        _meta: { claudeCode: { toolName: 'Agent' } },
      },
    }), now - 5000);
    ins.run('c3', 'wf-mate', 'c3', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        tool_call_id: 'cc-sub-2',
        title: 'Agent',
        status: 'running',
        rawInput: { subagent_type: 'general-purpose', isolation: 'worktree', description: '修补缓存模块' },
        _meta: { claudeCode: { toolName: 'Agent' } },
      },
    }), now - 3000);
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      teamId: 'team-hive',
      conversationId: 'wf-lead',
      aionUiDbPath: dbPath,
      antigravityBrainRoot: brainRoot,
      now,
    });
    assert.equal(snap.ok, true);
    // swarm status 查询不得计入 subagents，只有 run_workflow + swarm add 共 2 个
    assert.equal(snap.workersSummary.subagents, 2);
    const wfWorker = snap.workers.find((w) => w.id === 'wf-call-1');
    assert.ok(wfWorker && wfWorker.kindLabel === '工作流' && wfWorker.subType === 'workflow' && wfWorker.role.includes('2阶段并行'));
    const swWorker = snap.workers.find((w) => w.id === 'sw-add-1');
    assert.ok(swWorker && swWorker.kindLabel === '蜂巢' && swWorker.subType === 'swarm' && swWorker.role.includes('×3') && swWorker.isolation === 'share');
    assert.ok(snap.actions.some((a) => a.verb === '跑工作流'));
    assert.ok(snap.actions.some((a) => a.verb === '管蜂巢'));
    assert.ok(snap.actions.some((a) => a.verb === '派蜂巢'));
    // 任务板认领人字段提取与 UUID 自动映射/隐匿
    assert.equal(snap.teamTasks.length, 1);
    assert.equal(snap.teamTasks[0].owner, 'Claude Mate');

    // 再插入两条 UUID owner 任务验证映射与未知 UUID 置空
    const db2 = new DatabaseSync(dbPath);
    const insTask = db2.prepare('INSERT INTO team_tasks (id, team_id, subject, status, owner, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    insTask.run('tk-uuid-known', 'team-hive', '已映射成员任务', 'completed', 'wf-mate', now - 200);
    insTask.run('tk-uuid-unknown', 'team-hive', '未知裸 UUID 任务', 'completed', '01a27f0e-0e53-7041-9b23-deadbeef1234', now - 300);
    db2.close();
    const snap2 = liveReader.readConversationLiveActivity({
      teamId: 'team-hive',
      conversationId: 'wf-lead',
      aionUiDbPath: dbPath,
      antigravityBrainRoot: brainRoot,
      now: now + 500,
    });
    const tkKnown = snap2.teamTasks.find((t) => t.id === 'tk-uuid-known');
    const tkUnknown = snap2.teamTasks.find((t) => t.id === 'tk-uuid-unknown');
    assert.ok(tkKnown && tkKnown.owner === 'Claude Mate', `known slot/conv id must resolve to member name, got ${tkKnown && tkKnown.owner}`);
    assert.ok(tkUnknown && tkUnknown.owner === '', `unknown bare UUID owner must be hidden, got ${tkUnknown && tkUnknown.owner}`);
    // 跨端队友内部并发子代理透视
    const mateRoster = snap.teamRoster.find((r) => r.conversationId === 'wf-mate');
    assert.ok(mateRoster && mateRoster.activeSubagents === 2, 'must expose activeSubagents=2 for Claude teammate');
    assert.ok(mateRoster.detail.includes('并发 2 路'), `teammate detail should show concurrent subagents: ${mateRoster.detail}`);
    assert.ok(mateRoster.detail.includes('[worktree]'), `teammate detail should expose worktree isolation: ${mateRoster.detail}`);
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('workflow phases, swarm shards, worktree isolation & teammate concurrent subagents: ok');
}

function testRateLimitAndFatalErrorClassification() {
  const fn = liveReader.detectRateLimitOrFatalErrorText;
  assert.equal(typeof fn, 'function');

  // 正向用例：5 小时限流（含双行重复）、余额不足、HTTP 429、短 API 报错
  const hit5h = fn("You've hit your 5-hour limit · resets 4am (America/Los_Angeles)\n\nYou've hit your 5-hour limit · resets 4am (America/Los_Angeles)");
  assert.ok(hit5h && hit5h.label === '额度上限' && hit5h.detail.includes('已触发额度上限'));
  const hitLow = fn('Credit balance is too low');
  assert.ok(hitLow && hitLow.label === '额度上限');
  const hit429 = fn('API error: 429 Too Many Requests');
  assert.ok(hit429 && hit429.label === '额度上限');
  const hitFatal = fn('API Error: invalid model selected');
  assert.ok(hitFatal && hitFatal.label === '异常');

  // 反向用例：长篇分析里顺带提到 5-hour limit 或普通完工文字不得误判
  const longDiscuss = '我们复盘一下刚才为什么报错：' + '详细分析日志上下文。'.repeat(40) + "You've hit your 5-hour limit";
  assert.equal(fn(longDiscuss), null, 'long discussion > 320 chars must not be misclassified as rate limit');
  assert.equal(fn('已完成代码修改并跑通全部测试。'), null);

  // 端到端 SQLite：本轮跑过 tool_call 后回复 5h 限流（自身 + 非自身队友均标 error 而非 done）
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-rl-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, title TEXT, status TEXT, owner TEXT, updated_at INTEGER);
    `);
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'rl-lead', 'VPS Lead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rl' }), now - 1000,
    );
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'rl-mate', 'Claude Mate', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rl' }), now - 500,
    );
    db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)').run(
      't-rl', '限流测试团队', base, JSON.stringify([
        { slot_id: 's-lead', conversation_id: 'rl-lead', name: 'VPS Lead', role: 'lead', backend: 'claude' },
        { slot_id: 's-mate', conversation_id: 'rl-mate', name: 'Claude Mate', role: 'teammate', backend: 'claude' },
      ]), now,
    );
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    // 自身成员：先发指令 -> 2 次 tool_call -> 最后输出 5h 限流
    insMsg.run('m1', 'rl-lead', 'm1', 'text', 'right', JSON.stringify({ content: '继续修 plan_glory.py' }), now - 30000);
    insMsg.run('m2', 'rl-lead', 'm2', 'tool_call', 'left', JSON.stringify({ name: 'run_command', args: { command: 'python plan_glory.py' }, status: 'completed' }), now - 20000);
    insMsg.run('m3', 'rl-lead', 'm3', 'tool_call', 'left', JSON.stringify({ name: 'edit_file', args: { Path: 'plan_glory.py' }, status: 'completed' }), now - 15000);
    insMsg.run('m4', 'rl-lead', 'm4', 'text', 'left', JSON.stringify({ content: "You've hit your 5-hour limit · resets 4am (America/Los_Angeles)" }), now - 10000);
    // 队友：同样以 5h 限流结尾
    insMsg.run('m5', 'rl-mate', 'm5', 'text', 'right', JSON.stringify({ content: '同步跑测试' }), now - 25000);
    insMsg.run('m6', 'rl-mate', 'm6', 'text', 'left', JSON.stringify({ content: "You've hit your 5-hour limit · resets 4am (America/Los_Angeles)" }), now - 5000);
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'rl-lead',
      teamId: 't-rl',
      aionUiDbPath: dbPath,
      antigravityBrainRoot: brainRoot,
      now,
    });
    assert.equal(snap.ok, true);
    assert.equal(snap.phase, 'error');
    assert.equal(snap.phaseLabel, '额度上限');
    assert.ok(snap.lastError && snap.lastError.includes('已触发额度上限'));
    assert.equal(snap.teamRosterSummary.error, 2);
    assert.equal(snap.teamRosterSummary.done, 0);
    const selfEntry = snap.teamRoster.find((r) => r.conversationId === 'rl-lead');
    const mateEntry = snap.teamRoster.find((r) => r.conversationId === 'rl-mate');
    assert.ok(selfEntry && selfEntry.state === 'error' && selfEntry.stateLabel === '额度上限');
    assert.ok(mateEntry && mateEntry.state === 'error' && mateEntry.stateLabel === '额度上限');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('rate-limit & fatal error classification: ok');
}

function testTipsErrorSettledToolAndSidebarStatuses() {
  const errTip = liveReader.extractTipsErrorMessage(JSON.stringify({
    type: 'error',
    content: 'The model provider rate limited the request',
  }));
  assert.ok(errTip && errTip.includes('模型接口限流'));

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-sb-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 团队 1：lead 已收到最终 left_text（虽前面有未闭合 tool_call），mate 最新为 tips 错误卡
    insConv.run('sb-t1-lead', 'Lead 1', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-1' }), now - 1000);
    insConv.run('sb-t1-mate', 'Mate 1', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-1' }), now - 1000);
    insTeam.run('t-1', '测试团队1', base, JSON.stringify([
      { slot_id: 's1', conversation_id: 'sb-t1-lead', name: 'Lead 1', role: 'lead', backend: 'claude' },
      { slot_id: 's2', conversation_id: 'sb-t1-mate', name: 'Mate 1', role: 'teammate', backend: 'antigravity' },
    ]), now);
    insMsg.run('m1', 'sb-t1-lead', 'm1', 'tool_call', 'left', JSON.stringify({ name: 'run_command', status: 'running', args: { command: 'echo ok' } }), now - 8000);
    insMsg.run('m2', 'sb-t1-lead', 'm2', 'text', 'left', JSON.stringify({ content: '已全部完成。' }), now - 3000);
    insMsg.run('m3', 'sb-t1-mate', 'm3', 'tool_call', 'left', JSON.stringify({ name: 'read_file', status: 'running', args: { Path: 'a.txt' } }), now - 9000);
    insMsg.run('m4', 'sb-t1-mate', 'm4', 'tips', 'left', JSON.stringify({ type: 'error', content: 'The model provider rate limited the request' }), now - 2000);

    // 团队 2：正在执行中 tool_call
    insConv.run('sb-t2-lead', 'Lead 2', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-2' }), now - 500);
    insTeam.run('t-2', '测试团队2', base, JSON.stringify([
      { slot_id: 's3', conversation_id: 'sb-t2-lead', name: 'Lead 2', role: 'lead', backend: 'claude' },
    ]), now);
    insMsg.run('m5', 'sb-t2-lead', 'm5', 'acp_tool_call', 'left', JSON.stringify({ update: { tool_call_id: 'tc-live', title: 'Read', status: 'running' } }), now - 4000);
    db.close();

    const act1 = liveReader.readConversationLiveActivity({ teamId: 't-1', conversationId: 'sb-t1-lead', aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    const mate1 = act1.teamRoster.find((r) => r.conversationId === 'sb-t1-mate');
    assert.ok(mate1 && mate1.state === 'error' && mate1.detail.includes('模型接口限流'), `mate tips error must override stale tool_call, got ${JSON.stringify(mate1)}`);

    const sb = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.equal(sb.ok, true);
    assert.equal(sb.teams['t-1'].state, 'error', 'team 1 must settle to error instead of working');
    assert.equal(sb.teams['t-1'].working, 0);
    assert.equal(sb.teams['t-1'].error, 1);
    assert.equal(sb.teams['t-1'].done, 1);
    assert.ok(sb.teams['t-1'].updatedAt > 0, 'team 1 must expose updatedAt for seen-dismiss');
    assert.equal(sb.teams['t-2'].state, 'working', 'team 2 with active tool_call must be working');
    assert.ok(sb.teams['t-2'].updatedAt > 0, 'team 2 must expose updatedAt for seen-dismiss');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('tips error, settled tool_call & sidebar statuses: ok');
}

function testLeadWaitingForTeammateFeedback() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-leadwait-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 团队 A：队长正常结束本轮（未写“等待回执”），队员 Antigravity 正在执行 tool_call
    insConv.run('lw-a-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-lw-a' }), now - 2000);
    insConv.run('lw-a-mate', 'Antigravity', 'acp', 'streaming', JSON.stringify({ backend: 'antigravity', teamId: 't-lw-a' }), now - 1000);
    insTeam.run('t-lw-a', '协作团队A', base, JSON.stringify([
      { slot_id: 'sa-1', conversation_id: 'lw-a-lead', name: 'VPS Claude', role: 'leader', backend: 'claude' },
      { slot_id: 'sa-2', conversation_id: 'lw-a-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now);
    insMsg.run('ma1', 'lw-a-lead', 'ma1', 'text', 'right', JSON.stringify({ content: '开始推进' }), now - 10000);
    insMsg.run('ma2', 'lw-a-lead', 'ma2', 'text', 'left', JSON.stringify({ content: '已完成方案拆分，具体改动见清单。' }), now - 4000);
    insMsg.run('ma3', 'lw-a-mate', 'ma3', 'acp_tool_call', 'left', JSON.stringify({ update: { tool_call_id: 'tc-a1', title: 'Edit', status: 'running' } }), now - 1000);

    // 团队 B：队长已结束本轮，队员仅收到 pending_trigger 尚未回复
    insConv.run('lw-b-lead', 'VPS Lead B', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-lw-b' }), now - 2000);
    insConv.run('lw-b-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-lw-b' }), now - 1500);
    insTeam.run('t-lw-b', '协作团队B', base, JSON.stringify([
      { slot_id: 'sb-1', conversation_id: 'lw-b-lead', name: 'VPS Lead B', role: 'lead', backend: 'claude' },
      { slot_id: 'sb-2', conversation_id: 'lw-b-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now);
    insMsg.run('mb1', 'lw-b-lead', 'mb1', 'text', 'right', JSON.stringify({ content: '核对一下' }), now - 9000);
    insMsg.run('mb2', 'lw-b-lead', 'mb2', 'text', 'left', JSON.stringify({ content: '已整理完毕。' }), now - 4000);
    insMsg.run('mb3', 'lw-b-mate', 'mb3', 'text', 'left', JSON.stringify({ content: '请执行验证', teammate_message: true }), now - 1500);
    db.close();

    // 视角 1：看队长（self）-> 等待队员反馈
    const leadA = liveReader.readConversationLiveActivity({ teamId: 't-lw-a', conversationId: 'lw-a-lead', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(leadA.phase, 'waiting');
    assert.equal(leadA.phaseLabel, '等待队员反馈');
    assert.ok(leadA.currentFocus.includes('Antigravity') && leadA.currentFocus.includes('反馈'), `unexpected focus: ${leadA.currentFocus}`);
    const leadARoster = leadA.teamRoster.find((r) => r.conversationId === 'lw-a-lead');
    assert.ok(leadARoster && leadARoster.state === 'waiting' && leadARoster.stateLabel === '等待队员反馈' && leadARoster.detail.includes('Antigravity'));

    // 视角 2：看工作中队员 -> 非 self 队长同样显示等待队员反馈
    const mateA = liveReader.readConversationLiveActivity({ teamId: 't-lw-a', conversationId: 'lw-a-mate', aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    const leadInMateView = mateA.teamRoster.find((r) => r.conversationId === 'lw-a-lead');
    assert.ok(leadInMateView && leadInMateView.state === 'waiting' && leadInMateView.stateLabel === '等待队员反馈' && leadInMateView.detail.includes('Antigravity'), `unexpected lead roster from mate view: ${JSON.stringify(leadInMateView)}`);

    // 视角 3：pending_trigger 场景下队长同样显示等待队员反馈
    const leadB = liveReader.readConversationLiveActivity({ teamId: 't-lw-b', conversationId: 'lw-b-lead', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(leadB.phase, 'waiting');
    assert.equal(leadB.phaseLabel, '等待队员反馈');
    assert.ok(leadB.currentFocus.includes('Antigravity'));

    // 侧栏聚合：A 为 working，B 为 waiting（且 lead 与 mate 都计入 waiting）
    const sb = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.equal(sb.teams['t-lw-a'].state, 'working');
    assert.equal(sb.teams['t-lw-a'].working, 1);
    assert.equal(sb.teams['t-lw-a'].waiting, 1);
    assert.equal(sb.teams['t-lw-b'].state, 'waiting');
    assert.equal(sb.teams['t-lw-b'].waiting, 2);
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('lead waiting for teammate feedback: ok');
}

function testTeammateRecoveryAndOutageMemberEvents() {
  assert.equal(liveReader.classifyErrorSeverity('USER_LLM_PROVIDER_RATE_LIMITED'), 'quota_limit');
  assert.equal(liveReader.classifyErrorSeverity('401 Unauthorized login required'), 'auth_required');
  assert.equal(liveReader.classifyErrorSeverity('root agent idle; waiting up to 1h0m0s for 1 background task(s)'), 'interrupted_wait');
  assert.equal(liveReader.classifyErrorSeverity('UNKNOWN_UPSTREAM_ERROR'), 'upstream_error');
  assert.equal(
    liveReader.extractTipsErrorMessage(JSON.stringify({ type: 'error', content: 'root agent idle; waiting up to 1h0m0s for 1 background task(s)' })),
    '后台等待被打断（非上游故障）',
  );

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-rec-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const HOUR = 3600 * 1000;
    const MIN = 60 * 1000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER, archived_at INTEGER);
      CREATE TABLE mailbox (id TEXT PRIMARY KEY, team_id TEXT, to_agent_id TEXT, from_agent_id TEXT, type TEXT, content TEXT, summary TEXT, files TEXT, read INTEGER DEFAULT 0, created_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    const insMb = db.prepare('INSERT INTO mailbox VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?)');
    const insTask = db.prepare('INSERT INTO team_tasks VALUES (?, ?, ?, ?, ?)');

    // 场景 1：团队 A 队员 23.8h 前限流，15s 前被用户“你好”唤醒恢复；mailbox 只有 idle_notification
    insConv.run('ra-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-ra' }), now - 20 * MIN);
    insConv.run('ra-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-ra' }), now - 15000);
    insTeam.run('t-ra', '团队A', base, JSON.stringify([
      { slot_id: 'sa-l', conversation_id: 'ra-lead', name: 'VPS Claude', role: 'lead', backend: 'claude' },
      { slot_id: 'sa-m', conversation_id: 'ra-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 15000, null);
    insMsg.run('ma1', 'ra-lead', 'ma1', 'text', 'left', JSON.stringify({ content: '等待结果' }), now - 20 * MIN);
    insMsg.run('ma2', 'ra-mate', 'ma2', 'tips', 'left', JSON.stringify({ type: 'error', content: 'The model provider rate limited the request', error: { code: 'USER_LLM_PROVIDER_RATE_LIMITED' } }), now - 23.8 * HOUR);
    insMsg.run('ma3', 'ra-mate', 'ma3', 'text', 'right', JSON.stringify({ content: '你好' }), now - 25000);
    insMsg.run('ma4', 'ra-mate', 'ma4', 'text', 'left', JSON.stringify({ content: '你好！已恢复在线。' }), now - 15000);
    insMb.run('mb-idle-1', 't-ra', 'sa-l', 'sa-m', 'idle_notification', 'idle', now - 14000);

    // 场景 3：团队 B 同账号 antigravity 仍停留在 20h 前限流（未归档活跃团队）-> 应收到 peer_backend_recovered
    insConv.run('rb-lead', 'VPS Lead B', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rb' }), now - 2 * HOUR);
    insConv.run('rb-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-rb' }), now - 20 * HOUR);
    insTeam.run('t-rb', '团队B', base, JSON.stringify([
      { slot_id: 'sb-l', conversation_id: 'rb-lead', name: 'VPS Lead B', role: 'lead', backend: 'claude' },
      { slot_id: 'sb-m', conversation_id: 'rb-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 2 * HOUR, null);
    insMsg.run('mb1', 'rb-lead', 'mb1', 'text', 'left', JSON.stringify({ content: '任务推进中' }), now - 2 * HOUR);
    insMsg.run('mb2', 'rb-mate', 'mb2', 'tips', 'left', JSON.stringify({ type: 'error', content: 'The model provider rate limited the request' }), now - 20 * HOUR);

    // 团队 C 已归档 -> 不得触发 peer_backend_recovered
    insConv.run('rc-lead', 'VPS Lead C', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rc' }), now - 2 * HOUR);
    insConv.run('rc-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-rc' }), now - 20 * HOUR);
    insTeam.run('t-rc', '团队C归档', base, JSON.stringify([
      { slot_id: 'sc-l', conversation_id: 'rc-lead', name: 'VPS Lead C', role: 'lead', backend: 'claude' },
      { slot_id: 'sc-m', conversation_id: 'rc-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 2 * HOUR, now - HOUR);
    insMsg.run('mc1', 'rc-mate', 'mc1', 'tips', 'left', JSON.stringify({ type: 'error', content: 'The model provider rate limited the request' }), now - 20 * HOUR);

    // 场景 4：团队 D 无报错，沉睡 2 小时后被用户唤醒且有未完任务 -> recovered_from_idle
    insConv.run('rd-lead', 'VPS Lead D', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rd' }), now - 10 * MIN);
    insConv.run('rd-mate', 'Codex Mate', 'acp', 'finished', JSON.stringify({ backend: 'codex', teamId: 't-rd' }), now - 30000);
    insTeam.run('t-rd', '团队D沉睡唤醒', base, JSON.stringify([
      { slot_id: 'sd-l', conversation_id: 'rd-lead', name: 'VPS Lead D', role: 'lead', backend: 'claude' },
      { slot_id: 'sd-m', conversation_id: 'rd-mate', name: 'Codex Mate', role: 'teammate', backend: 'codex' },
    ]), now - 30000, null);
    insTask.run('tk-d1', 't-rd', '补测', 'pending', now - 2 * HOUR);
    insMsg.run('md1', 'rd-lead', 'md1', 'text', 'left', JSON.stringify({ content: '待分配' }), now - 10 * MIN);
    insMsg.run('md2', 'rd-mate', 'md2', 'text', 'left', JSON.stringify({ content: '之前完成' }), now - 2.5 * HOUR);
    insMsg.run('md3', 'rd-mate', 'md3', 'text', 'right', JSON.stringify({ content: '醒一醒' }), now - 40000);
    insMsg.run('md4', 'rd-mate', 'md4', 'text', 'left', JSON.stringify({ content: '在的，随时可以继续。' }), now - 30000);

    // 团队 D2 正常间隔 2 分钟聊天 -> 不得误报 recovered_from_idle
    insConv.run('rd2-lead', 'VPS Lead D2', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rd2' }), now - 1 * MIN);
    insConv.run('rd2-mate', 'Cursor Mate', 'acp', 'finished', JSON.stringify({ backend: 'cursor', teamId: 't-rd2' }), now - 20000);
    insTeam.run('t-rd2', '团队D2正常聊', base, JSON.stringify([
      { slot_id: 'sd2-l', conversation_id: 'rd2-lead', name: 'VPS Lead D2', role: 'lead', backend: 'claude' },
      { slot_id: 'sd2-m', conversation_id: 'rd2-mate', name: 'Cursor Mate', role: 'teammate', backend: 'cursor' },
    ]), now - 20000, null);
    insTask.run('tk-d2', 't-rd2', '正常', 'in_progress', now - 2 * MIN);
    insMsg.run('md2-1', 'rd2-mate', 'md2-1', 'text', 'left', JSON.stringify({ content: '上一句' }), now - 2 * MIN);
    insMsg.run('md2-2', 'rd2-mate', 'md2-2', 'text', 'right', JSON.stringify({ content: '继续' }), now - 30000);
    insMsg.run('md2-3', 'rd2-mate', 'md2-3', 'text', 'left', JSON.stringify({ content: '好的' }), now - 20000);

    // 场景 5：团队 E 队长等待回执，队员 20s 前触发限流 -> member_outage_blocking_lead
    insConv.run('re-lead', 'VPS Lead E', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-re' }), now - 5 * MIN);
    insConv.run('re-mate', 'Grok Mate', 'acp', 'finished', JSON.stringify({ backend: 'grok', teamId: 't-re' }), now - 20000);
    insTeam.run('t-re', '团队E受阻', base, JSON.stringify([
      { slot_id: 'se-l', conversation_id: 're-lead', name: 'VPS Lead E', role: 'lead', backend: 'claude' },
      { slot_id: 'se-m', conversation_id: 're-mate', name: 'Grok Mate', role: 'teammate', backend: 'grok' },
    ]), now - 20000, null);
    insMsg.run('me1', 're-lead', 'me1', 'text', 'left', JSON.stringify({ content: '已派单，等待回执。' }), now - 5 * MIN);
    insMsg.run('me2', 're-mate', 'me2', 'tips', 'left', JSON.stringify({ type: 'error', content: 'The model provider rate limited the request' }), now - 20000);

    // 团队 F 队长等待回执，队员仅触发通用 UNKNOWN_UPSTREAM_ERROR -> 不得触发 member_outage_blocking_lead
    insConv.run('rf-lead', 'VPS Lead F', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-rf' }), now - 5 * MIN);
    insConv.run('rf-mate', 'Gemini Mate', 'acp', 'finished', JSON.stringify({ backend: 'gemini', teamId: 't-rf' }), now - 20000);
    insTeam.run('t-rf', '团队F偶发错误', base, JSON.stringify([
      { slot_id: 'sf-l', conversation_id: 'rf-lead', name: 'VPS Lead F', role: 'lead', backend: 'claude' },
      { slot_id: 'sf-m', conversation_id: 'rf-mate', name: 'Gemini Mate', role: 'teammate', backend: 'gemini' },
    ]), now - 20000, null);
    insMsg.run('mf1', 'rf-lead', 'mf1', 'text', 'left', JSON.stringify({ content: '已派单，等待回执。' }), now - 5 * MIN);
    insMsg.run('mf2', 'rf-mate', 'mf2', 'tips', 'left', JSON.stringify({ type: 'error', content: 'UNKNOWN_UPSTREAM_ERROR' }), now - 20000);

    // 团队 BGW：队员仅收到后台等待被打断提示，侧栏不得标为红色 error
    insConv.run('rbg-lead', 'VPS Lead BGW', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-bgw' }), now - 5 * MIN);
    insConv.run('rbg-mate', 'Antigravity BGW', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-bgw' }), now - 20000);
    insTeam.run('t-bgw', '团队BGW', base, JSON.stringify([
      { slot_id: 'sbg-l', conversation_id: 'rbg-lead', name: 'VPS Lead BGW', role: 'lead', backend: 'claude' },
      { slot_id: 'sbg-m', conversation_id: 'rbg-mate', name: 'Antigravity BGW', role: 'teammate', backend: 'antigravity' },
    ]), now - 20000, null);
    insMsg.run('mbg1', 'rbg-lead', 'mbg1', 'text', 'left', JSON.stringify({ content: '等结果' }), now - 5 * MIN);
    insMsg.run('mbg2', 'rbg-mate', 'mbg2', 'tips', 'left', JSON.stringify({ type: 'error', content: 'root agent idle; waiting up to 1h0m0s for 1 background task(s)' }), now - 20000);

    const sb1 = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.equal(sb1.teams['t-bgw'].error, 0, 'bg wait interrupted must not count as sidebar error');
    assert.notEqual(sb1.teams['t-bgw'].state, 'error', 'bg wait interrupted team state must not be error');
    const evs1 = sb1.memberEvents || [];
    assert.ok(evs1.some((e) => e.kind === 'recovered_after_error' && e.teamId === 't-ra' && e.mateSlotId === 'sa-m'), `expected recovered_after_error for t-ra, got ${JSON.stringify(evs1)}`);
    assert.ok(evs1.some((e) => e.kind === 'peer_backend_recovered' && e.teamId === 't-rb' && e.mateSlotId === 'sb-m'), `expected peer_backend_recovered for t-rb, got ${JSON.stringify(evs1)}`);
    assert.ok(!evs1.some((e) => e.teamId === 't-rc'), 'archived team must not emit events');
    assert.ok(evs1.some((e) => e.kind === 'recovered_from_idle' && e.teamId === 't-rd' && e.mateSlotId === 'sd-m'), `expected recovered_from_idle for t-rd, got ${JSON.stringify(evs1)}`);
    assert.ok(!evs1.some((e) => e.teamId === 't-rd2'), 'normal 2-min gap must not emit recovered_from_idle');
    assert.ok(evs1.some((e) => e.kind === 'member_outage_blocking_lead' && e.teamId === 't-re' && e.mateSlotId === 'se-m'), `expected member_outage_blocking_lead for t-re, got ${JSON.stringify(evs1)}`);
    assert.ok(!evs1.some((e) => e.teamId === 't-rf'), 'generic upstream error must not emit member_outage_blocking_lead');

    // 场景 2：队员发出正式 mailbox(type='message') 后，recovered_after_error 必须抑制去重
    insMb.run('mb-formal-1', 't-ra', 'sa-l', 'sa-m', 'message', '我已恢复上线', now - 5000);
    const sb2 = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.ok(!(sb2.memberEvents || []).some((e) => e.kind === 'recovered_after_error' && e.teamId === 't-ra'), 'formal mailbox message must suppress duplicate recovered_after_error');
    db.close();
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('teammate recovery & outage memberEvents: ok');
}

function testQuotaWindowResetEvent() {
  const errAt = Date.UTC(2026, 11, 23, 11, 6, 46);
  const msgText = "You've hit your 5-hour limit · resets 3:50am (America/Los_Angeles)";
  assert.equal(liveReader.parseQuotaResetTs(msgText, errAt), Date.UTC(2026, 11, 23, 11, 50));
  assert.equal(liveReader.parseQuotaResetTs('no reset timestamp', errAt), 0);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-qreset-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER, archived_at INTEGER);
      CREATE TABLE mailbox (id TEXT PRIMARY KEY, team_id TEXT, to_agent_id TEXT, from_agent_id TEXT, type TEXT, content TEXT, summary TEXT, files TEXT, read INTEGER DEFAULT 0, created_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    insConv.run('qw-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-qw' }), errAt);
    insConv.run('qw-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-qw' }), errAt - 120000);
    insTeam.run('t-qw', '团队Q', base, JSON.stringify([
      { slot_id: 'sq-l', conversation_id: 'qw-lead', name: 'VPS Claude', role: 'lead', backend: 'claude' },
      { slot_id: 'sq-m', conversation_id: 'qw-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), errAt, null);
    insMsg.run('mq1', 'qw-lead', 'mq1', 'text', 'left', JSON.stringify({ content: '正常运行中' }), errAt - 60000);
    insMsg.run('mq2', 'qw-lead', 'mq2', 'text', 'left', JSON.stringify({ content: msgText }), errAt);
    insMsg.run('mq3', 'qw-mate', 'mq3', 'text', 'left', JSON.stringify({ content: '已交回执' }), errAt - 120000);

    const sbEarly = liveReader.readAllTeamsSidebarStatuses({ dbPath, now: Date.UTC(2026, 11, 23, 11, 50, 30) });
    assert.ok(!(sbEarly.memberEvents || []).some((e) => e.kind === 'quota_window_reset'), 'must wait 90s buffer after resetAt');

    const sbReady = liveReader.readAllTeamsSidebarStatuses({ dbPath, now: Date.UTC(2026, 11, 23, 11, 52) });
    assert.ok(
      (sbReady.memberEvents || []).some((e) => (
        e.kind === 'quota_window_reset'
        && e.teamId === 't-qw'
        && e.mateSlotId === 'sq-l'
        && e.resetAt === Date.UTC(2026, 11, 23, 11, 50)
        && e.isLead === true
      )),
      `expected quota_window_reset for sq-l, got ${JSON.stringify(sbReady.memberEvents)}`
    );

    insMsg.run('mq4', 'qw-lead', 'mq4', 'text', 'right', JSON.stringify({ content: '继续' }), errAt + 60000);
    const sbAfterUser = liveReader.readAllTeamsSidebarStatuses({ dbPath, now: Date.UTC(2026, 11, 23, 11, 52) });
    assert.ok(!(sbAfterUser.memberEvents || []).some((e) => e.kind === 'quota_window_reset'), 'later user trigger must suppress quota_window_reset');
    db.close();
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('quota window reset memberEvent: ok');
}

function testGeneratingLogTrackerAndSidebarOverride() {
  const genLog = require('../server/aionui-generating-log');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-gen-'));
  try {
    const now = new Date(2026, 11, 23, 21, 40, 0).getTime();
    const logFile = genLog.logPathForDate(base, new Date(now));
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, [
      '[2026-12-23 21:00:00.000] [info]  [AionUi:ready] start +0ms',
      "[2026-12-23 21:30:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-a', source: 'stream' }",
      "[2026-12-23 21:31:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-b', source: 'stream' }",
      "[2026-12-23 21:32:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_off { conversation_id: 'g-b', source: 'terminal' }",
      "[2026-12-23 21:33:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-c', source: 'stream' }",
      '',
    ].join('\n'), 'utf8');

    const tracker = genLog.createGeneratingTracker({ logRoot: base });
    const r1 = tracker.poll(now);
    assert.ok(r1.ids.has('g-a') && r1.ids.has('g-c') && !r1.ids.has('g-b'), `unexpected initial ids: ${JSON.stringify(Array.from(r1.ids))}`);

    fs.appendFileSync(logFile, "[2026-12-23 21:35:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_off { conversation_id: 'g-a', source: 'terminal' }\n", 'utf8');
    const r2 = tracker.poll(now);
    assert.ok(!r2.ids.has('g-a') && r2.ids.has('g-c'), `expected only g-c, got ${JSON.stringify(Array.from(r2.ids))}`);
    assert.notEqual(r2.sig, r1.sig, 'sig must change when active set changes');

    fs.appendFileSync(logFile, '[2026-12-23 21:36:00.000] [info]  [AionUi] before-quit\n', 'utf8');
    const r3 = tracker.poll(now);
    assert.equal(r3.ids.size, 0, 'before-quit must clear generating set');

    fs.appendFileSync(logFile, "[2026-12-23 21:37:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-d'", 'utf8');
    const r4 = tracker.poll(now);
    assert.equal(r4.ids.size, 0, 'partial line must not emit id or throw');
    fs.appendFileSync(logFile, ", source: 'stream' }\n", 'utf8');
    const r5 = tracker.poll(now);
    assert.ok(r5.ids.has('g-d'), 'completed carry line must emit g-d');

    // 10MB 切分：运行中切分不丢活跃标记，且补读 .old.log 末尾未消费行
    const oldLogFile = genLog.oldLogPathForDate(base, new Date(now));
    const prevContent = fs.readFileSync(logFile, 'utf8')
      + "[2026-12-23 21:38:00.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-tail', source: 'stream' }\n";
    fs.writeFileSync(oldLogFile, prevContent, 'utf8');
    fs.writeFileSync(logFile, "[2026-12-23 21:38:05.000] [info]  [Renderer:conversationListSync] sidebar_generating_on { conversation_id: 'g-new', source: 'stream' }\n", 'utf8');
    const r6 = tracker.poll(now);
    assert.ok(r6.ids.has('g-d'), 'rotation must preserve active g-d');
    assert.ok(r6.ids.has('g-tail'), 'rotation must catch up unread .old.log tail g-tail');
    assert.ok(r6.ids.has('g-new'), 'rotation must read new log head g-new');

    // 冷启动：今日日志已切分时必须先从 .old.log 补种仍未结束的生成状态
    const coldTracker = genLog.createGeneratingTracker({ logRoot: base });
    const rCold = coldTracker.poll(now);
    assert.ok(rCold.ids.has('g-d') && rCold.ids.has('g-tail') && rCold.ids.has('g-new'), `cold start must seed .old.log + new log, got ${JSON.stringify(Array.from(rCold.ids))}`);

    const dbPath = path.join(base, 'aionui-backend.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER, archived_at INTEGER);
      CREATE TABLE mailbox (id TEXT PRIMARY KEY, team_id TEXT, to_agent_id TEXT, from_agent_id TEXT, type TEXT, content TEXT, summary TEXT, files TEXT, read INTEGER DEFAULT 0, created_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    insConv.run('qg-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-gen' }), now - 10 * 60 * 1000);
    insConv.run('qg-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-gen' }), now - 20 * 60 * 1000);
    insTeam.run('t-gen', '团队G', base, JSON.stringify([
      { slot_id: 'sg-l', conversation_id: 'qg-lead', name: 'VPS Claude', role: 'lead', backend: 'claude' },
      { slot_id: 'sg-m', conversation_id: 'qg-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 10 * 60 * 1000, null);
    insMsg.run('mg1', 'qg-lead', 'mg1', 'text', 'left', JSON.stringify({ content: '已派单，等待回执。' }), now - 10 * 60 * 1000);
    insMsg.run('mg2', 'qg-mate', 'mg2', 'text', 'left', JSON.stringify({ content: '完成' }), now - 20 * 60 * 1000);

    const sbBase = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.notEqual(sbBase.teams['t-gen'].memberStates['sg-l'], 'working', 'lead must not be working without gen signal');

    const sbOverride = liveReader.readAllTeamsSidebarStatuses({ dbPath, now, generatingIds: new Set(['qg-mate']) });
    assert.equal(sbOverride.teams['t-gen'].memberStates['sg-m'], 'working', 'generatingIds must force mate to working');
    assert.equal(sbOverride.teams['t-gen'].state, 'working', 'team state must escalate to working');
    db.close();
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('generating log tracker & sidebar override: ok');
}

function testCompactAndMidTurnToolGapParity() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-parity-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 1. 已完成的 /compact（15s 前，无后续 left_text）
    insConv.run('pc-compact', 'Compact Lead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-pc1' }), now - 15000);
    insTeam.run('t-pc1', 'Compact Team', base, JSON.stringify([
      { slot_id: 'sp-1', conversation_id: 'pc-compact', name: 'VPS Claude', role: 'lead', backend: 'claude' },
    ]), now - 15000);
    insMsg.run('c1', 'pc-compact', 'c1', 'text', 'right', JSON.stringify({ content: '/compact 保留关键信息' }), now - 16000);
    insMsg.run('c2', 'pc-compact', 'c2', 'acp_tool_call', 'left', JSON.stringify({ update: { tool_call_id: 'tc-cmp', title: 'Compact conversation', status: 'completed' } }), now - 15000);

    // 2. 普通任务工具调用间隔（5s 前已完成 tool_call，尚未输出 left_text）
    insConv.run('pc-mid', 'Mid Lead', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-pc2' }), now - 5000);
    insTeam.run('t-pc2', 'Mid Team', base, JSON.stringify([
      { slot_id: 'sp-2', conversation_id: 'pc-mid', name: 'Antigravity', role: 'lead', backend: 'antigravity' },
    ]), now - 5000);
    insMsg.run('m1', 'pc-mid', 'm1', 'text', 'right', JSON.stringify({ content: '排查并修复场景' }), now - 12000);
    insMsg.run('m2', 'pc-mid', 'm2', 'tool_call', 'left', JSON.stringify({ name: 'run_command', args: { command: 'python check.py' }, status: 'completed' }), now - 5000);

    // 3. 普通任务工具调用已超过 45s（50s 前）-> 侧栏应不再判 working
    insConv.run('pc-old', 'Old Tool Lead', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-pc3' }), now - 50000);
    insTeam.run('t-pc3', 'Old Tool Team', base, JSON.stringify([
      { slot_id: 'sp-3', conversation_id: 'pc-old', name: 'Antigravity', role: 'lead', backend: 'antigravity' },
    ]), now - 50000);
    insMsg.run('o1', 'pc-old', 'o1', 'text', 'right', JSON.stringify({ content: '旧命令' }), now - 55000);
    insMsg.run('o2', 'pc-old', 'o2', 'tool_call', 'left', JSON.stringify({ name: 'run_command', args: { command: 'echo done' }, status: 'completed' }), now - 50000);

    const actCompact = liveReader.readConversationLiveActivity({ teamId: 't-pc1', conversationId: 'pc-compact', uiBusy: null, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(actCompact.running, false, 'completed /compact must not appear running');
    assert.equal(actCompact.phase, 'done');

    const actMid = liveReader.readConversationLiveActivity({ teamId: 't-pc2', conversationId: 'pc-mid', uiBusy: null, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(actMid.running, true, 'recent non-compact tool gap must stay running');

    const sb1 = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.equal(sb1.teams['t-pc1'].state, 'done');
    assert.equal(sb1.teams['t-pc1'].working, 0);
    assert.equal(sb1.teams['t-pc2'].state, 'working');
    assert.equal(sb1.teams['t-pc2'].working, 1);
    assert.equal(sb1.teams['t-pc3'].state, 'done');

    // 4. 补发 left_text 收尾后，两侧立刻回到 done
    insMsg.run('m3', 'pc-mid', 'm3', 'text', 'left', JSON.stringify({ content: '修复完成。' }), now - 1000);
    const actMidSettled = liveReader.readConversationLiveActivity({ teamId: 't-pc2', conversationId: 'pc-mid', uiBusy: null, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(actMidSettled.running, false);
    assert.equal(actMidSettled.phase, 'done');
    const sb2 = liveReader.readAllTeamsSidebarStatuses({ dbPath, now });
    assert.equal(sb2.teams['t-pc2'].state, 'done');
    assert.equal(sb2.teams['t-pc2'].working, 0);
    db.close();
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('compact & mid-turn tool gap parity: ok');
}

function testDisabledMemberStalePendingAndCompactNoFalseWake() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-dis-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const HOUR = 3600 * 1000;
    const MIN = 60 * 1000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    const insTask = db.prepare('INSERT INTO team_tasks VALUES (?, ?, ?, ?, ?)');

    // 场景 1：Cursor 已停用且留有 1 分钟前未回复派单 -> 绝不出现「等待 Cursor 反馈」，也不入 roster
    insConv.run('d1-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-dis' }), now - 2 * MIN);
    insConv.run('d1-agy', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-dis' }), now - 3 * MIN);
    insConv.run('d1-cur', 'Cursor', 'acp', 'finished', JSON.stringify({ backend: 'cursor', teamId: 't-dis' }), now - 1 * MIN);
    insTeam.run('t-dis', '停用测试队', base, JSON.stringify([
      { slot_id: 'sd-l', conversation_id: 'd1-lead', name: 'VPS Claude', role: 'lead', backend: 'claude' },
      { slot_id: 'sd-a', conversation_id: 'd1-agy', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
      { slot_id: 'sd-c', conversation_id: 'd1-cur', name: 'Cursor', role: 'teammate', backend: 'cursor' },
    ]), now - 1 * MIN);
    insMsg.run('m1', 'd1-lead', 'm1', 'text', 'left', JSON.stringify({ content: '已完成核对，暂无新任务。' }), now - 2 * MIN);
    insMsg.run('m2', 'd1-agy', 'm2', 'text', 'left', JSON.stringify({ content: '已收尾待命。' }), now - 3 * MIN);
    insMsg.run('m3', 'd1-cur', 'm3', 'text', 'left', JSON.stringify({ content: '新派单', teammate_message: true }), now - 1 * MIN);

    // 场景 2：未停用成员留有 2 天前过期 pending_trigger -> 不再判 waiting
    insConv.run('d2-lead', 'Lead 2', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-stale' }), now - 2 * MIN);
    insConv.run('d2-mate', 'Mate 2', 'acp', 'finished', JSON.stringify({ backend: 'cursor', teamId: 't-stale' }), now - 48 * HOUR);
    insTeam.run('t-stale', '过期派单队', base, JSON.stringify([
      { slot_id: 'ss-l', conversation_id: 'd2-lead', name: 'Lead 2', role: 'lead', backend: 'claude' },
      { slot_id: 'ss-m', conversation_id: 'd2-mate', name: 'Mate 2', role: 'teammate', backend: 'cursor' },
    ]), now - 2 * MIN);
    insMsg.run('s1', 'd2-lead', 's1', 'text', 'left', JSON.stringify({ content: '暂无进展。' }), now - 2 * MIN);
    insMsg.run('s2', 'd2-mate', 's2', 'text', 'left', JSON.stringify({ content: '两天前旧单', teammate_message: true }), now - 48 * HOUR);

    // 场景 3：WAIT_CONFIRM_RE 覆盖「等你定了再动手」/「等你选 A、B 或 C」
    insConv.run('d3-lead', 'Lead 3', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-cfm' }), now - 1 * MIN);
    insConv.run('d3-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-cfm' }), now - 30000);
    insTeam.run('t-cfm', '确认队', base, JSON.stringify([
      { slot_id: 'sc-l', conversation_id: 'd3-lead', name: 'Lead 3', role: 'lead', backend: 'claude' },
      { slot_id: 'sc-m', conversation_id: 'd3-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 30000);
    insTask.run('tk-cfm', 't-cfm', '事项63', 'pending', now - 2 * HOUR);
    insMsg.run('c1', 'd3-lead', 'c1', 'text', 'left', JSON.stringify({ content: '先说结论：事项63 等你定了再动手；等你选 A、B 或 C。' }), now - 1 * MIN);
    // 场景 4a：队员沉睡 2 小时后收到 /compact -> 不得误报 recovered_from_idle
    insMsg.run('c2', 'd3-mate', 'c2', 'text', 'left', JSON.stringify({ content: '旧进度已完成。' }), now - 2.5 * HOUR);
    insMsg.run('c3', 'd3-mate', 'c3', 'text', 'right', JSON.stringify({ content: '/compact' }), now - 40000);
    insMsg.run('c4', 'd3-mate', 'c4', 'text', 'left', JSON.stringify({ content: '已压缩上下文。' }), now - 30000);

    // 场景 4b：队员沉睡 2 小时后收到普通“你好”，但队长正在等用户拍板 -> 不得打扰队长
    insConv.run('d4-lead', 'Lead 4', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-cfm2' }), now - 1 * MIN);
    insConv.run('d4-mate', 'Antigravity', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-cfm2' }), now - 20000);
    insTeam.run('t-cfm2', '确认防打扰队', base, JSON.stringify([
      { slot_id: 'sc2-l', conversation_id: 'd4-lead', name: 'Lead 4', role: 'lead', backend: 'claude' },
      { slot_id: 'sc2-m', conversation_id: 'd4-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 20000);
    insTask.run('tk-cfm2', 't-cfm2', '事项63', 'pending', now - 2 * HOUR);
    insMsg.run('k1', 'd4-lead', 'k1', 'text', 'left', JSON.stringify({ content: '隐形墙清理停在事项63，等你选 A、B 或 C。' }), now - 1 * MIN);
    insMsg.run('k2', 'd4-mate', 'k2', 'text', 'left', JSON.stringify({ content: '旧进度已完成。' }), now - 2.5 * HOUR);
    insMsg.run('k3', 'd4-mate', 'k3', 'text', 'right', JSON.stringify({ content: '你好' }), now - 25000);
    insMsg.run('k4', 'd4-mate', 'k4', 'text', 'left', JSON.stringify({ content: '在的。' }), now - 20000);
    db.close();

    const disOpts = { disabledMembersByTeam: { 't-dis': ['sd-c'] } };
    const actDis = liveReader.readConversationLiveActivity({ teamId: 't-dis', conversationId: 'd1-lead', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, ...disOpts });
    assert.equal(actDis.phase, 'done', `disabled teammate must not put lead in waiting, got ${actDis.phase}/${actDis.phaseLabel}/${actDis.currentFocus}`);
    assert.ok(!actDis.teamRoster.some((r) => r.slotId === 'sd-c'), 'disabled teammate must be excluded from teamRoster');

    const actStale = liveReader.readConversationLiveActivity({ teamId: 't-stale', conversationId: 'd2-lead', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true });
    assert.equal(actStale.phase, 'done', 'stale 48h pending_trigger must not put lead in waiting');
    assert.ok(actStale.teamRoster.find((r) => r.slotId === 'ss-m').state !== 'waiting');

    const actCfm = liveReader.readConversationLiveActivity({ teamId: 't-cfm', conversationId: 'd3-lead', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true });
    assert.equal(actCfm.phase, 'waiting');
    assert.equal(actCfm.phaseLabel, '等待确认');

    const sb = liveReader.readAllTeamsSidebarStatuses({ dbPath, now, ...disOpts });
    assert.equal(sb.teams['t-dis'].state, 'done');
    assert.equal(sb.teams['t-dis'].waiting, 0);
    assert.equal(sb.teams['t-dis'].total, 2, 'disabled teammate must be excluded from sidebar team count');
    assert.equal(sb.teams['t-stale'].state, 'done');
    assert.equal(sb.teams['t-stale'].waiting, 0);
    assert.ok(!(sb.memberEvents || []).some((e) => e.teamId === 't-cfm'), '/compact must not emit recovered_from_idle');
    assert.ok(!(sb.memberEvents || []).some((e) => e.teamId === 't-cfm2'), 'must not emit recovered_from_idle while lead awaits user confirmation');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('disabled member, stale pending_trigger & compact no-false-wake: ok');
}

function testFullSyncHardeningParity() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-sync-hard-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const HOUR = 3600 * 1000;
    const MIN = 60 * 1000;
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 1. 停用本尊视角：selfIsDisabled 应强制 idle/已停用，且不计入 teamRosterSummary.total
    insConv.run('sh-lead', 'Lead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-sh1' }), now - 2 * MIN);
    insConv.run('sh-mate', 'Mate', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-sh1' }), now - 3 * MIN);
    insConv.run('sh-dis', 'Cursor', 'acp', 'error', JSON.stringify({ backend: 'cursor', teamId: 't-sh1' }), now - 1 * MIN);
    insTeam.run('t-sh1', '停用本尊队', base, JSON.stringify([
      { slot_id: 's1', conversation_id: 'sh-lead', name: 'Lead', role: 'lead', backend: 'claude' },
      { slot_id: 's2', conversation_id: 'sh-mate', name: 'Mate', role: 'teammate', backend: 'antigravity' },
      { slot_id: 's3', conversation_id: 'sh-dis', name: 'Cursor', role: 'teammate', backend: 'cursor' },
    ]), now - 1 * MIN);
    insMsg.run('m1', 'sh-lead', 'm1', 'text', 'left', JSON.stringify({ content: '已完成。' }), now - 2 * MIN);
    insMsg.run('m2', 'sh-mate', 'm2', 'text', 'left', JSON.stringify({ content: '已完成。' }), now - 3 * MIN);
    insMsg.run('m3', 'sh-dis', 'm3', 'text', 'right', JSON.stringify({ content: '旧消息' }), now - 1 * MIN);

    // 2. readTeamParallelWorkers 排除停用成员且把 error 队友标为 error
    insConv.run('sh-err-lead', 'ErrLead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-sh2' }), now - 5000);
    insConv.run('sh-err-mate', 'ErrMate', 'acp', 'error', JSON.stringify({ backend: 'antigravity', teamId: 't-sh2' }), now - 2000);
    insConv.run('sh-err-dis', 'DisRunMate', 'acp', 'streaming', JSON.stringify({ backend: 'cursor', teamId: 't-sh2' }), now - 1000);
    insTeam.run('t-sh2', '报错并发队', base, JSON.stringify([
      { slot_id: 'e1', conversation_id: 'sh-err-lead', name: 'ErrLead', role: 'lead', backend: 'claude' },
      { slot_id: 'e2', conversation_id: 'sh-err-mate', name: 'ErrMate', role: 'teammate', backend: 'antigravity' },
      { slot_id: 'e3', conversation_id: 'sh-err-dis', name: 'DisRunMate', role: 'teammate', backend: 'cursor' },
    ]), now - 1000);
    insMsg.run('e-u1', 'sh-err-lead', 'e-u1', 'text', 'right', JSON.stringify({ content: '开始协作' }), now - 10000);
    insMsg.run('e-a1', 'sh-err-lead', 'e-a1', 'text', 'left', JSON.stringify({ content: '已收尾。' }), now - 5000);

    // 3. self 过期 pending_trigger (>30m) 应回落 idle；非 self 45s 内工具间隔保持 working
    insConv.run('sh-old-p', 'OldPending', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 2 * HOUR);
    insMsg.run('op1', 'sh-old-p', 'op1', 'text', 'right', JSON.stringify({ content: '两小时前指令' }), now - 2 * HOUR);

    insConv.run('sh-gap-lead', 'GapLead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-sh3' }), now - 2 * MIN);
    insConv.run('sh-gap-mate', 'GapMate', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-sh3' }), now - 5000);
    insTeam.run('t-sh3', '间隔对齐队', base, JSON.stringify([
      { slot_id: 'g1', conversation_id: 'sh-gap-lead', name: 'GapLead', role: 'lead', backend: 'claude' },
      { slot_id: 'g2', conversation_id: 'sh-gap-mate', name: 'GapMate', role: 'teammate', backend: 'antigravity' },
    ]), now - 5000);
    insMsg.run('g-l1', 'sh-gap-lead', 'g-l1', 'text', 'left', JSON.stringify({ content: '先看看。' }), now - 2 * MIN);
    insMsg.run('g-m1', 'sh-gap-mate', 'g-m1', 'text', 'right', JSON.stringify({ content: '跑任务' }), now - 15000);
    insMsg.run('g-m2', 'sh-gap-mate', 'g-m2', 'tool_call', 'left', JSON.stringify({ name: 'run_command', args: { command: 'echo ok' }, status: 'completed' }), now - 5000);

    // 4. 归档团队来自配置 archivedTeamIds，不发 memberEvents
    insConv.run('sh-ar-lead', 'ArLead', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-sh-arch' }), now - 10 * MIN);
    insConv.run('sh-ar-mate', 'ArMate', 'acp', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-sh-arch' }), now - 10000);
    insTeam.run('t-sh-arch', '配置归档队', base, JSON.stringify([
      { slot_id: 'a1', conversation_id: 'sh-ar-lead', name: 'ArLead', role: 'lead', backend: 'claude' },
      { slot_id: 'a2', conversation_id: 'sh-ar-mate', name: 'ArMate', role: 'teammate', backend: 'antigravity' },
    ]), now - 10000);
    insMsg.run('a-e1', 'sh-ar-mate', 'a-e1', 'tips', 'left', JSON.stringify({ type: 'error', content: 'rate limit' }), now - 2 * HOUR);
    insMsg.run('a-o1', 'sh-ar-mate', 'a-o1', 'text', 'left', JSON.stringify({ content: '恢复了' }), now - 10000);
    db.close();

    const opts = {
      aionUiDbPath: dbPath,
      dbPath,
      antigravityBrainRoot: brainRoot,
      now,
      disabledMembersByTeam: { 't-sh1': ['s3'], 't-sh2': ['e3'] },
      archivedTeamIds: ['t-sh-arch'],
    };
    const disSelf = liveReader.readConversationLiveActivity({ teamId: 't-sh1', conversationId: 'sh-dis', uiBusy: false, ...opts });
    assert.equal(disSelf.running, false);
    assert.equal(disSelf.phase, 'idle');
    assert.equal(disSelf.phaseLabel, '已停用');
    assert.equal(disSelf.teamRosterSummary.total, 2, 'disabled self must not inflate teamRosterSummary.total');

    const errWorkers = liveReader.readConversationLiveActivity({ teamId: 't-sh2', conversationId: 'sh-err-lead', uiBusy: false, ...opts });
    const wMate = (errWorkers.workers || []).find((w) => w.id === 'sh-err-mate');
    assert.ok(wMate && wMate.status === 'error', `errored teammate must report status=error in workers, got ${JSON.stringify(wMate)}`);
    assert.ok(!(errWorkers.workers || []).some((w) => w.id === 'sh-err-dis'), 'disabled teammate must be excluded from workers');

    const oldPending = liveReader.readConversationLiveActivity({ conversationId: 'sh-old-p', uiBusy: false, ...opts });
    assert.equal(oldPending.phase, 'idle', 'self pending_trigger older than 30m must settle to idle');

    const gapLead = liveReader.readConversationLiveActivity({ teamId: 't-sh3', conversationId: 'sh-gap-lead', uiBusy: false, ...opts });
    const gapMateRow = gapLead.teamRoster.find((r) => r.conversationId === 'sh-gap-mate');
    assert.ok(gapMateRow && gapMateRow.state === 'working', `non-self 5s tool gap must stay working, got ${JSON.stringify(gapMateRow)}`);

    const sb = liveReader.readAllTeamsSidebarStatuses(opts);
    assert.equal(sb.teams['t-sh2'].state, 'error');
    assert.equal(sb.teams['t-sh2'].leadState, 'done', 'sidebar leadState must stay done even when teammate errors');
    assert.deepEqual(sb.teams['t-sh2'].memberStates, { e1: 'done', e2: 'error' }, 'sidebar memberStates must expose enabled members only');
    assert.equal(sb.teams['t-sh3'].state, 'working');
    assert.equal(sb.teams['t-sh3'].leadState, 'waiting', 'sidebar leadState must be waiting while teammate works');
    assert.equal(sb.teams['t-sh3'].memberStates.g1, 'waiting');
    assert.equal(sb.teams['t-sh3'].memberStates.g2, 'working');
    assert.ok(!(sb.memberEvents || []).some((e) => e.teamId === 't-sh-arch'), 'config archivedTeamIds must suppress memberEvents');

    // 验证 scopeCurrentTeamTasks 与执行中队员 delegatedSteps 透出（剔除历史旧任务与陈旧步骤）
    const DAY = 24 * HOUR;
    const mixedScoped = liveReader.scopeCurrentTeamTasks([
      { id: 'cur-1', status: 'in_progress', createdAt: now - 5 * 60000, updatedAt: now - 60000 },
      { id: 'old-1', status: 'completed', createdAt: now - DAY, updatedAt: now - DAY + 3600000 },
      { id: 'old-2', status: 'completed', createdAt: now - 4 * DAY, updatedAt: now - 4 * DAY + 600000 },
    ], { turnStartedAt: now - 6 * 60000 });
    assert.deepEqual(mixedScoped.map((t) => t.id), ['cur-1'], '1 active + historical completed must keep only active task');

    const batchScoped = liveReader.scopeCurrentTeamTasks([
      { id: 'b-done', status: 'completed', createdAt: now - 8 * 60000, updatedAt: now - 2 * 60000 },
      { id: 'b-run', status: 'in_progress', createdAt: now - 7 * 60000, updatedAt: now - 60000 },
      { id: 'b-pend', status: 'pending', createdAt: now - 6 * 60000, updatedAt: now - 5 * 60000 },
      { id: 'b-old', status: 'completed', createdAt: now - 2 * DAY, updatedAt: now - 2 * DAY + 300000 },
    ], { turnStartedAt: now - 10 * 60000 });
    assert.deepEqual(batchScoped.map((t) => t.id).sort(), ['b-done', 'b-pend', 'b-run'], 'same-batch tasks must stay together without old history');

    const completedOnlyScoped = liveReader.scopeCurrentTeamTasks([
      { id: 'c-new-1', status: 'completed', createdAt: now - 10 * 60000, updatedAt: now - 3 * 60000 },
      { id: 'c-new-2', status: 'completed', createdAt: now - 9 * 60000, updatedAt: now - 2 * 60000 },
      { id: 'c-old', status: 'completed', createdAt: now - DAY, updatedAt: now - DAY + 60000 },
    ]);
    assert.deepEqual(completedOnlyScoped.map((t) => t.id).sort(), ['c-new-1', 'c-new-2'], 'completed-only tasks must scope to newest batch');

    const dbDel = new DatabaseSync(dbPath);
    const insConvDel = dbDel.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insTeamDel = dbDel.prepare('INSERT INTO teams (id, name, workspace, agents, updated_at) VALUES (?, ?, ?, ?, ?)');
    const insMsgDel = dbDel.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insConvDel.run('del-lead', 'DelLead', 'acp', 'finished', '{}', now - 10000);
    insConvDel.run('del-mate', 'DelMate', 'antigravity', 'running', '{"backend":"antigravity"}', now - 1000);
    insConvDel.run('del-stale-lead', 'StaleLead', 'acp', 'finished', '{}', now - 10000);
    insConvDel.run('del-stale-mate', 'StaleMate', 'antigravity', 'running', '{"backend":"antigravity"}', now - 1000);
    insTeamDel.run('t-del-1', '委派进度队', base, JSON.stringify([
      { slot_id: 'dl1', conversation_id: 'del-lead', name: 'Lead', role: 'lead', backend: 'claude' },
      { slot_id: 'dl2', conversation_id: 'del-mate', name: 'Mate', role: 'teammate', backend: 'antigravity' },
    ]), now - 1000);
    insTeamDel.run('t-del-2', '陈旧步骤队', base, JSON.stringify([
      { slot_id: 'ds1', conversation_id: 'del-stale-lead', name: 'Lead', role: 'lead', backend: 'claude' },
      { slot_id: 'ds2', conversation_id: 'del-stale-mate', name: 'Mate', role: 'teammate', backend: 'antigravity' },
    ]), now - 1000);
    insMsgDel.run('dm1', 'del-lead', 'dm1', 'text', 'right', JSON.stringify({ content: '派单' }), now - 20000);
    insMsgDel.run('dm2', 'del-mate', 'dm2', 'text', 'right', JSON.stringify({ content: '开始执行' }), now - 15000);
    insMsgDel.run('dm3', 'del-mate', 'dm3', 'tool_call', 'left', JSON.stringify({
      call_id: 'dc1',
      name: 'update_steps',
      status: 'completed',
      args: {
        steps: [
          { title: '步骤1', status: 'done' },
          { title: '步骤2', status: 'done' },
          { title: '步骤3', status: 'done' },
          { title: '步骤4', status: 'in_progress' },
          { title: '步骤5', status: 'pending' },
        ],
      },
    }), now - 5000);
    insMsgDel.run('sm1', 'del-stale-lead', 'sm1', 'text', 'right', JSON.stringify({ content: '派新单' }), now - 20000);
    insMsgDel.run('sm2', 'del-stale-mate', 'sm2', 'tool_call', 'left', JSON.stringify({
      call_id: 'sc1',
      name: 'update_steps',
      status: 'completed',
      args: { steps: [{ title: '昨天旧步骤', status: 'done' }] },
    }), now - DAY);
    insMsgDel.run('sm3', 'del-stale-mate', 'sm3', 'text', 'right', JSON.stringify({ content: '今天新指令' }), now - 10000);
    dbDel.close();

    const delSnap = liveReader.readConversationLiveActivity({ teamId: 't-del-1', conversationId: 'del-lead', uiBusy: false, ...opts });
    assert.ok(delSnap.delegatedSteps, 'lead with running teammate steps must expose delegatedSteps');
    assert.equal(delSnap.delegatedSteps.ownerName, 'Mate');
    assert.equal(delSnap.delegatedSteps.steps.length, 5);
    assert.equal(delSnap.delegatedSteps.stepsSummary.done, 3);
    assert.equal(delSnap.delegatedSteps.stepsSummary.pct, 60);

    const staleSnap = liveReader.readConversationLiveActivity({ teamId: 't-del-2', conversationId: 'del-stale-lead', uiBusy: false, ...opts });
    assert.equal(staleSnap.delegatedSteps, null, 'stale teammate steps older than current turn trigger must not leak into delegatedSteps');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('full sync hardening parity: ok');
}

function testWaitingRegexAndCompactInheritanceParity() {
  // 1. 直测 detectWaitingReplyLabel 正反例
  assert.equal(
    liveReader.detectWaitingReplyLabel('收件箱里没有新回执，事项64 仍等你定。', false),
    '等待确认',
    'no-receipt sentence with user-confirm must classify as 等待确认',
  );
  assert.equal(
    liveReader.detectWaitingReplyLabel('- `当前在等谁` 完整回执 [回执_预览.md] 已发给队长，等主脑复核后接手。', false, { isTeammate: true }),
    '',
    'teammate handoff wording must not false-positive as waiting',
  );
  assert.equal(
    liveReader.detectWaitingReplyLabel('已完成交付，正在等待队长反馈。', false, { isTeammate: true }),
    '',
    'teammate waiting-for-lead receipt must not stay waiting',
  );
  assert.equal(
    liveReader.detectWaitingReplyLabel('已派单给协作成员，正在等待回执。', false, { isTeammate: false }),
    '等待回执',
    'lead waiting for teammate receipt must still match',
  );
  assert.equal(
    liveReader.detectWaitingReplyLabel('### $\\color{#8DB8E8}{\\textbf{需要你决定}}$\n#### $\\color{#7CC4C4}{\\textbf{事项2：方案确认}}$\n- A 采纳\n- B 暂缓\n回复：2A / 2B', false, { isTeammate: true, leadProgressedAfter: true }),
    '',
    'teammate confirm prompt superseded by lead reply must clear waiting',
  );
  assert.equal(
    liveReader.detectWaitingReplyLabel('### $\\color{#8DB8E8}{\\textbf{需要你决定}}$\n#### $\\color{#7CC4C4}{\\textbf{事项2：方案确认}}$\n' + '说明文字。'.repeat(130) + '\n回复：2A / 2B', false, { isTeammate: false }),
    '等待确认',
    '900-char tail window must still catch decision header',
  );

  // 1b. 直测 extractWaitingDetail 精准子句提取与星号清洗
  const d1 = liveReader.extractWaitingDetail('先说结论：清理没有新进展，队友空闲，收件箱里没有新回执；这一轮我没改任何文件，事项64 仍等你定。', 48);
  assert.ok(d1.includes('事项64 仍等你定') && !d1.includes('先说结论'), `expected concise waiting clause, got ${d1}`);
  assert.equal(
    liveReader.extractWaitingDetail('### **<span style="color:#8DB8E8">需要你决定</span>**\n#### **<span style="color:#7CC4C4">事项1：下一步做什么？</span>**', 48),
    '事项1：下一步做什么？',
    'must strip bold asterisks cleanly and skip redundant header',
  );
  const d3 = liveReader.extractWaitingDetail('队友已恢复在线，我核对了任务板：没做完的只有东侧和崖沿两件，都要等你选定才能装入，所以现在没有可派的活。', 48);
  assert.ok(d3.includes('没做完的只有东侧和崖沿两件') && d3.includes('等你选定'), `expected subject + wait clause, got ${d3}`);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-wait-fix-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 团队 1：队员交棒模板词 + 队长发「需要你决定」后紧跟 /compact -> 队长等待确认，队员已完成
    insConv.run('wf-lead-1', '主控一', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-wf1' }), now - 5000);
    insConv.run('wf-mate-1', '协作一', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-wf1' }), now - 20000);
    insTeam.run('t-wf1', '压缩保留确认队', base, JSON.stringify([
      { slot_id: 'sw1-l', conversation_id: 'wf-lead-1', name: '主控一', role: 'lead', backend: 'claude' },
      { slot_id: 'sw1-m', conversation_id: 'wf-mate-1', name: '协作一', role: 'teammate', backend: 'antigravity' },
    ]), now - 5000);
    insMsg.run('w1-l1', 'wf-lead-1', 'w1-l1', 'text', 'left', JSON.stringify({
      content: '结果已核对完成。\n\n### $\\color{#8DB8E8}{\\textbf{需要你决定}}$\n#### $\\color{#7CC4C4}{\\textbf{事项2：方案确认}}$\n- A 执行\n- B 保留\n\n回复：2A / 2B',
    }), now - 15000);
    insMsg.run('w1-l2', 'wf-lead-1', 'w1-l2', 'text', 'right', JSON.stringify({ content: '/compact 保留核心上下文' }), now - 8000);
    insMsg.run('w1-l3', 'wf-lead-1', 'w1-l3', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-w1', title: 'Compact conversation', status: 'completed' },
    }), now - 5000);
    insMsg.run('w1-m1', 'wf-mate-1', 'w1-m1', 'text', 'left', JSON.stringify({
      content: '交付完成。\n- `当前在等谁` 完整回执 [回执_预览.md] 已发给队长，等主脑审图后接手。\n- 已完成交付，正在等待队长反馈。',
    }), now - 20000);

    // 团队 2：队长普通完工后紧跟 /compact -> 保持 done（不得误亮等待）
    insConv.run('wf-lead-2', '主控二', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-wf2' }), now - 5000);
    insTeam.run('t-wf2', '普通压缩完工队', base, JSON.stringify([
      { slot_id: 'sw2-l', conversation_id: 'wf-lead-2', name: '主控二', role: 'lead', backend: 'claude' },
    ]), now - 5000);
    insMsg.run('w2-l1', 'wf-lead-2', 'w2-l1', 'text', 'left', JSON.stringify({ content: '本轮全部检查已通过，无待办事项。' }), now - 15000);
    insMsg.run('w2-l2', 'wf-lead-2', 'w2-l2', 'text', 'right', JSON.stringify({ content: '/compact' }), now - 8000);
    insMsg.run('w2-l3', 'wf-lead-2', 'w2-l3', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-w2', title: 'Compact conversation', status: 'completed' },
    }), now - 5000);

    // 团队 3：队长发「需要你决定」-> 用户回 2A（非 compact）-> 工具执行 -> /compact -> 不复活旧待确认
    insConv.run('wf-lead-3', '主控三', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-wf3' }), now - 5000);
    insTeam.run('t-wf3', '新指令阻断复活队', base, JSON.stringify([
      { slot_id: 'sw3-l', conversation_id: 'wf-lead-3', name: '主控三', role: 'lead', backend: 'claude' },
    ]), now - 5000);
    insMsg.run('w3-l1', 'wf-lead-3', 'w3-l1', 'text', 'left', JSON.stringify({ content: '需要你决定：回 2A 或 2B' }), now - 30000);
    insMsg.run('w3-l2', 'wf-lead-3', 'w3-l2', 'text', 'right', JSON.stringify({ content: '2A' }), now - 20000);
    insMsg.run('w3-l3', 'wf-lead-3', 'w3-l3', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-w3-a', title: 'Run check', status: 'completed' },
    }), now - 15000);
    insMsg.run('w3-l4', 'wf-lead-3', 'w3-l4', 'text', 'right', JSON.stringify({ content: '/compact' }), now - 8000);
    insMsg.run('w3-l5', 'wf-lead-3', 'w3-l5', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-w3-b', title: 'Compact conversation', status: 'completed' },
    }), now - 5000);

    // 团队 4：队员先发「需要你决定」，队长之后已回复推进 -> 队员回到 done
    insConv.run('wf-lead-4', '主控四', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-wf4' }), now - 5000);
    insConv.run('wf-mate-4', '协作四', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-wf4' }), now - 20000);
    insTeam.run('t-wf4', '队长推进清旧队', base, JSON.stringify([
      { slot_id: 'sw4-l', conversation_id: 'wf-lead-4', name: '主控四', role: 'lead', backend: 'claude' },
      { slot_id: 'sw4-m', conversation_id: 'wf-mate-4', name: '协作四', role: 'teammate', backend: 'antigravity' },
    ]), now - 5000);
    insMsg.run('w4-m1', 'wf-mate-4', 'w4-m1', 'text', 'left', JSON.stringify({ content: '需要你决定：是否继续？' }), now - 20000);
    insMsg.run('w4-l1', 'wf-lead-4', 'w4-l1', 'text', 'left', JSON.stringify({ content: '已接手完成并收尾。' }), now - 5000);

    // 团队 5：非 compact 回合长句等待确认 -> currentFocus / self roster detail 精准定位到「事项64 仍等你定」
    insConv.run('wf-lead-5', '主控五', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-wf5' }), now - 5000);
    insTeam.run('t-wf5', '长句待确认队', base, JSON.stringify([
      { slot_id: 'sw5-l', conversation_id: 'wf-lead-5', name: '主控五', role: 'lead', backend: 'claude' },
    ]), now - 5000);
    insMsg.run('w5-u1', 'wf-lead-5', 'w5-u1', 'text', 'right', JSON.stringify({ content: '核查进展' }), now - 9000);
    insMsg.run('w5-l1', 'wf-lead-5', 'w5-l1', 'text', 'left', JSON.stringify({
      content: '先说结论：清理没有新进展，队友空闲，收件箱里没有新回执；这一轮我没改任何文件，事项64 仍等你定。',
    }), now - 5000);

    // 团队 6：队长正处于 working，队员沉睡 2 小时后被唤醒 -> 不得抢发 recovered_from_idle
    insConv.run('wf-lead-6', '主控六', 'acp', 'streaming', JSON.stringify({ backend: 'claude', teamId: 't-wf6' }), now - 2000);
    insConv.run('wf-mate-6', '协作六', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-wf6' }), now - 4000);
    insTeam.run('t-wf6', '忙时防打扰队', base, JSON.stringify([
      { slot_id: 'sw6-l', conversation_id: 'wf-lead-6', name: '主控六', role: 'lead', backend: 'claude' },
      { slot_id: 'sw6-m', conversation_id: 'wf-mate-6', name: '协作六', role: 'teammate', backend: 'antigravity' },
    ]), now - 2000);
    insMsg.run('w6-l1', 'wf-lead-6', 'w6-l1', 'text', 'right', JSON.stringify({ content: '正在回答中' }), now - 5000);
    insMsg.run('w6-m1', 'wf-mate-6', 'w6-m1', 'text', 'left', JSON.stringify({ content: '旧进度已完成。' }), now - 3 * 3600 * 1000);
    insMsg.run('w6-m2', 'wf-mate-6', 'w6-m2', 'text', 'right', JSON.stringify({ content: '进度咋样了' }), now - 10000);
    insMsg.run('w6-m3', 'wf-mate-6', 'w6-m3', 'text', 'left', JSON.stringify({ content: '正在待命。' }), now - 4000);

    // 单聊：非团队会话在「需要你决定」后执行 /compact -> 保持 waiting 且聚焦具体事项
    insConv.run('wf-solo-1', '单聊压缩确认', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 5000);
    insMsg.run('ws-1', 'wf-solo-1', 'ws-1', 'text', 'left', JSON.stringify({
      content: '### $\\color{#8DB8E8}{\\textbf{需要你决定}}$\n#### $\\color{#7CC4C4}{\\textbf{事项9：是否发布}}$\n回复：9A / 9B',
    }), now - 15000);
    insMsg.run('ws-2', 'wf-solo-1', 'ws-2', 'text', 'right', JSON.stringify({ content: '/compact' }), now - 8000);
    insMsg.run('ws-3', 'wf-solo-1', 'ws-3', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-ws', title: 'Compact conversation', status: 'completed' },
    }), now - 5000);
    db.close();

    const opts = { aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, skipTeamRolesConfig: true, now };
    const lead1 = liveReader.readConversationLiveActivity({ teamId: 't-wf1', conversationId: 'wf-lead-1', uiBusy: false, ...opts });
    assert.equal(lead1.phase, 'waiting');
    assert.equal(lead1.phaseLabel, '等待确认');
    assert.ok(String(lead1.currentFocus || '').includes('事项2：方案确认'), `expected decision detail in currentFocus, got ${lead1.currentFocus}`);
    assert.equal(lead1.teamRoster.find((r) => r.slotId === 'sw1-m').state, 'done');

    const mate1 = liveReader.readConversationLiveActivity({ teamId: 't-wf1', conversationId: 'wf-mate-1', uiBusy: false, ...opts });
    assert.equal(mate1.phase, 'done');
    assert.equal(mate1.teamRoster.find((r) => r.slotId === 'sw1-l').state, 'waiting');
    assert.equal(mate1.teamRoster.find((r) => r.slotId === 'sw1-l').stateLabel, '等待确认');
    assert.equal(mate1.teamRoster.find((r) => r.slotId === 'sw1-m').state, 'done');

    const lead2 = liveReader.readConversationLiveActivity({ teamId: 't-wf2', conversationId: 'wf-lead-2', uiBusy: false, ...opts });
    assert.equal(lead2.phase, 'done');

    const lead3 = liveReader.readConversationLiveActivity({ teamId: 't-wf3', conversationId: 'wf-lead-3', uiBusy: false, ...opts });
    assert.equal(lead3.phase, 'done');

    const lead4 = liveReader.readConversationLiveActivity({ teamId: 't-wf4', conversationId: 'wf-lead-4', uiBusy: false, ...opts });
    assert.equal(lead4.phase, 'done');
    assert.equal(lead4.teamRoster.find((r) => r.slotId === 'sw4-m').state, 'done');

    const mate4 = liveReader.readConversationLiveActivity({ teamId: 't-wf4', conversationId: 'wf-mate-4', uiBusy: false, ...opts });
    assert.equal(mate4.phase, 'done');

    const solo1 = liveReader.readConversationLiveActivity({ conversationId: 'wf-solo-1', uiBusy: false, ...opts });
    assert.equal(solo1.phase, 'waiting');
    assert.equal(solo1.phaseLabel, '等待确认');
    assert.ok(String(solo1.currentFocus || '').includes('事项9：是否发布'), `unexpected solo focus: ${solo1.currentFocus}`);

    const lead5 = liveReader.readConversationLiveActivity({ teamId: 't-wf5', conversationId: 'wf-lead-5', uiBusy: false, ...opts });
    assert.equal(lead5.phase, 'waiting');
    assert.equal(lead5.phaseLabel, '等待确认');
    assert.equal(lead5.currentFocus, '事项64 仍等你定', `unexpected non-compact wait focus: ${lead5.currentFocus}`);
    assert.equal(lead5.teamRoster.find((r) => r.slotId === 'sw5-l').detail, '事项64 仍等你定');

    const sb = liveReader.readAllTeamsSidebarStatuses({ dbPath, skipTeamRolesConfig: true, now });
    assert.equal(sb.teams['t-wf1'].state, 'waiting');
    assert.equal(sb.teams['t-wf1'].leadState, 'waiting');
    assert.equal(sb.teams['t-wf1'].memberStates['sw1-l'], 'waiting');
    assert.equal(sb.teams['t-wf1'].memberStates['sw1-m'], 'done');
    assert.equal(sb.teams['t-wf2'].state, 'done');
    assert.equal(sb.teams['t-wf3'].state, 'done');
    assert.equal(sb.teams['t-wf4'].state, 'done');
    assert.equal(sb.teams['t-wf4'].memberStates['sw4-m'], 'done');
    assert.equal(sb.teams['t-wf5'].state, 'waiting');
    assert.equal(sb.teams['t-wf5'].waitLabel, '等待确认');
    assert.equal(sb.teams['t-wf5'].waitDetail, '事项64 仍等你定');
    assert.equal(sb.teams['t-wf5'].waitName, '主控五');
    assert.equal(sb.teams['t-wf1'].waitLabel, '等待确认');
    assert.equal(sb.convs['wf-solo-1'].state, 'waiting');
    assert.ok(Boolean(sb.convs['wf-solo-1'].waitDetail), 'solo waiting conv must expose waitDetail');
    assert.ok(!(sb.memberEvents || []).some((e) => e.teamId === 't-wf6' && e.kind === 'recovered_from_idle'), 'must not emit recovered_from_idle while lead is working');

    // extractDoneSummary 直测
    assert.equal(
      liveReader.extractDoneSummary('正在拉取最新任务板，核对进度。\n| 事项 | 状态 |\n- `当前状态`　我这边处于待命，等队长发下一张单。', 48),
      '我这边处于待命，等队长发下一张单。',
    );
    assert.equal(
      liveReader.extractDoneSummary('正在核对。\n修复完成，已全部通过。', 48),
      '修复完成，已全部通过。',
    );

    // 补充：已完成成员进行时首行、过期错误降级、可派发任务判定
    const base2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-6opt-'));
    const db2Path = path.join(base2, 'aionui-backend.db');
    const brain2 = path.join(base2, 'brain');
    fs.mkdirSync(brain2, { recursive: true });
    try {
      const HOUR = 3600 * 1000;
      const db2 = new DatabaseSync(db2Path);
      db2.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
        CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
        CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
        CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, blocked_by TEXT, updated_at INTEGER);
      `);
      const c2 = db2.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
      const t2 = db2.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
      const m2 = db2.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
      const tk2 = db2.prepare('INSERT INTO team_tasks VALUES (?, ?, ?, ?, ?, ?)');

      // A. 已完成队员回复首行是「正在…」-> roster detail 不以「正在」开头
      c2.run('opt-la', '主控A', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-opt-a' }), now - 5000);
      c2.run('opt-ma', '协作A', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-opt-a' }), now - 10000);
      t2.run('t-opt-a', '摘要队', base2, JSON.stringify([
        { slot_id: 'oa-l', conversation_id: 'opt-la', name: '主控A', role: 'lead', backend: 'claude' },
        { slot_id: 'oa-m', conversation_id: 'opt-ma', name: '协作A', role: 'teammate', backend: 'antigravity' },
      ]), now - 5000);
      m2.run('oa-m1', 'opt-ma', 'oa-m1', 'text', 'left', JSON.stringify({ content: '正在拉取最新任务板。\n| 事项 | 状态 |\n- `当前状态`　待命，等新单。' }), now - 10000);
      m2.run('oa-l1', 'opt-la', 'oa-l1', 'text', 'left', JSON.stringify({ content: '已收到。' }), now - 5000);

      // B. 8 小时前限流错误 -> 降级 idle + 小时前提示；10 分钟前限流错误 -> 仍为 error
      c2.run('opt-lb', '主控B', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-opt-b' }), now - HOUR);
      c2.run('opt-mb-old', '协作老', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-opt-b' }), now - 8 * HOUR);
      t2.run('t-opt-b', '过期错队', base2, JSON.stringify([
        { slot_id: 'ob-l', conversation_id: 'opt-lb', name: '主控B', role: 'lead', backend: 'claude' },
        { slot_id: 'ob-m', conversation_id: 'opt-mb-old', name: '协作老', role: 'teammate', backend: 'antigravity' },
      ]), now - HOUR);
      m2.run('ob-l1', 'opt-lb', 'ob-l1', 'text', 'left', JSON.stringify({ content: '本轮已完成。' }), now - HOUR);
      m2.run('ob-m1', 'opt-mb-old', 'ob-m1', 'tips', 'left', JSON.stringify({ content: 'The model provider rate limited the request', type: 'error' }), now - 8 * HOUR);

      c2.run('opt-lc', '主控C', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-opt-c' }), now - 10000);
      c2.run('opt-mc-new', '协作新', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-opt-c' }), now - 600000);
      t2.run('t-opt-c', '新错队', base2, JSON.stringify([
        { slot_id: 'oc-l', conversation_id: 'opt-lc', name: '主控C', role: 'lead', backend: 'claude' },
        { slot_id: 'oc-m', conversation_id: 'opt-mc-new', name: '协作新', role: 'teammate', backend: 'antigravity' },
      ]), now - 10000);
      m2.run('oc-l1', 'opt-lc', 'oc-l1', 'text', 'left', JSON.stringify({ content: '本轮已完成。' }), now - 10000);
      m2.run('oc-m1', 'opt-mc-new', 'oc-m1', 'tips', 'left', JSON.stringify({ content: 'The model provider rate limited the request', type: 'error' }), now - 600000);

      // C. 可派发任务：仅剩被未完成任务阻塞的 pending -> 不发 recovered_from_idle；阻塞已完成 -> 发
      c2.run('opt-ld', '主控D', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-opt-d' }), now - HOUR);
      c2.run('opt-md', '协作D', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-opt-d' }), now - 5000);
      t2.run('t-opt-d', '全阻塞队', base2, JSON.stringify([
        { slot_id: 'od-l', conversation_id: 'opt-ld', name: '主控D', role: 'lead', backend: 'claude' },
        { slot_id: 'od-m', conversation_id: 'opt-md', name: '协作D', role: 'teammate', backend: 'antigravity' },
      ]), now - 5000);
      m2.run('od-l1', 'opt-ld', 'od-l1', 'text', 'left', JSON.stringify({ content: '已完成。' }), now - HOUR);
      m2.run('od-m1', 'opt-md', 'od-m1', 'text', 'left', JSON.stringify({ content: '旧进度已完成。' }), now - 3 * HOUR);
      m2.run('od-m2', 'opt-md', 'od-m2', 'text', 'right', JSON.stringify({ content: '在吗' }), now - 10000);
      m2.run('od-m3', 'opt-md', 'od-m3', 'text', 'left', JSON.stringify({ content: '在的。' }), now - 5000);
      tk2.run('d-blk-1', 't-opt-d', '阻塞项', 'pending', '["d-parent-1"]', now - 1000);

      c2.run('opt-le', '主控E', 'acp', 'finished', JSON.stringify({ backend: 'claude', teamId: 't-opt-e' }), now - HOUR);
      c2.run('opt-me', '协作E', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-opt-e' }), now - 5000);
      t2.run('t-opt-e', '可派发队', base2, JSON.stringify([
        { slot_id: 'oe-l', conversation_id: 'opt-le', name: '主控E', role: 'lead', backend: 'claude' },
        { slot_id: 'oe-m', conversation_id: 'opt-me', name: '协作E', role: 'teammate', backend: 'antigravity' },
      ]), now - 5000);
      m2.run('oe-l1', 'opt-le', 'oe-l1', 'text', 'left', JSON.stringify({ content: '已完成。' }), now - HOUR);
      m2.run('oe-m1', 'opt-me', 'oe-m1', 'text', 'left', JSON.stringify({ content: '旧进度已完成。' }), now - 3 * HOUR);
      m2.run('oe-m2', 'opt-me', 'oe-m2', 'text', 'right', JSON.stringify({ content: '在吗' }), now - 10000);
      m2.run('oe-m3', 'opt-me', 'oe-m3', 'text', 'left', JSON.stringify({ content: '在的。' }), now - 5000);
      tk2.run('e-parent', 't-opt-e', '前置已完成', 'completed', '[]', now - 2000);
      tk2.run('e-child', 't-opt-e', '可立刻派发', 'pending', '["e-parent"]', now - 1000);
      db2.close();

      const o2 = { aionUiDbPath: db2Path, antigravityBrainRoot: brain2, skipTeamRolesConfig: true, now };
      const actA = liveReader.readConversationLiveActivity({ teamId: 't-opt-a', conversationId: 'opt-la', uiBusy: false, ...o2 });
      const mateADet = actA.teamRoster.find((r) => r.slotId === 'oa-m').detail;
      assert.ok(!mateADet.startsWith('正在'), `done member detail must not start with 正在, got ${mateADet}`);
      assert.ok(mateADet.includes('待命'), `expected done summary, got ${mateADet}`);

      const actBLead = liveReader.readConversationLiveActivity({ teamId: 't-opt-b', conversationId: 'opt-lb', uiBusy: false, ...o2 });
      const oldMate = actBLead.teamRoster.find((r) => r.slotId === 'ob-m');
      assert.equal(oldMate.state, 'idle', `8h old error must downgrade to idle, got ${JSON.stringify(oldMate)}`);
      assert.ok(oldMate.detail.includes('小时前'), `expected hours-ago hint, got ${oldMate.detail}`);
      const actBSelf = liveReader.readConversationLiveActivity({ teamId: 't-opt-b', conversationId: 'opt-mb-old', uiBusy: false, ...o2 });
      assert.equal(actBSelf.phase, 'idle');
      assert.ok(String(actBSelf.currentFocus || '').includes('小时前'));

      const actCLead = liveReader.readConversationLiveActivity({ teamId: 't-opt-c', conversationId: 'opt-lc', uiBusy: false, ...o2 });
      assert.equal(actCLead.teamRoster.find((r) => r.slotId === 'oc-m').state, 'error');

      const sb2 = liveReader.readAllTeamsSidebarStatuses({ dbPath: db2Path, skipTeamRolesConfig: true, now });
      assert.equal(sb2.teams['t-opt-b'].memberStates['ob-m'], 'idle');
      assert.notEqual(sb2.teams['t-opt-b'].state, 'error');
      assert.equal(sb2.teams['t-opt-c'].memberStates['oc-m'], 'error');
      assert.equal(sb2.teams['t-opt-c'].state, 'error');
      assert.ok(!(sb2.memberEvents || []).some((e) => e.teamId === 't-opt-d' && e.kind === 'recovered_from_idle'), 'blocked-only tasks must not emit recovered_from_idle');
      assert.ok((sb2.memberEvents || []).some((e) => e.teamId === 't-opt-e' && e.kind === 'recovered_from_idle'), 'unblocked task with completed blocker must emit recovered_from_idle');
    } finally {
      try { fs.rmSync(base2, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
    }

    // 隐藏状态标记解析与摘要清洗单测
    assert.equal(liveReader.parseStateMarker('正文\n[//]: # (cb-state:waiting_user)'), 'waiting_user');
    assert.equal(liveReader.parseStateMarker('前\n[//]: # (cb-state:working)\n后\n[//]: # (cb-state:done)'), 'done');
    assert.equal(liveReader.parseStateMarker('[//]: # (cb-state:invalid_state)'), '');
    assert.equal(liveReader.detectWaitingReplyLabel('已整理好清单。\n[//]: # (cb-state:waiting_user)', false, { isTeammate: false }), '等待确认');
    assert.equal(liveReader.detectWaitingReplyLabel('已整理好清单，等你选 1A 或 1B。\n[//]: # (cb-state:done)', false, { isTeammate: false }), '');
    assert.equal(liveReader.detectWaitingReplyLabel('任务已处理。\n[//]: # (cb-state:waiting_member)', true, { isTeammate: false }), '等待回执');
    assert.equal(liveReader.detectWaitingReplyLabel('任务已处理。\n[//]: # (cb-state:waiting_member)', false, { isTeammate: true }), '');
    assert.equal(liveReader.detectWaitingReplyLabel('执行中\n[//]: # (cb-state:working)', false, { isTeammate: false }), '');
    assert.equal(liveReader.detectWaitingReplyLabel('卡住了\n[//]: # (cb-state:blocked)', false, { isTeammate: false }), '');
    assert.equal(liveReader.detectWaitingReplyLabel('请拍板\n[//]: # (cb-state:waiting_user)', false, { isTeammate: true, leadProgressedAfter: true }), '');
    const waitSumMk = liveReader.extractWaitingDetail('说明文字\n[//]: # (cb-state:waiting_user)', 48);
    const doneSumMk = liveReader.extractDoneSummary('结论：已完成检查\n[//]: # (cb-state:done)', 48);
    assert.ok(!waitSumMk.includes('cb-state'), `waiting detail leaked marker: ${waitSumMk}`);
    assert.ok(!doneSumMk.includes('cb-state'), `done summary leaked marker: ${doneSumMk}`);

    const userDecTxt = '说明开头第一句。\n<details><summary>核对记录</summary>\n- 改动文件：`a.txt`\n- 等用户定：加 1 月 4 日任务；日期要不要多选\n</details>\n[//]: # (cb-state:waiting_user)';
    assert.equal(liveReader.detectWaitingReplyLabel(userDecTxt, false), '等待确认');
    assert.equal(liveReader.extractWaitingDetail(userDecTxt, 48), '加 1 月 4 日任务；日期要不要多选');
    assert.equal(liveReader.detectWaitingReplyLabel('全部完成。\n- 等用户定：无', false), '');

    const dbSolo = new DatabaseSync(dbPath);
    try {
      dbSolo.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run('wc-solo-wait', 'Solo Lead', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 5000);
      dbSolo.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run('wc-solo-m1', 'wc-solo-wait', 'wc-solo-m1', 'text', 'right', JSON.stringify({ content: '汇报一下' }), now - 8000);
      dbSolo.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run('wc-solo-m2', 'wc-solo-wait', 'wc-solo-m2', 'text', 'left', JSON.stringify({ content: userDecTxt }), now - 5000);
    } finally {
      dbSolo.close();
    }
    const soloSnap = liveReader.readConversationLiveActivity({ conversationId: 'wc-solo-wait', uiBusy: false, aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now });
    assert.equal(soloSnap.phase, 'waiting');
    assert.equal(soloSnap.currentFocus, '加 1 月 4 日任务；日期要不要多选');
    assert.equal(soloSnap.explicitFocus, '加 1 月 4 日任务；日期要不要多选');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('waiting regex & compact inheritance parity: ok');
}

function testDeepTurnWindowAsyncSubagentsAndLocalJobs() {
  const adapter = require('../server/team-roles-aionui-adapter');
  const ctx = setupIsolatedDb();
  try {
    const db = new DatabaseSync(ctx.dbPath);
    const now = Date.now();
    const insMsg = db.prepare('INSERT INTO messages (id, msg_id, conversation_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');

    // 场景 1 & 3：超 120 条工具调用 + 5 个 run_in_background 子代理 + 15 个 local_job（覆盖 running/succeeded/failed 与 local_job_status 更新）
    const convActive = 'conv-deep-active';
    const turnUserAt = now - 600000;
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      convActive, '蜂群并发测试', 'acp', 'finished',
      JSON.stringify({ backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote' }),
      now - 1000,
    );
    db.prepare('INSERT INTO acp_session (conversation_id, agent_id, session_id, session_status, session_config) VALUES (?, ?, ?, ?, ?)').run(
      convActive, 'vps_claude_cc_remote', 'sess-deep-1', 'idle', '{}',
    );
    insMsg.run('da-u1', 'da-u1', convActive, 'text', 'right', 0, JSON.stringify({ content: '用蜂群模式去做，至少开4个子代理' }), turnUserAt);

    // 5 个后台子代理（AionUi 立即把启动消息标成 completed，但 raw_output 提示后台异步运行中）
    for (let i = 0; i < 5; i += 1) {
      const label = ['A区 下院', 'B区 大殿', 'C区 占星台', 'D区 栈道', 'E 走路工具'][i];
      insMsg.run(`da-sub-${i}`, `da-sub-${i}`, convActive, 'acp_tool_call', 'left', 0, JSON.stringify({
        update: {
          tool_call_id: `tc-sub-${i}`,
          title: label,
          status: 'completed',
          raw_input: { subagent_type: 'general-purpose', description: label, run_in_background: true, prompt: `施工 ${label}` },
          raw_output: [{ type: 'text', text: `Async agent launched successfully.\nagentId: ag_${i}\nThe agent is working in the background.` }],
        },
      }), turnUserAt + 1000 + i * 500);
    }

    // 主脑发了一段中间进度文字（不得把后台子代理和 local_job 误判为已完成）
    insMsg.run('da-mid-txt', 'da-mid-txt', convActive, 'text', 'left', 0, JSON.stringify({ content: '进度：5 个子代理正在同时搭，等它们交回来。' }), turnUserAt + 15000);

    // 15 个 local_job_start（覆盖 succeeded / failed / running）以及后续 local_job_status 刷新
    for (let j = 0; j < 15; j += 1) {
      const jState = j === 13 ? 'running' : (j === 14 ? 'failed' : 'succeeded');
      const jExit = j === 13 ? null : (j === 14 ? 3 : 0);
      const jKind = j % 2 === 0 ? 'blender_python' : 'engine_cli';
      const jScript = j % 2 === 0 ? `/workspace/work/区/D/build_${j}.py` : `res://work/区/E/check_${j}.gd`;
      insMsg.run(`da-job-${j}`, `da-job-${j}`, convActive, 'acp_tool_call', 'left', 0, JSON.stringify({
        update: {
          tool_call_id: `tc-job-${j}`,
          title: 'mcp__takt-local-tools__local_job_start',
          status: 'completed',
          raw_input: { kind: jKind, args: ['--script', jScript] },
          raw_output: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              job_id: `job_t_${j}`,
              state: jState,
              kind: jKind,
              exitCode: jExit,
              elapsedSec: 12 + j,
            }),
          }],
        },
      }), turnUserAt + 20000 + j * 1000);
    }
    // 用 local_job_status 把 job_t_12 刷新成 running，测试状态合并
    insMsg.run('da-job-st-12', 'da-job-st-12', convActive, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'tc-job-st-12',
        title: 'mcp__takt-local-tools__local_job_status',
        status: 'completed',
        raw_input: { job_id: 'job_t_12', wait_sec: 15 },
        raw_output: [{
          type: 'text',
          text: JSON.stringify({ ok: true, job_id: 'job_t_12', state: 'running', kind: 'blender_python', elapsedSec: 88 }),
        }],
      },
    }), turnUserAt + 40000);

    // 追加 140 条子代理工具调用（总计远超 120 条），其中最后 1 条为 pending
    for (let k = 0; k < 140; k += 1) {
      const isLast = k === 139;
      insMsg.run(`da-t-${k}`, `da-t-${k}`, convActive, 'acp_tool_call', 'left', 0, JSON.stringify({
        update: {
          tool_call_id: `tc-work-${k}`,
          title: `Read /workspace/work/区/A/file_${k}.txt`,
          status: isLast ? 'pending' : 'completed',
          raw_input: { file_path: `/workspace/work/区/A/file_${k}.txt` },
        },
      }), turnUserAt + 45000 + k * 500);
    }

    // 场景 2a：后台子代理静止超过 90s 无 pending 工具 -> 全部收敛 completed
    const convIdle = 'conv-deep-idle';
    const idleStart = now - 260000;
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      convIdle, '静止收敛测试', 'acp', 'finished', '{}', now - 150000,
    );
    db.prepare('INSERT INTO acp_session (conversation_id, agent_id, session_id, session_status, session_config) VALUES (?, ?, ?, ?, ?)').run(
      convIdle, 'vps_claude_cc_remote', 'sess-deep-idle', 'idle', '{}',
    );
    insMsg.run('di-u1', 'di-u1', convIdle, 'text', 'right', 0, JSON.stringify({ content: '启动后台子代理' }), idleStart);
    insMsg.run('di-sub-0', 'di-sub-0', convIdle, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'tc-di-sub-0',
        title: '后台分析',
        status: 'completed',
        raw_input: { subagent_type: 'general-purpose', run_in_background: true, description: '后台分析' },
        raw_output: [{ type: 'text', text: 'Async agent launched successfully.' }],
      },
    }), idleStart + 1000);
    insMsg.run('di-t-0', 'di-t-0', convIdle, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: { tool_call_id: 'tc-di-t-0', title: 'Read /tmp/a.txt', status: 'completed', raw_input: { file_path: '/tmp/a.txt' } },
    }), idleStart + 5000);

    // 场景 2b：新开一轮用户消息 -> 上轮异步后台子代理收敛 completed
    const convCross = 'conv-deep-cross';
    const crossStart = now - 60000;
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      convCross, '跨轮收敛测试', 'acp', 'running', '{}', now - 1000,
    );
    insMsg.run('dc-u1', 'dc-u1', convCross, 'text', 'right', 0, JSON.stringify({ content: '第一轮' }), crossStart);
    insMsg.run('dc-sub-0', 'dc-sub-0', convCross, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'tc-dc-sub-0',
        title: '上轮后台子代理',
        status: 'completed',
        raw_input: { subagent_type: 'general-purpose', run_in_background: true, description: '上轮后台子代理' },
        raw_output: [{ type: 'text', text: 'Async agent launched successfully.' }],
      },
    }), crossStart + 1000);
    insMsg.run('dc-u2', 'dc-u2', convCross, 'text', 'right', 0, JSON.stringify({ content: '第二轮新指令' }), now - 10000);
    insMsg.run('dc-t-0', 'dc-t-0', convCross, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: { tool_call_id: 'tc-dc-t-0', title: 'Read /tmp/b.txt', status: 'pending', raw_input: { file_path: '/tmp/b.txt' } },
    }), now - 5000);

    // 场景 4：team-roles-aionui-adapter 不得因 Read 文档正文含 subagent_type 字样而误计
    const convDoc = 'conv-doc-subcount';
    db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      convDoc, '文档误计测试', 'acp', 'finished', '{}', now - 1000,
    );
    insMsg.run('dd-doc', 'dd-doc', convDoc, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'tc-dd-doc',
        title: 'Read /workspace/.cursor/rules/team-division.mdc',
        status: 'completed',
        raw_input: { file_path: '/workspace/.cursor/rules/team-division.mdc' },
        raw_output: [{ type: 'text', text: '规则里提到 subagent_type 参数说明，这只是纯文本而非子代理调用。' }],
      },
    }), now - 4000);
    insMsg.run('dd-real', 'dd-real', convDoc, 'acp_tool_call', 'left', 0, JSON.stringify({
      update: {
        tool_call_id: 'tc-dd-real',
        title: '真子代理',
        status: 'completed',
        raw_input: { subagent_type: 'Explore', description: '真探索任务' },
      },
    }), now - 3000);
    db.close();

    // 断言场景 1 & 3
    const activeSnap = liveReader.readConversationLiveActivity({
      conversationId: convActive,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    assert.equal(activeSnap.startedAt, turnUserAt, 'dynamic window must recover exact turn user message');
    assert.ok(activeSnap.toolCallsTotal >= 155, `toolCallsTotal must exceed 120, got ${activeSnap.toolCallsTotal}`);
    assert.equal(activeSnap.workersSummary.subagents, 5, 'all 5 subagents must stay visible despite 15 local_job entries');
    const activeSubs = activeSnap.workers.filter((w) => w.kind === 'subagent');
    assert.ok(activeSubs.every((w) => w.status === 'running'), `async background subagents must stay running while tools active, got ${JSON.stringify(activeSubs)}`);
    assert.ok(activeSnap.workersSummary.backgroundTasks >= 1 && activeSnap.workersSummary.backgroundTasks <= 12, 'local_job tasks must sync into backgroundTasks');
    const job12 = activeSnap.workers.find((w) => w.id === 'job_t_12');
    const job13 = activeSnap.workers.find((w) => w.id === 'job_t_13');
    const job14 = activeSnap.workers.find((w) => w.id === 'job_t_14');
    assert.ok(job12 && job12.status === 'running' && String(job12.outputPreview).includes('88s'), `local_job_status must update job_t_12 to running, got ${JSON.stringify(job12)}`);
    assert.ok(job13 && job13.status === 'running' && String(job13.role).includes('Engine') && String(job13.role).includes('check_13.gd'), `job_t_13 must show Engine script running, got ${JSON.stringify(job13)}`);
    assert.ok(job14 && job14.status === 'error' && String(job14.outputPreview).includes('code 3'), `job_t_14 must show failed exit code, got ${JSON.stringify(job14)}`);

    // 断言场景 2a：静止超过 90s 收敛
    const idleSnap = liveReader.readConversationLiveActivity({
      conversationId: convIdle,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    const idleSub = idleSnap.workers.find((w) => w.id === 'tc-di-sub-0');
    assert.ok(idleSub && idleSub.status === 'completed', `stale idle async subagent must converge to completed, got ${JSON.stringify(idleSub)}`);

    // 断言场景 2b：跨轮收敛
    const crossSnap = liveReader.readConversationLiveActivity({
      conversationId: convCross,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    const crossSub = crossSnap.workers.find((w) => w.id === 'tc-dc-sub-0');
    assert.ok(crossSub && crossSub.status === 'completed' && String(crossSub.outputPreview).includes('上轮结束'), `previous-turn async subagent must converge to completed, got ${JSON.stringify(crossSub)}`);

    // 断言场景 4：适配器不误计文档读取
    const eff = adapter.readConversationEfficiency({
      conversationId: convDoc,
      aionUiDbPath: ctx.dbPath,
    });
    assert.equal(eff.ok, true);
    assert.equal(eff.subagentCount, 1, `adapter must count only real subagent, got ${eff.subagentCount}`);
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('deep turn window + async background subagents + local_job sync: ok');
}

function testOrphanedPendingToolAndLocalJobSettledAfterReplyAndCrash() {
  const ctx = setupIsolatedDb();
  try {
    const now = Date.now();
    const db = new DatabaseSync(ctx.dbPath);
    const insConv = db.prepare('INSERT INTO conversations (id, name, type, status, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // Case A: local_job_start + pending local_job_status + later completed tool + final assistant reply, uiBusy: false
    const convA = 'conv-orphan-reply';
    insConv.run(convA, 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 20000);
    insMsg.run('oa-u', convA, 'oa-u', 'text', 'right', JSON.stringify({ content: '运行检查并汇报' }), now - 100000);
    insMsg.run('oa-j1', convA, 'oa-j1', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call_update',
        tool_call_id: 'oa-start',
        title: 'mcp__takt-local-tools__local_job_start',
        status: 'completed',
        raw_input: { script_path: '/workspace/check_a.py' },
        raw_output: { job_id: 'job_oa_1', status: 'running' },
      },
    }), now - 95000);
    insMsg.run('oa-j2', convA, 'oa-j2', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call',
        tool_call_id: 'oa-stuck',
        title: 'mcp__takt-local-tools__local_job_status',
        status: 'pending',
        raw_input: { job_id: 'job_oa_1' },
      },
    }), now - 90000);
    insMsg.run('oa-c3', convA, 'oa-c3', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call_update',
        tool_call_id: 'oa-done',
        title: 'Read',
        status: 'completed',
        raw_input: { file_path: '/workspace/report.txt' },
      },
    }), now - 30000);
    insMsg.run('oa-a', convA, 'oa-a', 'text', 'left', JSON.stringify({ content: '本轮已完成，请确认下一步。' }), now - 20000);

    // Case B: local_job_start + pending local_job_status + tips error, uiBusy: false
    const convB = 'conv-orphan-crash';
    insConv.run(convB, 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 80000);
    insMsg.run('ob-u', convB, 'ob-u', 'text', 'right', JSON.stringify({ content: '继续处理' }), now - 100000);
    insMsg.run('ob-j1', convB, 'ob-j1', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call_update',
        tool_call_id: 'ob-start',
        title: 'mcp__takt-local-tools__local_job_start',
        status: 'completed',
        raw_input: { script_path: '/workspace/check_b.py' },
        raw_output: { job_id: 'job_ob_1', status: 'running' },
      },
    }), now - 95000);
    insMsg.run('ob-j2', convB, 'ob-j2', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call',
        tool_call_id: 'ob-stuck',
        title: 'mcp__takt-local-tools__local_job_status',
        status: 'pending',
        raw_input: { job_id: 'job_ob_1' },
      },
    }), now - 90000);
    insMsg.run('ob-e', convB, 'ob-e', 'tips', 'center', JSON.stringify({ type: 'error', content: '连接异常中断' }), now - 80000);

    // Case C: live active pending tool with uiBusy: true must remain running
    const convC = 'conv-orphan-active';
    insConv.run(convC, 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 5000);
    insMsg.run('oc-u', convC, 'oc-u', 'text', 'right', JSON.stringify({ content: '执行新任务' }), now - 12000);
    insMsg.run('oc-j1', convC, 'oc-j1', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call_update',
        tool_call_id: 'oc-start',
        title: 'mcp__takt-local-tools__local_job_start',
        status: 'completed',
        raw_input: { script_path: '/workspace/check_c.py' },
        raw_output: { job_id: 'job_oc_1', status: 'running' },
      },
    }), now - 10000);
    insMsg.run('oc-j2', convC, 'oc-j2', 'acp_tool_call', 'left', JSON.stringify({
      update: {
        session_update: 'tool_call',
        tool_call_id: 'oc-run',
        title: 'mcp__takt-local-tools__local_job_status',
        status: 'pending',
        raw_input: { job_id: 'job_oc_1' },
      },
    }), now - 5000);
    db.close();

    const snapA = liveReader.readConversationLiveActivity({ conversationId: convA, uiBusy: false, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot, now });
    assert.equal(snapA.running, false, 'settled reply must stop running state despite orphaned pending tool');
    assert.notEqual(snapA.phase, 'executing');
    assert.equal(snapA.actions.filter((a) => a.status === 'running').length, 0, 'no action may remain running after final reply');
    const jobA = snapA.workers.find((w) => w.id === 'job_oa_1');
    assert.ok(jobA && jobA.status === 'completed', `local_job must converge to completed, got ${JSON.stringify(jobA)}`);

    const snapB = liveReader.readConversationLiveActivity({ conversationId: convB, uiBusy: false, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot, now });
    assert.equal(snapB.running, false, 'tips error must stop running state');
    assert.equal(snapB.phase, 'error');
    const actB = snapB.actions.find((a) => a.id === 'ob-stuck');
    assert.ok(actB && actB.status === 'error', `orphaned tool before tips error must be error, got ${JSON.stringify(actB)}`);
    const jobB = snapB.workers.find((w) => w.id === 'job_ob_1');
    assert.ok(jobB && jobB.status !== 'running', `local_job must not remain running after tips error, got ${JSON.stringify(jobB)}`);

    const snapC = liveReader.readConversationLiveActivity({ conversationId: convC, uiBusy: true, aionUiDbPath: ctx.dbPath, antigravityBrainRoot: ctx.brainRoot, now });
    assert.equal(snapC.running, true, 'active turn with uiBusy:true must stay running');
    const jobC = snapC.workers.find((w) => w.id === 'job_oc_1');
    assert.ok(jobC && jobC.status === 'running', `active local_job must remain running while uiBusy:true, got ${JSON.stringify(jobC)}`);
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('orphaned pending tool & local_job settlement: ok');
}

function testCancelSoftWaitAndLargeWindowPct() {
  assert.equal(liveReader.classifyErrorSeverity('Stream cancelled by user'), 'user_cancelled');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-cancel-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  const ctx = { base, dbPath, brainRoot };
  try {
    const now = Date.now();
    const db = new DatabaseSync(ctx.dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER, archived_at INTEGER);
      CREATE TABLE mailbox (id TEXT PRIMARY KEY, team_id TEXT, to_agent_id TEXT, from_agent_id TEXT, type TEXT, content TEXT, summary TEXT, files TEXT, read INTEGER DEFAULT 0, created_at INTEGER);
      CREATE TABLE team_tasks (id TEXT PRIMARY KEY, team_id TEXT, subject TEXT, status TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insAcp = db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    insConv.run('c-cancel-1', 'Claude Cancel', 'acp', 'finished', JSON.stringify({ backend: 'claude' }), now - 5000);
    insAcp.run('c-cancel-1', 'claude-1', 's-1', 'idle', JSON.stringify({ runtime: { context_usage: { used: 200000, size: 1000000 } } }));
    insMsg.run('mc1', 'c-cancel-1', 'mc1', 'text', 'right', JSON.stringify({ content: '跑一下任务' }), now - 10000);
    insMsg.run('mc2', 'c-cancel-1', 'mc2', 'acp_tool_call', 'left', JSON.stringify({ update: { tool_call_id: 'tc1', title: 'run_cmd', status: 'cancelled' } }), now - 8000);
    insMsg.run('mc3', 'c-cancel-1', 'mc3', 'tips', 'center', JSON.stringify({ type: 'error', content: 'Stream cancelled by user' }), now - 6000);
    db.close();

    const snap = liveReader.readConversationLiveActivity({
      conversationId: 'c-cancel-1',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    assert.equal(snap.running, false);
    assert.notEqual(snap.phase, 'error', 'user_cancelled must not mark phase error');
    assert.equal(snap.contextPct, 20);
    assert.equal(snap.contextLevel, 'ok', '1M window at 200K (20%) must be ok, not warn');

    // Polluted legacy DB rows with _meta.cached_read_tokens > 0 must deflate multi-step billing rollup
    const db2 = new DatabaseSync(ctx.dbPath);
    const insConv2 = db2.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insAcp2 = db2.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)');
    const insMsg2 = db2.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    insConv2.run('c-rollup-1', 'VPS Claude Rollup', 'acp', 'finished', JSON.stringify({ backend: 'custom' }), now - 2000);
    insAcp2.run('c-rollup-1', 'claude-1', 's-r1', 'idle', JSON.stringify({
      runtime: { context_usage: { used: 985978, size: 1000000, _meta: { cached_read_tokens: 939696 } } },
    }));
    insMsg2.run('mr0', 'c-rollup-1', 'mr0', 'text', 'right', JSON.stringify({ content: '继续修' }), now - 30000);
    for (let k = 0; k < 6; k += 1) {
      insMsg2.run(`mrt${k}`, 'c-rollup-1', `mrt${k}`, 'acp_tool_call', 'left', JSON.stringify({ update: { tool_call_id: `tr${k}`, title: 'read_file', status: 'completed' } }), now - 28000 + (k * 3000));
    }
    insMsg2.run('mra', 'c-rollup-1', 'mra', 'text', 'left', JSON.stringify({ content: '修好了' }), now - 4000);

    insConv2.run('c-rollup-2', 'VPS Claude Huge', 'acp', 'finished', JSON.stringify({ backend: 'custom' }), now - 2000);
    insAcp2.run('c-rollup-2', 'claude-1', 's-r2', 'idle', JSON.stringify({
      runtime: { context_usage: { used: 1354929, size: 1000000, _meta: { cached_read_tokens: 1337005 } } },
    }));
    insMsg2.run('mh0', 'c-rollup-2', 'mh0', 'text', 'right', JSON.stringify({ content: '汇总下' }), now - 5000);
    insMsg2.run('mha', 'c-rollup-2', 'mha', 'text', 'left', JSON.stringify({ content: '已完成' }), now - 3000);
    db2.close();

    const snapPolluted = liveReader.readConversationLiveActivity({
      conversationId: 'c-rollup-1',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    assert.ok(snapPolluted.contextTokens > 0 && snapPolluted.contextTokens < 400000, `expected deflated 985978 < 400000, got ${snapPolluted.contextTokens}`);
    assert.equal(snapPolluted.contextLevel, 'ok');

    const snapHuge = liveReader.readConversationLiveActivity({
      conversationId: 'c-rollup-2',
      uiBusy: false,
      aionUiDbPath: ctx.dbPath,
      antigravityBrainRoot: ctx.brainRoot,
      now,
    });
    assert.ok(snapHuge.contextTokens > 0 && snapHuge.contextTokens <= 500000, `expected deflated 1354929 <= 500000, got ${snapHuge.contextTokens}`);
    assert.equal(snapHuge.contextLevel, 'ok');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('user_cancelled soft state & 1M window pct level: ok');
}

function testLongRunningToolBgTaskAndGenMapRosterParity() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-longrun-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insAcp = db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 1. Long running run_command at 3 min (> old 120s cap)
    insConv.run('lr-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'custom', teamId: 't-lr1' }), now - 200000);
    insConv.run('lr-mate', 'Antigravity', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-lr1' }), now - 180000);
    insAcp.run('lr-mate', 'a9', 'sid-lr1', 'idle', '{}');
    insTeam.run('t-lr1', '长命令团队', base, JSON.stringify([
      { slot_id: 's-lr-l', conversation_id: 'lr-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' },
      { slot_id: 's-lr-m', conversation_id: 'lr-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 180000);
    insMsg.run('lr-lm1', 'lr-lead', 'lr-lm1', 'text', 'left', JSON.stringify({ content: '已派单开录，等待回执。' }), now - 200000);
    insMsg.run('lr-mu1', 'lr-mate', 'lr-mu1', 'text', 'right', JSON.stringify({ content: '开始录制' }), now - 190000);
    insMsg.run('lr-mt1', 'lr-mate', 'lr-mt1', 'tool_call', 'left', JSON.stringify({
      call_id: 'lr-c1', name: 'run_command', status: 'running', args: { CommandLine: 'python run_rec_r_fullrun.py' },
    }), now - 180000);

    // 2. Backgrounded shell task running in transcript at 6 min (> old 5 min cap)
    const sidBg = 'sid-lr-bg';
    const bgLogDir = path.join(brainRoot, sidBg, '.system_generated', 'logs');
    fs.mkdirSync(bgLogDir, { recursive: true });
    fs.writeFileSync(path.join(bgLogDir, 'transcript.jsonl'), `${[
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 370000).toISOString(), content: '执行长录制' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', created_at: new Date(now - 360000).toISOString(), content: `Tool is running as a background task with task id: ${sidBg}/task-6080\nTask Description: Run final R-segment recording` }),
    ].join('\n')}\n`, 'utf8');
    insConv.run('bg-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'custom', teamId: 't-lr2' }), now - 400000);
    insConv.run('bg-mate', 'Antigravity', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-lr2' }), now - 360000);
    insAcp.run('bg-mate', 'a9', sidBg, 'idle', '{}');
    insTeam.run('t-lr2', '后台录制团队', base, JSON.stringify([
      { slot_id: 's-bg-l', conversation_id: 'bg-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' },
      { slot_id: 's-bg-m', conversation_id: 'bg-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 360000);
    insMsg.run('bg-lm1', 'bg-lead', 'bg-lm1', 'text', 'left', JSON.stringify({ content: '等待回执。' }), now - 400000);
    insMsg.run('bg-mu1', 'bg-mate', 'bg-mu1', 'text', 'right', JSON.stringify({ content: '执行长录制' }), now - 370000);
    insMsg.run('bg-mt1', 'bg-mate', 'bg-mt1', 'tool_call', 'left', JSON.stringify({
      call_id: 'bg-c1', name: 'run_command', status: 'completed',
      args: { CommandLine: 'python run_rec_r_fullrun.py' },
      output: `Tool is running as a background task with task id: ${sidBg}/task-6080`,
    }), now - 360000);

    // 3. generatingIds elevates non-self teammate, while later left_text blocks stale genMap
    insConv.run('gm-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'custom', teamId: 't-lr3' }), now - 60000);
    insConv.run('gm-mate1', 'MateActive', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-lr3' }), now - 60000);
    insConv.run('gm-mate2', 'MateReplied', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-lr3' }), now - 5000);
    insTeam.run('t-lr3', 'GenLog团队', base, JSON.stringify([
      { slot_id: 's-gm-l', conversation_id: 'gm-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' },
      { slot_id: 's-gm-m1', conversation_id: 'gm-mate1', name: 'MateActive', role: 'teammate', backend: 'antigravity' },
      { slot_id: 's-gm-m2', conversation_id: 'gm-mate2', name: 'MateReplied', role: 'teammate', backend: 'antigravity' },
    ]), now - 5000);
    insMsg.run('gm-lm1', 'gm-lead', 'gm-lm1', 'text', 'left', JSON.stringify({ content: '已派单' }), now - 60000);
    insMsg.run('gm-m1t', 'gm-mate1', 'gm-m1t', 'text', 'left', JSON.stringify({ content: '上轮完成' }), now - 60000);
    insMsg.run('gm-m2t', 'gm-mate2', 'gm-m2t', 'text', 'left', JSON.stringify({ content: '新回复已结束' }), now - 5000);
    db.close();

    const snap1 = liveReader.readConversationLiveActivity({
      teamId: 't-lr1', conversationId: 'lr-lead', uiBusy: false,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const lrLead = snap1.teamRoster.find((r) => r.conversationId === 'lr-lead');
    const lrMate = snap1.teamRoster.find((r) => r.conversationId === 'lr-mate');
    assert.equal(lrMate.state, 'working', '3-min running run_command must stay working in teamRoster');
    assert.equal(lrLead.state, 'waiting', 'lead must stay waiting while teammate runs 3-min command');
    const sb1 = liveReader.readAllTeamsSidebarStatuses({ dbPath, now, skipTeamRolesConfig: true });
    assert.equal(sb1.teams['t-lr1'].memberStates['s-lr-m'], 'working', '3-min running run_command must stay working in sidebar');
    assert.equal(sb1.teams['t-lr1'].state, 'working');

    const snap2Lead = liveReader.readConversationLiveActivity({
      teamId: 't-lr2', conversationId: 'bg-lead', uiBusy: false,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const bgMate = snap2Lead.teamRoster.find((r) => r.conversationId === 'bg-mate');
    assert.equal(bgMate.state, 'working', '6-min running transcript shell bgTask must stay working in teamRoster');
    const snap2Self = liveReader.readConversationLiveActivity({
      teamId: 't-lr2', conversationId: 'bg-mate', uiBusy: null,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const bgWorker = (snap2Self.workers || []).find((w) => w.id === `${sidBg}/task-6080`);
    assert.ok(bgWorker && bgWorker.status === 'running', '6-min running shell bgTask must remain running in self view');

    const genMap = new Map([
      ['gm-mate1', now - 20000],
      ['gm-mate2', now - 20000],
    ]);
    const snap3 = liveReader.readConversationLiveActivity({
      teamId: 't-lr3', conversationId: 'gm-lead', uiBusy: false,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
      generatingIds: genMap,
    });
    const gm1 = snap3.teamRoster.find((r) => r.conversationId === 'gm-mate1');
    const gm2 = snap3.teamRoster.find((r) => r.conversationId === 'gm-mate2');
    assert.equal(gm1.state, 'working', 'genMap must elevate non-self teammate without newer reply to working');
    assert.equal(gm2.state, 'done', 'later left_text reply must block stale genMap entry');

    // 4. Failed Compact conversation + tips error 5s ago must NOT stay running=true / phaseLabel='处理中'
    const db4 = new DatabaseSync(dbPath);
    db4.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run(
      'err-cmp-lead', 'VPS Claude', 'acp', 'finished',
      JSON.stringify({ backend: 'custom', teamId: 't-lr4' }), now - 5000,
    );
    db4.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)').run(
      't-lr4', '压缩报错团队', base,
      JSON.stringify([{ slot_id: 's-ec-l', conversation_id: 'err-cmp-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' }]),
      now - 5000,
    );
    const insM4 = db4.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');
    insM4.run('ec-u1', 'err-cmp-lead', 'ec-u1', 'text', 'right', JSON.stringify({ content: '/compact 保留摘要' }), now - 9000);
    insM4.run('ec-t1', 'err-cmp-lead', 'ec-t1', 'acp_tool_call', 'left', JSON.stringify({
      update: { tool_call_id: 'tc-ec', title: 'Compact conversation', status: 'failed', raw_output: { error: "You've hit your 5-hour limit" } },
    }), now - 7000);
    insM4.run('ec-e1', 'err-cmp-lead', 'ec-e1', 'tips', 'left', JSON.stringify({
      type: 'error', content: 'The upstream Agent failed while handling the request', error: { code: 'UNKNOWN_UPSTREAM_ERROR', message: 'The upstream Agent failed while handling the request' },
    }), now - 5000);
    db4.close();

    const snap4 = liveReader.readConversationLiveActivity({
      teamId: 't-lr4', conversationId: 'err-cmp-lead', uiBusy: null,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    assert.equal(snap4.running, false, 'failed compact + tips error must not stay running=true');
    assert.equal(snap4.phase, 'error', 'failed compact + tips error must report phase=error');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('long-running tool, bgTask & genMap roster parity: ok');
}

function testServerRestartAndCrossTurnZombieBgCleanup() {
  const parsers = require('../server/live-activity/parsers');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-live-bgstop-'));
  const dbPath = path.join(base, 'aionui-backend.db');
  const brainRoot = path.join(base, 'brain');
  fs.mkdirSync(brainRoot, { recursive: true });
  try {
    const now = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT, extra TEXT, updated_at INTEGER);
      CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, agent_id TEXT, session_id TEXT, session_status TEXT, session_config TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, position TEXT, hidden INTEGER DEFAULT 0, content TEXT, created_at INTEGER);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, agents TEXT, updated_at INTEGER);
    `);
    const insConv = db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)');
    const insAcp = db.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)');
    const insTeam = db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?)');
    const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)');

    // 1. server restart 系统广播清理 + Task Description 优先于并发 lastRunCmdSummary
    const sidRestart = 'sid-bg-restart';
    const restartLogDir = path.join(brainRoot, sidRestart, '.system_generated', 'logs');
    fs.mkdirSync(restartLogDir, { recursive: true });
    fs.writeFileSync(path.join(restartLogDir, 'transcript.jsonl'), `${[
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 1500000).toISOString(), content: '运行录制自检' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 1495000).toISOString(),
        tool_calls: [
          { name: 'run_command', arguments: { CommandLine: 'python launch_self_test.py' } },
          { name: 'run_command', arguments: { CommandLine: 'aionui-helper team read-messages' } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: 'GENERIC',
        created_at: new Date(now - 1490000).toISOString(),
        content: `Tool is running as a background task with task id: ${sidRestart}/task-6363\nTask Description: python launch_self_test.py --self-test`,
      }),
      JSON.stringify({
        step_index: 4,
        type: 'SYSTEM_MESSAGE',
        created_at: new Date(now - 1470000).toISOString(),
        content: 'The following is a <SYSTEM_MESSAGE>.\n[Notice] All your subagents and background tasks have been stopped due to server restart.',
      }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: new Date(now - 60000).toISOString(), content: '继续下一轮' }),
    ].join('\n')}\n`, 'utf8');

    const trParsed = parsers.readAntigravityTranscriptTail(sidRestart, { antigravityBrainRoot: brainRoot });
    assert.ok(trParsed && trParsed.lastBgAllStoppedAt > 0, 'lastBgAllStoppedAt must be recorded');
    const t6363Parsed = (trParsed.bgTasks || []).find((bt) => bt.id === `${sidRestart}/task-6363`);
    assert.ok(t6363Parsed, 'task-6363 must be parsed from transcript');
    assert.equal(t6363Parsed.status, 'cancelled', 'server restart broadcast must cancel task-6363');
    assert.ok(String(t6363Parsed.task || '').includes('launch_self_test.py'), `task label must prefer Task Description over concurrent read-messages, got: ${t6363Parsed.task}`);

    insConv.run('rs-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'custom', teamId: 't-rs1' }), now - 1500000);
    insConv.run('rs-mate', 'Antigravity', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-rs1' }), now - 1490000);
    insAcp.run('rs-mate', 'a9', sidRestart, 'idle', '{}');
    insTeam.run('t-rs1', '重启清理团队', base, JSON.stringify([
      { slot_id: 's-rs-l', conversation_id: 'rs-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' },
      { slot_id: 's-rs-m', conversation_id: 'rs-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 60000);
    insMsg.run('rs-lm1', 'rs-lead', 'rs-lm1', 'text', 'left', JSON.stringify({ content: '已派单' }), now - 1500000);
    insMsg.run('rs-mu1', 'rs-mate', 'rs-mu1', 'text', 'right', JSON.stringify({ content: '继续下一轮' }), now - 60000);
    // Simulate stale SQLite tool_call that started task-6363 before server restart
    insMsg.run('rs-mt1', 'rs-mate', 'rs-mt1', 'tool_call', 'left', JSON.stringify({
      call_id: 'rs-c1', name: 'run_command', status: 'completed',
      args: { CommandLine: 'python launch_self_test.py' },
      output: `Tool is running as a background task with task id: ${sidRestart}/task-6363`,
    }), now - 1490000);

    // 2. 跨轮 >15 分钟僵尸 shell bgTask 清理，同时保留本轮 6 分钟活跃后台任务
    const sidZombie = 'sid-bg-zombie';
    const zombieLogDir = path.join(brainRoot, sidZombie, '.system_generated', 'logs');
    fs.mkdirSync(zombieLogDir, { recursive: true });
    fs.writeFileSync(path.join(zombieLogDir, 'transcript.jsonl'), `${[
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: new Date(now - 1300000).toISOString(), content: '上一轮任务' }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: new Date(now - 1200000).toISOString(),
        content: `Tool is running as a background task with task id: ${sidZombie}/task-old\nTask Description: python old_zombie_job.py`,
      }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: new Date(now - 400000).toISOString(), content: '新一轮任务' }),
      JSON.stringify({
        step_index: 4,
        type: 'GENERIC',
        created_at: new Date(now - 360000).toISOString(),
        content: `Tool is running as a background task with task id: ${sidZombie}/task-fresh\nTask Description: python active_job.py`,
      }),
    ].join('\n')}\n`, 'utf8');
    insConv.run('zb-lead', 'VPS Claude', 'acp', 'finished', JSON.stringify({ backend: 'custom', teamId: 't-zb1' }), now - 400000);
    insConv.run('zb-mate', 'Antigravity', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-zb1' }), now - 360000);
    insAcp.run('zb-mate', 'a9', sidZombie, 'idle', '{}');
    insTeam.run('t-zb1', '跨轮僵尸团队', base, JSON.stringify([
      { slot_id: 's-zb-l', conversation_id: 'zb-lead', name: 'VPS Claude', role: 'lead', backend: 'custom' },
      { slot_id: 's-zb-m', conversation_id: 'zb-mate', name: 'Antigravity', role: 'teammate', backend: 'antigravity' },
    ]), now - 360000);
    insMsg.run('zb-mu1', 'zb-mate', 'zb-mu1', 'text', 'right', JSON.stringify({ content: '上一轮任务' }), now - 1300000);
    insMsg.run('zb-mt1', 'zb-mate', 'zb-mt1', 'tool_call', 'left', JSON.stringify({
      call_id: 'zb-c1', name: 'run_command', status: 'completed',
      args: { CommandLine: 'python old_zombie_job.py' },
      output: `Tool is running as a background task with task id: ${sidZombie}/task-old`,
    }), now - 1200000);
    insMsg.run('zb-mu2', 'zb-mate', 'zb-mu2', 'text', 'right', JSON.stringify({ content: '新一轮任务' }), now - 400000);
    insMsg.run('zb-mt2', 'zb-mate', 'zb-mt2', 'tool_call', 'left', JSON.stringify({
      call_id: 'zb-c2', name: 'run_command', status: 'completed',
      args: { CommandLine: 'python active_job.py' },
      output: `Tool is running as a background task with task id: ${sidZombie}/task-fresh`,
    }), now - 360000);
    db.close();

    const snapRestartSelf = liveReader.readConversationLiveActivity({
      teamId: 't-rs1', conversationId: 'rs-mate', uiBusy: null,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const w6363 = (snapRestartSelf.workers || []).find((w) => w.id === `${sidRestart}/task-6363`);
    assert.ok(!w6363 || w6363.status === 'cancelled', 'cross-turn task-6363 must be absent or cancelled after server restart');
    assert.equal(snapRestartSelf.workers.some((w) => w.id === `${sidRestart}/task-6363` && w.status === 'running'), false);
    const snapRestartLead = liveReader.readConversationLiveActivity({
      teamId: 't-rs1', conversationId: 'rs-lead', uiBusy: false,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const rsMate = snapRestartLead.teamRoster.find((r) => r.conversationId === 'rs-mate');
    assert.notEqual(rsMate.state, 'working', 'restarted/cancelled task-6363 must not pull teamRoster back to working');

    // 1b. 本轮内（无新 USER_INPUT）发生 server restart：即使 SQLite 有 tool_call 行也必须收敛为 cancelled
    const dbSame = new DatabaseSync(dbPath);
    dbSame.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)').run('rs-same', 'Antigravity', 'antigravity', 'finished', JSON.stringify({ backend: 'antigravity', teamId: 't-rs1' }), now - 1470000);
    dbSame.prepare('INSERT INTO acp_session VALUES (?, ?, ?, ?, ?)').run('rs-same', 'a9', sidRestart, 'idle', '{}');
    dbSame.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run('rs-smu1', 'rs-same', 'rs-smu1', 'text', 'right', JSON.stringify({ content: '运行录制自检' }), now - 1500000);
    dbSame.prepare('INSERT INTO messages (id, conversation_id, msg_id, type, position, hidden, content, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run('rs-smt1', 'rs-same', 'rs-smt1', 'tool_call', 'left', JSON.stringify({
      call_id: 'rs-sc1', name: 'run_command', status: 'completed',
      args: { CommandLine: 'python launch_self_test.py' },
      output: `Tool is running as a background task with task id: ${sidRestart}/task-6363`,
    }), now - 1490000);
    dbSame.close();
    const snapRestartSame = liveReader.readConversationLiveActivity({
      teamId: 't-rs1', conversationId: 'rs-same', uiBusy: null,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const wSame6363 = (snapRestartSame.workers || []).find((w) => w.id === `${sidRestart}/task-6363`);
    assert.ok(wSame6363 && wSame6363.status === 'cancelled', 'same-turn task-6363 must settle to cancelled even with SQLite tool_call row');

    const snapZombieSelf = liveReader.readConversationLiveActivity({
      teamId: 't-zb1', conversationId: 'zb-mate', uiBusy: true,
      aionUiDbPath: dbPath, antigravityBrainRoot: brainRoot, now, skipTeamRolesConfig: true,
    });
    const wOld = (snapZombieSelf.workers || []).find((w) => w.id === `${sidZombie}/task-old`);
    const wFresh = (snapZombieSelf.workers || []).find((w) => w.id === `${sidZombie}/task-fresh`);
    assert.ok(wOld && wOld.status === 'completed', 'cross-turn >15m zombie shell task must settle to completed even when uiBusy=true');
    assert.ok(wFresh && wFresh.status === 'running', 'current-turn 6m active shell task must remain running');
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('server restart broadcast & cross-turn zombie bgTask cleanup: ok');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
