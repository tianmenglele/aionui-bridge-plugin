#!/usr/bin/env node
'use strict';
/**
 * Standalone HTTP sidecar for aionui-bridge-plugin.
 * Lets AionUi users run team roles, live activity SSE, DB slimming, side-question
 * interject, and ASAR patching locally without installing ClaudeBridge.
 */
const http = require('node:http');
const hostBridge = require('../server/host-bridge');
const { createPlugin, manifest } = require('../index');

const PORT = Number(process.env.AIONUI_PLUGIN_PORT || process.env.PORT || 3091);
const HOST = '127.0.0.1';

function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase().replace(/:\d+$/, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

function setCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (!origin || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin) || /^file:\/\//i.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin || 'http://127.0.0.1');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-Takt-Media-Bridge-Token');
    res.setHeader('Vary', 'Origin');
  }
}

const plugin = createPlugin({
  log: (msg) => console.log(`[${new Date().toISOString()}] ${msg}`),
});

const server = http.createServer(async (req, res) => {
  if (!isLoopbackHost(req.headers.host)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden host');
    return;
  }
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden cross-site request');
    return;
  }
  const reqOrigin = req.headers.origin;
  if (reqOrigin !== undefined && reqOrigin !== '') {
    const originStr = String(reqOrigin);
    if (
      originStr !== 'null'
      && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(originStr)
      && !/^file:\/\//i.test(originStr)
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden origin');
      return;
    }
  }
  const u = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (req.method === 'OPTIONS') {
    setCors(req, res);
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'GET' && u.pathname === '/health') {
    setCors(req, res);
    const body = Buffer.from(JSON.stringify({ ok: true, id: manifest.id, version: manifest.version, standalone: true }), 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
    return;
  }
  if (u.pathname.startsWith('/api/team-roles/') || u.pathname.startsWith('/__takt/team-roles/')) {
    const prefix = u.pathname.startsWith('/api/team-roles/') ? '/api/team-roles' : '/__takt/team-roles';
    const subPath = u.pathname.slice(prefix.length) || '/state';
    await plugin.handleTeamRolesApi(req, res, subPath, { setCors: () => setCors(req, res) });
    return;
  }
  if (u.pathname.startsWith('/api/acp/aionui-media-patch/')) {
    setCors(req, res);
    const handled = await plugin.handleMediaPatchApi(req, res, u.pathname);
    if (handled) return;
  }
  if (u.pathname.startsWith('/api/acp/aionui-remote/')) {
    setCors(req, res);
    if (req.headers.origin !== undefined) {
      const providedTok = String(req.headers['x-takt-media-bridge-token'] || u.searchParams.get('tok') || '').trim();
      if (!hostBridge.verifyAionUiMediaToken(providedTok)) {
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }));
        return;
      }
    }
    const handled = await plugin.handleRemoteAccessApi(req, res, u.pathname, u);
    if (handled) return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: 'not_found' }));
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`[aionui-bridge-plugin] standalone server listening on http://${HOST}:${PORT}`);
  });
  const shutdown = () => {
    plugin.stopShutdownHooks();
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { server, plugin };
