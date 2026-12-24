'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createLiveEventsHub } = require('../server/live-events-hub');
const mediaPatch = require('../server/aionui-media-patch');

async function waitFor(pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

function connectSse(url) {
  const events = [];
  let buf = '';
  let closed = false;
  let headers = {};
  let req;
  const openPromise = new Promise((resolve, reject) => {
    req = http.get(url, (res) => {
      headers = res.headers || {};
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let evName = 'message';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length) {
            try {
              events.push({ event: evName, data: JSON.parse(dataLines.join('\n')), at: Date.now() });
            } catch {
              events.push({ event: evName, raw: dataLines.join('\n'), at: Date.now() });
            }
          }
        }
      });
      res.on('end', () => { closed = true; });
      resolve();
    });
    req.on('error', (err) => {
      if (!closed) reject(err);
    });
  });
  return {
    openPromise,
    events,
    getHeaders: () => headers,
    isClosed: () => closed,
    close: () => {
      closed = true;
      try { if (req) req.destroy(); } catch { /* ignore */ }
    },
  };
}

async function testHubLifecycleAndZeroIdlePolling() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sse-test-'));
  const dbDir = path.join(tmpDir, 'db');
  const trDir = path.join(tmpDir, 'tr');
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(trDir, { recursive: true });
  const dbFile = path.join(dbDir, 'aionui-backend.db');
  const trFile = path.join(trDir, 'transcript.jsonl');
  const rtFile = path.join(tmpDir, 'model-routing-runtime.json');
  fs.writeFileSync(dbFile, 'db-v1', 'utf8');
  fs.writeFileSync(trFile, '{"step":1}\n', 'utf8');
  fs.writeFileSync(rtFile, '{}', 'utf8');

  let readActivityCount = 0;
  let stepNum = 1;
  let pendingItems = [];
  let runtimeListener = null;

  const hub = createLiveEventsHub({
    getDbPath: () => dbFile,
    getRuntimeFilePath: () => rtFile,
    peekTranscriptPath: () => trFile,
    readActivity: () => {
      readActivityCount += 1;
      return { ok: true, running: false, step: stepNum, title: 'step-' + stepNum };
    },
    listPendingSwitches: () => pendingItems,
    onRuntimeStateChange: (fn) => {
      runtimeListener = fn;
      return () => { if (runtimeListener === fn) runtimeListener = null; };
    },
    debounceMs: 30,
    keepaliveMs: 10000,
    busyFallbackMs: 300,
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/events') {
      hub.subscribe(req, res, {
        teamId: u.searchParams.get('teamId') || '',
        conversationId: u.searchParams.get('conversationId') || '',
        uiBusy: false,
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const conn = connectSse(`http://127.0.0.1:${port}/events?conversationId=c1234567`);
  try {
    await conn.openPromise;
    const hdrs = conn.getHeaders();
    assert.ok(String(hdrs['content-type'] || '').includes('text/event-stream'));
    assert.ok(String(hdrs['cache-control'] || '').includes('no-cache'));
    assert.equal(hdrs['x-accel-buffering'], 'no');

    // 1. Initial push delivers activity + pending-switches
    const gotInit = await waitFor(
      () => conn.events.some((e) => e.event === 'activity') && conn.events.some((e) => e.event === 'pending-switches'),
      1500
    );
    assert.equal(gotInit, true, 'must push initial activity and pending-switches');
    assert.equal(conn.events.find((e) => e.event === 'activity').data.step, 1);

    // 2. Idle stability: zero polling reads when nothing changes
    const readsAfterInit = readActivityCount;
    const actCountBefore = conn.events.filter((e) => e.event === 'activity').length;
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(readActivityCount, readsAfterInit, 'idle SSE client must trigger 0 polling reads');
    assert.equal(conn.events.filter((e) => e.event === 'activity').length, actCountBefore, 'no duplicate activity push when unchanged');
    assert.equal(hub.getStats().busyTimerActive, false, 'busy fallback timer must stay stopped while idle');

    // 3. Transcript update triggers fast SSE push
    const tTr0 = Date.now();
    stepNum = 2;
    fs.writeFileSync(trFile, '{"step":2}\n', 'utf8');
    const gotTrUpdate = await waitFor(
      () => conn.events.some((e) => e.event === 'activity' && e.data && e.data.step === 2),
      1500
    );
    assert.equal(gotTrUpdate, true, 'transcript change must trigger SSE activity push');
    const trLag = conn.events.find((e) => e.event === 'activity' && e.data.step === 2).at - tTr0;
    assert.ok(trLag < 1000, 'transcript push should arrive fast, got ' + trLag + 'ms');

    // 4. In-process runtime state change pushes pending-switches immediately
    const tSw0 = Date.now();
    pendingItems = [{ id: 'sw_test_1', kind: 'switch_model', model: 'opus' }];
    assert.equal(typeof runtimeListener, 'function');
    runtimeListener({}, rtFile);
    const gotSw = await waitFor(
      () => conn.events.some((e) => e.event === 'pending-switches' && e.data.items.length === 1 && e.data.items[0].id === 'sw_test_1'),
      1000
    );
    assert.equal(gotSw, true, 'runtime change must push pending-switches immediately');
    const swLag = conn.events.find((e) => e.event === 'pending-switches' && e.data.items.length === 1).at - tSw0;
    assert.ok(swLag < 500, 'switch push should be fast, got ' + swLag + 'ms');

    // 5. Disconnecting last client tears down all watchers & timers
    conn.close();
    const cleaned = await waitFor(() => {
      const st = hub.getStats();
      return st.activeClients === 0 && st.watchedDirs === 0 && !st.busyTimerActive && !st.keepaliveActive;
    }, 1500);
    assert.equal(cleaned, true, 'closing last SSE client must release all watchers and timers');
    console.log('live-events-hub sse: ok (trLag=' + trLag + 'ms, swLag=' + swLag + 'ms)');
  } finally {
    conn.close();
    hub.closeAll();
    server.close();
    await new Promise((r) => setTimeout(r, 80));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function testStaticServerSseProxyPatch() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'aionui-media-patch.js'), 'utf8');
  assert.ok(src.includes('subPath === "/events"'), 'static-server proxy must detect /events SSE route');
  assert.ok(src.includes('text/event-stream; charset=utf-8'), 'static-server proxy must preserve SSE content-type');
  assert.ok(src.includes('timeout: 0'), 'static-server proxy must disable timeout for SSE');
  assert.ok(src.includes('res.write(d)'), 'static-server proxy must stream chunks without buffering');
  assert.ok(src.includes('pReq.destroy()'), 'static-server proxy must abort upstream when client closes');
  assert.equal(mediaPatch.PATCH_FEATURE_CATALOG.length, 14);
  console.log('static-server sse proxy patch: ok');
}

async function testFrontendEventSourceFallback() {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'aionui-team-roles.js'), 'utf8');
  const fetchCalls = [];
  const esInstances = [];
  const intervals = [];
  const docListeners = {};

  function FakeEventSource(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    this.onopen = null;
    this.onerror = null;
    esInstances.push(this);
  }
  FakeEventSource.prototype.addEventListener = function (name, fn) {
    this.listeners[name] = fn;
  };
  FakeEventSource.prototype.close = function () {
    this.closed = true;
  };
  FakeEventSource.prototype.emit = function (name, payload) {
    if (this.listeners[name]) this.listeners[name]({ data: JSON.stringify(payload) });
  };

  const noopEl = {
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    hasAttribute() { return false; },
    appendChild() {},
    insertBefore() {},
    removeChild() {},
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
  };
  const win = {
    location: { protocol: 'http:', hostname: '127.0.0.1', port: '18888', href: 'http://127.0.0.1:18888/', pathname: '/', search: '', hash: '' },
    __CLAUDEBRIDGE_AIONUI_TEAM_ROLES_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 'tok123', features: { teamRolesPanel: true, efficiencyViz: true } },
    __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 'tok123' },
    EventSource: FakeEventSource,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    fetch(url, init) {
      fetchCalls.push({ url: String(url || ''), method: (init && init.method) || 'GET' });
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, items: [] }) });
    },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  };
  win.window = win;
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    cookie: '',
    head: noopEl,
    body: noopEl,
    documentElement: noopEl,
    getElementById() { return null; },
    createElement() { return Object.assign({}, noopEl); },
    createTextNode() { return {}; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(name, fn) { docListeners[name] = fn; },
    removeEventListener() {},
  };
  function FakeMO() {}
  FakeMO.prototype.observe = function () {};
  FakeMO.prototype.disconnect = function () {};

  vm.runInNewContext(js, {
    window: win,
    document: doc,
    location: win.location,
    fetch: win.fetch,
    EventSource: FakeEventSource,
    MutationObserver: FakeMO,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    console,
    setInterval(fn, ms) { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() {},
    URL,
  }, { filename: 'aionui-team-roles-sse-test.js' });

  assert.ok(esInstances.length >= 1, 'frontend must open EventSource on boot');
  const es1 = esInstances[0];
  assert.ok(es1.url.includes('/api/__cb/team-roles/events?'), 'http origin must connect via same-origin SSE proxy');
  es1.onopen();

  // While SSE is connected, polling intervals must issue 0 /activity or /routing/pending-switches requests
  const beforePollCount = fetchCalls.length;
  for (const iv of intervals) {
    if (iv.ms === 1200 || iv.ms === 4000) iv.fn();
  }
  const pollHits = fetchCalls.slice(beforePollCount).filter((c) => c.url.includes('/activity') || c.url.includes('/routing/pending-switches'));
  assert.equal(pollHits.length, 0, 'connected SSE must suppress HTTP polling loops');

  // visibilityState hidden closes EventSource
  doc.visibilityState = 'hidden';
  if (typeof docListeners.visibilitychange === 'function') docListeners.visibilitychange();
  assert.equal(es1.closed, true, 'hidden tab must close SSE connection');

  // visibilityState visible reopens EventSource
  doc.visibilityState = 'visible';
  if (typeof docListeners.visibilitychange === 'function') docListeners.visibilitychange();
  assert.ok(esInstances.length >= 2, 'visible tab must reopen SSE connection');

  console.log('frontend EventSource lifecycle & zero-poll: ok');
}

async function testWatcherErrorAndRemoveClientCleanup() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sse-cleanup-'));
  const dbFile = path.join(tmpDir, 'aionui-backend.db');
  fs.writeFileSync(dbFile, 'v1', 'utf8');
  const origWatch = fs.watch;
  const fakeWatchers = [];
  fs.watch = () => {
    const w = new EventEmitter();
    w.closedCount = 0;
    w.close = () => { w.closedCount += 1; };
    fakeWatchers.push(w);
    return w;
  };
  const makeStream = () => {
    const ee = new EventEmitter();
    ee.writableEnded = false;
    ee.destroyed = false;
    ee.writeHead = () => {};
    ee.flushHeaders = () => {};
    ee.write = () => {};
    ee.end = () => { ee.writableEnded = true; };
    return ee;
  };
  const hub = createLiveEventsHub({
    getDbPath: () => dbFile,
    getRuntimeFilePath: () => '',
    peekTranscriptPath: () => '',
    readActivity: () => ({ ok: true, running: false }),
    listPendingSwitches: () => [],
    onRuntimeStateChange: () => () => {},
    maxClients: 1,
    keepaliveMs: 10000,
    busyFallbackMs: 10000,
  });
  try {
    const req1 = makeStream();
    const res1 = makeStream();
    hub.subscribe(req1, res1, { conversationId: 'conv-1', uiBusy: false });
    assert.equal(hub.getStats().watchedDirs, 1);
    assert.equal(req1.listenerCount('close'), 1);
    assert.equal(res1.listenerCount('close'), 1);
    assert.equal(res1.listenerCount('error'), 1);

    // 1. watcher 报错后应关闭并从缓存删除失效记录
    const w1 = fakeWatchers[0];
    w1.emit('error', new Error('simulated EIO'));
    assert.equal(w1.closedCount, 1, 'errored watcher must be closed');
    assert.equal(hub.getStats().watchedDirs, 0, 'errored watcher must be evicted from dirWatchers');

    // 2. 新客户端触发淘汰时，应重新创建 watcher 且清理旧客户端 req/res 的监听器
    const req2 = makeStream();
    const res2 = makeStream();
    hub.subscribe(req2, res2, { conversationId: 'conv-2', uiBusy: false });
    assert.equal(fakeWatchers.length, 2, 'new client must create a fresh watcher after previous error');
    assert.equal(hub.getStats().watchedDirs, 1);
    assert.equal(req1.listenerCount('close'), 0, 'evicted client req close listener must be removed');
    assert.equal(res1.listenerCount('close'), 0, 'evicted client res close listener must be removed');
    assert.equal(res1.listenerCount('error'), 0, 'evicted client res error listener must be removed');

    hub.closeAll();
    assert.equal(req2.listenerCount('close'), 0, 'closeAll must detach remaining req close listener');
    assert.equal(res2.listenerCount('close'), 0, 'closeAll must detach remaining res close listener');
    assert.equal(res2.listenerCount('error'), 0, 'closeAll must detach remaining res error listener');
    console.log('watcher error & removeClient listener cleanup: ok');
  } finally {
    fs.watch = origWatch;
    hub.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testBroadcastAndTurnFinishedHook() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sse-push-'));
  const dbFile = path.join(tmpDir, 'aionui-backend.db');
  fs.writeFileSync(dbFile, 'v1', 'utf8');
  const writes = [];
  const makeStream = () => {
    const ee = new EventEmitter();
    ee.writableEnded = false;
    ee.destroyed = false;
    ee.writeHead = () => {};
    ee.flushHeaders = () => {};
    ee.write = (chunk) => writes.push(String(chunk));
    ee.end = () => { ee.writableEnded = true; };
    return ee;
  };
  let curAct = { ok: true, running: true, phase: 'executing' };
  let curSb = { ok: true, teams: { 't-1': { state: 'working', working: 1, waiting: 0, error: 0, done: 0, total: 1 } }, convs: {} };
  const finished = [];
  const hub = createLiveEventsHub({
    getDbPath: () => dbFile,
    getRuntimeFilePath: () => '',
    peekTranscriptPath: () => '',
    readActivity: () => curAct,
    readSidebarStatuses: () => curSb,
    listPendingSwitches: () => [],
    onRuntimeStateChange: () => () => {},
    keepaliveMs: 10000,
    busyFallbackMs: 80,
  });
  hub.setOnTurnFinished((info) => finished.push(info));
  try {
    const req = makeStream();
    const res = makeStream();
    hub.subscribe(req, res, { conversationId: 'conv-push-1', uiBusy: true });
    assert.ok(writes.some((w) => w.includes('event: sidebar-statuses')), 'subscribe must emit initial sidebar-statuses');
    const sent1 = hub.broadcastEvent('limits-updated', { ok: true, tools: [{ id: 'claude' }] });
    const sent2 = hub.broadcastEvent('models-updated', { upgraded: true, version: '2.1.354' });
    assert.equal(sent1, 1);
    assert.equal(sent2, 1);
    assert.ok(writes.some((w) => w.includes('event: limits-updated')));
    assert.ok(writes.some((w) => w.includes('event: models-updated')));

    // 模拟 running: true -> false + 侧栏状态变化，必须触发 onTurnFinished 且推新 sidebar-statuses
    curAct = { ok: true, running: false, phase: 'done' };
    curSb = { ok: true, teams: { 't-1': { state: 'done', working: 0, waiting: 0, error: 0, done: 1, total: 1 } }, convs: {} };
    fs.writeFileSync(dbFile, 'v2-changed-content', 'utf8');
    await new Promise((r) => setTimeout(r, 420));
    assert.equal(finished.length >= 1, true, 'running true->false must trigger onTurnFinished');
    assert.equal(finished[0].conversationId, 'conv-push-1');
    assert.ok(writes.some((w) => w.includes('"state":"done"')), 'sidebar-statuses change must push over SSE');

    // notifyTeamRolesChanged 必须强制刷新 activity 与 sidebar-statuses
    curAct = { ok: true, running: false, phase: 'done', tag: 'roles-changed' };
    curSb = { ok: true, teams: { 't-1': { state: 'idle', leadState: 'idle', working: 0, waiting: 0, error: 0, done: 0, total: 1 } }, convs: {} };
    hub.notifyTeamRolesChanged();
    assert.ok(writes.some((w) => w.includes('roles-changed')), 'notifyTeamRolesChanged must push updated activity');
    assert.ok(writes.some((w) => w.includes('"leadState":"idle"')), 'notifyTeamRolesChanged must push updated sidebar-statuses');

    // 清空全部客户端后再连入，不得沿用断开前的旧 lastSidebarPayload
    req.emit('close');
    curSb = { ok: true, teams: { 't-2': { state: 'error', leadState: 'done', working: 0, waiting: 0, error: 1, done: 1, total: 2 } }, convs: {} };
    const writes2 = [];
    const req2 = makeStream();
    const res2 = makeStream();
    res2.write = (chunk) => { writes2.push(String(chunk)); };
    hub.subscribe(req2, res2, { conversationId: 'conv-push-2', uiBusy: false });
    assert.ok(writes2.some((w) => w.includes('"t-2"')), 'reconnecting after empty clients must re-read fresh sidebar statuses');
    console.log('broadcast limits/models/sidebar, notifyTeamRolesChanged & onTurnFinished hook: ok');
  } finally {
    hub.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testSilentWalPollAndStaleInitRefresh() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sse-wal-'));
  const dbFile = path.join(tmpDir, 'aionui-backend.db');
  const walFile = `${dbFile}-wal`;
  fs.writeFileSync(dbFile, 'db-base', 'utf8');
  fs.writeFileSync(walFile, 'wal-v1', 'utf8');

  const origWatch = fs.watch;
  fs.watch = () => {
    const fake = new EventEmitter();
    fake.close = () => {};
    return fake;
  };
  let readActCalls = 0;
  let curPhase = 'idle';
  let curSb = { ok: true, teams: { 't-wal': { state: 'working', leadState: 'working', memberStates: { s1: 'working' }, working: 1, waiting: 0, error: 0, done: 0, total: 1 } }, convs: {} };
  const hub = createLiveEventsHub({
    getDbPath: () => dbFile,
    getRuntimeFilePath: () => '',
    peekTranscriptPath: () => '',
    peekTeamTranscriptPaths: () => [],
    readActivity: () => {
      readActCalls += 1;
      return { ok: true, running: false, phase: curPhase };
    },
    readSidebarStatuses: () => curSb,
    listPendingSwitches: () => [],
    onRuntimeStateChange: () => () => {},
    keepaliveMs: 10000,
    busyFallbackMs: 250,
    dbWalPollMs: 60,
  });
  const makeStream = (buf) => {
    const ee = new EventEmitter();
    ee.writableEnded = false;
    ee.destroyed = false;
    ee.writeHead = () => {};
    ee.flushHeaders = () => {};
    ee.write = (chunk) => { buf.push(String(chunk)); return true; };
    ee.end = () => { ee.writableEnded = true; };
    return ee;
  };
  try {
    const w1 = [];
    const req1 = makeStream(w1);
    const res1 = makeStream(w1);
    hub.subscribe(req1, res1, { teamId: 't-wal', conversationId: 'c-wal-1', uiBusy: false });
    assert.ok(w1.some((x) => x.includes('"memberStates":{"s1":"working"}')), 'initial sidebar-statuses must include memberStates');
    const initActCalls = readActCalls;

    // 模拟 Windows WAL 静默写入（fs.watch 不发任何事件，仅 -wal 文件尺寸变化）
    curPhase = 'waiting';
    curSb = { ok: true, teams: { 't-wal': { state: 'waiting', leadState: 'waiting', memberStates: { s1: 'waiting' }, working: 0, waiting: 1, error: 0, done: 0, total: 1 } }, convs: {} };
    fs.writeFileSync(walFile, 'wal-v2-longer-payload', 'utf8');
    const pushed = await waitFor(
      () => w1.some((x) => x.includes('"phase":"waiting"')) && w1.some((x) => x.includes('"memberStates":{"s1":"waiting"}')),
      1200,
    );
    assert.equal(pushed, true, 'dbWalTimer must detect silent -wal change without fs.watch');
    assert.ok(readActCalls > initActCalls, 'silent -wal change must trigger readActivity');

    // 新客户端在 DB/WAL 再次变更后立刻连入，绝不能拿到过期 lastSidebarPayload
    curSb = { ok: true, teams: { 't-wal': { state: 'done', leadState: 'done', memberStates: { s1: 'done' }, working: 0, waiting: 0, error: 0, done: 1, total: 1 } }, convs: {} };
    fs.writeFileSync(walFile, 'wal-v3-even-longer-payload-data', 'utf8');
    const w2 = [];
    const req2 = makeStream(w2);
    const res2 = makeStream(w2);
    hub.subscribe(req2, res2, { teamId: 't-wal', conversationId: 'c-wal-2', uiBusy: false });
    assert.ok(w2.some((x) => x.includes('"memberStates":{"s1":"done"}')), 'new SSE subscriber must bypass stale sidebar cache when WAL changed');
    assert.ok(w1.some((x) => x.includes('"memberStates":{"s1":"done"}')), 'existing peer must also receive refreshed sidebar-statuses');
    console.log('silent WAL stat poll + fresh init cache bypass: ok');
  } finally {
    fs.watch = origWatch;
    hub.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testSidebarNoStormOnUnchangedDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-sse-nostorm-'));
  const dbFile = path.join(tmpDir, 'aionui-backend.db');
  const walFile = `${dbFile}-wal`;
  fs.writeFileSync(dbFile, 'db-v1', 'utf8');
  fs.writeFileSync(walFile, 'wal-v1', 'utf8');
  const origWatch = fs.watch;
  fs.watch = () => {
    const ee = new EventEmitter();
    ee.close = () => {};
    return ee;
  };
  let sbCalls = 0;
  let curGen = 'g-1';
  let curSb = { ok: true, teams: { t1: { state: 'working', working: 1, waiting: 0, error: 0, done: 0, total: 1 } }, convs: {} };
  const hub = createLiveEventsHub({
    getDbPath: () => dbFile,
    getRuntimeFilePath: () => '',
    peekTranscriptPath: () => '',
    peekTeamTranscriptPaths: () => [],
    readActivity: () => ({ ok: true, running: true, phase: 'working' }),
    readSidebarStatuses: () => {
      sbCalls += 1;
      return curSb;
    },
    readGeneratingSig: () => curGen,
    listPendingSwitches: () => [],
    onRuntimeStateChange: () => () => {},
    keepaliveMs: 10000,
    busyFallbackMs: 50,
    teamIdlePollMs: 50,
    dbWalPollMs: 50,
  });
  const makeStream = (buf) => {
    const ee = new EventEmitter();
    ee.writableEnded = false;
    ee.destroyed = false;
    ee.writeHead = () => {};
    ee.flushHeaders = () => {};
    ee.write = (chunk) => { buf.push(String(chunk)); return true; };
    ee.end = () => { ee.writableEnded = true; };
    return ee;
  };
  try {
    const w = [];
    hub.subscribe(makeStream(w), makeStream(w), { teamId: 't1', conversationId: 'c1', uiBusy: true });
    assert.equal(sbCalls, 1, 'initial subscribe should read sidebar once');
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(sbCalls, 1, `unchanged DB/WAL/genSig must not storm readSidebarStatuses (got ${sbCalls})`);

    // genSig 变化后必须立刻重新读取并推送
    curGen = 'g-1,g-2';
    curSb = { ok: true, teams: { t1: { state: 'working', working: 2, waiting: 0, error: 0, done: 0, total: 2 } }, convs: {} };
    const refreshed = await waitFor(() => sbCalls >= 2 && w.some((x) => x.includes('"working":2')), 600);
    assert.equal(refreshed, true, 'genSig change must immediately trigger readSidebarStatuses');
    console.log('sidebar no-storm on unchanged DB/WAL/genSig: ok');
  } finally {
    fs.watch = origWatch;
    hub.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function run() {
  await testHubLifecycleAndZeroIdlePolling();
  await testWatcherErrorAndRemoveClientCleanup();
  await testBroadcastAndTurnFinishedHook();
  await testSilentWalPollAndStaleInitRefresh();
  await testSidebarNoStormOnUnchangedDb();
  testStaticServerSseProxyPatch();
  await testFrontendEventSourceFallback();
  console.log(JSON.stringify({ ok: true, suite: 'live-events-sse' }));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
