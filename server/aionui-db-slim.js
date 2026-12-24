'use strict';
/**
 * AionUi 本地 SQLite 数据库（aionui-backend.db）安全瘦身工具：
 * 1. 仅裁剪历史工具调用（acp_tool_call / tool_call）中的冗余副本、内嵌 base64 大图与超长旧日志；
 * 2. 绝不删除任何消息行，绝不触碰 text/thinking 正文、最近 N 条工具调用、进行中任务及 teams/tasks/mailbox；
 * 3. 执行前强制完整备份 + 大小校验，事务提交后执行 PRAGMA integrity_check 与 VACUUM，校验失败自动回滚。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const hostBridge = require('./host-bridge');
const aionuiAdapter = require('./team-roles-aionui-adapter');

const DEFAULT_OPTS = {
  minRowBytes: 2560,
  maxTextBytes: 3072,
  base64Threshold: 4096,
  minSavingBytes: 512,
  keepRecentPerConv: 15,
  maxBackups: 2,
};

const DATA_URI_IMAGE_RE = /data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]{4096,})/g;
const OUTPUT_KEYS = ['raw_output', 'rawOutput', 'content', 'output', 'result'];

function statSizeSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? Number(st.size || 0) : 0;
  } catch {
    return 0;
  }
}

function defaultBackupDir(opts = {}) {
  if (opts.backupDir) return path.resolve(opts.backupDir);
  return path.join(hostBridge.resolveDataHome(opts), 'backups', 'aionui-db');
}

function listExistingBackups(backupDir) {
  try {
    if (!backupDir || !fs.existsSync(backupDir)) return [];
    const entries = fs.readdirSync(backupDir, { withFileTypes: true });
    const out = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.db.bak')) continue;
      const fullPath = path.join(backupDir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        out.push({
          name: ent.name,
          path: fullPath,
          sizeBytes: Number(st.size || 0),
          sizeMb: Number(((st.size || 0) / 1048576).toFixed(1)),
          mtimeMs: Number(st.mtimeMs || 0),
        });
      } catch { /* ignore */ }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return out;
  } catch {
    return [];
  }
}

function formatImagePlaceholder(mediaType, b64Len) {
  const approxKb = Math.max(1, Math.round((Number(b64Len) || 0) * 0.75 / 1024));
  const mt = String(mediaType || 'image').trim() || 'image';
  return `[已瘦身归档：历史工具内嵌图片 ${mt}，原约 ${approxKb} KB]`;
}

function truncateLongText(str, maxTextBytes) {
  const rawBytes = Buffer.byteLength(str, 'utf8');
  if (rawBytes <= maxTextBytes || str.length <= 2800) return { text: str, saved: 0 };
  const approxKb = Math.max(1, Math.round(rawBytes / 1024));
  const marker = `\n... [已瘦身截断：原历史工具输出约 ${approxKb} KB，对话正文与文件路径完整保留] ...\n`;
  const next = `${str.slice(0, 2048)}${marker}${str.slice(-512)}`;
  const nextBytes = Buffer.byteLength(next, 'utf8');
  if (nextBytes >= rawBytes - 256) return { text: str, saved: 0 };
  return { text: next, saved: rawBytes - nextBytes };
}

function slimOutputValue(val, opts, stats) {
  const maxTextBytes = opts.maxTextBytes;
  const base64Threshold = opts.base64Threshold;

  if (typeof val === 'string') {
    let cur = val;
    cur = cur.replace(DATA_URI_IMAGE_RE, (_m, subType, b64) => {
      const approxKb = Math.max(1, Math.round(b64.length * 0.75 / 1024));
      stats.base64Bytes += b64.length;
      return `[已瘦身归档：历史内嵌 ${subType} 大图，原约 ${approxKb} KB]`;
    });
    const tr = truncateLongText(cur, maxTextBytes);
    if (tr.saved > 0) {
      stats.bigTextBytes += tr.saved;
      cur = tr.text;
    }
    return cur;
  }

  if (Array.isArray(val)) {
    const out = new Array(val.length);
    for (let i = 0; i < val.length; i += 1) {
      out[i] = slimOutputValue(val[i], opts, stats);
    }
    return out;
  }

  if (val && typeof val === 'object') {
    if (
      val.type === 'image'
      && val.source
      && typeof val.source === 'object'
      && val.source.type === 'base64'
      && typeof val.source.data === 'string'
      && val.source.data.length > base64Threshold
    ) {
      stats.base64Bytes += val.source.data.length;
      return {
        type: 'text',
        text: formatImagePlaceholder(val.source.media_type, val.source.data.length),
      };
    }

    if (
      val.type === 'image'
      && typeof val.data === 'string'
      && val.data.length > base64Threshold
    ) {
      stats.base64Bytes += val.data.length;
      return {
        type: 'text',
        text: formatImagePlaceholder(val.mimeType || val.media_type, val.data.length),
      };
    }

    const out = {};
    for (const k of Object.keys(val)) {
      if (k === 'path' || k === 'saved_path' || k === 'mime_type' || k === 'file_path') {
        out[k] = val[k];
      } else {
        out[k] = slimOutputValue(val[k], opts, stats);
      }
    }
    return out;
  }

  return val;
}

function hasNonEmptyContentEntry(contentArr) {
  if (!Array.isArray(contentArr) || contentArr.length === 0) return false;
  for (const item of contentArr) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) return true;
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    let hasKnownEmptyField = false;
    for (const key of ['text', 'content', 'output']) {
      if (!Object.prototype.hasOwnProperty.call(item, key)) continue;
      const v = item[key];
      if (typeof v === 'string') {
        if (v.trim().length > 0) return true;
        hasKnownEmptyField = true;
      } else if (v && typeof v === 'object') {
        if (typeof v.text === 'string') {
          if (v.text.trim().length > 0) return true;
          hasKnownEmptyField = true;
        } else {
          try {
            if (Buffer.byteLength(JSON.stringify(v), 'utf8') >= 10) return true;
          } catch { /* ignore */ }
        }
      }
    }
    if (!hasKnownEmptyField) {
      try {
        if (Buffer.byteLength(JSON.stringify(item), 'utf8') >= 10) return true;
      } catch { /* ignore */ }
    }
  }
  return false;
}

/**
 * 纯函数：安全裁剪单条工具消息的冗余副本与超大输出负载，不改变对话标识、输入参数与路径字段。
 */
function slimToolMessageJson(rawContent, opts = {}) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) return { changed: false };
  const s = rawContent.trim();
  if (s[0] !== '{') return { changed: false };

  let obj;
  try {
    obj = JSON.parse(rawContent);
  } catch {
    return { changed: false };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { changed: false };

  const statusVal = String((obj.update && obj.update.status) || obj.status || '').toLowerCase();
  if (statusVal === 'running' || statusVal === 'pending' || statusVal === 'in_progress') {
    return { changed: false };
  }

  const resolvedOpts = {
    maxTextBytes: Math.max(2048, Number(opts.maxTextBytes) || DEFAULT_OPTS.maxTextBytes),
    base64Threshold: Math.max(1024, Number(opts.base64Threshold) || DEFAULT_OPTS.base64Threshold),
    minSavingBytes: Math.max(256, Number(opts.minSavingBytes) || DEFAULT_OPTS.minSavingBytes),
  };
  const stats = { dupMetaBytes: 0, base64Bytes: 0, bigTextBytes: 0 };

  // 步骤 A：清理 _meta.claudeCode.toolResponse 与 update._meta.claudeCode.toolResponse 重复副本（AionUi 前端完全不读取该字段）
  const metaHolders = [obj];
  if (obj.update && typeof obj.update === 'object' && !Array.isArray(obj.update)) {
    metaHolders.push(obj.update);
  }
  for (const holder of metaHolders) {
    if (
      holder._meta
      && typeof holder._meta === 'object'
      && !Array.isArray(holder._meta)
      && holder._meta.claudeCode
      && typeof holder._meta.claudeCode === 'object'
      && !Array.isArray(holder._meta.claudeCode)
      && Object.prototype.hasOwnProperty.call(holder._meta.claudeCode, 'toolResponse')
    ) {
      try {
        stats.dupMetaBytes += Buffer.byteLength(JSON.stringify(holder._meta.claudeCode.toolResponse), 'utf8');
      } catch { /* ignore */ }
      delete holder._meta.claudeCode.toolResponse;
      holder._meta.claudeCode._cbSlimmed = true;
    }
  }

  // 步骤 A2：当 update.content 已包含非空结果时，无损去重重复的 raw_output / rawOutput（保留短路径字段）
  if (
    obj.update
    && typeof obj.update === 'object'
    && !Array.isArray(obj.update)
    && Array.isArray(obj.update.content)
    && obj.update.content.length > 0
    && hasNonEmptyContentEntry(obj.update.content)
  ) {
    for (const k of ['raw_output', 'rawOutput']) {
      if (!Object.prototype.hasOwnProperty.call(obj.update, k)) continue;
      const val = obj.update[k];
      if (val === null || val === undefined) continue;
      let rawLen = 0;
      try {
        rawLen = Buffer.byteLength(JSON.stringify(val), 'utf8');
      } catch {
        rawLen = 0;
      }
      if (rawLen < 512) continue;

      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const kept = {};
        let hasPath = false;
        for (const pk of ['saved_path', 'file_path', 'path']) {
          if (typeof val[pk] === 'string' && val[pk].trim().length > 0) {
            kept[pk] = val[pk];
            hasPath = true;
          }
        }
        if (hasPath) {
          kept._cbRawOutDedup = true;
          obj.update[k] = kept;
          let keptLen = 0;
          try {
            keptLen = Buffer.byteLength(JSON.stringify(kept), 'utf8');
          } catch { /* ignore */ }
          stats.dupMetaBytes += Math.max(0, rawLen - keptLen);
          continue;
        }
      }

      delete obj.update[k];
      obj.update._cbRawOutDedup = true;
      stats.dupMetaBytes += rawLen;
    }
  }

  // 步骤 B & C：仅处理输出字段（严格保留 raw_input / rawInput / args / input / saved_path）
  if (obj.update && typeof obj.update === 'object' && !Array.isArray(obj.update)) {
    for (const k of OUTPUT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj.update, k) && obj.update[k] !== undefined) {
        obj.update[k] = slimOutputValue(obj.update[k], resolvedOpts, stats);
      }
    }
  }
  for (const k of ['output', 'result', 'raw_output', 'rawOutput']) {
    if (Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined) {
      obj[k] = slimOutputValue(obj[k], resolvedOpts, stats);
    }
  }

  const nextStr = JSON.stringify(obj);
  const oldBytes = Buffer.byteLength(rawContent, 'utf8');
  const newBytes = Buffer.byteLength(nextStr, 'utf8');
  const savedBytes = oldBytes - newBytes;
  if (savedBytes < resolvedOpts.minSavingBytes) {
    return { changed: false };
  }

  return {
    changed: true,
    content: nextStr,
    oldBytes,
    newBytes,
    savedBytes,
    dupMetaBytes: stats.dupMetaBytes,
    base64Bytes: stats.base64Bytes,
    bigTextBytes: stats.bigTextBytes,
  };
}

function collectProtectedRecentIds(db, keepRecentPerConv) {
  const keepN = Math.max(0, Number(keepRecentPerConv) || 0);
  const protectedIds = new Set();
  if (keepN <= 0) return protectedIds;
  const rows = db.prepare(`
    SELECT id FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at DESC, id DESC) AS rn
      FROM messages
      WHERE type IN ('acp_tool_call', 'tool_call')
    ) WHERE rn <= ?
  `).all(keepN);
  for (const r of rows) {
    if (r && r.id != null) protectedIds.add(String(r.id));
  }
  return protectedIds;
}

function defaultProcessSnapshot() {
  if (process.platform !== 'win32') return { aionUi: false, aionCore: false };
  try {
    const r = spawnSync('tasklist', ['/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const out = String((r && r.stdout) || '');
    return {
      aionUi: /(?:^|\r?\n)AionUi\.exe\b/i.test(out),
      aionCore: /(?:^|\r?\n)aioncore\.exe\b/i.test(out),
    };
  } catch {
    return { aionUi: false, aionCore: false };
  }
}

const SLEEP_WAIT_ARR = (typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object' && typeof Atomics.wait === 'function')
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function sleepSync(ms) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return;
  if (SLEEP_WAIT_ARR) {
    try {
      Atomics.wait(SLEEP_WAIT_ARR, 0, 0, waitMs);
      return;
    } catch { /* fall through to busy wait */ }
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) { /* sync pause fallback */ }
}

/**
 * 平滑关闭 AionUi 主程序并确保子后端 aioncore.exe 释放数据库文件锁。
 */
function stopAionUiAndCore(opts = {}) {
  const probe = typeof opts.isRunningImpl === 'function' ? opts.isRunningImpl : defaultProcessSnapshot;
  const first = probe();
  if (!first || (!first.aionUi && !first.aionCore)) {
    return { wasRunning: false, closedCleanly: true };
  }

  if (typeof opts.stopImpl === 'function') {
    opts.stopImpl(first);
    return { wasRunning: true, closedCleanly: true };
  }
  if (process.platform !== 'win32') {
    return { wasRunning: false, closedCleanly: true };
  }

  if (first.aionUi) {
    try {
      spawnSync('taskkill', ['/IM', 'AionUi.exe'], { windowsHide: true, timeout: 8000, stdio: 'ignore' });
    } catch { /* ignore */ }
  }

  let uiGoneAt = first.aionUi ? 0 : Date.now();
  let killedCore = false;
  const deadline = Date.now() + 9000;
  while (Date.now() < deadline) {
    const snap = probe();
    if (!snap.aionUi && !snap.aionCore) {
      return { wasRunning: true, closedCleanly: !killedCore };
    }
    if (!snap.aionUi && !uiGoneAt) uiGoneAt = Date.now();
    if (snap.aionUi && (deadline - Date.now()) < 1500) {
      try {
        spawnSync('taskkill', ['/F', '/IM', 'AionUi.exe'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      } catch { /* ignore */ }
    }
    if (!snap.aionUi && snap.aionCore && uiGoneAt && (Date.now() - uiGoneAt) > 2000 && !killedCore) {
      killedCore = true;
      try {
        spawnSync('taskkill', ['/F', '/IM', 'aioncore.exe'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      } catch { /* ignore */ }
    }
    sleepSync(200);
  }

  try {
    spawnSync('taskkill', ['/F', '/IM', 'AionUi.exe'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    spawnSync('taskkill', ['/F', '/IM', 'aioncore.exe'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
  } catch { /* ignore */ }
  sleepSync(400);
  const after = probe();
  return { wasRunning: true, closedCleanly: !after.aionUi && !after.aionCore };
}

/**
 * 严格只读：精确预估 AionUi 数据库可安全瘦身空间。
 */
function inspectAionUiDbSlim(opts = {}) {
  const dbPath = aionuiAdapter.defaultAionUiDbPath(opts);
  const backupDir = defaultBackupDir(opts);
  const backups = listExistingBackups(backupDir);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      available: false,
      dbPath,
      dbFileBytes: 0,
      dbFileMb: 0,
      candidateRows: 0,
      slimableRows: 0,
      protectedRecentRows: 0,
      reclaimableBytes: 0,
      reclaimableMb: 0,
      estimatedAfterMb: 0,
      dupMetaMb: 0,
      base64Mb: 0,
      bigTextMb: 0,
      backupDir,
      backups,
    };
  }

  const minRowBytes = Math.max(2048, Number(opts.minRowBytes) || DEFAULT_OPTS.minRowBytes);
  const keepRecent = opts.keepRecentPerConv !== undefined ? Number(opts.keepRecentPerConv) : DEFAULT_OPTS.keepRecentPerConv;
  const dbFileBytes = statSizeSafe(dbPath) + statSizeSafe(`${dbPath}-wal`) + statSizeSafe(`${dbPath}-shm`);
  const dbFileMb = Number((dbFileBytes / 1048576).toFixed(1));

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasMessagesTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
    if (!hasMessagesTable) {
      return {
        ok: true,
        available: true,
        dbPath,
        dbFileBytes,
        dbFileMb,
        candidateRows: 0,
        slimableRows: 0,
        protectedRecentRows: 0,
        reclaimableBytes: 0,
        reclaimableMb: 0,
        estimatedAfterMb: dbFileMb,
        dupMetaMb: 0,
        base64Mb: 0,
        bigTextMb: 0,
        freelistMb: 0,
        backupDir,
        backups,
      };
    }
    const protectedIds = collectProtectedRecentIds(db, keepRecent);
    const stmt = db.prepare(`
      SELECT id, content FROM messages
      WHERE type IN ('acp_tool_call', 'tool_call')
        AND LENGTH(CAST(content AS BLOB)) > ?
    `);

    let candidateRows = 0;
    let slimableRows = 0;
    let protectedSkipped = 0;
    let reclaimableBytes = 0;
    let dupMetaBytes = 0;
    let base64Bytes = 0;
    let bigTextBytes = 0;

    for (const row of stmt.iterate(minRowBytes)) {
      candidateRows += 1;
      if (protectedIds.has(String(row.id))) {
        protectedSkipped += 1;
        continue;
      }
      const res = slimToolMessageJson(row.content, opts);
      if (!res.changed) continue;
      slimableRows += 1;
      reclaimableBytes += res.savedBytes;
      dupMetaBytes += res.dupMetaBytes;
      base64Bytes += res.base64Bytes;
      bigTextBytes += res.bigTextBytes;
    }

    let freelistBytes = 0;
    try {
      const pc = db.prepare('PRAGMA page_size').get();
      const fc = db.prepare('PRAGMA freelist_count').get();
      freelistBytes = Number((pc && pc.page_size) || 0) * Number((fc && fc.freelist_count) || 0);
    } catch { /* ignore */ }

    const totalReclaimable = reclaimableBytes + freelistBytes;
    const reclaimableMb = Number((totalReclaimable / 1048576).toFixed(1));
    const estimatedAfterMb = Number(Math.max(1, (dbFileBytes - totalReclaimable) / 1048576).toFixed(1));

    return {
      ok: true,
      available: true,
      dbPath,
      dbFileBytes,
      dbFileMb,
      candidateRows,
      slimableRows,
      protectedRecentRows: protectedSkipped,
      reclaimableBytes: totalReclaimable,
      reclaimableMb,
      estimatedAfterMb,
      dupMetaMb: Number((dupMetaBytes / 1048576).toFixed(1)),
      base64Mb: Number((base64Bytes / 1048576).toFixed(1)),
      bigTextMb: Number((bigTextBytes / 1048576).toFixed(1)),
      freelistMb: Number((freelistBytes / 1048576).toFixed(1)),
      backupDir,
      backups,
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      dbPath,
      dbFileBytes,
      dbFileMb,
      error: err && err.message ? String(err.message) : String(err),
      backupDir,
      backups,
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function makeBackupTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function pruneOldBackups(backupDir, maxKeep) {
  const list = listExistingBackups(backupDir);
  const keep = Math.max(1, Number(maxKeep) || DEFAULT_OPTS.maxBackups);
  for (let i = keep; i < list.length; i += 1) {
    const p = list[i].path;
    try { fs.unlinkSync(p); } catch { /* ignore */ }
    for (const suf of ['-wal', '-shm']) {
      try { if (fs.existsSync(p + suf)) fs.unlinkSync(p + suf); } catch { /* ignore */ }
    }
  }
}

function restoreBackupFiles(backupPath, dbPath) {
  fs.copyFileSync(backupPath, dbPath);
  for (const suf of ['-wal', '-shm']) {
    const bakSide = backupPath + suf;
    const dstSide = dbPath + suf;
    if (fs.existsSync(bakSide)) {
      fs.copyFileSync(bakSide, dstSide);
    } else if (fs.existsSync(dstSide)) {
      try { fs.unlinkSync(dstSide); } catch { /* ignore */ }
    }
  }
}

function checkRecentBusyConversation(dbPath, opts = {}) {
  const shouldCheckGen = opts.checkGeneratingLog === true || (opts.checkGeneratingLog !== false && !opts.aionUiDbPath);
  if (shouldCheckGen) {
    try {
      const genIds = require('./aionui-generating-log').readGeneratingConversationIds();
      if (genIds && genIds.size > 0) return true;
    } catch { /* ignore */ }
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT MAX(created_at) AS last_at FROM messages').get();
    const lastAt = Number((row && row.last_at) || 0);
    if (!lastAt) return false;
    const ageMs = Date.now() - lastAt;
    return ageMs >= 0 && ageMs < 8000;
  } catch {
    return false;
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

/**
 * 执行一次完整的备份 -> 事务裁剪 -> integrity_check -> VACUUM 数据库安全瘦身。
 */
function runAionUiDbSlim(opts = {}) {
  const startedAt = Date.now();
  const dbPath = aionuiAdapter.defaultAionUiDbPath(opts);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, error: '未找到 AionUi 本地数据库', dbPath };
  }

  const probe = typeof opts.isRunningImpl === 'function' ? opts.isRunningImpl : defaultProcessSnapshot;
  const procBefore = probe();
  const running = Boolean(procBefore && (procBefore.aionUi || procBefore.aionCore));
  if (running && opts.allowRestart !== true) {
    return {
      ok: false,
      needsRestart: true,
      dbPath,
      error: 'AionUi 正在运行并占用数据库，请允许自动重启或先关闭 AionUi 后再瘦身',
    };
  }
  if (running && opts.force !== true && checkRecentBusyConversation(dbPath, opts)) {
    return {
      ok: false,
      busy: true,
      dbPath,
      error: '检测到 AionUi 正在进行对话，请等当前回复完成后再执行瘦身',
    };
  }

  const beforeBytes = statSizeSafe(dbPath) + statSizeSafe(`${dbPath}-wal`) + statSizeSafe(`${dbPath}-shm`);
  const beforeMb = Number((beforeBytes / 1048576).toFixed(1));
  let wasRunning = false;
  if (running) {
    const stopRes = stopAionUiAndCore(opts);
    wasRunning = Boolean(stopRes && stopRes.wasRunning);
  }

  const startAionUiBack = () => {
    if (!wasRunning) return;
    try {
      if (typeof opts.startImpl === 'function') {
        opts.startImpl();
        return;
      }
      hostBridge.openAionUi();
    } catch { /* ignore */ }
  };

  const backupDir = defaultBackupDir(opts);
  let backupPath = '';
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    backupPath = path.join(backupDir, `aionui-backend.${makeBackupTimestamp()}.db.bak`);
    const origMainBytes = statSizeSafe(dbPath);
    fs.copyFileSync(dbPath, backupPath);
    if (statSizeSafe(backupPath) !== origMainBytes) {
      throw new Error('数据库备份大小校验不一致，已中止瘦身');
    }
    for (const suf of ['-wal', '-shm']) {
      if (statSizeSafe(dbPath + suf) > 0) {
        fs.copyFileSync(dbPath + suf, backupPath + suf);
      }
    }
    pruneOldBackups(backupDir, opts.maxBackups);
  } catch (err) {
    startAionUiBack();
    return {
      ok: false,
      dbPath,
      backupPath,
      restarted: wasRunning,
      error: `写前备份失败：${err && err.message ? err.message : String(err)}`,
    };
  }

  const minRowBytes = Math.max(2048, Number(opts.minRowBytes) || DEFAULT_OPTS.minRowBytes);
  const keepRecent = opts.keepRecentPerConv !== undefined ? Number(opts.keepRecentPerConv) : DEFAULT_OPTS.keepRecentPerConv;

  let db = null;
  let slimmedRows = 0;
  let skippedRows = 0;
  let logicalSavedBytes = 0;
  let integrityOk = false;

  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 8000;');
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }

    const hasMessagesTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
    const protectedIds = hasMessagesTable ? collectProtectedRecentIds(db, keepRecent) : new Set();
    if (hasMessagesTable) {
      const selectStmt = db.prepare(`
        SELECT id, content FROM messages
        WHERE type IN ('acp_tool_call', 'tool_call')
          AND LENGTH(CAST(content AS BLOB)) > ?
      `);
      const updateStmt = db.prepare('UPDATE messages SET content = ? WHERE id = ?');
      const BATCH_SIZE = 200;
      let batch = [];
      const flushBatch = () => {
        if (!batch.length) return;
        db.exec('BEGIN IMMEDIATE;');
        try {
          for (const item of batch) {
            updateStmt.run(item.content, item.id);
            slimmedRows += 1;
            logicalSavedBytes += item.savedBytes;
          }
          db.exec('COMMIT;');
        } catch (txErr) {
          try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
          throw txErr;
        }
        batch = [];
      };
      for (const row of selectStmt.iterate(minRowBytes)) {
        if (protectedIds.has(String(row.id))) {
          skippedRows += 1;
          continue;
        }
        const res = slimToolMessageJson(row.content, opts);
        if (!res.changed) {
          skippedRows += 1;
          continue;
        }
        batch.push({ id: row.id, content: res.content, savedBytes: res.savedBytes });
        if (batch.length >= BATCH_SIZE) flushBatch();
      }
      flushBatch();
    }

    const chk = db.prepare('PRAGMA integrity_check;').get();
    const chkVal = chk ? String(Object.values(chk)[0] || '').toLowerCase() : '';
    if (chkVal !== 'ok') {
      try { db.close(); } catch { /* ignore */ }
      db = null;
      restoreBackupFiles(backupPath, dbPath);
      startAionUiBack();
      return {
        ok: false,
        restored: true,
        backupPath,
        restarted: wasRunning,
        error: `数据库完整性校验未通过 (${chkVal})，已自动从备份恢复原库`,
      };
    }
    integrityOk = true;

    let freelistPages = 0;
    try {
      const fc = db.prepare('PRAGMA freelist_count;').get();
      freelistPages = Number((fc && fc.freelist_count) || 0);
    } catch { /* ignore */ }

    if (slimmedRows > 0 || freelistPages > 128) {
      db.exec('VACUUM;');
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
    }

    db.close();
    db = null;

    const afterBytes = statSizeSafe(dbPath) + statSizeSafe(`${dbPath}-wal`) + statSizeSafe(`${dbPath}-shm`);
    const afterMb = Number((afterBytes / 1048576).toFixed(1));
    const freedBytes = Math.max(0, beforeBytes - afterBytes);
    const freedMb = Number((freedBytes / 1048576).toFixed(1));

    startAionUiBack();

    return {
      ok: true,
      dbPath,
      beforeBytes,
      beforeMb,
      afterBytes,
      afterMb,
      freedBytes,
      freedMb,
      logicalSavedMb: Number((logicalSavedBytes / 1048576).toFixed(1)),
      slimmedRows,
      skippedRows,
      backupPath,
      integrityOk,
      restarted: wasRunning,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    try {
      if (backupPath && fs.existsSync(backupPath)) restoreBackupFiles(backupPath, dbPath);
    } catch { /* ignore */ }
    startAionUiBack();
    return {
      ok: false,
      restored: Boolean(backupPath && fs.existsSync(backupPath)),
      dbPath,
      backupPath,
      restarted: wasRunning,
      error: err && err.message ? String(err.message) : String(err),
    };
  }
}

let _inspectInflight = null;
let _runInflight = null;

function runWorkerAction(action, opts = {}) {
  const safeData = { action };
  for (const k of [
    'aionUiDbPath', 'appDataDir', 'homedir', 'backupDir',
    'minRowBytes', 'maxTextBytes', 'base64Threshold', 'minSavingBytes',
    'keepRecentPerConv', 'maxBackups', 'allowRestart', 'force',
  ]) {
    if (opts[k] !== undefined) safeData[k] = opts[k];
  }
  const timeoutMs = action === 'run' ? 240000 : 60000;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let worker = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    try {
      worker = new Worker(path.join(__dirname, 'aionui-db-slim-worker.js'), { workerData: safeData });
      worker.unref();
      timer = setTimeout(() => {
        try { worker.terminate(); } catch { /* ignore */ }
        if (action === 'run' && opts.allowRestart !== false) {
          try {
            const snap = defaultProcessSnapshot();
            if (!snap || !snap.aionUi) {
              hostBridge.openAionUi();
            }
          } catch { /* ignore */ }
        }
        finish({ ok: false, error: `db_slim_worker_timeout_${action}` });
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      worker.on('message', (msg) => {
        if (msg && msg.ok && msg.result) finish(msg.result);
        else finish({ ok: false, error: (msg && msg.error) || `db_slim_worker_failed_${action}` });
      });
      worker.on('error', (err) => {
        finish({ ok: false, error: err && err.message ? String(err.message) : String(err) });
      });
      worker.on('exit', (code) => {
        if (!settled) finish({ ok: false, error: `db_slim_worker_exit_${code}` });
      });
    } catch (err) {
      finish({ ok: false, error: err && err.message ? String(err.message) : String(err) });
    }
  });
}

function inspectAionUiDbSlimAsync(opts = {}) {
  if (_inspectInflight) return _inspectInflight;
  _inspectInflight = runWorkerAction('inspect', opts).finally(() => {
    _inspectInflight = null;
  });
  return _inspectInflight;
}

function runAionUiDbSlimAsync(opts = {}) {
  if (_runInflight) {
    return Promise.resolve({ ok: false, busy: true, error: '已有数据库瘦身任务正在执行，请稍候' });
  }
  _runInflight = runWorkerAction('run', opts).finally(() => {
    _runInflight = null;
  });
  return _runInflight;
}

module.exports = {
  DEFAULT_OPTS,
  defaultBackupDir,
  slimToolMessageJson,
  stopAionUiAndCore,
  inspectAionUiDbSlim,
  runAionUiDbSlim,
  inspectAionUiDbSlimAsync,
  runAionUiDbSlimAsync,
};
