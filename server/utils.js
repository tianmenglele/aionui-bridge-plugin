'use strict';
/**
 * Shared low-level helpers for aionui-bridge-plugin server modules.
 * Zero external dependencies.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SLEEP_WAIT_ARR = (typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object' && typeof Atomics.wait === 'function')
  ? new Int32Array(new SharedArrayBuffer(4))
  : null;

function syncBackoffMs(ms) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return;
  if (SLEEP_WAIT_ARR) {
    try {
      Atomics.wait(SLEEP_WAIT_ARR, 0, 0, waitMs);
      return;
    } catch { /* fall through */ }
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until) { /* sync pause fallback */ }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  let lastErr = null;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (
          process.platform === 'win32'
          && attempt < 6
          && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          syncBackoffMs(15 * attempt);
          continue;
        }
        break;
      }
    }
  } catch (err) {
    lastErr = err;
  }
  try {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  } catch { /* ignore cleanup error */ }
  if (lastErr) throw lastErr;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

module.exports = {
  readJsonSafe,
  writeJsonAtomic,
  escapeRegExp,
  sleep,
};
