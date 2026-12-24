'use strict';
/**
 * Zero-dependency Server-Sent Events (SSE) hub for live activity and routing switches.
 * Event-driven via reference-counted fs.watch + in-process runtime listener.
 * Zero polling when idle; lightweight stat-gated fallback only while an AI turn is active.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_KEEPALIVE_MS = 25000;
const DEFAULT_DEBOUNCE_MS = 180;
const DEFAULT_DB_BROADCAST_MIN_INTERVAL_MS = 280;
const DEFAULT_DB_WATCH_SUPPRESS_POLL_MS = 600;
const DEFAULT_BUSY_FALLBACK_MS = 1200;
const DEFAULT_DB_WAL_POLL_MS = 1200;
const DEFAULT_TEAM_IDLE_POLL_MS = 4000;
const DEFAULT_MAX_CLIENTS = 24;
const MAX_TEAM_TRANSCRIPT_WATCHES = 4;

function stableDigest(obj) {
  if (obj == null) return '';
  let str;
  try {
    str = JSON.stringify(obj, (k, v) => {
      if (k === 'serverNow' || k === 'checkedAt' || k === 'cachedAt' || k === 'elapsedMs') {
        return undefined;
      }
      return v;
    });
  } catch {
    return String(Date.now());
  }
  return crypto.createHash('sha1').update(str || '').digest('hex');
}

function safeStatSig(filePath) {
  if (!filePath) return '';
  try {
    const st = fs.statSync(filePath);
    return st ? `${st.mtimeMs}:${st.size}` : '';
  } catch {
    return '';
  }
}

function writeSseEvent(res, eventName, dataObj) {
  if (!res || res.writableEnded || res.destroyed) return false;
  try {
    const ok = res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
    return ok !== false;
  } catch {
    return false;
  }
}

function createLiveEventsHub(opts = {}) {
  const readActivity = typeof opts.readActivity === 'function'
    ? opts.readActivity
    : (args) => require('./live-activity-reader').readConversationLiveActivity({ useGeneratingLog: true, ...args });
  const readSidebarStatuses = typeof opts.readSidebarStatuses === 'function'
    ? opts.readSidebarStatuses
    : () => require('./live-activity-reader').readAllTeamsSidebarStatuses({ dbPath: getDbPath(), useGeneratingLog: true });
  const readGeneratingSig = typeof opts.readGeneratingSig === 'function'
    ? opts.readGeneratingSig
    : () => {
      try { return require('./aionui-generating-log').getDefaultTracker().poll().sig; } catch { return ''; }
    };
  const peekTranscriptPath = typeof opts.peekTranscriptPath === 'function'
    ? opts.peekTranscriptPath
    : (args) => require('./live-activity-reader').peekCachedTranscriptPath(args);
  const peekTeamTranscriptPaths = typeof opts.peekTeamTranscriptPaths === 'function'
    ? opts.peekTeamTranscriptPaths
    : (args) => require('./live-activity-reader').peekTeamTranscriptPaths(args);
  const listPendingSwitches = typeof opts.listPendingSwitches === 'function'
    ? opts.listPendingSwitches
    : () => require('./model-routing-engine').listPendingSwitches();
  const getDbPath = typeof opts.getDbPath === 'function'
    ? opts.getDbPath
    : () => require('./team-roles-aionui-adapter').defaultAionUiDbPath();
  const getRuntimeFilePath = typeof opts.getRuntimeFilePath === 'function'
    ? opts.getRuntimeFilePath
    : () => {
      const base = require('./host-bridge').resolveDataHome();
      return path.join(base, 'model-routing-runtime.json');
    };
  const registerRuntimeListener = typeof opts.onRuntimeStateChange === 'function'
    ? opts.onRuntimeStateChange
    : (fn) => require('./model-routing-engine').onRuntimeStateChange(fn);

  const keepaliveMs = Math.max(2000, Number(opts.keepaliveMs) || DEFAULT_KEEPALIVE_MS);
  const debounceMs = Math.max(15, Number(opts.debounceMs) || DEFAULT_DEBOUNCE_MS);
  const dbBroadcastMinIntervalMs = opts.debounceMs != null
    ? Math.min(DEFAULT_DB_BROADCAST_MIN_INTERVAL_MS, debounceMs)
    : DEFAULT_DB_BROADCAST_MIN_INTERVAL_MS;
  const busyFallbackMs = Math.max(250, Number(opts.busyFallbackMs) || DEFAULT_BUSY_FALLBACK_MS);
  const dbWalPollMs = Math.max(50, Number(opts.dbWalPollMs) || DEFAULT_DB_WAL_POLL_MS);
  const teamIdlePollMs = Math.max(50, Number(opts.teamIdlePollMs) || DEFAULT_TEAM_IDLE_POLL_MS);
  const maxClients = Math.max(1, Number(opts.maxClients) || DEFAULT_MAX_CLIENTS);

  const clients = new Set();
  const dirWatchers = new Map(); // dir -> { watcher, refs: Set<token>, handler }
  const debounceTimers = new Map();

  let keepaliveTimer = null;
  let busyFallbackTimer = null;
  let dbWalTimer = null;
  let teamIdleTimer = null;
  let unsubRuntime = null;
  let onTurnFinishedFn = typeof opts.onTurnFinished === 'function' ? opts.onTurnFinished : null;
  let nextClientSeq = 1;
  let dbDirToken = null;
  let runtimeDirToken = null;
  let lastDbStatSig = '';
  let lastSidebarDbStatSig = '';
  let lastSidebarAt = 0;
  let lastDbAllFlushAt = 0;
  let lastDbWatchActivityAt = 0;
  let lastSidebarDigest = '';
  let lastSidebarPayload = null;
  let lastQuotaTickAt = 0;
  let lastGenSig = null;
  let closed = false;

  function clearDebounce(key) {
    const t = debounceTimers.get(key);
    if (t) {
      clearTimeout(t);
      debounceTimers.delete(key);
    }
  }

  function scheduleDebounce(key, fn) {
    clearDebounce(key);
    const t = setTimeout(() => {
      debounceTimers.delete(key);
      if (closed || clients.size === 0) return;
      fn();
    }, debounceMs);
    if (t && typeof t.unref === 'function') t.unref();
    debounceTimers.set(key, t);
  }

  function canonicalDir(rawDir) {
    if (!rawDir) return '';
    try {
      return typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(rawDir)
        : path.resolve(rawDir);
    } catch {
      return path.resolve(rawDir);
    }
  }

  function acquireDirWatch(rawDir, refToken, matchFn, onReset) {
    if (!rawDir || closed) return;
    const dir = canonicalDir(rawDir);
    let rec = dirWatchers.get(dir);
    if (!rec) {
      if (!fs.existsSync(dir)) return;
      let watcher;
      let entry;
      let dead = false;
      try {
        watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (!entry) return;
          const fname = filename ? String(filename) : '';
          for (const cb of entry.callbacks.values()) {
            try {
              if (cb.matchFn(fname)) cb.onHit(fname);
            } catch { /* isolate callback */ }
          }
        });
        entry = { watcher, callbacks: new Map() };
        watcher.on('error', () => {
          // 监听报错时关闭并删除失效记录，避免永久缓存死 FSWatcher。
          dead = true;
          try { watcher.close(); } catch { /* ignore */ }
          if (dirWatchers.get(dir) === entry) {
            dirWatchers.delete(dir);
          }
          for (const cb of entry.callbacks.values()) {
            if (cb && typeof cb.onReset === 'function') {
              try { cb.onReset(dir); } catch { /* isolate callback */ }
            }
          }
        });
      } catch {
        return;
      }
      if (dead) return;
      rec = entry;
      dirWatchers.set(dir, rec);
    }
    rec.callbacks.set(refToken, { ...matchFn, onReset: typeof onReset === 'function' ? onReset : null });
  }

  function releaseDirWatch(rawDir, refToken) {
    if (!rawDir) return;
    const dir = canonicalDir(rawDir);
    const rec = dirWatchers.get(dir);
    if (!rec) return;
    rec.callbacks.delete(refToken);
    if (rec.callbacks.size === 0) {
      try { rec.watcher.close(); } catch { /* ignore */ }
      dirWatchers.delete(dir);
    }
  }

  function scheduleDbAllCheck() {
    lastDbWatchActivityAt = Date.now();
    if (debounceTimers.has('db:all')) return;
    const elapsed = lastDbAllFlushAt > 0 ? (Date.now() - lastDbAllFlushAt) : dbBroadcastMinIntervalMs;
    const waitMs = elapsed >= dbBroadcastMinIntervalMs
      ? debounceMs
      : Math.max(debounceMs, dbBroadcastMinIntervalMs - elapsed);
    const t = setTimeout(() => {
      debounceTimers.delete('db:all');
      if (closed || clients.size === 0) return;
      lastDbAllFlushAt = Date.now();
      for (const c of Array.from(clients)) {
        if (c.hasActivitySub) pushActivityForClient(c, false);
      }
      pushSidebarStatusesToAll(false);
    }, waitMs);
    if (t && typeof t.unref === 'function') t.unref();
    debounceTimers.set('db:all', t);
  }

  function buildDbStatSig() {
    const dbPath = getDbPath();
    if (!dbPath) return '';
    return [
      safeStatSig(dbPath),
      safeStatSig(`${dbPath}-wal`),
    ].join('|');
  }

  function hasAnySidebarWorking() {
    if (!lastSidebarPayload || typeof lastSidebarPayload !== 'object') return false;
    const teams = lastSidebarPayload.teams;
    if (teams && typeof teams === 'object') {
      for (const t of Object.values(teams)) {
        if (t && t.state === 'working') return true;
      }
    }
    const convs = lastSidebarPayload.convs;
    if (convs && typeof convs === 'object') {
      for (const c of Object.values(convs)) {
        if (c && c.state === 'working') return true;
      }
    }
    return false;
  }

  function hasAnySidebarError() {
    if (!lastSidebarPayload || typeof lastSidebarPayload !== 'object') return false;
    const teams = lastSidebarPayload.teams;
    if (teams && typeof teams === 'object') {
      for (const t of Object.values(teams)) {
        if (t && (Number(t.error || 0) > 0 || t.state === 'error')) return true;
      }
    }
    return false;
  }

  function buildClientStatSig(client) {
    const dbPath = getDbPath();
    const parts = [
      safeStatSig(dbPath),
      safeStatSig(dbPath ? `${dbPath}-wal` : ''),
      safeStatSig(client.transcriptPath),
    ];
    if (client.extraTranscriptWatches && client.extraTranscriptWatches.size > 0) {
      const extraKeys = Array.from(client.extraTranscriptWatches.keys()).sort();
      for (const xp of extraKeys) {
        parts.push(safeStatSig(xp));
      }
    }
    return parts.join('|');
  }

  function hasAnyBusyClient() {
    for (const c of clients) {
      if (c.hasActivitySub && (c.uiBusy || c.lastRunning || c.lastTeamBusy)) return true;
    }
    return false;
  }

  function hasAnyTeamIdleClient() {
    for (const c of clients) {
      if (c.hasActivitySub && (c.teamId || c.effectiveTeamId) && !c.uiBusy && !c.lastRunning && !c.lastTeamBusy) return true;
    }
    return false;
  }

  function syncTimers() {
    if (clients.size === 0 || closed) {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (busyFallbackTimer) {
        clearInterval(busyFallbackTimer);
        busyFallbackTimer = null;
      }
      if (dbWalTimer) {
        clearInterval(dbWalTimer);
        dbWalTimer = null;
      }
      if (teamIdleTimer) {
        clearInterval(teamIdleTimer);
        teamIdleTimer = null;
      }
      return;
    }
    if (!dbWalTimer) {
      lastDbStatSig = buildDbStatSig();
      dbWalTimer = setInterval(() => {
        if (closed || clients.size === 0) {
          syncTimers();
          return;
        }
        const genSig = readGeneratingSig();
        const genChanged = lastGenSig !== null && genSig !== lastGenSig;
        lastGenSig = genSig;
        const nowTick = Date.now();
        if (!genChanged && (debounceTimers.has('db:all') || (lastDbWatchActivityAt > 0 && (nowTick - lastDbWatchActivityAt) < DEFAULT_DB_WATCH_SUPPRESS_POLL_MS))) {
          return;
        }
        const curDbSig = buildDbStatSig();
        if (curDbSig !== lastDbStatSig) {
          lastDbStatSig = curDbSig;
          lastDbAllFlushAt = nowTick;
          for (const c of Array.from(clients)) {
            if (c.hasActivitySub) pushActivityForClient(c, false);
          }
          pushSidebarStatusesToAll(false);
        } else if (genChanged || (hasAnySidebarWorking() && (nowTick - lastSidebarAt) >= 15000)) {
          pushSidebarStatusesToAll(false);
        }
      }, dbWalPollMs);
      if (dbWalTimer && typeof dbWalTimer.unref === 'function') dbWalTimer.unref();
    }
    if (!keepaliveTimer) {
      keepaliveTimer = setInterval(() => {
        for (const c of Array.from(clients)) {
          if (c.res.writableEnded || c.res.destroyed) {
            removeClient(c);
            continue;
          }
          if (writeSseEvent(c.res, 'ping', { ts: Date.now() }) === false) {
            removeClient(c);
          }
        }
        if (Date.now() - lastQuotaTickAt >= 60000 && hasAnySidebarError()) {
          lastQuotaTickAt = Date.now();
          pushSidebarStatusesToAll(false);
        }
      }, keepaliveMs);
      if (keepaliveTimer && typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
    }
    const wantBusy = hasAnyBusyClient();
    if (wantBusy && !busyFallbackTimer) {
      busyFallbackTimer = setInterval(() => {
        if (!hasAnyBusyClient()) {
          syncTimers();
          return;
        }
        for (const c of clients) {
          if (!c.hasActivitySub || (!c.uiBusy && !c.lastRunning && !c.lastTeamBusy)) continue;
          const curSig = buildClientStatSig(c);
          if (curSig !== c.lastStatSig) {
            pushActivityForClient(c, false);
          }
        }
      }, busyFallbackMs);
      if (busyFallbackTimer && typeof busyFallbackTimer.unref === 'function') busyFallbackTimer.unref();
    } else if (!wantBusy && busyFallbackTimer) {
      clearInterval(busyFallbackTimer);
      busyFallbackTimer = null;
    }
    const wantTeamIdle = hasAnyTeamIdleClient();
    if (wantTeamIdle && !teamIdleTimer) {
      teamIdleTimer = setInterval(() => {
        if (!hasAnyTeamIdleClient()) {
          syncTimers();
          return;
        }
        for (const c of clients) {
          if (!c.hasActivitySub || !(c.teamId || c.effectiveTeamId) || c.uiBusy || c.lastRunning || c.lastTeamBusy) continue;
          const curSig = buildClientStatSig(c);
          if (curSig !== c.lastStatSig) {
            pushActivityForClient(c, false);
          }
        }
      }, teamIdlePollMs);
      if (teamIdleTimer && typeof teamIdleTimer.unref === 'function') teamIdleTimer.unref();
    } else if (!wantTeamIdle && teamIdleTimer) {
      clearInterval(teamIdleTimer);
      teamIdleTimer = null;
    }
  }

  function updateClientTranscriptWatch(client, nextTranscriptPath) {
    const nextPath = String(nextTranscriptPath || '').trim();
    if (nextPath === client.transcriptPath) return;
    if (client.transcriptDir) {
      releaseDirWatch(client.transcriptDir, client.transcriptRefToken);
      client.transcriptDir = '';
    }
    client.transcriptPath = nextPath;
    if (!nextPath) return;
    const nextDir = path.dirname(nextPath);
    client.transcriptDir = nextDir;
    acquireDirWatch(nextDir, client.transcriptRefToken, {
      matchFn: (fname) => !fname || /^transcript.*\.jsonl$/i.test(fname),
      onHit: () => {
        scheduleDebounce(`act:${client.id}`, () => pushActivityForClient(client, false));
      },
    }, () => {
      if (client.transcriptDir === nextDir) {
        client.transcriptDir = '';
        client.transcriptPath = '';
      }
    });
  }

  function updateClientTeamTranscriptWatches(client, paths) {
    const maxExtras = Math.max(0, MAX_TEAM_TRANSCRIPT_WATCHES - (client.transcriptPath ? 1 : 0));
    const desired = [];
    const seen = new Set();
    if (Array.isArray(paths)) {
      for (const rawP of paths) {
        const p = String(rawP || '').trim();
        if (!p || p === client.transcriptPath || seen.has(p)) continue;
        seen.add(p);
        desired.push(p);
        if (desired.length >= maxExtras) break;
      }
    }
    for (const [oldPath, rec] of Array.from(client.extraTranscriptWatches.entries())) {
      if (!seen.has(oldPath)) {
        releaseDirWatch(rec.dir, rec.refToken);
        client.extraTranscriptWatches.delete(oldPath);
      }
    }
    for (const p of desired) {
      if (client.extraTranscriptWatches.has(p)) continue;
      client.extraWatchSeq += 1;
      const refToken = `tr:${client.id}:x:${client.extraWatchSeq}`;
      const dir = path.dirname(p);
      acquireDirWatch(dir, refToken, {
        matchFn: (fname) => !fname || /^transcript.*\.jsonl$/i.test(fname),
        onHit: () => {
          scheduleDebounce(`act:${client.id}`, () => pushActivityForClient(client, false));
        },
      }, () => {
        const cur = client.extraTranscriptWatches.get(p);
        if (cur && cur.refToken === refToken) {
          client.extraTranscriptWatches.delete(p);
        }
      });
      client.extraTranscriptWatches.set(p, { dir, refToken });
    }
  }

  function pushActivityForClient(client, forceSend) {
    if (!client || client.closed || !client.hasActivitySub) return;
    if (client.res.writableEnded || client.res.destroyed) {
      removeClient(client);
      return;
    }
    let payload;
    try {
      payload = readActivity({
        teamId: client.teamId,
        conversationId: client.conversationId,
        uiBusy: client.uiBusyVal,
      });
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    client.effectiveTeamId = String(payload.teamId || client.teamId || '').trim();
    const trPath = (() => {
      try {
        return peekTranscriptPath({
          teamId: client.teamId,
          conversationId: client.conversationId,
          dbPath: getDbPath(),
        });
      } catch {
        return '';
      }
    })();
    const teamTrPaths = (() => {
      try {
        const got = peekTeamTranscriptPaths({
          teamId: client.effectiveTeamId,
          conversationId: client.conversationId,
          dbPath: getDbPath(),
        });
        return Array.isArray(got) ? got : [];
      } catch {
        return [];
      }
    })();
    if (!dbDirToken || !runtimeDirToken) ensureSharedWatches();
    const primaryTr = trPath || teamTrPaths[0] || '';
    updateClientTranscriptWatch(client, primaryTr);
    updateClientTeamTranscriptWatches(client, teamTrPaths);

    const wasRunning = Boolean(client.lastRunning);
    const prevPhase = String(client.lastPhase || '');
    const nextRunning = Boolean(payload.running);
    const nextPhase = String(payload.phase || '');
    client.lastStatSig = buildClientStatSig(client);
    client.lastRunning = nextRunning;
    client.lastPhase = nextPhase;
    client.lastTeamBusy = Boolean(payload.teamRosterSummary && (payload.teamRosterSummary.activeCount > 0 || payload.teamRosterSummary.waiting > 0));
    syncTimers();

    if (((wasRunning && !nextRunning) || (prevPhase !== 'error' && nextPhase === 'error')) && typeof onTurnFinishedFn === 'function') {
      try {
        onTurnFinishedFn({
          teamId: client.effectiveTeamId,
          conversationId: client.conversationId,
          phase: nextPhase,
        });
      } catch { /* isolate callback */ }
    }

    const digest = stableDigest(payload);
    if (!forceSend && digest === client.lastActivityDigest) return;
    client.lastActivityDigest = digest;
    if (!writeSseEvent(client.res, 'activity', payload)) {
      removeClient(client);
    }
  }

  function pushSidebarStatusesToAll(forceSend) {
    if (closed || clients.size === 0) return;
    const curCombinedSig = `${buildDbStatSig()}|${readGeneratingSig()}`;
    if (!forceSend && lastSidebarDbStatSig && curCombinedSig === lastSidebarDbStatSig
      && (Date.now() - lastSidebarAt) < 15000 && !hasAnySidebarError()) {
      return;
    }
    let payload;
    try {
      payload = readSidebarStatuses();
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object' || payload.ok === false) return;
    lastSidebarDbStatSig = curCombinedSig;
    lastSidebarAt = Date.now();
    const digest = stableDigest({
      teams: payload.teams || {},
      convs: payload.convs || {},
      memberEvents: payload.memberEvents || [],
    });
    if (!forceSend && digest === lastSidebarDigest) return;
    lastSidebarDigest = digest;
    lastSidebarPayload = payload;
    broadcastEvent('sidebar-statuses', payload);
  }

  function pushSwitchesForClient(client, forceSend) {
    if (!client || client.closed) return;
    if (client.res.writableEnded || client.res.destroyed) {
      removeClient(client);
      return;
    }
    let items = [];
    try {
      const got = listPendingSwitches();
      items = Array.isArray(got) ? got : [];
    } catch {
      return;
    }
    const payload = { ok: true, items };
    const digest = stableDigest(items);
    if (!forceSend && digest === client.lastSwitchesDigest) return;
    client.lastSwitchesDigest = digest;
    if (!writeSseEvent(client.res, 'pending-switches', payload)) {
      removeClient(client);
    }
  }

  function notifyPendingSwitches() {
    if (closed || clients.size === 0) return;
    scheduleDebounce('switches:all', () => {
      for (const c of Array.from(clients)) {
        pushSwitchesForClient(c, false);
      }
    });
  }

  function broadcastEvent(eventName, dataObj) {
    if (closed || clients.size === 0 || !eventName) return 0;
    let sent = 0;
    for (const c of Array.from(clients)) {
      if (c.res.writableEnded || c.res.destroyed) {
        removeClient(c);
        continue;
      }
      if (writeSseEvent(c.res, eventName, dataObj)) {
        sent += 1;
      } else {
        removeClient(c);
      }
    }
    return sent;
  }

  function setOnTurnFinished(fn) {
    onTurnFinishedFn = typeof fn === 'function' ? fn : null;
  }

  function ensureSharedWatches() {
    if (closed) return;
    if (!unsubRuntime) {
      try {
        unsubRuntime = registerRuntimeListener(() => {
          notifyPendingSwitches();
        });
      } catch {
        unsubRuntime = null;
      }
    }
    if (!dbDirToken) {
      const dbPath = getDbPath();
      if (dbPath) {
        const dbBase = path.basename(dbPath).toLowerCase();
        dbDirToken = 'shared:db';
        acquireDirWatch(path.dirname(dbPath), dbDirToken, {
          matchFn: (fname) => !fname || fname.toLowerCase().startsWith(dbBase),
          onHit: () => {
            scheduleDbAllCheck();
          },
        }, () => {
          dbDirToken = null;
        });
      }
    }
    if (!runtimeDirToken) {
      const rtPath = getRuntimeFilePath();
      if (rtPath) {
        const rtBase = path.basename(rtPath).toLowerCase();
        runtimeDirToken = 'shared:runtime';
        acquireDirWatch(path.dirname(rtPath), runtimeDirToken, {
          matchFn: (fname) => !fname || fname.toLowerCase() === rtBase,
          onHit: () => {
            notifyPendingSwitches();
          },
        }, () => {
          runtimeDirToken = null;
        });
      }
    }
  }

  function teardownSharedWatchesIfEmpty() {
    if (clients.size > 0) return;
    if (dbDirToken) {
      const dbPath = getDbPath();
      if (dbPath) releaseDirWatch(path.dirname(dbPath), dbDirToken);
      dbDirToken = null;
    }
    if (runtimeDirToken) {
      const rtPath = getRuntimeFilePath();
      if (rtPath) releaseDirWatch(path.dirname(rtPath), runtimeDirToken);
      runtimeDirToken = null;
    }
    if (unsubRuntime) {
      try { unsubRuntime(); } catch { /* ignore */ }
      unsubRuntime = null;
    }
    for (const k of Array.from(debounceTimers.keys())) {
      clearDebounce(k);
    }
    lastSidebarPayload = null;
    lastSidebarDigest = '';
    lastDbStatSig = '';
    lastSidebarDbStatSig = '';
    lastSidebarAt = 0;
    lastDbAllFlushAt = 0;
    lastDbWatchActivityAt = 0;
    syncTimers();
  }

  function detachListener(emitter, event, fn) {
    if (!emitter || !fn) return;
    if (typeof emitter.off === 'function') emitter.off(event, fn);
    else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
  }

  function removeClient(client) {
    if (!client || client.closed) return;
    client.closed = true;
    clients.delete(client);
    if (client.onClose) {
      // 同步移除绑定在 req/res 上的 close/error 监听器，防止淘汰或关闭时泄漏。
      detachListener(client.req, 'close', client.onClose);
      detachListener(client.res, 'close', client.onClose);
      detachListener(client.res, 'error', client.onClose);
      client.onClose = null;
    }
    clearDebounce(`act:${client.id}`);
    if (client.transcriptDir) {
      releaseDirWatch(client.transcriptDir, client.transcriptRefToken);
      client.transcriptDir = '';
    }
    if (client.extraTranscriptWatches && client.extraTranscriptWatches.size > 0) {
      for (const rec of client.extraTranscriptWatches.values()) {
        releaseDirWatch(rec.dir, rec.refToken);
      }
      client.extraTranscriptWatches.clear();
    }
    try {
      if (!client.res.writableEnded && !client.res.destroyed) client.res.end();
    } catch { /* ignore */ }
    teardownSharedWatchesIfEmpty();
  }

  function subscribe(req, res, subOpts = {}) {
    if (closed) {
      try { res.writeHead(503); res.end('hub closed'); } catch { /* ignore */ }
      return null;
    }
    while (clients.size >= maxClients) {
      const oldest = clients.values().next().value;
      if (!oldest) break;
      removeClient(oldest);
    }

    if (typeof subOpts.applyCors === 'function') {
      subOpts.applyCors();
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') {
      try { res.flushHeaders(); } catch { /* ignore */ }
    }
    try {
      if (req && req.socket) {
        if (typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
        if (typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0);
      }
    } catch { /* ignore */ }
    try { res.write('retry: 3000\n\n'); } catch { /* ignore */ }

    const teamId = String(subOpts.teamId || '').trim();
    const conversationId = String(subOpts.conversationId || '').trim();
    const uiBusyVal = subOpts.uiBusy === true ? true : (subOpts.uiBusy === false ? false : null);
    const id = nextClientSeq++;
    const client = {
      id,
      req,
      res,
      teamId,
      effectiveTeamId: teamId,
      conversationId,
      uiBusyVal,
      uiBusy: Boolean(uiBusyVal === true),
      hasActivitySub: Boolean(teamId || conversationId),
      lastRunning: false,
      lastPhase: '',
      lastTeamBusy: false,
      lastStatSig: '',
      lastActivityDigest: '',
      lastSwitchesDigest: '',
      transcriptPath: '',
      transcriptDir: '',
      transcriptRefToken: `tr:${id}`,
      extraTranscriptWatches: new Map(),
      extraWatchSeq: 0,
      closed: false,
    };

    clients.add(client);
    ensureSharedWatches();
    syncTimers();

    const onClose = () => removeClient(client);
    client.onClose = onClose;
    if (req && typeof req.once === 'function') req.once('close', onClose);
    if (res && typeof res.once === 'function') {
      res.once('close', onClose);
      res.once('error', onClose);
    }

    if (client.hasActivitySub) {
      pushActivityForClient(client, true);
      if (client.closed) return null;
    }
    pushSwitchesForClient(client, true);
    if (client.closed) return null;
    const curInitDbSig = buildDbStatSig();
    const curInitSidebarSig = `${curInitDbSig}|${readGeneratingSig()}`;
    if (lastSidebarPayload && curInitSidebarSig === lastSidebarDbStatSig && (Date.now() - lastSidebarAt) < 2000) {
      if (writeSseEvent(client.res, 'sidebar-statuses', lastSidebarPayload) === false) {
        removeClient(client);
        return null;
      }
    } else {
      try {
        const sbInit = readSidebarStatuses();
        if (sbInit && typeof sbInit === 'object' && sbInit.ok !== false) {
          const nextInitDigest = stableDigest({
            teams: sbInit.teams || {},
            convs: sbInit.convs || {},
            memberEvents: sbInit.memberEvents || [],
          });
          const changedForPeers = Boolean(lastSidebarDigest && nextInitDigest !== lastSidebarDigest);
          lastSidebarPayload = sbInit;
          lastSidebarDigest = nextInitDigest;
          lastSidebarDbStatSig = curInitSidebarSig;
          lastSidebarAt = Date.now();
          lastDbStatSig = curInitDbSig;
          if (writeSseEvent(client.res, 'sidebar-statuses', sbInit) === false) {
            removeClient(client);
            return null;
          }
          if (changedForPeers) {
            for (const peer of Array.from(clients)) {
              if (peer !== client && !peer.closed && !peer.res.writableEnded && !peer.res.destroyed) {
                if (writeSseEvent(peer.res, 'sidebar-statuses', sbInit) === false) {
                  removeClient(peer);
                }
              }
            }
          }
        } else if (lastSidebarPayload) {
          if (writeSseEvent(client.res, 'sidebar-statuses', lastSidebarPayload) === false) {
            removeClient(client);
            return null;
          }
        }
      } catch {
        if (lastSidebarPayload) {
          if (writeSseEvent(client.res, 'sidebar-statuses', lastSidebarPayload) === false) {
            removeClient(client);
            return null;
          }
        }
      }
    }
    return client;
  }

  function getStats() {
    return {
      activeClients: clients.size,
      watchedDirs: dirWatchers.size,
      busyTimerActive: Boolean(busyFallbackTimer),
      teamIdleTimerActive: Boolean(teamIdleTimer),
      keepaliveActive: Boolean(keepaliveTimer),
    };
  }

  function closeAll() {
    closed = true;
    for (const c of Array.from(clients)) {
      removeClient(c);
    }
    for (const rec of dirWatchers.values()) {
      try { rec.watcher.close(); } catch { /* ignore */ }
    }
    dirWatchers.clear();
    if (unsubRuntime) {
      try { unsubRuntime(); } catch { /* ignore */ }
      unsubRuntime = null;
    }
    for (const k of Array.from(debounceTimers.keys())) {
      clearDebounce(k);
    }
    lastSidebarPayload = null;
    lastSidebarDigest = '';
    lastDbStatSig = '';
    lastSidebarDbStatSig = '';
    lastSidebarAt = 0;
    lastDbAllFlushAt = 0;
    lastDbWatchActivityAt = 0;
    syncTimers();
  }

  function notifyTeamRolesChanged() {
    try {
      const liveMod = require('./live-activity-reader');
      if (typeof liveMod.invalidateTeamRolesCaches === 'function') {
        liveMod.invalidateTeamRolesCaches();
      }
    } catch { /* ignore */ }
    if (closed || clients.size === 0) {
      lastSidebarPayload = null;
      lastSidebarDigest = '';
      return;
    }
    lastSidebarDigest = '';
    for (const c of Array.from(clients)) {
      if (c.hasActivitySub) {
        pushActivityForClient(c, true);
      }
    }
    pushSidebarStatusesToAll(true);
  }

  function updateClientBusy({ conversationId = '', teamId = '', uiBusy } = {}) {
    const cid = String(conversationId || '').trim();
    const tid = String(teamId || '').trim();
    const nextVal = uiBusy === true ? true : (uiBusy === false ? false : null);
    if (!cid && !tid) return { ok: true, updated: 0 };
    let updated = 0;
    for (const c of Array.from(clients)) {
      if (c.closed) continue;
      const match = cid
        ? (c.conversationId === cid || (!c.conversationId && tid && (c.teamId === tid || c.effectiveTeamId === tid)))
        : (tid && (c.teamId === tid || c.effectiveTeamId === tid));
      if (!match) continue;
      if (c.uiBusyVal !== nextVal || c.uiBusy !== Boolean(nextVal === true)) {
        c.uiBusyVal = nextVal;
        c.uiBusy = Boolean(nextVal === true);
        updated += 1;
        if (c.hasActivitySub) {
          pushActivityForClient(c, false);
        }
      }
    }
    if (updated > 0) syncTimers();
    return { ok: true, updated };
  }

  return {
    subscribe,
    updateClientBusy,
    notifyPendingSwitches,
    notifyTeamRolesChanged,
    broadcastEvent,
    setOnTurnFinished,
    getStats,
    closeAll,
  };
}

let defaultHubInstance = null;

function getDefaultHub() {
  if (!defaultHubInstance) {
    defaultHubInstance = createLiveEventsHub();
  }
  return defaultHubInstance;
}

module.exports = {
  createLiveEventsHub,
  getDefaultHub,
};
