'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GEN_RE = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})\][^\n]*?sidebar_generating_(on|off) \{ conversation_id: '([^']+)', source: '([^']+)' \}/;
const RESET_RE = /\[AionUi:ready\] start\b|\[AionUi\] before-quit|\[AionUi\] quit \(exitCode/;

const DEFAULT_MAX_ON_MS = 45 * 60 * 1000;
const DEFAULT_INITIAL_TAIL_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_DELTA_BYTES = 4 * 1024 * 1024;
const PREV_DAY_TAIL_BYTES = 1024 * 1024;

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

function defaultLogRoot() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'AionUi', 'logs');
}

function logPathForDate(root, d) {
  const dt = d instanceof Date ? d : new Date(d);
  const y = String(dt.getFullYear());
  const mo = pad2(dt.getMonth() + 1);
  const day = pad2(dt.getDate());
  return path.join(String(root || defaultLogRoot()), y, mo, day, `${y}-${mo}-${day}.log`);
}

function oldLogPathForDate(root, d) {
  const dt = d instanceof Date ? d : new Date(d);
  const y = String(dt.getFullYear());
  const mo = pad2(dt.getMonth() + 1);
  const day = pad2(dt.getDate());
  return path.join(String(root || defaultLogRoot()), y, mo, day, `${y}-${mo}-${day}.old.log`);
}

function readRangeSync(filePath, start, end) {
  const len = Math.max(0, end - start);
  if (len <= 0) return { buf: Buffer.alloc(0), bytesRead: 0 };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    return {
      buf: bytesRead === len ? buf : buf.subarray(0, bytesRead),
      bytesRead,
    };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseLineIntoMap(line, map) {
  if (!line) return;
  if (RESET_RE.test(line)) {
    map.clear();
    return;
  }
  const m = GEN_RE.exec(line);
  if (!m) return;
  const ts = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    Number(m[7]),
  ).getTime();
  const kind = m[8];
  const cid = String(m[9] || '').trim();
  if (!cid || !Number.isFinite(ts)) return;
  map.set(cid, { on: kind === 'on', at: ts });
}

function parseChunkLines(text, map, dropFirstLine) {
  if (!text) return;
  const lines = text.split('\n');
  const startIdx = dropFirstLine ? 1 : 0;
  for (let i = startIdx; i < lines.length; i += 1) {
    parseLineIntoMap(lines[i].replace(/\r$/, ''), map);
  }
}

function createGeneratingTracker(opts = {}) {
  const logRoot = opts.logRoot || defaultLogRoot();
  const maxOnMs = Number.isFinite(Number(opts.maxOnMs)) ? Math.max(1000, Number(opts.maxOnMs)) : DEFAULT_MAX_ON_MS;
  const initialTailBytes = Number.isFinite(Number(opts.initialTailBytes))
    ? Math.max(1024, Number(opts.initialTailBytes))
    : DEFAULT_INITIAL_TAIL_BYTES;
  const maxDeltaBytes = Number.isFinite(Number(opts.maxDeltaBytes))
    ? Math.max(1024, Number(opts.maxDeltaBytes))
    : DEFAULT_MAX_DELTA_BYTES;

  const state = {
    file: '',
    offset: 0,
    carry: Buffer.alloc(0),
    dropFirstLine: false,
    map: new Map(),
  };

  function seedFromFileTail(filePath, tailBytes, map) {
    try {
      const st = fs.statSync(filePath);
      if (!st || st.size <= 0) return;
      const start = Math.max(0, st.size - tailBytes);
      const { buf } = readRangeSync(filePath, start, st.size);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl >= 0) {
        parseChunkLines(buf.subarray(0, lastNl).toString('utf8'), map, start > 0);
      }
    } catch {
      // 日志不存在或不可读时跳过
    }
  }

  function seedFromPrevDay(nowMs) {
    const prevDate = new Date(nowMs);
    prevDate.setDate(prevDate.getDate() - 1);
    seedFromFileTail(logPathForDate(logRoot, prevDate), PREV_DAY_TAIL_BYTES, state.map);
  }

  function poll(now = Date.now()) {
    try {
      const nowMs = Number(now) || Date.now();
      const todayDate = new Date(nowMs);
      const todayFile = logPathForDate(logRoot, todayDate);
      const todayOldFile = oldLogPathForDate(logRoot, todayDate);
      let st;
      try {
        st = fs.statSync(todayFile);
      } catch {
        if (state.file !== todayFile) {
          state.file = todayFile;
          state.offset = 0;
          state.carry = Buffer.alloc(0);
          state.dropFirstLine = false;
          state.map.clear();
        }
        return { ids: new Set(), activeMap: new Map(), sig: '' };
      }

      if (state.file !== todayFile) {
        state.file = todayFile;
        state.map.clear();
        state.carry = Buffer.alloc(0);
        seedFromPrevDay(nowMs);
        seedFromFileTail(todayOldFile, initialTailBytes, state.map);
        state.offset = Math.max(0, st.size - initialTailBytes);
        state.dropFirstLine = state.offset > 0;
      }

      if (st.size < state.offset) {
        // 10MB 切分：先补读 .old.log 末尾尚未消费的字节，保留已有 map（仅遇到 RESET_RE 才清空）
        try {
          const oldSt = fs.statSync(todayOldFile);
          if (oldSt && oldSt.size > state.offset) {
            const readStart = (oldSt.size - state.offset) > maxDeltaBytes
              ? (oldSt.size - maxDeltaBytes)
              : state.offset;
            const dropFirst = readStart > state.offset ? true : state.dropFirstLine;
            const carryBase = readStart > state.offset ? Buffer.alloc(0) : state.carry;
            const { buf, bytesRead } = readRangeSync(todayOldFile, readStart, oldSt.size);
            if (bytesRead > 0) {
              const combined = carryBase.length ? Buffer.concat([carryBase, buf]) : buf;
              const lastNl = combined.lastIndexOf(0x0a);
              if (lastNl >= 0) {
                parseChunkLines(combined.subarray(0, lastNl).toString('utf8'), state.map, dropFirst);
              } else {
                parseChunkLines(combined.toString('utf8'), state.map, dropFirst);
              }
            }
          }
        } catch {
          // .old.log 不存在或不可读时保留当前状态，直接切到新文件头部
        }
        state.offset = 0;
        state.carry = Buffer.alloc(0);
        state.dropFirstLine = false;
      } else if ((st.size - state.offset) > maxDeltaBytes) {
        state.offset = st.size - maxDeltaBytes;
        state.carry = Buffer.alloc(0);
        state.dropFirstLine = state.offset > 0;
      }

      if (st.size > state.offset) {
        const { buf, bytesRead } = readRangeSync(todayFile, state.offset, st.size);
        state.offset += bytesRead;
        if (bytesRead > 0) {
          const combined = state.carry.length ? Buffer.concat([state.carry, buf]) : buf;
          const lastNl = combined.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const completeText = combined.subarray(0, lastNl).toString('utf8');
            state.carry = Buffer.from(combined.subarray(lastNl + 1));
            parseChunkLines(completeText, state.map, state.dropFirstLine);
            state.dropFirstLine = false;
          } else {
            state.carry = Buffer.from(combined);
          }
        }
      }

      const pruneAgeMs = Math.max(maxOnMs * 2, 2 * 3600 * 1000);
      const ids = new Set();
      const activeMap = new Map();
      for (const [cid, rec] of state.map.entries()) {
        if (!rec || !Number.isFinite(rec.at) || (nowMs - rec.at) > pruneAgeMs) {
          state.map.delete(cid);
          continue;
        }
        if (rec.on === true && (nowMs - rec.at) <= maxOnMs) {
          ids.add(cid);
          activeMap.set(cid, rec.at);
        }
      }
      const sig = Array.from(ids).sort().join(',');
      return { ids, activeMap, sig };
    } catch {
      return { ids: new Set(), activeMap: new Map(), sig: '' };
    }
  }

  return { poll };
}

let defaultTracker = null;

function getDefaultTracker() {
  if (!defaultTracker) {
    defaultTracker = createGeneratingTracker();
  }
  return defaultTracker;
}

function readGeneratingConversationIds(now) {
  return getDefaultTracker().poll(now).ids;
}

function readGeneratingConversationMap(now) {
  return getDefaultTracker().poll(now).activeMap;
}

module.exports = {
  createGeneratingTracker,
  logPathForDate,
  oldLogPathForDate,
  defaultLogRoot,
  getDefaultTracker,
  readGeneratingConversationIds,
  readGeneratingConversationMap,
};
