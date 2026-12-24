'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const widgetPath = path.join(root, 'public', 'aionui-quota-widget.js');

function testWidgetStatic() {
  const js = fs.readFileSync(widgetPath, 'utf8');
  assert.ok(!/unpkg\.com|cdn\.jsdelivr|googleapis\.com|cdnjs\./i.test(js), 'no CDN');
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+/i.test(js), 'no external http hosts');
  assert.ok(js.includes('__CB_AIONUI_QUOTA_WIDGET__'));
  assert.ok(js.includes('outerWin: fiveWin, innerWin: weekWin'));
  assert.ok(js.includes('外圈(5h)'));
  assert.ok(js.includes('内圈(每周)'));
  assert.ok(js.includes('windowSortRank'));
  assert.ok(js.includes('/api/__cb/ai-limits'));
  assert.ok(js.includes('/__takt/ai-limits'));
  assert.ok(js.includes('/api/agents/management'));
  assert.ok(js.includes('mapManagedAgentToQuotaId'));
  assert.ok(js.includes('cb:agents-changed'));
  assert.ok(js.includes('raw.data'));
  assert.ok(js.includes('core-user-state-changed'));
  assert.ok(js.includes('__CB_LAST_AI_LIMITS__'));
  assert.ok(js.includes('cb:ai-limits-updated'));
  for (const sym of ['var POLL_MS = 45000;', 'w.windowMinutes', 'pendingForce', 'cb:ai-limits-push', 'cb:ai-limits-request-refresh', 'visibilitychange', '缓存兜底', 'is-stale']) {
    assert.ok(js.includes(sym), `aionui-quota-widget.js missing ${sym}`);
  }
  const r = spawnSync(process.execPath, ['--check', widgetPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  console.log('aionui-quota-widget static: ok');
}

async function testQuotaWidgetSoftOfflineRuntime() {
  const js = fs.readFileSync(widgetPath, 'utf8');

  async function runScenario(agentsList, toolsList) {
    function makeEl(tag) {
      return {
        tagName: String(tag || 'div').toUpperCase(),
        id: '',
        className: '',
        style: {},
        attrs: {},
        children: [],
        innerHTML: '',
        textContent: '',
        disabled: false,
        offsetWidth: 300,
        offsetHeight: 240,
        listeners: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
        appendChild(ch) { this.children.push(ch); return ch; },
        addEventListener(ev, fn) {
          this.listeners[ev] = this.listeners[ev] || [];
          this.listeners[ev].push(fn);
        },
        getBoundingClientRect() { return { left: 0, top: 0, width: 120, height: 36, bottom: 36 }; },
        querySelector(sel) {
          if (sel === '.pill') return byId.pill;
          if (sel === '.mini-rings') return byId.miniRings;
          if (sel === '.chev') return byId.chev;
          if (sel === '.panel') return byId.panel;
          if (sel === '.refresh') return byId.refresh;
          if (sel === '.err') return byId.err;
          if (sel === '.cards') return byId.cards;
          return null;
        },
        attachShadow() { return shadowRoot; },
      };
    }

    const byId = {
      pill: makeEl('button'),
      miniRings: makeEl('div'),
      chev: makeEl('span'),
      panel: makeEl('div'),
      refresh: makeEl('button'),
      err: makeEl('div'),
      cards: makeEl('div'),
    };
    const shadowById = {
      'cb-pill': byId.pill,
      'cb-mini-rings': byId.miniRings,
      'cb-chev': byId.chev,
      'cb-panel': byId.panel,
      'cb-refresh': byId.refresh,
      'cb-err': byId.err,
      'cb-cards': byId.cards,
    };
    const shadowRoot = {
      innerHTML: '',
      appendChild() {},
      getElementById(id) { return shadowById[id] || null; },
      querySelector(sel) {
        if (sel === '.pill') return byId.pill;
        if (sel === '.mini-rings') return byId.miniRings;
        if (sel === '.chev') return byId.chev;
        if (sel === '.panel') return byId.panel;
        if (sel === '.refresh') return byId.refresh;
        if (sel === '.err') return byId.err;
        if (sel === '.cards') return byId.cards;
        return null;
      },
    };
    const bodyEl = makeEl('body');
    const docEl = makeEl('html');
    docEl.setAttribute('data-theme', 'dark');
    const timers = [];
    const doc = {
      readyState: 'complete',
      visibilityState: 'visible',
      documentElement: docEl,
      body: bodyEl,
      createElement: makeEl,
      getElementById() { return null; },
      addEventListener() {},
      querySelector() { return null; },
      createEvent() { return { initEvent() {} }; },
    };
    const win = {
      innerWidth: 1280,
      innerHeight: 720,
      __backendPort: 53200,
      __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 'testtok' },
      location: { hostname: '127.0.0.1', protocol: 'http:' },
      localStorage: { getItem() { return null; }, setItem() {} },
      addEventListener() {},
      dispatchEvent() {},
      fetch(url) {
        if (String(url).indexOf('/api/agents/management') >= 0) {
          return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ data: agentsList }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, tools: toolsList }) });
      },
    };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      location: win.location,
      localStorage: win.localStorage,
      fetch: win.fetch,
      MutationObserver: function () { this.observe = function () {}; },
      CustomEvent: function (t, o) { this.type = t; this.detail = o && o.detail; },
      setTimeout(fn) { timers.push(fn); return timers.length; },
      setInterval() { return 1; },
      Date, Math, Number, String, Array, Boolean, Object, RegExp, Promise, encodeURIComponent,
    });
    vm.runInContext(js, ctx, { filename: 'aionui-quota-widget-runtime-test.js' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const pillHtml = byId.miniRings.innerHTML;
    const collapsedCardsHtml = byId.cards.innerHTML;
    // Simulate user expanding the quota panel before inspecting cardsHtml
    if (byId.pill.listeners.keydown) {
      byId.pill.listeners.keydown.forEach((fn) => fn({ key: 'Enter', preventDefault() {} }));
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { pillHtml, collapsedCardsHtml, cardsHtml: byId.cards.innerHTML };
  }

  const toolsPayload = [
    { id: 'claude', name: 'VPS Claude', plan: 'max 5x', status: 'warn', stale: false, windows: [{ kind: 'fiveHour', label: '5h 窗口', remainingPercent: 34, resetsAt: Math.floor(Date.now() / 1000) + 3600 }] },
    { id: 'cursor', name: 'Cursor', plan: 'Ultra', status: 'info', stale: false, windows: [] },
    { id: 'grok', name: 'Grok Build', status: 'warn', stale: false, windows: [{ kind: 'fiveHour', label: '5h 窗口', remainingPercent: 80 }] },
    { id: 'antigravity', name: 'Antigravity', status: 'ok', stale: false, windows: [{ kind: 'gemini-5h', label: '5h · Gemini', remainingPercent: 92 }] },
  ];

  const r1 = await runScenario([
    { id: 'vps_claude_cc_remote', name: 'VPS Claude', backend: 'custom', agent_type: 'acp', agent_source: 'custom', enabled: true, status: 'offline', last_check_error_code: null, command: 'node.exe' },
    { id: 'a0dfb1ec', name: 'Cursor', backend: 'cursor', agent_type: 'acp', agent_source: 'builtin', enabled: false, status: 'online', command: 'cursor-agent' },
    { id: '145a4e5c', name: 'Grok Build', backend: 'grok', agent_type: 'acp', agent_source: 'builtin', enabled: true, status: 'offline', last_check_error_code: 'auth_required', command: 'npx' },
    { id: 'a9f3c21e', name: 'Antigravity', backend: 'antigravity', agent_type: 'antigravity', agent_source: 'builtin', enabled: true, status: 'online', command: 'agy' },
  ], toolsPayload);
  assert.ok(r1.pillHtml.includes('Claude Code'), 'soft-offline enabled vps_claude must remain in collapsed pill');
  assert.equal(r1.collapsedCardsHtml, '', 'collapsed panel should skip rebuilding cardsBox.innerHTML');
  assert.ok(r1.cardsHtml.includes('Claude Code'), 'soft-offline enabled vps_claude must remain in expanded panel');
  assert.ok(r1.cardsHtml.includes('Antigravity'), 'online Antigravity must remain visible');
  assert.equal(r1.pillHtml.includes('Cursor'), false, 'disabled Cursor must stay hidden');
  assert.equal(r1.cardsHtml.includes('Cursor'), false, 'disabled Cursor must stay hidden in panel');
  assert.equal(r1.pillHtml.includes('Grok Build'), false, 'auth_required Grok must stay hidden');
  assert.equal(r1.cardsHtml.includes('Grok Build'), false, 'auth_required Grok must stay hidden in panel');

  const r2 = await runScenario([
    { id: 'vps_claude_cc_remote', name: 'VPS Claude', backend: 'custom', agent_type: 'acp', agent_source: 'custom', enabled: false, status: 'online', command: 'node.exe' },
    { id: '2d23ff1c', name: 'Claude Code', backend: 'claude', agent_type: 'acp', agent_source: 'builtin', enabled: true, status: null, command: null },
    { id: 'a9f3c21e', name: 'Antigravity', backend: 'antigravity', agent_type: 'antigravity', agent_source: 'builtin', enabled: true, status: 'online', command: 'agy' },
  ], toolsPayload);
  assert.equal(r2.pillHtml.includes('Claude Code'), false, 'disabled vps_claude + unconfigured builtin claude must stay hidden');
  assert.equal(r2.cardsHtml.includes('Claude Code'), false, 'disabled vps_claude + unconfigured builtin claude must stay hidden in panel');
  assert.ok(r2.cardsHtml.includes('Antigravity'), 'online Antigravity must remain visible in case 4');
  console.log('aionui-quota-widget soft-offline runtime: ok');
}

async function main() {
  testWidgetStatic();
  await testQuotaWidgetSoftOfflineRuntime();
  console.log('aionui-quota-widget: all ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
