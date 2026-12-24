#!/usr/bin/env node
'use strict';
/**
 * Isolated unit & integration tests for AionUi DB slimming & conversation efficiency APIs.
 * Never touches real %APPDATA%\AionUi\aionui\aionui-backend.db or running AionUi.exe.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dbSlim = require('../server/aionui-db-slim');
const adapter = require('../server/team-roles-aionui-adapter');

function buildFixtureDb(tmpRoot) {
  const dbDir = path.join(tmpRoot, 'appdata', 'AionUi', 'aionui');
  fs.mkdirSync(dbDir, { recursive: true });
  const dbPath = path.join(dbDir, 'aionui-backend.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      name TEXT,
      type TEXT,
      extra TEXT,
      pinned INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE teams (
      id TEXT PRIMARY KEY,
      name TEXT,
      workspace TEXT,
      lead_agent_id TEXT,
      agents TEXT,
      updated_at INTEGER
    );
    CREATE TABLE team_tasks (
      id TEXT PRIMARY KEY,
      team_id TEXT,
      subject TEXT,
      status TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      type TEXT,
      content TEXT,
      hidden INTEGER DEFAULT 0,
      created_at INTEGER
    );
  `);

  const teamAgents = [
    {
      slot_id: 'slot-lead',
      name: 'VPS Claude (主脑)',
      role: 'lead',
      backend: 'custom',
      conversation_id: 'conv-lead',
      assistant_id: 'vps_claude_cc_remote',
      model: 'opus',
    },
    {
      slot_id: 'slot-ag',
      name: 'Antigravity',
      role: 'teammate',
      backend: 'antigravity',
      conversation_id: 'conv-ag',
      assistant_id: 'a9f3c21e',
      model: 'gemini-pro',
    },
  ];
  db.prepare('INSERT INTO teams VALUES (?,?,?,?,?,?)').run(
    'team-1', '测试团队', 'C:\\Project\\Mock', 'slot-lead', JSON.stringify(teamAgents), Date.now()
  );
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?)').run(
    'conv-lead', '主脑对话', 'acp', '{}', 0, Date.now()
  );
  db.prepare('INSERT INTO conversations VALUES (?,?,?,?,?,?)').run(
    'conv-ag', 'Antigravity', 'antigravity', '{}', 0, Date.now()
  );
  db.prepare('INSERT INTO team_tasks VALUES (?,?,?,?)').run(
    'task-1', 'team-1', '重要任务卡', 'completed'
  );

  const bigB64 = 'A'.repeat(120000);
  const bigText = 'LOG_LINE_0123456789\n'.repeat(2500); // ~50 KB
  const baseTime = 1700000000000;
  const ins = db.prepare('INSERT INTO messages VALUES (?,?,?,?,0,?)');

  // 1. Old acp_tool_call with duplicate _meta.claudeCode.toolResponse AND huge base64 image + saved_path
  const dupImgPayload = {
    session_id: 's1',
    update: {
      session_update: 'tool_call_update',
      tool_call_id: 't-old-img',
      status: 'completed',
      title: 'Read /workspace/shots/01.png',
      kind: 'read',
      saved_path: 'E:/assets/01.png',
      raw_input: { file_path: '/workspace/shots/01.png' },
      raw_output: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigB64 } },
        { type: 'text', text: 'image loaded ok' },
      ],
    },
    _meta: {
      claudeCode: {
        toolResponse: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigB64 } },
        ],
      },
    },
  };
  ins.run('m-old-img', 'conv-lead', 'acp_tool_call', JSON.stringify(dupImgPayload), baseTime + 1);

  // 2. Old Claude subagent acp_tool_call with oversized raw_output + subagent_type in raw_input
  const claudeSubPayload = {
    session_id: 's1',
    update: {
      session_update: 'tool_call_update',
      tool_call_id: 't-old-sa',
      status: 'completed',
      title: '调研并发机制',
      kind: 'execute',
      raw_input: {
        subagent_type: 'web-fetch',
        description: '调研并发机制',
        prompt: 'fetch docs',
      },
      raw_output: bigText,
    },
  };
  ins.run('m-old-sa', 'conv-lead', 'acp_tool_call', JSON.stringify(claudeSubPayload), baseTime + 2);

  // 3. Old running tool_call (must NOT be modified!)
  const runningPayload = {
    session_id: 's1',
    update: {
      status: 'running',
      title: 'Running Long Command',
      raw_output: bigText,
    },
  };
  ins.run('m-old-running', 'conv-lead', 'acp_tool_call', JSON.stringify(runningPayload), baseTime + 3);

  // 4. Old text / thinking rows (must NOT be modified!)
  ins.run('m-text', 'conv-lead', 'text', JSON.stringify({ content: bigText }), baseTime + 4);
  ins.run('m-think', 'conv-lead', 'thinking', JSON.stringify({ text: bigText }), baseTime + 5);

  // 5. Invalid JSON acp_tool_call (must NOT throw or corrupt)
  ins.run('m-bad-json', 'conv-lead', 'acp_tool_call', '{broken_json_' + 'x'.repeat(20000), baseTime + 6);

  // 6. 16 newer tool calls in conv-lead so the latest 15 stay protected (protected window test)
  for (let i = 0; i < 16; i += 1) {
    const p = {
      session_id: 's1',
      update: {
        status: 'completed',
        title: `Recent tool ${i}`,
        raw_output: `data:image/png;base64,${'B'.repeat(24000)}`,
      },
    };
    ins.run(`m-rec-${i}`, 'conv-lead', 'acp_tool_call', JSON.stringify(p), baseTime + 100 + i);
  }

  // 7. Antigravity subagent tool_call in conv-ag
  const agSaPayload = {
    call_id: 'ag-1',
    name: 'subagent: Pine Pillar 4-View Turnaround Artist',
    args: [{ type: 'image-generator', role: 'Pine Pillar 4-View Turnaround Artist', prompt: 'draw' }],
    status: 'completed',
    output: `data:image/jpeg;base64,${'C'.repeat(30000)}`,
  };
  ins.run('m-ag-sa', 'conv-ag', 'tool_call', JSON.stringify(agSaPayload), baseTime + 50);

  db.close();
  return dbPath;
}

function testPureSlimmer() {
  const same = dbSlim.slimToolMessageJson('not json');
  assert.equal(same.changed, false);

  const runningRes = dbSlim.slimToolMessageJson(JSON.stringify({
    update: { status: 'running', raw_output: 'X'.repeat(30000) },
  }));
  assert.equal(runningRes.changed, false, 'running tool calls must never be modified');

  const big = 'A'.repeat(20000);
  const res = dbSlim.slimToolMessageJson(JSON.stringify({
    update: {
      status: 'completed',
      raw_input: { subagent_type: 'Explore', prompt: 'keep me' },
      saved_path: 'E:/foo/bar.png',
      raw_output: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: big } },
      ],
    },
    _meta: { claudeCode: { toolResponse: [{ data: big }] } },
  }));
  assert.equal(res.changed, true);
  assert.ok(res.savedBytes > 30000);
  const parsed = JSON.parse(res.content);
  assert.equal(parsed._meta.claudeCode._cbSlimmed, true);
  assert.equal('toolResponse' in parsed._meta.claudeCode, false);
  assert.equal(parsed.update.raw_input.subagent_type, 'Explore');
  assert.equal(parsed.update.saved_path, 'E:/foo/bar.png');
  assert.match(parsed.update.raw_output[0].text, /已瘦身归档/);
}

function testLosslessDedup(tmpRoot, backupDir) {
  // Pure unit checks for Step A (both _meta & update._meta) and Step A2 (raw_output/rawOutput dedup)
  const contentText = 'FILE_RESULT_LINE_'.repeat(70); // ~1190 bytes (< 3072 maxTextBytes)
  const dupOutStr = 'DUPLICATE_RAW_OUTPUT_'.repeat(70); // ~1470 bytes (>= 512)
  const dupResp = 'TOOL_RESPONSE_PAYLOAD_'.repeat(50); // ~1100 bytes

  const unitPayload = {
    session_id: 's-dedup',
    update: {
      status: 'completed',
      title: 'Read sample.txt',
      raw_input: { file_path: '/workspace/sample.txt', limit: 100 },
      content: [{ type: 'text', text: contentText }],
      raw_output: dupOutStr,
      _meta: { claudeCode: { toolResponse: { stdout: dupResp } } },
    },
    _meta: { claudeCode: { toolResponse: { stdout: dupResp } } },
  };
  const unitRaw = JSON.stringify(unitPayload);
  const unitBytes = Buffer.byteLength(unitRaw, 'utf8');
  assert.ok(unitBytes >= 3072 && unitBytes <= 10240, `expected 3-10 KB test row, got ${unitBytes}`);

  const unitRes = dbSlim.slimToolMessageJson(unitRaw);
  assert.equal(unitRes.changed, true);
  assert.ok(unitRes.dupMetaBytes > 3000, 'dupMetaBytes should account for toolResponse and raw_output');
  const unitParsed = JSON.parse(unitRes.content);
  assert.equal(unitParsed.update.content[0].text, contentText, 'update.content must be preserved 100%');
  assert.deepEqual(unitParsed.update.raw_input, unitPayload.update.raw_input, 'raw_input must be preserved 100%');
  assert.equal('raw_output' in unitParsed.update, false, 'duplicate plain string raw_output must be removed');
  assert.equal(unitParsed.update._cbRawOutDedup, true);
  assert.equal('toolResponse' in unitParsed._meta.claudeCode, false);
  assert.equal(unitParsed._meta.claudeCode._cbSlimmed, true);
  assert.equal('toolResponse' in unitParsed.update._meta.claudeCode, false);
  assert.equal(unitParsed.update._meta.claudeCode._cbSlimmed, true);

  // Empty update.content must NOT trigger raw_output dedup
  const emptyContentRaw = JSON.stringify({
    update: {
      status: 'completed',
      content: [{ type: 'text', text: '   ' }],
      raw_output: dupOutStr,
    },
  });
  const emptyContentRes = dbSlim.slimToolMessageJson(emptyContentRaw);
  assert.equal(emptyContentRes.changed, false, 'must not remove raw_output when content has no non-empty entry');

  // End-to-end DB slimming with new DEFAULT_OPTS (3-10 KB rows + 15 recent protection + running guard)
  const dedupDbPath = path.join(tmpRoot, 'dedup.db');
  const db = new DatabaseSync(dedupDbPath);
  db.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, type TEXT, content TEXT, created_at INTEGER);');
  const ins = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');

  const histStrRow = JSON.stringify(unitPayload);
  ins.run('d-hist-str', 'conv-dedup', 'acp_tool_call', histStrRow, 1001);

  const objPayload = {
    session_id: 's-dedup',
    update: {
      status: 'completed',
      title: 'Render shot',
      raw_input: { target: 'shot1.png', quality: 'high' },
      content: [{ type: 'content', content: { type: 'text', text: contentText } }],
      raw_output: {
        saved_path: 'E:/shots/shot1.png',
        stdout: dupOutStr,
      },
      rawOutput: dupOutStr,
      _meta: { claudeCode: { toolResponse: { text: dupResp } } },
    },
    _meta: { claudeCode: { toolResponse: { text: dupResp } } },
  };
  const histObjRow = JSON.stringify(objPayload);
  const objBytes = Buffer.byteLength(histObjRow, 'utf8');
  assert.ok(objBytes >= 3072 && objBytes <= 10240, `expected 3-10 KB object test row, got ${objBytes}`);
  ins.run('d-hist-obj', 'conv-dedup', 'acp_tool_call', histObjRow, 1002);

  const runningObj = JSON.parse(histStrRow);
  runningObj.update.status = 'running';
  const runningRowRaw = JSON.stringify(runningObj);
  ins.run('d-hist-running', 'conv-dedup', 'acp_tool_call', runningRowRaw, 1003);

  // Add 15 newer rows in conv-dedup so latest 15 stay completely untouched
  for (let i = 0; i < 15; i += 1) {
    ins.run(`d-recent-${i}`, 'conv-dedup', 'acp_tool_call', histStrRow, 2000 + i);
  }
  db.close();

  const pv = dbSlim.inspectAionUiDbSlim({ aionUiDbPath: dedupDbPath, backupDir });
  assert.equal(pv.ok, true);
  assert.equal(pv.slimableRows, 2, 'only the 2 completed historical 3-10 KB rows should be slimable');
  assert.equal(pv.protectedRecentRows, 15, 'newest 15 rows per conversation must be protected');

  const runRes = dbSlim.runAionUiDbSlim({
    aionUiDbPath: dedupDbPath,
    backupDir,
    allowRestart: false,
    isRunningImpl: () => ({ aionUi: false, aionCore: false }),
  });
  assert.equal(runRes.ok, true, 'dedup DB slim run must succeed');
  assert.equal(runRes.slimmedRows, 2);

  const ro = new DatabaseSync(dedupDbPath, { readOnly: true });
  const gotStr = JSON.parse(ro.prepare('SELECT content FROM messages WHERE id = ?').get('d-hist-str').content);
  assert.equal(gotStr.update.content[0].text, contentText);
  assert.deepEqual(gotStr.update.raw_input, unitPayload.update.raw_input);
  assert.equal('raw_output' in gotStr.update, false);
  assert.equal(gotStr.update._cbRawOutDedup, true);
  assert.equal('toolResponse' in gotStr._meta.claudeCode, false);
  assert.equal('toolResponse' in gotStr.update._meta.claudeCode, false);

  const gotObj = JSON.parse(ro.prepare('SELECT content FROM messages WHERE id = ?').get('d-hist-obj').content);
  assert.equal(gotObj.update.content[0].content.text, contentText);
  assert.deepEqual(gotObj.update.raw_input, objPayload.update.raw_input);
  assert.equal(gotObj.update.raw_output.saved_path, 'E:/shots/shot1.png', 'saved_path in raw_output object must survive');
  assert.equal(gotObj.update.raw_output._cbRawOutDedup, true);
  assert.equal('stdout' in gotObj.update.raw_output, false, 'duplicate stdout in raw_output object must be removed');
  assert.equal('rawOutput' in gotObj.update, false, 'duplicate rawOutput must be removed');
  assert.equal('toolResponse' in gotObj._meta.claudeCode, false);
  assert.equal('toolResponse' in gotObj.update._meta.claudeCode, false);

  const gotRunning = ro.prepare('SELECT content FROM messages WHERE id = ?').get('d-hist-running').content;
  assert.equal(gotRunning, runningRowRaw, 'running row must stay completely untouched');

  for (let i = 0; i < 15; i += 1) {
    const gotRecent = ro.prepare('SELECT content FROM messages WHERE id = ?').get(`d-recent-${i}`).content;
    assert.equal(gotRecent, histStrRow, `recent row ${i} inside 15-row window must stay untouched`);
  }
  ro.close();
}

async function main() {
  testPureSlimmer();

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-db-slim-'));
  const backupDir = path.join(tmpRoot, 'backups');
  testLosslessDedup(tmpRoot, path.join(tmpRoot, 'backups-dedup'));
  const dbPath = buildFixtureDb(tmpRoot);
  const beforeBytes = fs.statSync(dbPath).size;

  // 1. Read-only inspect does not modify DB or create backupDir
  const pv = dbSlim.inspectAionUiDbSlim({ aionUiDbPath: dbPath, backupDir, minRowBytes: 16384 });
  assert.equal(pv.ok, true);
  assert.equal(pv.available, true);
  assert.ok(pv.slimableRows >= 3, 'should detect old img + old sa + recent[0] outside 15 window + ag old');
  assert.ok(pv.protectedRecentRows >= 15, 'latest 15 tool calls per conv must be protected');
  assert.ok(pv.reclaimableBytes > 100000);
  assert.equal(fs.existsSync(backupDir), false, 'inspect must be strictly read-only');
  assert.equal(fs.statSync(dbPath).size, beforeBytes);

  // 2. Needs restart guard when running && !allowRestart
  const blocked = dbSlim.runAionUiDbSlim({
    aionUiDbPath: dbPath,
    backupDir,
    allowRestart: false,
    isRunningImpl: () => ({ aionUi: true, aionCore: true }),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.needsRestart, true);

  // 3. Full slim run with mocked lifecycle callbacks
  let stopped = false;
  let started = false;
  const runRes = dbSlim.runAionUiDbSlim({
    aionUiDbPath: dbPath,
    backupDir,
    allowRestart: true,
    isRunningImpl: () => ({ aionUi: !stopped, aionCore: !stopped }),
    stopImpl: () => { stopped = true; },
    startImpl: () => { started = true; },
  });
  assert.equal(runRes.ok, true, 'slim run must succeed: ' + (runRes.error || ''));
  assert.equal(stopped, true);
  assert.equal(started, true);
  assert.equal(runRes.restarted, true);
  assert.equal(runRes.integrityOk, true);
  assert.ok(runRes.slimmedRows >= 3);
  assert.ok(fs.existsSync(runRes.backupPath), 'backup file must exist');
  assert.equal(fs.statSync(runRes.backupPath).size, beforeBytes, 'backup size must match original');
  assert.ok(runRes.freedBytes > 250000, 'VACUUM should reclaim slimmed space');
  assert.ok(fs.statSync(dbPath).size < beforeBytes * 0.72, 'VACUUM should significantly shrink DB size');

  // Verify protected rows & intact fields
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const totalCount = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
  assert.equal(totalCount, 23, 'must never delete any message row');
  const taskRow = db.prepare('SELECT * FROM team_tasks WHERE id = ?').get('task-1');
  assert.equal(taskRow.subject, '重要任务卡');

  const oldImg = JSON.parse(db.prepare('SELECT content FROM messages WHERE id = ?').get('m-old-img').content);
  assert.equal(oldImg.update.saved_path, 'E:/assets/01.png', 'saved_path must survive');
  assert.equal('toolResponse' in oldImg._meta.claudeCode, false, 'duplicate toolResponse removed');
  assert.match(oldImg.update.raw_output[0].text, /已瘦身归档/);

  const oldSa = JSON.parse(db.prepare('SELECT content FROM messages WHERE id = ?').get('m-old-sa').content);
  assert.equal(oldSa.update.raw_input.subagent_type, 'web-fetch', 'raw_input.subagent_type must survive');
  assert.match(oldSa.update.raw_output, /已瘦身截断/);

  const rec15 = JSON.parse(db.prepare('SELECT content FROM messages WHERE id = ?').get('m-rec-15').content);
  assert.ok(rec15.update.raw_output.includes('B'.repeat(1000)), 'latest 15 tool calls stay intact');

  const runningRow = JSON.parse(db.prepare('SELECT content FROM messages WHERE id = ?').get('m-old-running').content);
  assert.ok(runningRow.update.raw_output.length > 40000, 'running tool row must stay untouched');

  const textRow = JSON.parse(db.prepare('SELECT content FROM messages WHERE id = ?').get('m-text').content);
  assert.ok(textRow.content.length > 40000, 'text message must stay untouched');

  const badJson = db.prepare('SELECT content FROM messages WHERE id = ?').get('m-bad-json').content;
  assert.ok(badJson.startsWith('{broken_json_'), 'invalid JSON row stays untouched');
  db.close();

  // 4. Idempotency check (second run should modify 0 rows)
  const runRes2 = dbSlim.runAionUiDbSlim({
    aionUiDbPath: dbPath,
    backupDir,
    allowRestart: false,
    isRunningImpl: () => ({ aionUi: false, aionCore: false }),
  });
  assert.equal(runRes2.ok, true);
  assert.equal(runRes2.slimmedRows, 0, 'second run must be idempotent');

  // 5. Efficiency & subagent reader on slimmed DB
  const effLead = adapter.readConversationEfficiency({
    aionUiDbPath: dbPath,
    teamId: 'team-1',
    conversationId: 'conv-lead',
  });
  assert.equal(effLead.ok, true);
  assert.ok(effLead.teamMembers['slot-lead']);
  assert.ok(effLead.teamMembers['slot-ag']);
  assert.equal(effLead.subagents.length, 1);
  assert.equal(effLead.subagents[0].source, 'claude');
  assert.equal(effLead.subagents[0].subagentType, 'web-fetch');

  const effAg = adapter.readConversationEfficiency({
    aionUiDbPath: dbPath,
    teamId: 'team-1',
    conversationId: 'conv-ag',
  });
  assert.equal(effAg.ok, true);
  assert.equal(effAg.subagents.length, 1);
  assert.equal(effAg.subagents[0].source, 'antigravity');
  assert.equal(effAg.subagents[0].subagentType, 'image-generator');

  // 6. Async worker smoke check
  const asyncPv = await dbSlim.inspectAionUiDbSlimAsync({ aionUiDbPath: dbPath, backupDir });
  assert.equal(asyncPv.ok, true);
  assert.equal(asyncPv.slimableRows, 0);

  // 7. Batch-transaction slimming with >200 rows works safely without losing rows
  const batchDbPath = path.join(tmpRoot, 'batch.db');
  const bdb = new DatabaseSync(batchDbPath);
  bdb.exec('CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, type TEXT, content TEXT, created_at INTEGER);');
  const bigPad = 'A'.repeat(26000);
  const bIns = bdb.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)');
  for (let i = 0; i < 205; i += 1) {
    bIns.run(`bm-${i}`, 'conv-batch', 'acp_tool_call', JSON.stringify({ output: bigPad }), 1000 + i);
  }
  bdb.close();
  const batchRes = dbSlim.runAionUiDbSlim({
    aionUiDbPath: batchDbPath,
    backupDir,
    allowRestart: false,
    keepRecentPerConv: 2,
    isRunningImpl: () => ({ aionUi: false, aionCore: false }),
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.slimmedRows, 203, 'batch slim must trim all 203 non-protected rows');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(JSON.stringify({ ok: true, scenarios: 7 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
