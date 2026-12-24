'use strict';
/**
 * Host bridge adapter for aionui-bridge-plugin.
 *
 * When mounted inside ClaudeBridge, all host dependencies are injected via
 * setHostContext(). When running standalone (e.g. via bin/plugin-server.js),
 * every method falls back cleanly without requiring ClaudeBridge files.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { readJsonSafe, writeJsonAtomic } = require('./utils');

let hostCtx = {};

function setHostContext(ctx) {
  hostCtx = ctx && typeof ctx === 'object' ? { ...ctx } : {};
}

function getHostContext() {
  return hostCtx;
}

function resolveDataHome(opts = {}) {
  if (opts && opts.dataHome) return path.resolve(String(opts.dataHome));
  if (hostCtx.cfg && typeof hostCtx.cfg.resolveDataHome === 'function') {
    return path.resolve(String(hostCtx.cfg.resolveDataHome()));
  }
  if (hostCtx.cfg && hostCtx.cfg.TAKT_HOME) {
    return path.resolve(String(hostCtx.cfg.TAKT_HOME));
  }
  const explicit = String(process.env.CLAUDEBRIDGE_HOME || process.env.TAKT_HOME || '').trim();
  if (explicit) return path.resolve(explicit);
  const home = os.homedir();
  const legacy = path.join(home, '.takt-ai');
  const modern = path.join(home, '.claudebridge');
  if (fs.existsSync(legacy) && !fs.existsSync(modern)) return legacy;
  return modern;
}

function loadUiPrefs() {
  if (hostCtx.uiPrefs && typeof hostCtx.uiPrefs.load === 'function') {
    return hostCtx.uiPrefs.load();
  }
  return readJsonSafe(path.join(resolveDataHome(), 'ui-prefs.json'), {}) || {};
}

function saveUiPrefs(patch) {
  if (hostCtx.uiPrefs && typeof hostCtx.uiPrefs.save === 'function') {
    return hostCtx.uiPrefs.save(patch);
  }
  const prefsPath = path.join(resolveDataHome(), 'ui-prefs.json');
  const cur = readJsonSafe(prefsPath, {}) || {};
  const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) };
  writeJsonAtomic(prefsPath, next);
  return next;
}

function getAionUiMediaToken() {
  if (hostCtx.mediaAuth && typeof hostCtx.mediaAuth.getAionUiMediaToken === 'function') {
    return hostCtx.mediaAuth.getAionUiMediaToken();
  }
  const tokPath = path.join(resolveDataHome(), 'aionui-media-token');
  try {
    if (fs.existsSync(tokPath)) {
      const existing = fs.readFileSync(tokPath, 'utf8').trim();
      if (existing.length >= 16) return existing;
    }
    const created = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(path.dirname(tokPath), { recursive: true });
    fs.writeFileSync(tokPath, created, { encoding: 'utf8', mode: 0o600 });
    return created;
  } catch {
    return '';
  }
}

function verifyAionUiMediaToken(token) {
  if (hostCtx.mediaAuth && typeof hostCtx.mediaAuth.verifyAionUiMediaToken === 'function') {
    return hostCtx.mediaAuth.verifyAionUiMediaToken(token);
  }
  const provided = String(token || '').trim();
  const expected = getAionUiMediaToken();
  if (!provided || !expected || provided.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
}

function findAionUiExecutableStandalone() {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const cands = [
      path.join(local, 'Programs', 'AionUi', 'AionUi.exe'),
      path.join(local, 'AionUi', 'AionUi.exe'),
    ];
    for (const c of cands) {
      if (fs.existsSync(c)) return c;
    }
    return '';
  }
  if (process.platform === 'darwin') {
    const macApp = '/Applications/AionUi.app';
    return fs.existsSync(macApp) ? macApp : '';
  }
  return '';
}

function openAionUi() {
  if (hostCtx.acpBridge && typeof hostCtx.acpBridge.openAionUi === 'function') {
    return hostCtx.acpBridge.openAionUi();
  }
  const exe = findAionUiExecutableStandalone();
  if (!exe) {
    return { ok: false, error: 'aionui_not_found' };
  }
  try {
    const child = process.platform === 'darwin'
      ? spawn('open', [exe], { detached: true, stdio: 'ignore' })
      : spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
    if (typeof child.unref === 'function') child.unref();
    return { ok: true, launched: true, executable: exe };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function getCachedToolLimits(opts = {}) {
  if (hostCtx.aiToolLimits && typeof hostCtx.aiToolLimits.getCachedToolLimits === 'function') {
    try {
      return hostCtx.aiToolLimits.getCachedToolLimits();
    } catch { /* fallback to snapshot */ }
  }
  const snapPath = path.join(resolveDataHome(opts), 'ai-limits-snapshot.json');
  return readJsonSafe(snapPath, null);
}

function getVpsContext(override = {}) {
  const o = override && typeof override === 'object' ? override : {};
  return {
    uiPrefs: o.uiPrefs || hostCtx.uiPrefs || { load: loadUiPrefs, save: saveUiPrefs },
    vpsWizard: o.vpsWizard || hostCtx.vpsWizard || null,
    sshExec: o.sshExec || hostCtx.sshExec || null,
    platform: o.platform || hostCtx.platform || { ensureDataDirs: () => fs.mkdirSync(resolveDataHome(), { recursive: true }) },
    cfg: o.cfg || hostCtx.cfg || { resolveDataHome, get TAKT_HOME() { return resolveDataHome(); } },
  };
}

module.exports = {
  setHostContext,
  getHostContext,
  resolveDataHome,
  readJsonSafe,
  writeJsonAtomic,
  loadUiPrefs,
  saveUiPrefs,
  getAionUiMediaToken,
  verifyAionUiMediaToken,
  openAionUi,
  getCachedToolLimits,
  getVpsContext,
};
