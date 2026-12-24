'use strict';
/**
 * Append-only Electron ASAR patcher for AionUi renderer media enhance.
 * Zero third-party deps. Supports full path injection for tmpdir isolation tests.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync, execFile } = require('node:child_process');
const hostBridge = require('./host-bridge');
const { escapeRegExp, sleep } = require('./utils');
const {
  PATCH_FEATURE_CATEGORIES,
  PATCH_FEATURE_CATALOG,
  normalizePatchFeatures,
} = require('./media-patch/catalog');
const {
  CHUNK,
  sha256,
  integrityOf,
  parseAsarHeader,
  getNodeByPath,
  ensureDirNode,
  buildHeaderBuffer,
  readEntryUtf8,
  copyFileChunked,
  isLockedError,
  cleanupStaleAsarTmps,
  computeMaxPayloadEnd,
  writeAndVerifyPatchedAsar,
} = require('./media-patch/asar-io');

const ANCHOR_START = '<!-- CLAUDEBRIDGE-AIONUI-MEDIA:START -->';
const ANCHOR_END = '<!-- CLAUDEBRIDGE-AIONUI-MEDIA:END -->';
const SCRIPT_NAME = 'claudebridge-aionui-media.js';
const STATIC_PROXY_START = '/* CLAUDEBRIDGE-AIONUI-QUOTA-PROXY:START */';
const STATIC_PROXY_END = '/* CLAUDEBRIDGE-AIONUI-QUOTA-PROXY:END */';
const STATIC_PROXY_ANCHOR = 'if (req.url.startsWith("/api/") || req.url.startsWith("/api?") || req.url === "/login" || req.url === "/logout") {';
const MAIN_CTX_MENU_START = '/* CLAUDEBRIDGE-AIONUI-CONTEXT-MENU:START */';
const MAIN_CTX_MENU_END = '/* CLAUDEBRIDGE-AIONUI-CONTEXT-MENU:END */';
const MAIN_QUIT_FIX_START = '/* CLAUDEBRIDGE-AIONUI-QUIT-RELAUNCH:START */';
const MAIN_QUIT_FIX_END = '/* CLAUDEBRIDGE-AIONUI-QUIT-RELAUNCH:END */';
const MAIN_QUIT_FIX_VERSION_TAG = '/* CLAUDEBRIDGE-AIONUI-QUIT-RELAUNCH:v1 */';
const MAIN_QUIT_FIX_CLEANUP_MARK = '/* CLAUDEBRIDGE-AIONUI-QUIT-RELAUNCH:CLEANUP */';
const MAIN_QUIT_FIX_SI_MARK = '/* CLAUDEBRIDGE-AIONUI-QUIT-RELAUNCH:SECOND-INSTANCE */';
const MAIN_MEM_GUARD_MARK = '/* CLAUDEBRIDGE-AIONUI-MEM-GUARD:v1 */';
const MAIN_MEM_GUARD_RE = /applyGpuRecoveryFlags\(\);\r?\nconst isWebUI\s*=/;
const PRELOAD_CLIP_START = '/* CLAUDEBRIDGE-AIONUI-PRELOAD-CLIP:START */';
const PRELOAD_CLIP_END = '/* CLAUDEBRIDGE-AIONUI-PRELOAD-CLIP:END */';
const DEFAULT_LOGON_GUARD_TASK = 'AionUi-Patch-Guard';

function resolveFeatures(opts = {}) {
  if (opts && opts.features && typeof opts.features === 'object') {
    return normalizePatchFeatures(opts.features);
  }
  // 自定义临时 asarPath 隔离测试未传 features 时默认全开，避免读取宿主 $TAKT_HOME/ui-prefs.json
  if (opts && opts.asarPath) {
    try {
      if (path.resolve(opts.asarPath).toLowerCase() !== path.resolve(defaultAionUiAsarPath()).toLowerCase()) {
        return normalizePatchFeatures({});
      }
    } catch {
      return normalizePatchFeatures({});
    }
  }
  try {
    const prefs = hostBridge.loadUiPrefs();
    if (prefs && prefs.aionuiPatchFeatures && typeof prefs.aionuiPatchFeatures === 'object') {
      return normalizePatchFeatures(prefs.aionuiPatchFeatures);
    }
  } catch { /* ignore */ }
  return normalizePatchFeatures({});
}

function defaultAionUiAsarPath() {
  const local = process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local');
  return path.join(local, 'Programs', 'AionUi', 'resources', 'app.asar');
}

function execFileAsyncIgnore(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, {
        windowsHide: true,
        timeout,
      }, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function softCloseAionUi() {
  if (process.platform !== 'win32') return false;
  await execFileAsyncIgnore('taskkill', ['/IM', 'AionUi.exe'], 8000);
  const start = Date.now();
  while (Date.now() - start < 6000) {
    const running = await refreshAionUiProcessRunningAsync(true);
    if (!running) return true;
    await sleep(250);
  }
  await execFileAsyncIgnore('taskkill', ['/F', '/IM', 'AionUi.exe'], 8000);
  return true;
}

function resolvePublicAsset(fileName) {
  const pkgPublic = path.join(__dirname, '..', 'public', fileName);
  if (fs.existsSync(pkgPublic)) return pkgPublic;
  return path.join(__dirname, 'public', fileName);
}

function loadEnhanceTemplate() {
  return fs.readFileSync(resolvePublicAsset('aionui-media-enhance.js'), 'utf8');
}

function loadQuotaTemplate() {
  const p = resolvePublicAsset('aionui-quota-widget.js');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

function loadTeamRolesTemplate() {
  const p = resolvePublicAsset('aionui-team-roles.js');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

function buildInjectedScript({ mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const cfg = {
    mediaBase: mediaBaseUrl || 'http://127.0.0.1:3080',
    mediaToken: mediaToken || '',
    features: f,
  };
  const needEnhance = f.mediaInlinePlayer || f.galleryLightbox || f.imageCopyDownload || f.universalPaste || f.pathCompat;
  const enhance = needEnhance ? loadEnhanceTemplate() : '';
  const quota = f.quotaWidget ? loadQuotaTemplate() : '';
  const needTeamRolesScript = f.teamRolesPanel || f.compactTeamTabs || f.projectFolders || f.composerPrefs || f.agentConnectButtons || f.efficiencyViz;
  const teamRoles = needTeamRolesScript ? loadTeamRolesTemplate() : '';
  return `window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__=${JSON.stringify(cfg)};\n${enhance}\n${quota}\n${teamRoles}\n`;
}

function findStaticServerRel(headerObj) {
  const chunks = getNodeByPath(headerObj, 'out/main/chunks');
  if (!chunks || !chunks.files || typeof chunks.files !== 'object') return null;
  for (const name of Object.keys(chunks.files)) {
    if (/^static-server-.*\.js$/i.test(name) && chunks.files[name] && chunks.files[name].offset != null) {
      return `out/main/chunks/${name}`;
    }
  }
  return null;
}

function buildStaticProxySnippet({ mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const wantQuota = f.quotaWidget === true;
  const wantMedia = f.mediaInlinePlayer === true;
  const wantTeamRoles = f.teamRolesPanel === true || f.projectFolders === true || f.composerPrefs === true || f.efficiencyViz === true;
  const wantFetchImage = f.universalPaste === true || f.mediaInlinePlayer === true;
  if (!wantQuota && !wantMedia && !wantTeamRoles && !wantFetchImage) return '';
  let targetHost = '127.0.0.1';
  let targetPort = 3080;
  try {
    const u = new URL(mediaBaseUrl || 'http://127.0.0.1:3080');
    if (u.hostname) targetHost = u.hostname;
    if (u.port) targetPort = Number(u.port) || 3080;
  } catch { /* default */ }
  const tokLit = JSON.stringify(String(mediaToken || ''));
  const hostLit = JSON.stringify(targetHost);
  const lines = [STATIC_PROXY_START];
  if (wantQuota) {
    lines.push(
      '      if (req.method === "GET" && (req.url === "/api/__cb/ai-limits" || req.url.startsWith("/api/__cb/ai-limits?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const sp = new URLSearchParams(qIdx >= 0 ? req.url.slice(qIdx + 1) : "");',
      '        const forceFlag = (sp.get("force") === "1" || sp.get("refresh") === "1") ? "&force=1" : "";',
      `        const targetPath = "/__takt/ai-limits?tok=" + encodeURIComponent(${tokLit}) + forceFlag;`,
      '        await new Promise((resolveProxy) => {',
      '          let settled = false;',
      '          const finishProxy = () => { if (settled) return; settled = true; resolveProxy(); };',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: "GET",',
      '            timeout: 28000,',
      '          }, (pRes) => {',
      '            const chunks = [];',
      '            let respBytes = 0;',
      '            let respTooLarge = false;',
      '            pRes.on("data", (d) => {',
      '              if (settled || respTooLarge) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              respBytes += b.length;',
      '              if (respBytes > 16 * 1024 * 1024) {',
      '                respTooLarge = true;',
      '                chunks.length = 0;',
      '                try { pRes.destroy(); } catch {}',
      '                try { pReq.destroy(); } catch {}',
      '                if (!res.headersSent) {',
      '                  respondJson(res, 502, { ok: false, error: "UPSTREAM_RESPONSE_TOO_LARGE", tools: [] });',
      '                } else if (!res.writableEnded) {',
      '                  try { res.destroy(); } catch {}',
      '                }',
      '                finishProxy();',
      '                return;',
      '              }',
      '              chunks.push(b);',
      '            });',
      '            pRes.on("error", () => {',
      '              if (!settled && !res.headersSent) {',
      '                respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE", tools: [] });',
      '              } else if (!res.writableEnded) {',
      '                try { res.destroy(); } catch {}',
      '              }',
      '              finishProxy();',
      '            });',
      '            pRes.on("end", () => {',
      '              if (settled || respTooLarge) return;',
      '              const body = Buffer.concat(chunks);',
      '              if (!res.headersSent) {',
      '                res.writeHead(pRes.statusCode || 200, {',
      '                  "content-type": "application/json; charset=utf-8",',
      '                  "cache-control": "no-store",',
      '                });',
      '              }',
      '              if (!res.writableEnded && !res.destroyed) res.end(body);',
      '              finishProxy();',
      '            });',
      '          });',
      '          res.on("close", () => {',
      '            if (!settled && !res.writableEnded) {',
      '              try { pReq.destroy(); } catch {}',
      '              finishProxy();',
      '            }',
      '          });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!settled && !res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE", tools: [] });',
      '            } else if (!res.writableEnded) {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            finishProxy();',
      '          });',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  if (wantMedia) {
    lines.push(
      '      if ((req.method === "GET" || req.method === "HEAD") && (req.url === "/api/__cb/local-media" || req.url.startsWith("/api/__cb/local-media?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const sp = new URLSearchParams(qIdx >= 0 ? req.url.slice(qIdx + 1) : "");',
      '        const rawMediaPath = sp.get("path") || "";',
      '        if (!rawMediaPath) {',
      '          respondJson(res, 400, { ok: false, error: "MISSING_PATH" });',
      '          return;',
      '        }',
      `        const targetPath = "/__takt_local_media__?mode=raw&path=" + encodeURIComponent(rawMediaPath) + "&tok=" + encodeURIComponent(${tokLit});`,
      '        const fwdHeaders = {};',
      '        if (typeof req.headers.range === "string" && req.headers.range) fwdHeaders.range = req.headers.range;',
      '        await new Promise((resolveProxy) => {',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: req.method === "HEAD" ? "HEAD" : "GET",',
      '            headers: fwdHeaders,',
      '            timeout: 30000,',
      '          }, (pRes) => {',
      '            const outHeaders = {};',
      '            for (const hk of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "x-content-type-options"]) {',
      '              if (pRes.headers && pRes.headers[hk] != null) outHeaders[hk] = pRes.headers[hk];',
      '            }',
      '            if (!res.headersSent) res.writeHead(pRes.statusCode || 200, outHeaders);',
      '            pRes.on("end", () => resolveProxy());',
      '            pRes.on("error", () => { try { res.destroy(); } catch {} resolveProxy(); });',
      '            pRes.pipe(res);',
      '          });',
      '          res.on("close", () => { try { pReq.destroy(); } catch {} resolveProxy(); });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '            } else {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            resolveProxy();',
      '          });',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  if (wantTeamRoles) {
    lines.push(
      '      if ((req.method === "GET" || req.method === "POST") && (req.url === "/api/__cb/plugins" || req.url.startsWith("/api/__cb/plugins/") || req.url.startsWith("/api/__cb/plugins?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const subPath = (qIdx >= 0 ? req.url.slice(0, qIdx) : req.url).slice("/api/__cb/plugins".length) || "/auto-state";',
      '        const rawQs = qIdx >= 0 ? req.url.slice(qIdx + 1) : "";',
      `        const targetPath = "/__takt/plugins" + (subPath.startsWith("/") ? subPath : "/" + subPath) + "?tok=" + encodeURIComponent(${tokLit}) + (rawQs ? "&" + rawQs : "");`,
      '        let reqBody = Buffer.alloc(0);',
      '        let tooLarge = false;',
      '        if (req.method === "POST") {',
      '          reqBody = await new Promise((resolveBody) => {',
      '            const parts = [];',
      '            let total = 0;',
      '            let bodyDone = false;',
      '            const finishBody = (buf) => { if (bodyDone) return; bodyDone = true; resolveBody(buf); };',
      '            req.on("data", (d) => {',
      '              if (bodyDone) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              total += b.length;',
      '              if (total > 128 * 1024) {',
      '                tooLarge = true;',
      '                parts.length = 0;',
      '                try { if (typeof req.pause === "function") req.pause(); } catch {}',
      '                finishBody(Buffer.alloc(0));',
      '                return;',
      '              }',
      '              parts.push(b);',
      '            });',
      '            req.on("end", () => finishBody(Buffer.concat(parts)));',
      '            req.on("error", () => finishBody(Buffer.alloc(0)));',
      '          });',
      '          if (tooLarge) {',
      '            try { res.shouldKeepAlive = false; } catch {}',
      '            respondJson(res, 413, { ok: false, error: "PAYLOAD_TOO_LARGE" });',
      '            const killReq = () => {',
      '              try { if (req.socket && !req.socket.destroyed) req.socket.end(); } catch {}',
      '              const t = setTimeout(() => { try { req.destroy(); } catch {} }, 100);',
      '              if (t && typeof t.unref === "function") t.unref();',
      '            };',
      '            if (typeof res.once === "function") { res.once("finish", killReq); res.once("close", () => { try { req.destroy(); } catch {} }); } else { try { req.destroy(); } catch {} }',
      '            return;',
      '          }',
      '        }',
      '        await new Promise((resolveProxy) => {',
      '          let settled = false;',
      '          const finishProxy = () => { if (settled) return; settled = true; resolveProxy(); };',
      '          const hdrs = {};',
      '          if (req.method === "POST") {',
      '            hdrs["content-type"] = req.headers["content-type"] || "application/json; charset=utf-8";',
      '            hdrs["content-length"] = String(reqBody.length);',
      '          }',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: req.method === "POST" ? "POST" : "GET",',
      '            headers: hdrs,',
      '            timeout: 15000,',
      '          }, (pRes) => {',
      '            const chunks = [];',
      '            let respBytes = 0;',
      '            let respTooLarge = false;',
      '            pRes.on("data", (d) => {',
      '              if (settled || respTooLarge) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              respBytes += b.length;',
      '              if (respBytes > 16 * 1024 * 1024) {',
      '                respTooLarge = true;',
      '                chunks.length = 0;',
      '                try { pRes.destroy(); } catch {}',
      '                try { pReq.destroy(); } catch {}',
      '                if (!res.headersSent) {',
      '                  respondJson(res, 502, { ok: false, error: "UPSTREAM_RESPONSE_TOO_LARGE" });',
      '                } else if (!res.writableEnded) {',
      '                  try { res.destroy(); } catch {}',
      '                }',
      '                finishProxy();',
      '                return;',
      '              }',
      '              chunks.push(b);',
      '            });',
      '            pRes.on("error", () => {',
      '              if (!settled && !res.headersSent) {',
      '                respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '              } else if (!res.writableEnded) {',
      '                try { res.destroy(); } catch {}',
      '              }',
      '              finishProxy();',
      '            });',
      '            pRes.on("end", () => {',
      '              if (settled || respTooLarge) return;',
      '              const body = Buffer.concat(chunks);',
      '              if (!res.headersSent) {',
      '                res.writeHead(pRes.statusCode || 200, {',
      '                  "content-type": "application/json; charset=utf-8",',
      '                  "cache-control": "no-store",',
      '                });',
      '              }',
      '              if (!res.writableEnded && !res.destroyed) res.end(body);',
      '              finishProxy();',
      '            });',
      '          });',
      '          res.on("close", () => {',
      '            if (!settled && !res.writableEnded) {',
      '              try { pReq.destroy(); } catch {}',
      '              finishProxy();',
      '            }',
      '          });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!settled && !res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '            } else if (!res.writableEnded) {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            finishProxy();',
      '          });',
      '          if (req.method === "POST" && reqBody.length) pReq.write(reqBody);',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
      '      if ((req.method === "GET" || req.method === "POST") && (req.url === "/api/__cb/team-roles" || req.url.startsWith("/api/__cb/team-roles/") || req.url.startsWith("/api/__cb/team-roles?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const subPath = (qIdx >= 0 ? req.url.slice(0, qIdx) : req.url).slice("/api/__cb/team-roles".length) || "/state";',
      '        const rawQs = qIdx >= 0 ? req.url.slice(qIdx + 1) : "";',
      '        const isSse = req.method === "GET" && subPath === "/events";',
      `        const targetPath = "/__takt/team-roles" + (subPath.startsWith("/") ? subPath : "/" + subPath) + "?tok=" + encodeURIComponent(${tokLit}) + (rawQs ? "&" + rawQs : "");`,
      '        if (isSse) {',
      '          try { if (typeof req.setTimeout === "function") req.setTimeout(0); if (typeof res.setTimeout === "function") res.setTimeout(0); } catch {}',
      '          await new Promise((resolveProxy) => {',
      '            let done = false;',
      '            const finish = () => { if (done) return; done = true; resolveProxy(); };',
      '            const pReq = http.request({',
      `              hostname: ${hostLit},`,
      `              port: ${targetPort},`,
      '              path: targetPath,',
      '              method: "GET",',
      '              headers: { accept: "text/event-stream" },',
      '              timeout: 0,',
      '            }, (pRes) => {',
      '              if (!res.headersSent) {',
      '                res.writeHead(pRes.statusCode || 200, {',
      '                  "content-type": "text/event-stream; charset=utf-8",',
      '                  "cache-control": "no-cache, no-transform",',
      '                  connection: "keep-alive",',
      '                  "x-accel-buffering": "no",',
      '                });',
      '                if (typeof res.flushHeaders === "function") { try { res.flushHeaders(); } catch {} }',
      '              }',
      '              pRes.on("data", (d) => { if (!res.writableEnded && !res.destroyed) { try { res.write(d); } catch {} } });',
      '              pRes.on("end", () => { try { if (!res.writableEnded) res.end(); } catch {} finish(); });',
      '              pRes.on("error", () => { try { if (!res.writableEnded) res.end(); } catch {} finish(); });',
      '            });',
      '            const abortUpstream = () => { if (done) return; try { pReq.destroy(); } catch {} finish(); };',
      '            req.once("close", abortUpstream);',
      '            res.once("close", abortUpstream);',
      '            res.on("error", abortUpstream);',
      '            pReq.on("error", () => {',
      '              if (!res.headersSent) { respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" }); }',
      '              finish();',
      '            });',
      '            pReq.end();',
      '          });',
      '          return;',
      '        }',
      '        let reqBody = Buffer.alloc(0);',
      '        let tooLarge = false;',
      '        if (req.method === "POST") {',
      '          reqBody = await new Promise((resolveBody) => {',
      '            const parts = [];',
      '            let total = 0;',
      '            let bodyDone = false;',
      '            const finishBody = (buf) => { if (bodyDone) return; bodyDone = true; resolveBody(buf); };',
      '            req.on("data", (d) => {',
      '              if (bodyDone) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              total += b.length;',
      '              if (total > 512 * 1024) {',
      '                tooLarge = true;',
      '                parts.length = 0;',
      '                try { if (typeof req.pause === "function") req.pause(); } catch {}',
      '                finishBody(Buffer.alloc(0));',
      '                return;',
      '              }',
      '              parts.push(b);',
      '            });',
      '            req.on("end", () => finishBody(Buffer.concat(parts)));',
      '            req.on("error", () => finishBody(Buffer.alloc(0)));',
      '          });',
      '          if (tooLarge) {',
      '            try { res.shouldKeepAlive = false; } catch {}',
      '            respondJson(res, 413, { ok: false, error: "PAYLOAD_TOO_LARGE" });',
      '            const killReq = () => {',
      '              try { if (req.socket && !req.socket.destroyed) req.socket.end(); } catch {}',
      '              const t = setTimeout(() => { try { req.destroy(); } catch {} }, 100);',
      '              if (t && typeof t.unref === "function") t.unref();',
      '            };',
      '            if (typeof res.once === "function") { res.once("finish", killReq); res.once("close", () => { try { req.destroy(); } catch {} }); } else { try { req.destroy(); } catch {} }',
      '            return;',
      '          }',
      '        }',
      '        await new Promise((resolveProxy) => {',
      '          let settled = false;',
      '          const finishProxy = () => { if (settled) return; settled = true; resolveProxy(); };',
      '          const hdrs = {};',
      '          if (req.method === "POST") {',
      '            hdrs["content-type"] = req.headers["content-type"] || "application/json; charset=utf-8";',
      '            hdrs["content-length"] = String(reqBody.length);',
      '          }',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: req.method === "POST" ? "POST" : "GET",',
      '            headers: hdrs,',
      '            timeout: (subPath === "/db-slim/run" ? 240000 : (subPath === "/db-slim/preview" ? 60000 : 15000)),',
      '          }, (pRes) => {',
      '            const chunks = [];',
      '            let respBytes = 0;',
      '            let respTooLarge = false;',
      '            pRes.on("data", (d) => {',
      '              if (settled || respTooLarge) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              respBytes += b.length;',
      '              if (respBytes > 16 * 1024 * 1024) {',
      '                respTooLarge = true;',
      '                chunks.length = 0;',
      '                try { pRes.destroy(); } catch {}',
      '                try { pReq.destroy(); } catch {}',
      '                if (!res.headersSent) {',
      '                  respondJson(res, 502, { ok: false, error: "UPSTREAM_RESPONSE_TOO_LARGE" });',
      '                } else if (!res.writableEnded) {',
      '                  try { res.destroy(); } catch {}',
      '                }',
      '                finishProxy();',
      '                return;',
      '              }',
      '              chunks.push(b);',
      '            });',
      '            pRes.on("error", () => {',
      '              if (!settled && !res.headersSent) {',
      '                respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '              } else if (!res.writableEnded) {',
      '                try { res.destroy(); } catch {}',
      '              }',
      '              finishProxy();',
      '            });',
      '            pRes.on("end", () => {',
      '              if (settled || respTooLarge) return;',
      '              const body = Buffer.concat(chunks);',
      '              if (!res.headersSent) {',
      '                res.writeHead(pRes.statusCode || 200, {',
      '                  "content-type": "application/json; charset=utf-8",',
      '                  "cache-control": "no-store",',
      '                });',
      '              }',
      '              if (!res.writableEnded && !res.destroyed) res.end(body);',
      '              finishProxy();',
      '            });',
      '          });',
      '          res.on("close", () => {',
      '            if (!settled && !res.writableEnded) {',
      '              try { pReq.destroy(); } catch {}',
      '              finishProxy();',
      '            }',
      '          });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!settled && !res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '            } else if (!res.writableEnded) {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            finishProxy();',
      '          });',
      '          if (req.method === "POST" && reqBody.length) pReq.write(reqBody);',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  if (wantFetchImage) {
    lines.push(
      '      if (req.method === "POST" && (req.url === "/api/__cb/fetch-image" || req.url.startsWith("/api/__cb/fetch-image?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      `        const targetPath = "/__takt/fetch-image?tok=" + encodeURIComponent(${tokLit});`,
      '        let tooLarge = false;',
      '        const reqBody = await new Promise((resolveBody) => {',
      '          const parts = [];',
      '          let total = 0;',
      '          let bodyDone = false;',
      '          const finishBody = (buf) => { if (bodyDone) return; bodyDone = true; resolveBody(buf); };',
      '          req.on("data", (d) => {',
      '            if (bodyDone) return;',
      '            const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '            total += b.length;',
      '            if (total > 16 * 1024) {',
      '              tooLarge = true;',
      '              parts.length = 0;',
      '              try { if (typeof req.pause === "function") req.pause(); } catch {}',
      '              finishBody(Buffer.alloc(0));',
      '              return;',
      '            }',
      '            parts.push(b);',
      '          });',
      '          req.on("end", () => finishBody(Buffer.concat(parts)));',
      '          req.on("error", () => finishBody(Buffer.alloc(0)));',
      '        });',
      '        if (tooLarge) {',
      '          try { res.shouldKeepAlive = false; } catch {}',
      '          respondJson(res, 413, { ok: false, error: "PAYLOAD_TOO_LARGE" });',
      '          const killReq = () => {',
      '            try { if (req.socket && !req.socket.destroyed) req.socket.end(); } catch {}',
      '            const t = setTimeout(() => { try { req.destroy(); } catch {} }, 100);',
      '            if (t && typeof t.unref === "function") t.unref();',
      '          };',
      '          if (typeof res.once === "function") { res.once("finish", killReq); res.once("close", () => { try { req.destroy(); } catch {} }); } else { try { req.destroy(); } catch {} }',
      '          return;',
      '        }',
      '        await new Promise((resolveProxy) => {',
      '          let settled = false;',
      '          const finishProxy = () => { if (settled) return; settled = true; resolveProxy(); };',
      '          const hdrs = {',
      '            "content-type": req.headers["content-type"] || "application/json; charset=utf-8",',
      '            "content-length": String(reqBody.length),',
      '          };',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: "POST",',
      '            headers: hdrs,',
      '            timeout: 16000,',
      '          }, (pRes) => {',
      '            const chunks = [];',
      '            let respBytes = 0;',
      '            let respTooLarge = false;',
      '            pRes.on("data", (d) => {',
      '              if (settled || respTooLarge) return;',
      '              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);',
      '              respBytes += b.length;',
      '              if (respBytes > 16 * 1024 * 1024) {',
      '                respTooLarge = true;',
      '                chunks.length = 0;',
      '                try { pRes.destroy(); } catch {}',
      '                try { pReq.destroy(); } catch {}',
      '                if (!res.headersSent) {',
      '                  respondJson(res, 502, { ok: false, error: "UPSTREAM_RESPONSE_TOO_LARGE" });',
      '                } else if (!res.writableEnded) {',
      '                  try { res.destroy(); } catch {}',
      '                }',
      '                finishProxy();',
      '                return;',
      '              }',
      '              chunks.push(b);',
      '            });',
      '            pRes.on("error", () => {',
      '              if (!settled && !res.headersSent) {',
      '                respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '              } else if (!res.writableEnded) {',
      '                try { res.destroy(); } catch {}',
      '              }',
      '              finishProxy();',
      '            });',
      '            pRes.on("end", () => {',
      '              if (settled || respTooLarge) return;',
      '              const body = Buffer.concat(chunks);',
      '              if (!res.headersSent) {',
      '                const outH = {',
      '                  "content-type": (pRes.headers && pRes.headers["content-type"]) || "application/octet-stream",',
      '                  "cache-control": "no-store",',
      '                };',
      '                if (pRes.headers && pRes.headers["x-cb-image-name"]) {',
      '                  outH["x-cb-image-name"] = pRes.headers["x-cb-image-name"];',
      '                }',
      '                res.writeHead(pRes.statusCode || 200, outH);',
      '              }',
      '              if (!res.writableEnded && !res.destroyed) res.end(body);',
      '              finishProxy();',
      '            });',
      '          });',
      '          res.on("close", () => {',
      '            if (!settled && !res.writableEnded) {',
      '              try { pReq.destroy(); } catch {}',
      '              finishProxy();',
      '            }',
      '          });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!settled && !res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '            } else if (!res.writableEnded) {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            finishProxy();',
      '          });',
      '          if (reqBody.length) pReq.write(reqBody);',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  lines.push(STATIC_PROXY_END);
  return lines.join('\n');
}

function injectStaticServer(jsText, opts = {}) {
  const src = String(jsText || '');
  const block = buildStaticProxySnippet(opts);
  if (!block) return null;
  let next = null;
  if (src.includes(STATIC_PROXY_START) && src.includes(STATIC_PROXY_END)) {
    next = src.replace(
      new RegExp(`${escapeRegExp(STATIC_PROXY_START)}[\\s\\S]*?${escapeRegExp(STATIC_PROXY_END)}`),
      () => block,
    );
  } else if (src.includes(STATIC_PROXY_ANCHOR)) {
    next = src.replace(STATIC_PROXY_ANCHOR, () => `${block}\n      ${STATIC_PROXY_ANCHOR}`);
  } else {
    return null;
  }
  // Syntax check before writing into ASAR; degrade cleanly if upstream changed module syntax
  try {
    new vm.Script(next, { filename: 'static-server.js' });
    return next;
  } catch {
    return null;
  }
}

function buildContextMenuAttachBody({ electronExpr, fsExpr, pathExpr, cryptoExpr, httpExpr, httpsExpr, dnsExpr, netExpr, prefix, enableCtx = true, enableClip = true }) {
  if (!enableCtx && !enableClip) return '';
  const lines = [
    '  try {',
    `    const _e = ${electronExpr};`,
    `    const _fs = ${fsExpr};`,
    `    const _path = ${pathExpr};`,
    `    const _crypto = ${cryptoExpr};`,
    `    const _http = ${httpExpr};`,
    `    const _https = ${httpsExpr};`,
    `    const _dns = ${dnsExpr};`,
    `    const _net = ${netExpr};`,
    enableCtx ? '    if (!_e || !_e.app || !_e.Menu) return;' : '    if (!_e || !_e.app) return;',
  ];
  if (enableClip) {
    lines.push(
      '    const CLIP_EXT_MIME = {',
      '      ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",',
      '      ".avi": "video/x-msvideo", ".m4v": "video/x-m4v", ".ogv": "video/ogg", ".wmv": "video/x-ms-wmv",',
      '      ".flv": "video/x-flv", ".3gp": "video/3gpp", ".ts": "video/mp2t",',
      '      ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg",',
      '      ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wma": "audio/x-ms-wma",',
      '      ".amr": "audio/amr", ".aiff": "audio/aiff", ".aif": "audio/aiff",',
      '      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg",',
      '      ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".svg": "image/svg+xml",',
      '      ".avif": "image/avif", ".ico": "image/x-icon", ".tif": "image/tiff", ".tiff": "image/tiff",',
      '      ".pdf": "application/pdf", ".zip": "application/zip", ".7z": "application/x-7z-compressed",',
      '      ".rar": "application/vnd.rar", ".tar": "application/x-tar", ".gz": "application/gzip",',
      '      ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".json": "application/json",',
      '      ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv"',
      '    };',
      '    const sniffImgBuf = (buf) => {',
      '      if (!buf || buf.length < 4) return null;',
      '      if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return { mime: "image/png", ext: ".png" };',
      '      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: ".jpg" };',
      '      if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) return { mime: "image/gif", ext: ".gif" };',
      '      if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { mime: "image/webp", ext: ".webp" };',
      '      if (buf[0] === 0x42 && buf[1] === 0x4d) return { mime: "image/bmp", ext: ".bmp" };',
      '      if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return { mime: "image/x-icon", ext: ".ico" };',
      '      if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp" && /^(?:avif|avis|heic|heix|mif1)$/i.test(buf.toString("ascii", 8, 12))) return { mime: buf.toString("ascii", 8, 12).toLowerCase().startsWith("he") ? "image/heic" : "image/avif", ext: buf.toString("ascii", 8, 12).toLowerCase().startsWith("he") ? ".heic" : ".avif" };',
      '      const headTxt = buf.subarray(0, Math.min(buf.length, 512)).toString("utf8").trimStart();',
      '      if (/^(?:<\\?xml\\b[^>]*>\\s*)?(?:<!DOCTYPE\\s+svg\\b[^>]*>\\s*)?<svg\\b/i.test(headTxt)) return { mime: "image/svg+xml", ext: ".svg" };',
      '      return null;',
      '    };',
      '    const isBlockedSsrfIp = (rawIp) => {',
      '      const ip = String(rawIp || "").trim().replace(/^\\[|\\]$/g, "").split("%")[0].toLowerCase();',
      '      if (!ip) return true;',
      '      const v = _net.isIP(ip);',
      '      const bad4 = (s) => {',
      '        const ps = String(s).split(".");',
      '        if (ps.length !== 4) return true;',
      '        const a = Number(ps[0]); const b = Number(ps[1]);',
      '        if (!Number.isInteger(a) || !Number.isInteger(b)) return true;',
      '        if (a === 0 || a === 10 || a === 127) return true;',
      '        if (a === 100 && b >= 64 && b <= 127) return true;',
      '        if (a === 169 && b === 254) return true;',
      '        if (a === 172 && b >= 16 && b <= 31) return true;',
      '        if (a === 192 && b === 168) return true;',
      '        if (a === 198 && (b === 18 || b === 19)) return true;',
      '        return a >= 224;',
      '      };',
      '      if (v === 4) return bad4(ip);',
      '      if (v === 6) {',
      '        if (ip === "::" || ip === "::1") return true;',
      '        if (ip.startsWith("::ffff:")) { const t = ip.slice(7); return _net.isIP(t) === 4 ? bad4(t) : true; }',
      '        return ip.startsWith("fe80:") || ip.startsWith("fec0:") || ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("ff");',
      '      }',
      '      return true;',
      '    };',
      '    const mimeOf = (fp) => {',
      '      const known = CLIP_EXT_MIME[String(_path.extname(fp || "")).toLowerCase()];',
      '      if (known && known !== "application/octet-stream") return known;',
      '      try {',
      '        const fdH = _fs.openSync(fp, "r");',
      '        try { const h = Buffer.alloc(512); const n = _fs.readSync(fdH, h, 0, 512, 0); const sn = sniffImgBuf(h.subarray(0, n)); if (sn) return sn.mime; } finally { _fs.closeSync(fdH); }',
      '      } catch {}',
      '      return known || "application/octet-stream";',
      '    };',
      '    const stripWinLongPrefix = (fp) => String(fp || "").replace(/^\\\\\\\\\\?\\\\/, "");',
      '    const parseFileUri = (u) => {',
      '      try {',
      '        let s = String(u || "").trim();',
      '        if (!/^file:\\/\\//i.test(s)) return "";',
      '        s = decodeURIComponent(s.replace(/^file:\\/\\//i, ""));',
      '        if (/^\\/[A-Za-z]:/.test(s)) s = s.slice(1);',
      '        return process.platform === "win32" ? s.replace(/\\//g, "\\\\") : s;',
      '      } catch { return ""; }',
      '    };',
      '    const readClipboardFilePaths = () => {',
      '      const rawList = [];',
      '      try {',
      '        if (process.platform === "win32" && typeof _e.clipboard?.readBuffer === "function") {',
      '          const drop = _e.clipboard.readBuffer("CF_HDROP");',
      '          if (drop && drop.length >= 20) {',
      '            const pFiles = drop.readUInt32LE(0);',
      '            const fWide = drop.readUInt32LE(16);',
      '            if (pFiles >= 20 && pFiles < drop.length) {',
      '              const text = fWide ? drop.subarray(pFiles).toString("utf16le") : drop.subarray(pFiles).toString("latin1");',
      '              const term = text.indexOf("\\0\\0");',
      '              const body = term >= 0 ? text.slice(0, term) : text;',
      '              for (const seg of body.split("\\0")) {',
      '                if (seg && seg.trim()) rawList.push(seg.trim());',
      '              }',
      '            }',
      '          }',
      '          if (rawList.length === 0) {',
      '            const fw = _e.clipboard.readBuffer("FileNameW");',
      '            if (fw && fw.length >= 2) {',
      '              const s = fw.toString("utf16le").replace(/\\0+$/g, "").trim();',
      '              if (s) rawList.push(s);',
      '            }',
      '          }',
      '        }',
      '      } catch { /* ignore native clipboard buffer error */ }',
      '      if (rawList.length === 0 && typeof _e.clipboard?.read === "function") {',
      '        try {',
      '          const uriList = _e.clipboard.read("text/uri-list") || "";',
      '          for (const line of String(uriList).split(/\\r?\\n/)) {',
      '            const t = line.trim();',
      '            if (!t || t.startsWith("#")) continue;',
      '            const p = parseFileUri(t);',
      '            if (p) rawList.push(p);',
      '          }',
      '        } catch { /* */ }',
      '      }',
      '      const seen = new Set();',
      '      const out = [];',
      '      for (const item of rawList) {',
      '        const clean = stripWinLongPrefix(item);',
      '        if (!clean || seen.has(clean)) continue;',
      '        seen.add(clean);',
      '        try {',
      '          const st = _fs.statSync(clean);',
      '          if (st && st.isFile()) out.push({ path: clean, name: _path.basename(clean), size: Number(st.size) || 0, mime: mimeOf(clean) });',
      '        } catch { /* skip non-file or inaccessible */ }',
      '        if (out.length >= 20) break;',
      '      }',
      '      return out;',
      '    };',
      '    const clipGrants = new Map();',
      '    const CLIP_GRANT_TTL_MS = 120 * 1000;',
      '    const MAX_CLIP_READ_BYTES = 128 * 1024 * 1024;',
      '    const pruneClipGrants = () => {',
      '      const now = Date.now();',
      '      for (const [k, v] of clipGrants) {',
      '        if (!v || v.expiresAt <= now) clipGrants.delete(k);',
      '      }',
      '    };',
      '    if (!globalThis.__CB_CLIP_IPC_BOUND__ && _e.ipcMain && typeof _e.ipcMain.handle === "function") {',
      '      globalThis.__CB_CLIP_IPC_BOUND__ = true;',
      '      _e.ipcMain.handle("cb:read-clipboard-files", (ev) => {',
      '        pruneClipGrants();',
      '        const sid = ev && ev.sender ? ev.sender.id : 0;',
      '        const files = readClipboardFilePaths();',
      '        const now = Date.now();',
      '        return files.map((f) => {',
      '          const id = _crypto.randomBytes(12).toString("hex");',
      '          clipGrants.set(id, { ...f, senderId: sid, expiresAt: now + CLIP_GRANT_TTL_MS });',
      '          return { id, path: f.path, name: f.name, size: f.size, mime: f.mime };',
      '        });',
      '      });',
      '      _e.ipcMain.handle("cb:read-clipboard-file-bytes", async (ev, payload) => {',
      '        pruneClipGrants();',
      '        const id = payload && typeof payload.id === "string" ? payload.id : "";',
      '        const rec = clipGrants.get(id);',
      '        const sid = ev && ev.sender ? ev.sender.id : 0;',
      '        if (!rec || rec.senderId !== sid || rec.expiresAt <= Date.now()) {',
      '          return { ok: false, error: "CLIP_GRANT_EXPIRED" };',
      '        }',
      '        if (rec.size > MAX_CLIP_READ_BYTES) {',
      '          return { ok: false, error: "FILE_TOO_LARGE", path: rec.path, name: rec.name, size: rec.size, mime: rec.mime };',
      '        }',
      '        try {',
      '          const buf = await _fs.promises.readFile(rec.path);',
      '          return { ok: true, name: rec.name, path: rec.path, size: buf.length, mime: rec.mime, bytes: new Uint8Array(buf) };',
      '        } catch (err) {',
      '          return { ok: false, error: err && err.message ? String(err.message) : "READ_FAILED", path: rec.path, name: rec.name, size: rec.size, mime: rec.mime };',
      '        }',
      '      });',
      '      const readLocalImageSafe = async (rawPath) => {',
      '        try {',
      '          let clean = stripWinLongPrefix(rawPath);',
      '          if (/^file:\\/\\//i.test(clean)) clean = parseFileUri(clean);',
      '          if (!clean) return { ok: false, error: "EMPTY_PATH" };',
      '          const st = await _fs.promises.stat(clean);',
      '          if (!st || !st.isFile()) return { ok: false, error: "NOT_FILE" };',
      '          if (st.size > 30 * 1024 * 1024) return { ok: false, error: "IMAGE_TOO_LARGE" };',
      '          const buf = await _fs.promises.readFile(clean);',
      '          const sn = sniffImgBuf(buf);',
      '          if (!sn) return { ok: false, error: "NOT_AN_IMAGE" };',
      '          let base = _path.basename(clean) || ("image" + sn.ext);',
      '          const ce = _path.extname(base).toLowerCase();',
      '          if (!ce || ce === ".jfif" || ce === ".tmp" || ce === ".dat" || ce === ".pic") base = (ce ? base.slice(0, -ce.length) : base) + sn.ext;',
      '          return { ok: true, name: base, mime: sn.mime, ext: sn.ext, bytes: new Uint8Array(buf) };',
      '        } catch (err) {',
      '          return { ok: false, error: err && err.message ? String(err.message) : "READ_FAILED" };',
      '        }',
      '      };',
      '      const fetchRemoteImageSafe = async (rawUrl, referer) => {',
      '        try {',
      '          let cur = new URL(String(rawUrl || "").trim());',
      '          for (let hop = 0; hop <= 4; hop += 1) {',
      '            if (cur.protocol !== "http:" && cur.protocol !== "https:") return { ok: false, error: "UNSUPPORTED_PROTOCOL" };',
      '            const host = String(cur.hostname || "").trim().replace(/^\\[|\\]$/g, "").toLowerCase();',
      '            if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return { ok: false, error: "SSRF_BLOCKED_HOST" };',
      '            let addr = host;',
      '            if (_net.isIP(host)) {',
      '              if (isBlockedSsrfIp(host)) return { ok: false, error: "SSRF_BLOCKED_IP" };',
      '            } else {',
      '              const recs = await _dns.promises.lookup(host, { all: true, verbatim: true });',
      '              if (!recs || !recs.length) return { ok: false, error: "DNS_EMPTY" };',
      '              for (const rc of recs) { if (isBlockedSsrfIp(rc.address)) return { ok: false, error: "SSRF_BLOCKED_IP" }; }',
      '              addr = recs[0].address;',
      '            }',
      '            const hopRes = await new Promise((resolveHop) => {',
      '              const mod = cur.protocol === "https:" ? _https : _http;',
      '              const hdrs = { "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36", Accept: "image/*,*/*;q=0.8", "Accept-Encoding": "identity", Host: cur.host };',
      '              if (referer && /^https?:\\/\\//i.test(referer)) hdrs.Referer = referer;',
      '              let done = false; const fin = (v) => { if (!done) { done = true; resolveHop(v); } };',
      '              const req = mod.request({ hostname: addr, port: cur.port ? Number(cur.port) : (cur.protocol === "https:" ? 443 : 80), path: (cur.pathname || "/") + (cur.search || ""), method: "GET", headers: hdrs, servername: _net.isIP(host) ? undefined : host, timeout: 12000 }, (res) => {',
      '                const code = res.statusCode || 0;',
      '                if (code >= 300 && code < 400 && res.headers && res.headers.location) { res.resume(); fin({ redirect: String(res.headers.location) }); return; }',
      '                if (code < 200 || code >= 300) { res.resume(); fin({ ok: false, error: "HTTP_" + code }); return; }',
      '                const cs = []; let tot = 0;',
      '                res.on("data", (d) => { const b = Buffer.isBuffer(d) ? d : Buffer.from(d); tot += b.length; if (tot > 20 * 1024 * 1024) { try { req.destroy(); } catch {} fin({ ok: false, error: "IMAGE_TOO_LARGE" }); return; } cs.push(b); });',
      '                res.on("end", () => fin({ ok: true, buffer: Buffer.concat(cs) }));',
      '                res.on("error", (e2) => fin({ ok: false, error: e2 && e2.message ? e2.message : "STREAM_ERR" }));',
      '              });',
      '              req.on("timeout", () => { try { req.destroy(); } catch {} fin({ ok: false, error: "TIMEOUT" }); });',
      '              req.on("error", (e2) => fin({ ok: false, error: e2 && e2.message ? e2.message : "FETCH_ERR" }));',
      '              req.end();',
      '            });',
      '            if (hopRes.redirect) { cur = new URL(hopRes.redirect, cur); continue; }',
      '            if (!hopRes.ok) return hopRes;',
      '            const sn = sniffImgBuf(hopRes.buffer);',
      '            if (!sn) return { ok: false, error: "NOT_AN_IMAGE" };',
      '            const seg = decodeURIComponent((cur.pathname || "").split("/").pop() || "").replace(/[^a-zA-Z0-9._\\-\\u4e00-\\u9fa5]/g, "_");',
      '            const extCur = _path.extname(seg || "").toLowerCase();',
      '            const nm = ((extCur ? seg.slice(0, -extCur.length) : seg) || "web_image").slice(0, 64) + sn.ext;',
      '            return { ok: true, name: nm, mime: sn.mime, ext: sn.ext, bytes: new Uint8Array(hopRes.buffer) };',
      '          }',
      '          return { ok: false, error: "TOO_MANY_REDIRECTS" };',
      '        } catch (err) {',
      '          return { ok: false, error: err && err.message ? String(err.message) : "FETCH_FAILED" };',
      '        }',
      '      };',
      '      _e.ipcMain.handle("cb:read-local-image-file", async (_ev, payload) => readLocalImageSafe(payload && payload.filePath));',
      '      _e.ipcMain.handle("cb:fetch-image-url", async (_ev, payload) => fetchRemoteImageSafe(payload && payload.url, payload && payload.referer));',
      '      _e.ipcMain.handle("cb:read-clipboard-media", async (ev) => {',
      '        pruneClipGrants();',
      '        const sid = ev && ev.sender ? ev.sender.id : 0;',
      '        const files = readClipboardFilePaths();',
      '        if (files.length > 0) {',
      '          const now = Date.now();',
      '          return {',
      '            ok: true, kind: "files",',
      '            files: files.map((f) => {',
      '              const id = _crypto.randomBytes(12).toString("hex");',
      '              clipGrants.set(id, { ...f, senderId: sid, expiresAt: now + CLIP_GRANT_TTL_MS });',
      '              return { id, path: f.path, name: f.name, size: f.size, mime: f.mime };',
      '            }),',
      '          };',
      '        }',
      '        try {',
      '          const html = typeof _e.clipboard?.readHTML === "function" ? String(_e.clipboard.readHTML() || "") : "";',
      '          if (html && /<img\\b/i.test(html)) {',
      '            const plainOnly = html.replace(/<!--StartFragment-->|<!--EndFragment-->/gi, "").replace(/<[^>]+>/g, "").replace(/&nbsp;/gi, " ").trim();',
      '            const isPlaceholder = !plainOnly || /^\\[?(?:图片|image|图)\\]?$/i.test(plainOnly) || /^(?:file:\\/\\/|https?:\\/\\/|[A-Za-z]:\\\\)/i.test(plainOnly);',
      '            if (isPlaceholder) {',
      '              const imgs = [];',
      '              const rx = /<img\\b[^>]*\\bsrc=["\']([^"\']+)["\']/gi;',
      '              let m;',
      '              while ((m = rx.exec(html)) !== null && imgs.length < 10) {',
      '                const src = String(m[1] || "").replace(/&amp;/g, "&").trim();',
      '                if (!src) continue;',
      '                if (/^(?:file:\\/\\/|[A-Za-z]:[\\\\/])/i.test(src)) {',
      '                  const rLocal = await readLocalImageSafe(src);',
      '                  if (rLocal && rLocal.ok) imgs.push({ name: rLocal.name, mime: rLocal.mime, bytes: rLocal.bytes });',
      '                } else if (/^data:image\\//i.test(src)) {',
      '                  imgs.push({ dataUrl: src });',
      '                } else if (/^https?:\\/\\//i.test(src)) {',
      '                  const rWeb = await fetchRemoteImageSafe(src, "");',
      '                  if (rWeb && rWeb.ok) imgs.push({ name: rWeb.name, mime: rWeb.mime, bytes: rWeb.bytes });',
      '                }',
      '              }',
      '              if (imgs.length > 0) return { ok: true, kind: "htmlImages", images: imgs };',
      '            }',
      '          }',
      '        } catch {}',
      '        try {',
      '          if (typeof _e.clipboard?.readImage === "function") {',
      '            const nImg = _e.clipboard.readImage();',
      '            if (nImg && typeof nImg.isEmpty === "function" && !nImg.isEmpty()) {',
      '              const png = nImg.toPNG();',
      '              if (png && png.length > 0) {',
      '                return { ok: true, kind: "imageBytes", name: "pasted_image_" + Date.now() + ".png", mime: "image/png", bytes: new Uint8Array(png) };',
      '              }',
      '            }',
      '          }',
      '        } catch {}',
      '        return { ok: true, kind: "empty" };',
      '      });',
      '    }',
      '    const triggerClipFilePaste = (wc) => {',
      '      try { wc.executeJavaScript("window.dispatchEvent(new CustomEvent(\\"cb-paste-clipboard-files\\"))").catch(() => {}); } catch {}',
      '    };',
    );
  }
  if (enableCtx) {
    lines.push(
      '    const attach = (wc) => {',
      '      if (!wc || wc.__cbCtxMenuAttached) return;',
      '      wc.__cbCtxMenuAttached = true;',
      '      wc.on("context-menu", (_ev, params) => {',
      '        try {',
      '          const p = params || {};',
      '          const ef = p.editFlags || {};',
      '          const hasSel = Boolean(p.selectionText && String(p.selectionText).trim().length > 0);',
      enableClip ? '          let hasClipMedia = readClipboardFilePaths().length > 0; if (!hasClipMedia) { try { const ni = _e.clipboard?.readImage?.(); if (ni && !ni.isEmpty()) hasClipMedia = true; } catch {} }' : '          const hasClipMedia = false;',
      '          const items = [];',
      '          if (p.mediaType === "image") {',
      '            items.push({ label: "复制图片", click: () => { try { wc.copyImageAt(p.x, p.y); } catch {} } });',
      '            if (p.srcURL && /^https?:\\/\\//i.test(p.srcURL)) {',
      '              items.push({ label: "复制图片链接", click: () => { try { _e.clipboard.writeText(p.srcURL); } catch {} } });',
      '            }',
      '          }',
      '          if (p.isEditable) {',
      '            if (items.length) items.push({ type: "separator" });',
      '            items.push(',
      '              { label: "撤销", role: "undo", enabled: ef.canUndo !== false },',
      '              { label: "重做", role: "redo", enabled: ef.canRedo !== false },',
      '              { type: "separator" },',
      '              { label: "剪切", role: "cut", enabled: Boolean(ef.canCut || hasSel) },',
      '              { label: "复制", role: "copy", enabled: Boolean(ef.canCopy || hasSel) },',
      enableClip
        ? '              { label: "粘贴", enabled: Boolean(ef.canPaste !== false || hasClipMedia), click: () => { if (hasClipMedia) { triggerClipFilePaste(wc); } else { try { wc.paste(); } catch {} } } },'
        : '              { label: "粘贴", role: "paste", enabled: ef.canPaste !== false },',
      '              { label: "粘贴为纯文本", role: "pasteAndMatchStyle", enabled: ef.canPaste !== false },',
      '              { type: "separator" },',
      '              { label: "全选", role: "selectAll", enabled: ef.canSelectAll !== false }',
      '            );',
      '          } else {',
      '            if (hasSel) {',
      '              if (items.length) items.push({ type: "separator" });',
      '              items.push(',
      '                { label: "复制", role: "copy", enabled: true },',
      '                { label: "全选", role: "selectAll", enabled: ef.canSelectAll !== false }',
      '              );',
      '            }',
      ...(enableClip
        ? [
          '            if (hasClipMedia) {',
          '              if (items.length) items.push({ type: "separator" });',
          '              items.push({ label: "粘贴图片/文件到输入框", click: () => triggerClipFilePaste(wc) });',
          '            }',
        ]
        : []),
      '          }',
      '          if (items.length > 0) {',
      '            const win = (_e.BrowserWindow && typeof _e.BrowserWindow.fromWebContents === "function")',
      '              ? (_e.BrowserWindow.fromWebContents(wc) || undefined)',
      '              : undefined;',
      '            _e.Menu.buildFromTemplate(items).popup({ window: win });',
      '          }',
      '        } catch { /* ignore */ }',
      '      });',
      '    };',
      '    _e.app.on("web-contents-created", (_ev, wc) => attach(wc));',
      '    if (typeof _e.webContents?.getAllWebContents === "function") {',
      '      for (const wc of _e.webContents.getAllWebContents()) attach(wc);',
      '    }',
    );
  }
  lines.push('  } catch { /* ignore */ }');
  return lines.map((line) => `${prefix}${line}`).join('\n');
}

function buildMainContextMenuSnippet(features) {
  const f = normalizePatchFeatures(features);
  const enableCtx = f.contextMenu === true;
  const enableClip = f.universalPaste === true;
  if (!enableCtx && !enableClip) return '';
  return [
    MAIN_CTX_MENU_START,
    '(function () {',
    '  if (global.__CB_AIONUI_CTX_MENU__) return;',
    '  global.__CB_AIONUI_CTX_MENU__ = true;',
    buildContextMenuAttachBody({
      electronExpr: 'require("electron")',
      fsExpr: 'require("node:fs")',
      pathExpr: 'require("node:path")',
      cryptoExpr: 'require("node:crypto")',
      httpExpr: 'require("node:http")',
      httpsExpr: 'require("node:https")',
      dnsExpr: 'require("node:dns")',
      netExpr: 'require("node:net")',
      prefix: '',
      enableCtx,
      enableClip,
    }),
    '})();',
    MAIN_CTX_MENU_END,
  ].join('\n');
}

/** ESM 兼容版本：当未来 AionUi 主进程迁移到 ES Module 时通过动态 import 挂载。 */
function buildMainContextMenuEsmSnippet(features) {
  const f = normalizePatchFeatures(features);
  const enableCtx = f.contextMenu === true;
  const enableClip = f.universalPaste === true;
  if (!enableCtx && !enableClip) return '';
  return [
    MAIN_CTX_MENU_START,
    '(function () {',
    '  if (globalThis.__CB_AIONUI_CTX_MENU__) return;',
    '  globalThis.__CB_AIONUI_CTX_MENU__ = true;',
    '  Promise.all([import("electron"), import("node:fs"), import("node:path"), import("node:crypto"), import("node:http"), import("node:https"), import("node:dns"), import("node:net")]).then(([_m, _fm, _pm, _cm, _hm, _hsm, _dm, _nm]) => {',
    buildContextMenuAttachBody({
      electronExpr: '(_m && _m.default) ? _m.default : _m',
      fsExpr: '(_fm && _fm.default) ? _fm.default : _fm',
      pathExpr: '(_pm && _pm.default) ? _pm.default : _pm',
      cryptoExpr: '(_cm && _cm.default) ? _cm.default : _cm',
      httpExpr: '(_hm && _hm.default) ? _hm.default : _hm',
      httpsExpr: '(_hsm && _hsm.default) ? _hsm.default : _hsm',
      dnsExpr: '(_dm && _dm.default) ? _dm.default : _dm',
      netExpr: '(_nm && _nm.default) ? _nm.default : _nm',
      prefix: '  ',
      enableCtx,
      enableClip,
    }),
    '  }).catch(() => {});',
    '})();',
    MAIN_CTX_MENU_END,
  ].join('\n');
}

function applyMarkedBlock(src, startTag, endTag, block) {
  if (src.includes(startTag) && src.includes(endTag)) {
    return src.replace(
      new RegExp(`${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`),
      () => block,
    );
  }
  return `${src.replace(/\s*$/, '')}\n${block}\n`;
}

function isJsSourceCommonJs(src) {
  try {
    new vm.Script(src, { filename: 'probe-cjs.js' });
    return true;
  } catch {
    return false;
  }
}

function injectMainContextMenu(jsText, features) {
  const f = normalizePatchFeatures(features);
  if (!f.contextMenu && !f.universalPaste) return null;
  const src = String(jsText || '');
  if (isJsSourceCommonJs(src)) {
    const block = buildMainContextMenuSnippet(f);
    if (!block) return null;
    const next = applyMarkedBlock(src, MAIN_CTX_MENU_START, MAIN_CTX_MENU_END, block);
    try {
      new vm.Script(next, { filename: 'main-index.js' });
      return next;
    } catch {
      return null;
    }
  }
  if (/\b(?:import|export)\b/.test(src)) {
    const block = buildMainContextMenuEsmSnippet(f);
    if (!block) return null;
    try {
      new vm.Script(block, { filename: 'main-context-menu-esm.js' });
    } catch {
      return null;
    }
    return applyMarkedBlock(src, MAIN_CTX_MENU_START, MAIN_CTX_MENU_END, block);
  }
  return null;
}

function hasBaseMainQuitFix(jsText) {
  const src = String(jsText || '');
  return (
    src.includes(MAIN_QUIT_FIX_START)
    && src.includes(MAIN_QUIT_FIX_END)
    && src.includes(MAIN_QUIT_FIX_VERSION_TAG)
    && src.includes(MAIN_QUIT_FIX_CLEANUP_MARK)
    && src.includes(MAIN_QUIT_FIX_SI_MARK)
  );
}

function injectMainMemGuardIfApplicable(jsText) {
  const src = String(jsText || '');
  if (!MAIN_MEM_GUARD_RE.test(src)) return src;
  if (src.includes(MAIN_MEM_GUARD_MARK)) return src;
  const appMatch = /([\w$.]+\.app)\.commandLine\.appendSwitch/.exec(src);
  const appExpr = appMatch ? appMatch[1] : '(typeof require === "function" ? require("electron")?.app : null)';
  const memBlock = [
    `applyGpuRecoveryFlags();`,
    `${MAIN_MEM_GUARD_MARK}`,
    `try {`,
    `  const _cbMemApp = ${appExpr};`,
    `  const _cbCli = _cbMemApp && _cbMemApp.commandLine;`,
    `  if (_cbCli && typeof _cbCli.appendSwitch === "function") {`,
    `    const _cbCurFlags = typeof _cbCli.getSwitchValue === "function" ? String(_cbCli.getSwitchValue("js-flags") || "") : "";`,
    `    if (!/max-old-space-size/i.test(_cbCurFlags)) {`,
    `      const _cbNextFlags = (_cbCurFlags ? _cbCurFlags.trim() + " " : "") + "--max-old-space-size=4096";`,
    `      _cbCli.appendSwitch("js-flags", _cbNextFlags);`,
    `    }`,
    `  }`,
    `} catch {}`,
  ].join('\n');
  return src.replace('applyGpuRecoveryFlags();', () => memBlock);
}

function hasCurrentMainQuitFix(jsText) {
  const src = String(jsText || '');
  if (!hasBaseMainQuitFix(src)) return false;
  if (MAIN_MEM_GUARD_RE.test(src) && !src.includes(MAIN_MEM_GUARD_MARK)) return false;
  return true;
}

function injectMainQuitRelaunchFix(jsText, features) {
  const f = normalizePatchFeatures(features);
  if (f.quitRelaunchFix !== true) return null;
  const src = String(jsText || '');
  if (!src) return null;
  if (hasCurrentMainQuitFix(src)) {
    try {
      new vm.Script(src, { filename: 'main-index-quit-fix.js' });
      return src;
    } catch {
      return null;
    }
  }
  if (hasBaseMainQuitFix(src)) {
    const upgraded = injectMainMemGuardIfApplicable(src);
    if (!hasCurrentMainQuitFix(upgraded)) return null;
    try {
      new vm.Script(upgraded, { filename: 'main-index-quit-fix.js' });
      return upgraded;
    } catch {
      return null;
    }
  }

  let next = src;

  // 必选 1：修复 Windows 下 killBackendProcessTree 对无窗口 aioncore.exe 发非强制 taskkill 后白等 5s 超时
  const reKillBackend = /function killBackendProcessTree\(([\w$]+),\s*([\w$]+)\)\s*\{\s*if\s*\(!\1\?\.pid\)\s*return Promise\.resolve\(\);\s*if\s*\(process\.platform\s*===\s*"win32"\)\s*\{[\s\S]*?const taskkillProcess\s*=\s*([\w$.]+)\.spawn\("taskkill",[\s\S]*?taskkillProcess\.unref\(\);\s*return waitForChildProcessEnd\(taskkillProcess\);\s*\}\s*catch\s*\{\s*\}\s*return Promise\.resolve\(\);\s*\}/;
  const mKill = reKillBackend.exec(next);
  if (!mKill) return null;
  const [, childParam, sigParam, spawnMod] = mKill;
  const replacementKill = [
    `function killBackendProcessTree(${childParam}, ${sigParam}) {`,
    `  if (!${childParam}?.pid) return Promise.resolve();`,
    `  ${MAIN_QUIT_FIX_START}`,
    `  ${MAIN_QUIT_FIX_VERSION_TAG}`,
    `  if (process.platform === "win32") {`,
    `    const _cbSpawnTaskkill = (forceFlag) => new Promise((resolve) => {`,
    `      const _cbArgs = ["/PID", String(${childParam}.pid), "/T"];`,
    `      if (forceFlag) _cbArgs.unshift("/F");`,
    `      try {`,
    `        const taskkillProcess = ${spawnMod}.spawn("taskkill", _cbArgs, { stdio: "ignore", windowsHide: true });`,
    `        taskkillProcess.unref();`,
    `        let _cbDone = false;`,
    `        const _cbFinish = (code) => {`,
    `          if (_cbDone) return;`,
    `          _cbDone = true;`,
    `          taskkillProcess.removeListener("error", _cbFinish);`,
    `          taskkillProcess.removeListener("exit", _cbFinish);`,
    `          taskkillProcess.removeListener("close", _cbFinish);`,
    `          resolve(typeof code === "number" ? code : 1);`,
    `        };`,
    `        taskkillProcess.once("error", () => _cbFinish(1));`,
    `        taskkillProcess.once("exit", _cbFinish);`,
    `        taskkillProcess.once("close", _cbFinish);`,
    `      } catch {`,
    `        resolve(1);`,
    `      }`,
    `    });`,
    `    if (${sigParam} === "SIGKILL") {`,
    `      return _cbSpawnTaskkill(true).then(() => {});`,
    `    }`,
    `    return _cbSpawnTaskkill(false).then((code) => {`,
    `      if (code !== 0 && ${childParam}.exitCode === null && ${childParam}.signalCode === null) {`,
    `        return _cbSpawnTaskkill(true);`,
    `      }`,
    `      return void 0;`,
    `    }).then(() => {});`,
    `  }`,
    `  ${MAIN_QUIT_FIX_END}`,
  ].join('\n');
  next = next.replace(reKillBackend, () => replacementKill);

  // 可选 1b：BackendLifecycleManager.stop() 避免子进程已退出时白等 5s 超时
  const reStop = /async stop\(\)\s*\{\s*if\s*\(!this\.childProcess\)\s*return;\s*const childProcess\s*=\s*this\.childProcess;\s*this\._status\s*=\s*"stopped";\s*const dataDir\s*=\s*this\._lastDbPath;\s*const gracefulKill\s*=\s*killBackendProcessTree\(childProcess,\s*"SIGTERM"\);\s*await new Promise\(\(resolve\)\s*=>\s*\{\s*const ([\w$]+)\s*=\s*setTimeout\(\(\)\s*=>\s*\{\s*void killBackendProcessTree\(childProcess,\s*"SIGKILL"\)\.finally\(resolve\);\s*\},\s*5e3\);\s*childProcess\.on\("exit",\s*\(\)\s*=>\s*\{\s*clearTimeout\(\1\);\s*void gracefulKill\.finally\(resolve\);\s*\}\);\s*\}\);/;
  const mStop = reStop.exec(next);
  if (mStop) {
    const [, timeoutVar] = mStop;
    const replacementStop = [
      `async stop() {`,
      `    if (!this.childProcess) return;`,
      `    const childProcess = this.childProcess;`,
      `    this._status = "stopped";`,
      `    const dataDir = this._lastDbPath;`,
      `    const gracefulKill = killBackendProcessTree(childProcess, "SIGTERM");`,
      `    await new Promise((resolve) => {`,
      `      if (childProcess.exitCode !== null || childProcess.signalCode !== null) {`,
      `        void gracefulKill.finally(resolve);`,
      `        return;`,
      `      }`,
      `      let _cbSettled = false;`,
      `      const ${timeoutVar} = setTimeout(() => {`,
      `        if (_cbSettled) return;`,
      `        _cbSettled = true;`,
      `        void killBackendProcessTree(childProcess, "SIGKILL").finally(resolve);`,
      `      }, 5e3);`,
      `      const _cbDone = () => {`,
      `        if (_cbSettled) return;`,
      `        _cbSettled = true;`,
      `        clearTimeout(${timeoutVar});`,
      `        void gracefulKill.finally(resolve);`,
      `      };`,
      `      childProcess.once("exit", _cbDone);`,
      `      void gracefulKill.then(() => {`,
      `        if (childProcess.exitCode !== null || childProcess.signalCode !== null) _cbDone();`,
      `      });`,
      `    });`,
    ].join('\n');
    next = next.replace(reStop, () => replacementStop);
  }

  // 可选 1c：runTaskkill 与 cleanupRegisteredAgentProcessesInner 提速
  const reRunTaskkill = /function runTaskkill\(([\w$]+),\s*([\w$]+)\)\s*\{\s*return new Promise\(\(resolve\)\s*=>\s*\{\s*const ([\w$]+)\s*=\s*\["\/PID",\s*String\(\1\),\s*"\/T"\];\s*if\s*\(\2\)\s*\3\.unshift\("\/F"\);\s*try\s*\{\s*const child\s*=\s*([\w$.]+)\.spawn\("taskkill",\s*\3,\s*\{\s*stdio:\s*"ignore",\s*windowsHide:\s*true\s*\}\);\s*child\.once\("error",\s*\(\)\s*=>\s*resolve\(\)\);\s*child\.once\("exit",\s*\(\)\s*=>\s*resolve\(\)\);\s*\}\s*catch\s*\{\s*resolve\(\);\s*\}\s*\}\);\s*\}/;
  const mRT = reRunTaskkill.exec(next);
  if (mRT) {
    const [, pidP, forceP, argsV, spawnModRT] = mRT;
    const replacementRT = [
      `function runTaskkill(${pidP}, ${forceP}) {`,
      `  return new Promise((resolve) => {`,
      `    const ${argsV} = ["/PID", String(${pidP}), "/T"];`,
      `    if (${forceP}) ${argsV}.unshift("/F");`,
      `    try {`,
      `      const child = ${spawnModRT}.spawn("taskkill", ${argsV}, { stdio: "ignore", windowsHide: true });`,
      `      child.once("error", () => resolve());`,
      `      child.once("exit", (code) => {`,
      `        if (!${forceP} && code !== 0 && typeof isProcessAlive === "function" && isProcessAlive(${pidP})) {`,
      `          void runTaskkill(${pidP}, true).then(resolve);`,
      `          return;`,
      `        }`,
      `        resolve();`,
      `      });`,
      `    } catch {`,
      `      resolve();`,
      `    }`,
      `  });`,
      `}`,
    ].join('\n');
    next = next.replace(reRunTaskkill, () => replacementRT);
  }

  const reAgentClean = /(for\s*\(const entry of registry\.processes\)\s*\{\s*await terminateRegisteredProcess\(entry,\s*"SIGTERM"\);\s*\}\s*)await ([\w$]+)\(TERM_GRACE_MS\);/;
  const mAC = reAgentClean.exec(next);
  if (mAC) {
    const [, loopPart, delayFn] = mAC;
    const replacementAC = `${loopPart}if (registry.processes.some(isRegisteredProcessTreeAlive)) {\n    await ${delayFn}(TERM_GRACE_MS);\n  }`;
    next = next.replace(reAgentClean, () => replacementAC);
  }

  // 必选 2：installQuitCleanup 维护跨事件退出状态并在清理完成后先释放单实例锁再按需重启
  const reInstallQuit = /function installQuitCleanup\(([\w$]+)\)\s*\{\s*let cleanupStarted\s*=\s*false;\s*let cleanupCompleted\s*=\s*false;\s*\1\.onBeforeQuit\(\(([\w$]+)\)\s*=>\s*\{\s*if\s*\(cleanupCompleted\)\s*\{\s*return;\s*\}\s*\2\.preventDefault\(\);\s*if\s*\(cleanupStarted\)\s*\{\s*return;\s*\}\s*cleanupStarted\s*=\s*true;\s*void runQuitCleanup\(\1\)\.finally\(\(\)\s*=>\s*\{\s*cleanupCompleted\s*=\s*true;\s*\1\.quitApp\(\);\s*\}\);\s*\}\);\s*\}/;
  const mIQC = reInstallQuit.exec(next);
  if (!mIQC) return null;
  const [, depsParam, evParam] = mIQC;
  const replacementIQC = [
    `function installQuitCleanup(${depsParam}) {`,
    `  ${MAIN_QUIT_FIX_CLEANUP_MARK}`,
    `  let cleanupStarted = false;`,
    `  let cleanupCompleted = false;`,
    `  const _cbQs = globalThis.__CB_AIONUI_QUIT_STATE__ || (globalThis.__CB_AIONUI_QUIT_STATE__ = { quitting: false, cleanupCompleted: false, relaunchRequested: false, relaunchDispatched: false, deepLinkUrl: null });`,
    `  ${depsParam}.onBeforeQuit((${evParam}) => {`,
    `    if (cleanupCompleted) {`,
    `      return;`,
    `    }`,
    `    ${evParam}.preventDefault();`,
    `    if (cleanupStarted) {`,
    `      return;`,
    `    }`,
    `    cleanupStarted = true;`,
    `    _cbQs.quitting = true;`,
    `    void runQuitCleanup(${depsParam}).finally(() => {`,
    `      cleanupCompleted = true;`,
    `      _cbQs.cleanupCompleted = true;`,
    `      try {`,
    `        const _cbApp = (typeof require === "function" ? require("electron")?.app : null) || _cbQs.appRef || null;`,
    `        if (_cbApp && typeof _cbApp.releaseSingleInstanceLock === "function") {`,
    `          _cbApp.releaseSingleInstanceLock();`,
    `        }`,
    `        if (_cbQs.relaunchRequested && !_cbQs.relaunchDispatched && _cbApp && typeof _cbApp.relaunch === "function") {`,
    `          _cbQs.relaunchDispatched = true;`,
    `          console.log("[AionUi] Relaunching fresh instance after quit cleanup");`,
    `          if (_cbQs.deepLinkUrl) _cbApp.relaunch({ args: [_cbQs.deepLinkUrl] });`,
    `          else _cbApp.relaunch();`,
    `        }`,
    `      } catch {}`,
    `      ${depsParam}.quitApp();`,
    `    });`,
    `  });`,
    `}`,
  ].join('\n');
  next = next.replace(reInstallQuit, () => replacementIQC);

  // 必选 3：second-instance 在退出中/清理完成尾窗口绝不新建窗，转为登记延后清理后重开
  const reSecondInst = /(([\w$.]+\.app)\.on\("second-instance",\s*\(([^)]*)\)\s*=>\s*\{\r?\n\s*const deepLinkUrl\s*=\s*[^;\n]+;)/;
  const mSI = reSecondInst.exec(next);
  if (!mSI) return null;
  const [, siPrefix, appExpr] = mSI;
  const replacementSI = [
    siPrefix,
    `    ${MAIN_QUIT_FIX_SI_MARK}`,
    `    const _cbQs = globalThis.__CB_AIONUI_QUIT_STATE__ || (globalThis.__CB_AIONUI_QUIT_STATE__ = { quitting: false, cleanupCompleted: false, relaunchRequested: false, relaunchDispatched: false, deepLinkUrl: null });`,
    `    if (!_cbQs.appRef) _cbQs.appRef = ${appExpr};`,
    `    if ((typeof getIsQuitting === "function" && getIsQuitting()) || (_cbQs && _cbQs.quitting)) {`,
    `      console.log("[AionUi] second-instance received while quitting; deferring clean relaunch");`,
    `      _cbQs.relaunchRequested = true;`,
    `      if (deepLinkUrl && !_cbQs.deepLinkUrl) _cbQs.deepLinkUrl = deepLinkUrl;`,
    `      if (_cbQs.cleanupCompleted && !_cbQs.relaunchDispatched) {`,
    `        _cbQs.relaunchDispatched = true;`,
    `        try {`,
    `          const _cbApp = ${appExpr} || (typeof require === "function" ? require("electron")?.app : null);`,
    `          if (_cbApp && typeof _cbApp.releaseSingleInstanceLock === "function") _cbApp.releaseSingleInstanceLock();`,
    `          if (_cbApp && typeof _cbApp.relaunch === "function") {`,
    `            if (_cbQs.deepLinkUrl) _cbApp.relaunch({ args: [_cbQs.deepLinkUrl] });`,
    `            else _cbApp.relaunch();`,
    `          }`,
    `        } catch {}`,
    `      }`,
    `      return;`,
    `    }`,
  ].join('\n');
  next = next.replace(reSecondInst, () => replacementSI);
  next = injectMainMemGuardIfApplicable(next);

  if (!hasCurrentMainQuitFix(next)) return null;
  try {
    new vm.Script(next, { filename: 'main-index-quit-fix.js' });
    return next;
  } catch {
    return null;
  }
}

function buildPreloadClipboardSnippet() {
  return [
    PRELOAD_CLIP_START,
    '(function () {',
    '  if (globalThis.__CB_PRELOAD_CLIP__) return;',
    '  globalThis.__CB_PRELOAD_CLIP__ = true;',
    '  try {',
    '    const _e = require("electron");',
    '    if (_e && _e.contextBridge && _e.ipcRenderer) {',
    '      _e.contextBridge.exposeInMainWorld("__cbClipboard", {',
    '        readFiles: () => _e.ipcRenderer.invoke("cb:read-clipboard-files"),',
    '        readFileBytes: (id) => _e.ipcRenderer.invoke("cb:read-clipboard-file-bytes", { id }),',
    '        readMedia: () => _e.ipcRenderer.invoke("cb:read-clipboard-media"),',
    '        readLocalImage: (filePath) => _e.ipcRenderer.invoke("cb:read-local-image-file", { filePath }),',
    '        fetchImageUrl: (url, referer) => _e.ipcRenderer.invoke("cb:fetch-image-url", { url, referer }),',
    '      });',
    '    }',
    '  } catch { /* ignore */ }',
    '})();',
    PRELOAD_CLIP_END,
  ].join('\n');
}

function buildPreloadClipboardEsmSnippet() {
  return [
    PRELOAD_CLIP_START,
    '(function () {',
    '  if (globalThis.__CB_PRELOAD_CLIP__) return;',
    '  globalThis.__CB_PRELOAD_CLIP__ = true;',
    '  import("electron").then((_m) => {',
    '    const _e = (_m && _m.default) ? _m.default : _m;',
    '    if (_e && _e.contextBridge && _e.ipcRenderer) {',
    '      _e.contextBridge.exposeInMainWorld("__cbClipboard", {',
    '        readFiles: () => _e.ipcRenderer.invoke("cb:read-clipboard-files"),',
    '        readFileBytes: (id) => _e.ipcRenderer.invoke("cb:read-clipboard-file-bytes", { id }),',
    '        readMedia: () => _e.ipcRenderer.invoke("cb:read-clipboard-media"),',
    '        readLocalImage: (filePath) => _e.ipcRenderer.invoke("cb:read-local-image-file", { filePath }),',
    '        fetchImageUrl: (url, referer) => _e.ipcRenderer.invoke("cb:fetch-image-url", { url, referer }),',
    '      });',
    '    }',
    '  }).catch(() => {});',
    '})();',
    PRELOAD_CLIP_END,
  ].join('\n');
}

function injectPreloadClipboard(jsText) {
  const src = String(jsText || '');
  if (!src) return null;
  if (isJsSourceCommonJs(src)) {
    const block = buildPreloadClipboardSnippet();
    const next = applyMarkedBlock(src, PRELOAD_CLIP_START, PRELOAD_CLIP_END, block);
    try {
      new vm.Script(next, { filename: 'preload-index.js' });
      return next;
    } catch {
      return null;
    }
  }
  if (/\b(?:import|export)\b/.test(src)) {
    const block = buildPreloadClipboardEsmSnippet();
    try {
      new vm.Script(block, { filename: 'preload-clip-esm.js' });
    } catch {
      return null;
    }
    return applyMarkedBlock(src, PRELOAD_CLIP_START, PRELOAD_CLIP_END, block);
  }
  return null;
}

function injectHtml(html) {
  const marker = `${ANCHOR_START}<script src="./${SCRIPT_NAME}" defer></script>${ANCHOR_END}`;
  if (html.includes(ANCHOR_START) && html.includes(ANCHOR_END)) {
    return html.replace(
      new RegExp(`${ANCHOR_START}[\\s\\S]*?${ANCHOR_END}`),
      () => marker,
    );
  }
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, () => `${marker}\n</body>`);
  }
  return `${html}\n${marker}\n`;
}

function inspectAsarAnchorState(asarPath) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) {
      return { valid: false, hasAnchor: false, error: 'missing' };
    }
    const st = fs.statSync(asarPath);
    if (!st.isFile() || st.size <= 1024) {
      return { valid: false, hasAnchor: false, error: 'too_small' };
    }
    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = parseAsarHeader(fd);
      const indexNode = getNodeByPath(parsed.headerObj, 'out/renderer/index.html');
      if (!indexNode || indexNode.offset == null) {
        return { valid: true, hasAnchor: false };
      }
      const size = Number(indexNode.size);
      if (!Number.isFinite(size) || size < 0) {
        return { valid: false, hasAnchor: false, error: 'invalid_index_size' };
      }
      const offset = parsed.dataOffset + Number(indexNode.offset);
      const buf = Buffer.alloc(size);
      const readBytes = fs.readSync(fd, buf, 0, size, offset);
      if (readBytes !== size) {
        return { valid: false, hasAnchor: false, error: 'truncated_index' };
      }
      return { valid: true, hasAnchor: buf.toString('utf8').includes(ANCHOR_START) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { valid: false, hasAnchor: false, error: err && err.message ? String(err.message) : String(err) };
  }
}

function asarContainsAnchor(asarPath) {
  return inspectAsarAnchorState(asarPath).hasAnchor;
}

let _aionRunningCache = { at: 0, value: null };
let _aionRunningInflight = null;
let _asarOpChain = Promise.resolve();
const _inspectCache = new Map();

function withAsarMutex(fn) {
  const run = _asarOpChain.then(() => fn(), () => fn());
  _asarOpChain = run.catch(() => {});
  return run;
}

function clearInspectCache() {
  _inspectCache.clear();
}

/** 异步刷新本机 AionUi.exe 进程状态（5s TTL 缓存），避免阻塞事件循环。 */
function refreshAionUiProcessRunningAsync(force = false) {
  if (process.platform !== 'win32') {
    _aionRunningCache = { at: Date.now(), value: false };
    return Promise.resolve(false);
  }
  const now = Date.now();
  if (!force && _aionRunningCache.value !== null && (now - _aionRunningCache.at) < 5000) {
    return Promise.resolve(_aionRunningCache.value);
  }
  if (!force && _aionRunningInflight) return _aionRunningInflight;
  const startedAt = now;
  const p = new Promise((resolve) => {
    try {
      execFile('tasklist', ['/FI', 'IMAGENAME eq AionUi.exe', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      }, (err, stdout) => {
        const running = !err && /AionUi\.exe/i.test(String(stdout || ''));
        if (force || startedAt >= _aionRunningCache.at) {
          _aionRunningCache = { at: Date.now(), value: running };
        }
        if (!force && _aionRunningInflight === p) _aionRunningInflight = null;
        resolve(running);
      });
    } catch {
      const fallback = _aionRunningCache.value !== null ? Boolean(_aionRunningCache.value) : false;
      if (_aionRunningCache.value === null) {
        _aionRunningCache = { at: Date.now(), value: fallback };
      }
      if (!force && _aionRunningInflight === p) _aionRunningInflight = null;
      resolve(fallback);
    }
  });
  if (!force) _aionRunningInflight = p;
  return p;
}

/** 检测本机 AionUi.exe 进程是否正在运行（Windows，5s 缓存 + 异步刷新）。 */
function isAionUiProcessRunning() {
  if (process.platform !== 'win32') return false;
  const now = Date.now();
  if (_aionRunningCache.value !== null && (now - _aionRunningCache.at) < 5000) {
    return _aionRunningCache.value;
  }
  if (_aionRunningCache.value !== null) {
    refreshAionUiProcessRunningAsync().catch(() => {});
    return _aionRunningCache.value;
  }
  let running = false;
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq AionUi.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    running = /AionUi\.exe/i.test(String((r && r.stdout) || ''));
  } catch {
    running = false;
  }
  _aionRunningCache = { at: now, value: running };
  return running;
}

function isDefaultAionUiAsarPath(asarPath) {
  if (process.platform !== 'win32' || !asarPath) return false;
  try {
    return path.resolve(asarPath).toLowerCase() === path.resolve(defaultAionUiAsarPath()).toLowerCase();
  } catch {
    return false;
  }
}

async function relaunchAionUiVerified(opts = {}) {
  if (process.platform !== 'win32' && typeof opts.isRunning !== 'function' && typeof opts.launch !== 'function') {
    return { verified: false, attempts: 0, waitedMs: 0, skipped: 'non_win32' };
  }
  const launchFn = typeof opts.launch === 'function'
    ? opts.launch
    : () => hostBridge.openAionUi();
  const isRunningFn = typeof opts.isRunning === 'function' ? opts.isRunning : refreshAionUiProcessRunningAsync;
  const sleepFn = typeof opts.sleep === 'function' ? opts.sleep : sleep;
  const pollMs = Math.max(1, Number(opts.pollMs) > 0 ? Number(opts.pollMs) : 500);
  const goneTimeoutMs = Math.max(0, opts.goneTimeoutMs !== undefined ? Number(opts.goneTimeoutMs) : 5000);
  const upTimeoutMs = Math.max(0, opts.upTimeoutMs !== undefined ? Number(opts.upTimeoutMs) : 8000);
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) > 0 ? Math.floor(Number(opts.maxAttempts)) : 2);
  let waitedMs = 0;
  let attempts = 0;

  let goneWaited = 0;
  while (goneWaited < goneTimeoutMs) {
    let running = false;
    try { running = Boolean(await isRunningFn()); } catch { running = false; }
    if (!running) break;
    await sleepFn(pollMs);
    goneWaited += pollMs;
    waitedMs += pollMs;
  }

  for (let i = 0; i < maxAttempts; i += 1) {
    attempts += 1;
    try { await launchFn(); } catch { /* ignore launch error, verify via poll */ }
    let upWaited = 0;
    while (upWaited <= upTimeoutMs) {
      let running = false;
      try { running = Boolean(await isRunningFn()); } catch { running = false; }
      if (running) {
        return { verified: true, attempts, waitedMs };
      }
      if (upWaited >= upTimeoutMs) break;
      await sleepFn(pollMs);
      upWaited += pollMs;
      waitedMs += pollMs;
    }
  }
  return { verified: false, attempts, waitedMs };
}

/**
 * 检测 app.asar 是否正在被占用：先做零写入 r+ 探测；若为本机默认 AionUi app.asar
 * 且 r+ 未报错（Chromium 共享只读句柄仍会阻断重命名），再结合 AionUi.exe 进程状态判定。
 */
function isAsarLocked(asarPath) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) return false;
    const fd = fs.openSync(asarPath, 'r+');
    fs.closeSync(fd);
    if (isDefaultAionUiAsarPath(asarPath)) {
      return isAionUiProcessRunning();
    }
    return false;
  } catch (err) {
    return isLockedError(err);
  }
}

function resolvePaths(opts = {}) {
  const asarPath = opts.asarPath || defaultAionUiAsarPath();
  const backupPath = opts.backupPath || `${asarPath}.claudebridge.orig`;
  const mediaBaseUrl = opts.mediaBaseUrl || process.env.CLAUDEBRIDGE_MEDIA_BASE_URL || 'http://127.0.0.1:3080';
  let mediaToken = opts.mediaToken;
  if (mediaToken == null) {
    try {
      mediaToken = hostBridge.getAionUiMediaToken();
    } catch {
      mediaToken = '';
    }
  }
  const features = resolveFeatures(opts);
  return {
    asarPath,
    backupPath,
    mediaBaseUrl,
    mediaToken,
    features,
    ...(typeof opts.isLocked === 'function' ? { isLocked: opts.isLocked } : {}),
  };
}

function needsStaticProxy(features) {
  const f = features || {};
  return Boolean(
    f.quotaWidget === true
    || f.mediaInlinePlayer === true
    || f.teamRolesPanel === true
    || f.projectFolders === true
    || f.composerPrefs === true
    || f.universalPaste === true
    || f.efficiencyViz === true
  );
}

/**
 * 单次只读扫描 app.asar 内部各增强项是否已存在且与当前代码指纹一致。
 */
function inspectAsarPatchState(asarPath, opts = {}) {
  const features = resolveFeatures(opts);
  const anyEnabled = Object.values(features).some(Boolean);
  const wantStatic = needsStaticProxy(features);
  const wantMainCtx = features.contextMenu === true || features.universalPaste === true;
  const wantMainQuitFix = features.quitRelaunchFix === true;
  const wantPreload = features.universalPaste === true;

  const expectedScript = anyEnabled ? buildInjectedScript({ ...opts, features }) : '';
  const expectedScriptSha = anyEnabled ? sha256(Buffer.from(expectedScript, 'utf8')) : '';
  const expectedProxyBlock = wantStatic ? buildStaticProxySnippet({ ...opts, features }) : '';
  const expectedCtxCjs = wantMainCtx ? buildMainContextMenuSnippet(features) : '';
  const expectedCtxEsm = wantMainCtx ? buildMainContextMenuEsmSnippet(features) : '';
  const expectedPreloadCjs = wantPreload ? buildPreloadClipboardSnippet() : '';
  const expectedPreloadEsm = wantPreload ? buildPreloadClipboardEsmSnippet() : '';
  const details = {
    indexAnchored: false,
    scriptExists: false,
    scriptUpToDate: false,
    staticProxyApplicable: false,
    staticProxyAnchored: false,
    staticProxyUpToDate: false,
    mainCtxApplicable: false,
    mainCtxAnchored: false,
    mainCtxUpToDate: false,
    mainQuitFixApplicable: false,
    mainQuitFixAnchored: false,
    mainQuitFixUpToDate: false,
    preloadClipApplicable: false,
    preloadClipAnchored: false,
    preloadClipUpToDate: false,
  };
  try {
    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = parseAsarHeader(fd);
      const htmlText = readEntryUtf8(fd, parsed, 'out/renderer/index.html');
      if (typeof htmlText === 'string') {
        details.indexAnchored = htmlText.includes(ANCHOR_START) && htmlText.includes(ANCHOR_END);
      }

      const scriptText = readEntryUtf8(fd, parsed, `out/renderer/${SCRIPT_NAME}`);
      if (typeof scriptText === 'string') {
        details.scriptExists = true;
        details.scriptUpToDate = anyEnabled && sha256(Buffer.from(scriptText, 'utf8')) === expectedScriptSha;
      }

      const staticRel = findStaticServerRel(parsed.headerObj);
      if (staticRel) {
        const staticText = readEntryUtf8(fd, parsed, staticRel);
        if (typeof staticText === 'string') {
          details.staticProxyAnchored = staticText.includes(STATIC_PROXY_START) && staticText.includes(STATIC_PROXY_END);
          details.staticProxyApplicable = wantStatic && injectStaticServer(staticText, { ...opts, features }) !== null;
          details.staticProxyUpToDate = wantStatic && expectedProxyBlock ? staticText.includes(expectedProxyBlock) : false;
        }
      }

      const mainText = readEntryUtf8(fd, parsed, 'out/main/index.js');
      if (typeof mainText === 'string') {
        details.mainCtxAnchored = mainText.includes(MAIN_CTX_MENU_START) && mainText.includes(MAIN_CTX_MENU_END);
        details.mainCtxApplicable = wantMainCtx && injectMainContextMenu(mainText, features) !== null;
        details.mainCtxUpToDate = wantMainCtx && ((expectedCtxCjs && mainText.includes(expectedCtxCjs)) || (expectedCtxEsm && mainText.includes(expectedCtxEsm)));
        details.mainQuitFixAnchored = (
          mainText.includes(MAIN_QUIT_FIX_START)
          && mainText.includes(MAIN_QUIT_FIX_END)
          && mainText.includes(MAIN_QUIT_FIX_CLEANUP_MARK)
          && mainText.includes(MAIN_QUIT_FIX_SI_MARK)
        );
        details.mainQuitFixApplicable = wantMainQuitFix && (details.mainQuitFixAnchored || injectMainQuitRelaunchFix(mainText, features) !== null);
        details.mainQuitFixUpToDate = wantMainQuitFix && hasCurrentMainQuitFix(mainText);
      }

      const preloadText = readEntryUtf8(fd, parsed, 'out/preload/index.js');
      if (typeof preloadText === 'string') {
        details.preloadClipAnchored = preloadText.includes(PRELOAD_CLIP_START) && preloadText.includes(PRELOAD_CLIP_END);
        details.preloadClipApplicable = wantPreload && injectPreloadClipboard(preloadText) !== null;
        details.preloadClipUpToDate = wantPreload && (preloadText.includes(expectedPreloadCjs) || preloadText.includes(expectedPreloadEsm));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {
      patched: false,
      upToDate: false,
      features,
      details,
    };
  }

  let upToDate = false;
  if (!anyEnabled) {
    upToDate = Boolean(
      !details.indexAnchored
      && !details.staticProxyAnchored
      && !details.mainCtxAnchored
      && !details.mainQuitFixAnchored
      && !details.preloadClipAnchored
    );
  } else {
    const staticOk = wantStatic
      ? (!details.staticProxyApplicable || details.staticProxyUpToDate)
      : !details.staticProxyAnchored;
    const mainCtxOk = wantMainCtx
      ? (!details.mainCtxApplicable || details.mainCtxUpToDate)
      : !details.mainCtxAnchored;
    const mainQuitFixOk = wantMainQuitFix
      ? (!details.mainQuitFixApplicable || details.mainQuitFixUpToDate)
      : !details.mainQuitFixAnchored;
    const preloadOk = wantPreload
      ? (!details.preloadClipApplicable || details.preloadClipUpToDate)
      : !details.preloadClipAnchored;
    upToDate = Boolean(
      details.indexAnchored
      && details.scriptExists
      && details.scriptUpToDate
      && staticOk
      && mainCtxOk
      && mainQuitFixOk
      && preloadOk
    );
  }
  return {
    patched: details.indexAnchored,
    upToDate,
    features,
    details,
  };
}

function getPatchStatus(opts = {}) {
  const resolved = resolvePaths(opts);
  const { asarPath, backupPath, features } = resolved;
  const exists = fs.existsSync(asarPath);
  const backupExists = fs.existsSync(backupPath);
  const lockCheck = typeof opts.isLocked === 'function' ? opts.isLocked : isAsarLocked;
  const locked = exists ? Boolean(lockCheck(asarPath)) : false;
  let inspection;
  if (exists) {
    let cacheKey = '';
    try {
      const st = fs.statSync(asarPath);
      cacheKey = JSON.stringify({
        p: path.resolve(asarPath),
        m: st.mtimeMs,
        s: st.size,
        b: resolved.mediaBaseUrl,
        t: resolved.mediaToken,
        f: resolved.features,
      });
    } catch {
      cacheKey = '';
    }
    if (cacheKey && _inspectCache.has(cacheKey)) {
      inspection = _inspectCache.get(cacheKey);
    } else {
      inspection = inspectAsarPatchState(asarPath, resolved);
      if (cacheKey) {
        if (_inspectCache.size >= 16) _inspectCache.clear();
        _inspectCache.set(cacheKey, inspection);
      }
    }
  } else {
    inspection = {
      patched: false,
      upToDate: false,
      features,
      details: {
        indexAnchored: false,
        scriptExists: false,
        scriptUpToDate: false,
        staticProxyApplicable: false,
        staticProxyAnchored: false,
        staticProxyUpToDate: false,
        mainCtxApplicable: false,
        mainCtxAnchored: false,
        mainCtxUpToDate: false,
        mainQuitFixApplicable: false,
        mainQuitFixAnchored: false,
        mainQuitFixUpToDate: false,
        preloadClipApplicable: false,
        preloadClipAnchored: false,
        preloadClipUpToDate: false,
      },
    };
  }
  const patched = inspection.patched;
  const upToDate = exists && inspection.upToDate;
  const needsRepatch = exists && !upToDate;
  const aionUiUpdated = exists && !inspection.details.indexAnchored && backupExists;
  return {
    ok: true,
    asarPath,
    backupPath,
    exists,
    backupExists,
    patched,
    upToDate,
    needsRepatch,
    aionUiUpdated,
    locked,
    features: inspection.features,
    featureCategories: PATCH_FEATURE_CATEGORIES,
    featureCatalog: PATCH_FEATURE_CATALOG,
    details: inspection.details,
  };
}

async function rebuildPatchedAsar({ sourceAsar, destAsar, mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const wantStatic = needsStaticProxy(f);
  const wantMainCtx = f.contextMenu === true || f.universalPaste === true;
  const wantMainQuitFix = f.quitRelaunchFix === true;
  const wantMain = wantMainCtx || wantMainQuitFix;
  const wantPreload = f.universalPaste === true;
  const fd = fs.openSync(sourceAsar, 'r');
  let parsed;
  try {
    parsed = parseAsarHeader(fd);
  } finally {
    fs.closeSync(fd);
  }

  const headerObj = JSON.parse(JSON.stringify(parsed.headerObj));
  const indexRel = 'out/renderer/index.html';
  const scriptRel = `out/renderer/${SCRIPT_NAME}`;
  const indexNode = getNodeByPath(headerObj, indexRel);
  if (!indexNode || indexNode.offset == null) {
    throw new Error('ASAR missing out/renderer/index.html');
  }

  const warnings = [];

  // Read original index.html
  const srcFd = fs.openSync(sourceAsar, 'r');
  let indexBuf;
  try {
    const size = Number(indexNode.size);
    const offset = parsed.dataOffset + Number(indexNode.offset);
    indexBuf = Buffer.alloc(size);
    fs.readSync(srcFd, indexBuf, 0, size, offset);
  } finally {
    fs.closeSync(srcFd);
  }

  const newHtml = Buffer.from(injectHtml(indexBuf.toString('utf8')), 'utf8');
  const newScript = Buffer.from(buildInjectedScript({ mediaBaseUrl, mediaToken, features: f }), 'utf8');

  const staticRel = wantStatic ? findStaticServerRel(headerObj) : null;
  let staticNode = null;
  let newStaticBuf = null;
  if (staticRel) {
    staticNode = getNodeByPath(headerObj, staticRel);
    const sFd = fs.openSync(sourceAsar, 'r');
    let staticOrigBuf;
    try {
      const sSize = Number(staticNode.size);
      const sOff = parsed.dataOffset + Number(staticNode.offset);
      staticOrigBuf = Buffer.alloc(sSize);
      fs.readSync(sFd, staticOrigBuf, 0, sSize, sOff);
    } finally {
      fs.closeSync(sFd);
    }
    const patchedStatic = injectStaticServer(staticOrigBuf.toString('utf8'), { mediaBaseUrl, mediaToken, features: f });
    if (patchedStatic != null) {
      newStaticBuf = Buffer.from(patchedStatic, 'utf8');
    } else {
      warnings.push('static-proxy-skipped');
    }
  }

  const mainRel = 'out/main/index.js';
  const mainNode = wantMain ? getNodeByPath(headerObj, mainRel) : null;
  let newMainBuf = null;
  let mainCtxApplied = false;
  let mainQuitFixApplied = false;
  if (mainNode && mainNode.offset != null) {
    const mFd = fs.openSync(sourceAsar, 'r');
    let mainOrigBuf;
    try {
      const mSize = Number(mainNode.size);
      const mOff = parsed.dataOffset + Number(mainNode.offset);
      mainOrigBuf = Buffer.alloc(mSize);
      fs.readSync(mFd, mainOrigBuf, 0, mSize, mOff);
    } finally {
      fs.closeSync(mFd);
    }
    let mainText = mainOrigBuf.toString('utf8');
    if (wantMainQuitFix) {
      const patchedQuit = injectMainQuitRelaunchFix(mainText, f);
      if (patchedQuit != null) {
        mainText = patchedQuit;
        mainQuitFixApplied = true;
      } else {
        warnings.push('main-quit-relaunch-fix-skipped');
      }
    }
    if (wantMainCtx) {
      const patchedCtx = injectMainContextMenu(mainText, f);
      if (patchedCtx != null) {
        mainText = patchedCtx;
        mainCtxApplied = true;
      } else {
        warnings.push('main-context-menu-skipped');
      }
    }
    if (mainCtxApplied || mainQuitFixApplied) {
      newMainBuf = Buffer.from(mainText, 'utf8');
    }
  }

  const preloadRel = 'out/preload/index.js';
  const preloadNode = wantPreload ? getNodeByPath(headerObj, preloadRel) : null;
  let newPreloadBuf = null;
  if (preloadNode && preloadNode.offset != null) {
    const pFd = fs.openSync(sourceAsar, 'r');
    let preloadOrigBuf;
    try {
      const pSize = Number(preloadNode.size);
      const pOff = parsed.dataOffset + Number(preloadNode.offset);
      preloadOrigBuf = Buffer.alloc(pSize);
      fs.readSync(pFd, preloadOrigBuf, 0, pSize, pOff);
    } finally {
      fs.closeSync(pFd);
    }
    const patchedPreload = injectPreloadClipboard(preloadOrigBuf.toString('utf8'));
    if (patchedPreload != null) {
      newPreloadBuf = Buffer.from(patchedPreload, 'utf8');
    } else {
      warnings.push('preload-clipboard-skipped');
    }
  }

  const maxEnd = computeMaxPayloadEnd(headerObj, sourceAsar, parsed.dataOffset);

  // Spec: append only modified/new files at end, update size/offset/integrity
  // Electron C++ Archive: size=Number(整数), offset=十进制 String
  const newIndexOffset = maxEnd;
  const newScriptOffset = newIndexOffset + newHtml.length;
  const newStaticOffset = newScriptOffset + newScript.length;
  const newMainOffset = newStaticOffset + (newStaticBuf ? newStaticBuf.length : 0);
  const newPreloadOffset = newMainOffset + (newMainBuf ? newMainBuf.length : 0);

  indexNode.size = newHtml.length;
  indexNode.offset = String(newIndexOffset);
  indexNode.integrity = integrityOf(newHtml);

  ensureDirNode(headerObj, 'out/renderer');
  const renderer = getNodeByPath(headerObj, 'out/renderer');
  renderer.files[SCRIPT_NAME] = {
    size: newScript.length,
    offset: String(newScriptOffset),
    integrity: integrityOf(newScript),
  };

  if (staticNode && newStaticBuf) {
    staticNode.size = newStaticBuf.length;
    staticNode.offset = String(newStaticOffset);
    staticNode.integrity = integrityOf(newStaticBuf);
  }
  if (mainNode && newMainBuf) {
    mainNode.size = newMainBuf.length;
    mainNode.offset = String(newMainOffset);
    mainNode.integrity = integrityOf(newMainBuf);
  }
  if (preloadNode && newPreloadBuf) {
    preloadNode.size = newPreloadBuf.length;
    preloadNode.offset = String(newPreloadOffset);
    preloadNode.integrity = integrityOf(newPreloadBuf);
  }

  await writeAndVerifyPatchedAsar({
    sourceAsar,
    destAsar,
    parsed,
    headerObj,
    maxEnd,
    appendBuffers: [newHtml, newScript, newStaticBuf, newMainBuf, newPreloadBuf],
    onRenamed: clearInspectCache,
    verifyFn: (verifyFd, v) => {
      const vIndex = getNodeByPath(v.headerObj, indexRel);
      const vScript = getNodeByPath(v.headerObj, scriptRel);
      if (!vIndex || !vScript) throw new Error('verify missing entries');
      if (typeof vIndex.size !== 'number' || typeof vIndex.offset !== 'string') {
        throw new Error('verify index size/offset types invalid');
      }
      if (typeof vScript.size !== 'number' || typeof vScript.offset !== 'string') {
        throw new Error('verify script size/offset types invalid');
      }
      const ib = Buffer.alloc(Number(vIndex.size));
      fs.readSync(verifyFd, ib, 0, ib.length, v.dataOffset + Number(vIndex.offset));
      const sb = Buffer.alloc(Number(vScript.size));
      fs.readSync(verifyFd, sb, 0, sb.length, v.dataOffset + Number(vScript.offset));
      if (sha256(ib) !== sha256(newHtml)) throw new Error('index hash mismatch');
      if (sha256(sb) !== sha256(newScript)) throw new Error('script hash mismatch');
      if (!ib.toString('utf8').includes(ANCHOR_START)) throw new Error('anchor missing after patch');
      if (staticRel && newStaticBuf) {
        const vStatic = getNodeByPath(v.headerObj, staticRel);
        if (!vStatic || typeof vStatic.size !== 'number' || typeof vStatic.offset !== 'string') {
          throw new Error('verify static-server size/offset invalid');
        }
        const stb = Buffer.alloc(Number(vStatic.size));
        fs.readSync(verifyFd, stb, 0, stb.length, v.dataOffset + Number(vStatic.offset));
        if (sha256(stb) !== sha256(newStaticBuf)) throw new Error('static-server hash mismatch');
        if (!stb.toString('utf8').includes(STATIC_PROXY_START)) throw new Error('static-server proxy anchor missing');
      }
      if (mainNode && newMainBuf) {
        const vMain = getNodeByPath(v.headerObj, mainRel);
        if (!vMain || typeof vMain.size !== 'number' || typeof vMain.offset !== 'string') {
          throw new Error('verify main/index.js size/offset invalid');
        }
        const mtb = Buffer.alloc(Number(vMain.size));
        fs.readSync(verifyFd, mtb, 0, mtb.length, v.dataOffset + Number(vMain.offset));
        if (sha256(mtb) !== sha256(newMainBuf)) throw new Error('main/index.js hash mismatch');
        const mtbText = mtb.toString('utf8');
        if (mainCtxApplied && !mtbText.includes(MAIN_CTX_MENU_START)) throw new Error('main context-menu anchor missing');
        if (mainQuitFixApplied && !mtbText.includes(MAIN_QUIT_FIX_START)) throw new Error('main quit-relaunch anchor missing');
      }
      if (preloadNode && newPreloadBuf) {
        const vPreload = getNodeByPath(v.headerObj, preloadRel);
        if (!vPreload || typeof vPreload.size !== 'number' || typeof vPreload.offset !== 'string') {
          throw new Error('verify preload/index.js size/offset invalid');
        }
        const ptb = Buffer.alloc(Number(vPreload.size));
        fs.readSync(verifyFd, ptb, 0, ptb.length, v.dataOffset + Number(vPreload.offset));
        if (sha256(ptb) !== sha256(newPreloadBuf)) throw new Error('preload/index.js hash mismatch');
        if (!ptb.toString('utf8').includes(PRELOAD_CLIP_START)) throw new Error('preload clipboard anchor missing');
      }
    },
  });

  return {
    ok: true,
    applied: {
      html: true,
      script: true,
      staticProxy: Boolean(newStaticBuf),
      mainContextMenu: mainCtxApplied,
      mainQuitRelaunchFix: mainQuitFixApplied,
      preloadClipboard: Boolean(newPreloadBuf),
    },
    warnings,
  };
}

async function installPatchUnlocked(opts = {}) {
  const { asarPath, backupPath, mediaBaseUrl, mediaToken, features } = resolvePaths(opts);
  const allowRestart = opts.allowRestart === true;
  if (!fs.existsSync(asarPath)) {
    return { ok: false, error: '未找到 AionUi app.asar', asarPath };
  }

  if (!Object.values(features).some(Boolean)) {
    const unres = await uninstallPatchUnlocked(opts);
    return {
      ...unres,
      patched: false,
      uninstalledAll: true,
      features,
    };
  }

  // Fail-fast before copying 300MB backup or building a large tmp when AionUi locks app.asar
  const lockCheck = typeof opts.isLocked === 'function' ? opts.isLocked : isAsarLocked;
  if (!allowRestart && Boolean(lockCheck(asarPath))) {
    return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试', asarPath };
  }

  try {
    const anchorState = inspectAsarAnchorState(asarPath);
    if (!fs.existsSync(backupPath)) {
      if (!anchorState.valid) {
        return { ok: false, error: 'AionUi app.asar 损坏或无法解析，已拒绝创建备份', detail: anchorState.error, asarPath };
      }
      if (!anchorState.hasAnchor) {
        await copyFileChunked(asarPath, backupPath);
      }
    } else if (anchorState.valid && !anchorState.hasAnchor) {
      // AionUi updated / verified valid unpatched asar → safely refresh .orig from current
      await copyFileChunked(asarPath, backupPath);
    }

    // Always build from .orig when available
    const buildFrom = fs.existsSync(backupPath) ? backupPath : asarPath;
    const built = await rebuildPatchedAsar({
      sourceAsar: buildFrom,
      destAsar: asarPath,
      mediaBaseUrl,
      mediaToken,
      features,
    });
    const cleanedTmps = cleanupStaleAsarTmps(asarPath, 60 * 1000);
    clearInspectCache();

    return {
      ok: true,
      asarPath,
      backupPath,
      patched: true,
      source: buildFrom === backupPath ? 'orig' : 'asar',
      features,
      applied: built.applied,
      warnings: built.warnings,
      cleanedTmps,
    };
  } catch (err) {
    if (isLockedError(err)) {
      if (!allowRestart) {
        return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试', asarPath };
      }
      await softCloseAionUi();
      try {
        const retryAnchorState = inspectAsarAnchorState(asarPath);
        if (!fs.existsSync(backupPath)) {
          if (!retryAnchorState.valid) {
            return { ok: false, error: 'AionUi app.asar 损坏或无法解析，已拒绝创建备份', detail: retryAnchorState.error, asarPath };
          }
          if (!retryAnchorState.hasAnchor) {
            await copyFileChunked(asarPath, backupPath);
          }
        } else if (retryAnchorState.valid && !retryAnchorState.hasAnchor) {
          await copyFileChunked(asarPath, backupPath);
        }
        const buildFrom = fs.existsSync(backupPath) ? backupPath : asarPath;
        const built = await rebuildPatchedAsar({
          sourceAsar: buildFrom,
          destAsar: asarPath,
          mediaBaseUrl,
          mediaToken,
          features,
        });
        cleanupStaleAsarTmps(asarPath, 60 * 1000);
        clearInspectCache();
        let relaunch;
        if (isDefaultAionUiAsarPath(asarPath) && opts.skipRelaunchVerify !== true) {
          relaunch = await relaunchAionUiVerified(opts.relaunchOpts || {});
        } else {
          try {
            hostBridge.openAionUi();
          } catch { /* */ }
          relaunch = { verified: false, attempts: 1, waitedMs: 0, skipped: 'non_default_asar' };
        }
        const installWarnings = Array.isArray(built.warnings) ? built.warnings.slice() : [];
        if (relaunch && relaunch.verified === false && !relaunch.skipped) {
          installWarnings.push('aionui-relaunch-unverified');
        }
        return {
          ok: true,
          asarPath,
          backupPath,
          patched: true,
          restarted: true,
          relaunch,
          features,
          applied: built.applied,
          warnings: installWarnings,
        };
      } catch (err2) {
        return {
          ok: false,
          needsRestart: true,
          error: err2 && err2.message ? String(err2.message) : String(err2),
          asarPath,
        };
      }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err), asarPath };
  }
}

function installPatch(opts = {}) {
  return withAsarMutex(() => installPatchUnlocked(opts));
}

async function uninstallPatchUnlocked(opts = {}) {
  const { asarPath, backupPath } = resolvePaths(opts);
  const allowRestart = opts.allowRestart === true;
  if (!fs.existsSync(backupPath)) {
    return { ok: false, error: '未找到备份 app.asar.claudebridge.orig', backupPath };
  }
  try {
    await copyFileChunked(backupPath, asarPath);
    clearInspectCache();
    return { ok: true, asarPath, restored: true };
  } catch (err) {
    if (isLockedError(err)) {
      if (!allowRestart) {
        return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试' };
      }
      await softCloseAionUi();
      try {
        await copyFileChunked(backupPath, asarPath);
        clearInspectCache();
        let relaunch;
        if (isDefaultAionUiAsarPath(asarPath) && opts.skipRelaunchVerify !== true) {
          relaunch = await relaunchAionUiVerified(opts.relaunchOpts || {});
        } else {
          try {
            hostBridge.openAionUi();
          } catch { /* */ }
          relaunch = { verified: false, attempts: 1, waitedMs: 0, skipped: 'non_default_asar' };
        }
        const uninstallWarnings = [];
        if (relaunch && relaunch.verified === false && !relaunch.skipped) {
          uninstallWarnings.push('aionui-relaunch-unverified');
        }
        return { ok: true, asarPath, restored: true, restarted: true, relaunch, warnings: uninstallWarnings };
      } catch (err2) {
        return { ok: false, needsRestart: true, error: err2 && err2.message ? String(err2.message) : String(err2) };
      }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err) };
  }
}

function uninstallPatch(opts = {}) {
  return withAsarMutex(() => uninstallPatchUnlocked(opts));
}

/**
 * 创建 AionUi 补丁后台守护器：监听/轮询 app.asar 变化；若更新后未锁定则立即静默重打，
 * 若正在运行被占用则只标记待补丁并在关闭解锁瞬间补回，绝不强杀正在聊天的 AionUi。
 */
function createPatchGuardian(opts = {}) {
  const pollIntervalMs = Number(opts.pollIntervalMs) > 0 ? Number(opts.pollIntervalMs) : 5 * 60 * 1000;
  const unlockPollMs = Number(opts.unlockPollMs) > 0 ? Number(opts.unlockPollMs) : 10 * 1000;
  const watchDebounceMs = Number(opts.watchDebounceMs) > 0 ? Number(opts.watchDebounceMs) : 2500;
  const enableWatch = opts.enableWatch !== false;
  const logFn = typeof opts.log === 'function' ? opts.log : () => {};

  const state = {
    running: false,
    state: 'idle',
    pendingRepatch: false,
    lastCheckAt: null,
    lastReason: null,
    lastPatchedAt: null,
    lastError: null,
    repatchCount: 0,
    lastWarnings: [],
  };

  let _busy = null;
  let _pollTimer = null;
  let _unlockTimer = null;
  let _watchTimer = null;
  let _watcher = null;

  function clearUnlockTimer() {
    if (_unlockTimer) {
      clearInterval(_unlockTimer);
      _unlockTimer = null;
    }
  }

  function ensureUnlockTimer() {
    if (_unlockTimer || !state.running) return;
    _unlockTimer = setInterval(() => {
      checkNow('unlock_poll').catch(() => {});
    }, unlockPollMs);
    if (_unlockTimer && typeof _unlockTimer.unref === 'function') _unlockTimer.unref();
  }

  function attachWatcher() {
    if (_watcher || !enableWatch || !state.running) return;
    const resolved = resolvePaths(opts);
    const dir = path.dirname(resolved.asarPath);
    const targetBase = path.basename(resolved.asarPath).toLowerCase();
    if (!dir || !fs.existsSync(dir)) return;
    try {
      const w = fs.watch(dir, { persistent: false }, (_ev, filename) => {
        if (filename && String(filename).toLowerCase() !== targetBase) return;
        if (_watchTimer) clearTimeout(_watchTimer);
        _watchTimer = setTimeout(() => {
          _watchTimer = null;
          checkNow('fs_watch').catch(() => {});
        }, watchDebounceMs);
        if (_watchTimer && typeof _watchTimer.unref === 'function') _watchTimer.unref();
      });
      w.on('error', () => {
        // 出错时关闭旧 watcher 并清空引用，便于下轮轮询自愈重建
        try { w.close(); } catch { /* */ }
        if (_watcher === w) _watcher = null;
      });
      _watcher = w;
    } catch { /* ignore watch unavailable */ }
  }

  function checkNow(reason = 'manual') {
    if (_busy) return _busy;
    const job = (async () => {
      await Promise.resolve();
      if (state.running && enableWatch && !_watcher) attachWatcher();
      const resolved = resolvePaths(opts);
      state.lastCheckAt = new Date().toISOString();
      state.lastReason = String(reason || 'manual');
      try {
        cleanupStaleAsarTmps(resolved.asarPath);
        const st = getPatchStatus(resolved);
        if (!st.exists) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'missing';
          state.lastError = null;
          return { ...st, action: 'missing', guard: getState() };
        }
        if (st.upToDate) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'up_to_date';
          state.lastError = null;
          return { ...st, action: 'none', guard: getState() };
        }
        if (st.locked) {
          const firstEnter = !state.pendingRepatch;
          state.pendingRepatch = true;
          state.state = 'pending_unlock';
          state.lastError = null;
          ensureUnlockTimer();
          if (firstEnter) {
            logFn(`[aionui-patch-guard] detected unpatched/outdated app.asar while AionUi is running (reason=${state.lastReason}); waiting for exit`);
          }
          return { ...st, action: 'deferred_locked', guard: getState() };
        }

        const res = await installPatch({ ...resolved, allowRestart: false });
        if (res && res.ok) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'repatched';
          state.lastPatchedAt = new Date().toISOString();
          state.lastError = null;
          state.repatchCount += 1;
          state.lastWarnings = Array.isArray(res.warnings) ? [...res.warnings] : [];
          logFn(`[aionui-patch-guard] auto-repatched app.asar cleanly (reason=${state.lastReason}, count=${state.repatchCount})`);
          const after = getPatchStatus(resolved);
          return { ...after, action: 'repatched', install: res, guard: getState() };
        }
        if (res && res.needsRestart) {
          const firstEnter = !state.pendingRepatch;
          state.pendingRepatch = true;
          state.state = 'pending_unlock';
          state.lastError = null;
          ensureUnlockTimer();
          if (firstEnter) {
            logFn(`[aionui-patch-guard] repatch deferred because app.asar became locked (reason=${state.lastReason})`);
          }
          return { ...st, action: 'deferred_locked', install: res, guard: getState() };
        }
        state.state = 'error';
        state.lastError = (res && res.error) ? String(res.error) : 'patch failed';
        logFn(`[aionui-patch-guard] auto-repatch error: ${state.lastError}`);
        return { ...st, action: 'error', install: res, guard: getState() };
      } catch (err) {
        state.state = 'error';
        state.lastError = err && err.message ? String(err.message) : String(err);
        logFn(`[aionui-patch-guard] check exception: ${state.lastError}`);
        return { ok: false, error: state.lastError, action: 'error', guard: getState() };
      } finally {
        _busy = null;
      }
    })();
    _busy = job;
    return job;
  }

  function start() {
    if (state.running) return getState();
    state.running = true;
    attachWatcher();

    _pollTimer = setInterval(() => {
      checkNow('poll').catch(() => {});
    }, pollIntervalMs);
    if (_pollTimer && typeof _pollTimer.unref === 'function') _pollTimer.unref();

    checkNow('start').catch(() => {});
    return getState();
  }

  function stop() {
    state.running = false;
    clearUnlockTimer();
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    if (_watchTimer) {
      clearTimeout(_watchTimer);
      _watchTimer = null;
    }
    if (_watcher) {
      try { _watcher.close(); } catch { /* */ }
      _watcher = null;
    }
    return getState();
  }

  function getState() {
    return { ...state, lastWarnings: [...state.lastWarnings] };
  }

  return { start, stop, checkNow, getState };
}

let _defaultGuardian = null;
let _logonTaskCache = { at: 0, key: '', value: null };
const _logonTaskInflight = new Map();

function defaultEnsureScriptPath() {
  const installRoot = String(process.env.CLAUDEBRIDGE_INSTALL_ROOT || '').trim();
  if (installRoot) {
    const installedScript = path.join(path.resolve(installRoot), 'scripts', 'ensure-aionui-patch.ps1');
    if (fs.existsSync(installedScript)) return installedScript;
  }
  return path.resolve(__dirname, '..', 'scripts', 'ensure-aionui-patch.ps1');
}

function parseScheduledTaskStatusOutput(stdout, rStatus, tn, scriptPath) {
  const out = String(stdout || '');
  const m = out.match(/STATE=([A-Za-z]+)/);
  const rawState = m ? m[1].trim().toLowerCase() : 'missing';
  let exists = false;
  let state = 'missing';
  if (rStatus === 0 && rawState !== 'missing') {
    exists = true;
    state = rawState;
  }
  return { supported: true, exists, state, taskName: tn, scriptPath };
}

/** 异步刷新开机自愈计划任务状态（15 秒 TTL 缓存），避免阻塞事件循环。 */
function refreshLogonGuardTaskStatusAsync({ taskName = DEFAULT_LOGON_GUARD_TASK, force = false } = {}) {
  const tn = String(taskName || DEFAULT_LOGON_GUARD_TASK).trim() || DEFAULT_LOGON_GUARD_TASK;
  const scriptPath = defaultEnsureScriptPath();
  if (process.platform !== 'win32') {
    return Promise.resolve({ supported: false, exists: false, state: 'unsupported', taskName: tn, scriptPath });
  }
  const now = Date.now();
  if (!force && _logonTaskCache.value && _logonTaskCache.key === tn && (now - _logonTaskCache.at) < 15000) {
    return Promise.resolve(_logonTaskCache.value);
  }
  if (!force && _logonTaskInflight.has(tn)) return _logonTaskInflight.get(tn);
  const startedAt = now;
  const safeTn = tn.replace(/'/g, "''");
  const cmd = `$t = Get-ScheduledTask -TaskName '${safeTn}' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('STATE=' + $t.State) } else { Write-Output 'STATE=MISSING' }`;
  const p = new Promise((resolve) => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }, (err, stdout) => {
        const res = err
          ? { supported: true, exists: false, state: 'error', taskName: tn, scriptPath }
          : parseScheduledTaskStatusOutput(stdout, 0, tn, scriptPath);
        if (force || _logonTaskCache.key !== tn || startedAt >= _logonTaskCache.at) {
          _logonTaskCache = { at: Date.now(), key: tn, value: res };
        }
        if (!force && _logonTaskInflight.get(tn) === p) _logonTaskInflight.delete(tn);
        resolve(res);
      });
    } catch {
      const fallback = (_logonTaskCache.value && _logonTaskCache.key === tn)
        ? _logonTaskCache.value
        : { supported: true, exists: false, state: 'error', taskName: tn, scriptPath };
      if (!_logonTaskCache.value || _logonTaskCache.key !== tn) {
        _logonTaskCache = { at: Date.now(), key: tn, value: fallback };
      }
      if (!force && _logonTaskInflight.get(tn) === p) _logonTaskInflight.delete(tn);
      resolve(fallback);
    }
  });
  if (!force) _logonTaskInflight.set(tn, p);
  return p;
}

/** 查询 Windows 开机自愈计划任务状态（15 秒缓存，过期有旧值时秒回旧值并后台异步刷新；nonBlocking=true 时冷缓存直接返回 refreshing）。 */
function getLogonGuardTaskStatus({ taskName = DEFAULT_LOGON_GUARD_TASK, forceRefresh = false, nonBlocking = false } = {}) {
  const tn = String(taskName || DEFAULT_LOGON_GUARD_TASK).trim() || DEFAULT_LOGON_GUARD_TASK;
  const scriptPath = defaultEnsureScriptPath();
  if (process.platform !== 'win32') {
    return { supported: false, exists: false, state: 'unsupported', taskName: tn, scriptPath };
  }
  const now = Date.now();
  if (!forceRefresh && _logonTaskCache.value && _logonTaskCache.key === tn) {
    if ((now - _logonTaskCache.at) >= 15000) {
      refreshLogonGuardTaskStatusAsync({ taskName: tn }).catch(() => {});
    }
    return _logonTaskCache.value;
  }
  if (!forceRefresh && nonBlocking) {
    refreshLogonGuardTaskStatusAsync({ taskName: tn }).catch(() => {});
    return { supported: true, exists: false, state: 'refreshing', refreshing: true, taskName: tn, scriptPath };
  }
  let res;
  try {
    const safeTn = tn.replace(/'/g, "''");
    const cmd = `$t = Get-ScheduledTask -TaskName '${safeTn}' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('STATE=' + $t.State) } else { Write-Output 'STATE=MISSING' }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    res = parseScheduledTaskStatusOutput(r && r.stdout, r ? r.status : 1, tn, scriptPath);
  } catch {
    res = { supported: true, exists: false, state: 'error', taskName: tn, scriptPath };
  }
  _logonTaskCache = { at: now, key: tn, value: res };
  return res;
}

/** 注册或更新 Windows 登录自动自愈计划任务（指向当前目录可移植 ensure-aionui-patch.ps1）。 */
function registerLogonGuardTask({ taskName = DEFAULT_LOGON_GUARD_TASK, scriptPath } = {}) {
  const tn = String(taskName || DEFAULT_LOGON_GUARD_TASK).trim() || DEFAULT_LOGON_GUARD_TASK;
  const script = scriptPath ? path.resolve(String(scriptPath)) : defaultEnsureScriptPath();
  if (process.platform !== 'win32') {
    return { ok: false, supported: false, error: '仅 Windows 支持注册开机计划任务', taskName: tn, scriptPath: script };
  }
  if (!fs.existsSync(script)) {
    return { ok: false, supported: true, error: `找不到守护脚本：${script}`, taskName: tn, scriptPath: script };
  }
  // 任务名仅允许安全字符，防止拼接 PowerShell 命令注入
  if (!/^[A-Za-z0-9._-]+$/.test(tn)) {
    return { ok: false, supported: true, error: '非法计划任务名称', taskName: tn, scriptPath: script };
  }
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    `$tn = '${tn}'`,
    `$sp = '${script.replace(/'/g, "''")}'`,
    '$arg = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$sp`""',
    '$act = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg',
    '$trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME',
    '$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)',
    'Register-ScheduledTask -TaskName $tn -Action $act -Trigger $trg -Settings $set -Force | Out-Null',
    'Write-Output "REGISTERED"',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  _logonTaskCache = { at: 0, key: '', value: null };
  if (r.status !== 0 || !/REGISTERED/.test(String(r.stdout || ''))) {
    const err = String(r.stderr || r.stdout || r.error?.message || '注册失败').trim().slice(0, 300);
    return { ok: false, supported: true, error: err, taskName: tn, scriptPath: script };
  }
  return {
    ok: true,
    supported: true,
    taskName: tn,
    scriptPath: script,
    status: getLogonGuardTaskStatus({ taskName: tn, forceRefresh: true }),
  };
}

function startAionUiPatchGuard(opts = {}) {
  if (!_defaultGuardian) {
    _defaultGuardian = createPatchGuardian(opts);
  }
  _defaultGuardian.start();
  return _defaultGuardian;
}

function stopAionUiPatchGuard() {
  if (_defaultGuardian) {
    _defaultGuardian.stop();
  }
  return getPatchGuardState();
}

function getPatchGuardState() {
  return _defaultGuardian
    ? _defaultGuardian.getState()
    : {
      running: false,
      state: 'stopped',
      pendingRepatch: false,
      lastCheckAt: null,
      lastReason: null,
      lastPatchedAt: null,
      lastError: null,
      repatchCount: 0,
      lastWarnings: [],
    };
}

module.exports = {
  ANCHOR_START,
  ANCHOR_END,
  SCRIPT_NAME,
  STATIC_PROXY_START,
  STATIC_PROXY_END,
  MAIN_CTX_MENU_START,
  MAIN_CTX_MENU_END,
  MAIN_QUIT_FIX_START,
  MAIN_QUIT_FIX_END,
  MAIN_QUIT_FIX_VERSION_TAG,
  MAIN_QUIT_FIX_CLEANUP_MARK,
  MAIN_QUIT_FIX_SI_MARK,
  PRELOAD_CLIP_START,
  PRELOAD_CLIP_END,
  DEFAULT_LOGON_GUARD_TASK,
  PATCH_FEATURE_CATEGORIES,
  PATCH_FEATURE_CATALOG,
  normalizePatchFeatures,
  getPatchStatus,
  inspectAsarPatchState,
  installPatch,
  uninstallPatch,
  parseAsarHeader,
  buildHeaderBuffer,
  injectHtml,
  buildInjectedScript,
  buildStaticProxySnippet,
  findStaticServerRel,
  injectStaticServer,
  buildMainContextMenuSnippet,
  buildMainContextMenuEsmSnippet,
  injectMainContextMenu,
  hasCurrentMainQuitFix,
  injectMainQuitRelaunchFix,
  buildPreloadClipboardSnippet,
  injectPreloadClipboard,
  integrityOf,
  defaultAionUiAsarPath,
  asarContainsAnchor,
  isAionUiProcessRunning,
  refreshAionUiProcessRunningAsync,
  relaunchAionUiVerified,
  isAsarLocked,
  copyFileChunked,
  cleanupStaleAsarTmps,
  createPatchGuardian,
  startAionUiPatchGuard,
  stopAionUiPatchGuard,
  getPatchGuardState,
  getLogonGuardTaskStatus,
  refreshLogonGuardTaskStatusAsync,
  registerLogonGuardTask,
};
