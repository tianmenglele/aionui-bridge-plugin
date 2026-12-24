'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const { createPlugin, manifest } = require('../index');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

function httpReq(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
      },
      timeout: 6000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHealth(port, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpReq(port, '/health');
      if (r.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('plugin-server health timeout');
}

function testManifestAndStaticInvariants() {
  assert.equal(manifest.id, 'aionui-bridge-plugin');
  assert.ok(manifest.version);
  assert.equal(manifest.entry, 'index.js');
  assert.ok(Array.isArray(manifest.features) && manifest.features.length === 14, 'expected 14 features');

  const ext = JSON.parse(fs.readFileSync(path.join(root, 'aion-extension.json'), 'utf8'));
  assert.ok(ext.contributes && Array.isArray(ext.contributes.acpAdapters) && ext.contributes.acpAdapters.length >= 1);

  const meSrc = fs.readFileSync(path.join(root, 'public', 'aionui-media-enhance.js'), 'utf8');
  const trSrc = fs.readFileSync(path.join(root, 'public', 'aionui-team-roles.js'), 'utf8');
  const banned = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'godot', '美术', '数值'];

  assert.equal(meSrc.includes(String.fromCharCode(96)), false, 'aionui-media-enhance.js must have 0 backticks');
  assert.equal(trSrc.includes(String.fromCharCode(96)), false, 'aionui-team-roles.js must have 0 backticks');
  for (const w of banned) {
    assert.equal(trSrc.toLowerCase().includes(w.toLowerCase()), false, `aionui-team-roles.js must not contain ${w}`);
  }
  assert.ok(meSrc.includes('fixEscapedColorTags(mdDocs[d])'), 'must preserve fixEscapedColorTags(mdDocs[d])');
  assert.ok(/function isOwnInjectedNode\s*\(/.test(meSrc), 'isOwnInjectedNode must exist');
  const flowLiveMatch = trSrc.match(/function syncFlowLiveStatus\b[\s\S]*?\n  \}/);
  assert.ok(flowLiveMatch && flowLiveMatch[0].includes('explicitFocus') && !flowLiveMatch[0].includes('d.currentFocus'), 'syncFlowLiveStatus must read explicitFocus');

  const pl = createPlugin();
  for (const fn of [
    'handleTeamRolesApi', 'handleMediaPatchApi', 'handleRemoteAccessApi',
    'getAcpStatusExtra', 'getProxyHooks', 'startBootHooks', 'stopShutdownHooks',
  ]) {
    assert.equal(typeof pl[fn], 'function', `missing export ${fn}`);
  }
  const extra = pl.getAcpStatusExtra();
  assert.ok(extra && typeof extra === 'object');
  const hooks = pl.getProxyHooks();
  assert.ok(hooks && hooks.teamRoles && hooks.teamRolesEngine && hooks.modelRouting);
  console.log('manifest, invariants & createPlugin exports: ok');
}

async function testStandaloneServer() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aionui-plugin-standalone-'));
  const port = await findFreePort();
  const child = spawn(process.execPath, [path.join(root, 'bin', 'plugin-server.js')], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AIONUI_PLUGIN_PORT: String(port),
      CLAUDEBRIDGE_HOME: tmp,
      TAKT_HOME: tmp,
      USERPROFILE: tmp,
      HOME: tmp,
      LOCALAPPDATA: tmp,
      APPDATA: tmp,
    },
  });
  try {
    await waitHealth(port);
    const h = await httpReq(port, '/health');
    assert.equal(h.status, 200);
    assert.equal(h.json && h.json.ok, true);
    assert.equal(h.json && h.json.standalone, true);

    const st1 = await httpReq(port, '/api/team-roles/state');
    assert.equal(st1.status, 200);
    assert.equal(st1.json && st1.json.ok, true);

    const st2 = await httpReq(port, '/__takt/team-roles/state');
    assert.equal(st2.status, 200);

    const mpT0 = Date.now();
    const mp = await httpReq(port, '/api/acp/aionui-media-patch/status');
    const mpFirstMs = Date.now() - mpT0;
    assert.equal(mp.status, 200);

    const mpT1 = Date.now();
    const mp2 = await httpReq(port, '/api/acp/aionui-media-patch/status');
    const mpSecondMs = Date.now() - mpT1;
    assert.equal(mp2.status, 200);
    console.log(`media-patch/status timing: first=${mpFirstMs}ms, cached=${mpSecondMs}ms`);

    const rmOriginDenied = await httpReq(port, '/api/acp/aionui-remote/status', {
      headers: { Origin: 'null' },
    });
    assert.equal(rmOriginDenied.status, 401);

    const rm = await httpReq(port, '/api/acp/aionui-remote/setup', { method: 'POST', body: {} });
    assert.equal(rm.status, 200);
    assert.equal(rm.json && rm.json.ok, false);
    assert.equal(rm.json && rm.json.error, 'vps_host_required');

    const denied = await httpReq(port, '/health', { headers: { Host: 'evil.example.com' } });
    assert.equal(denied.status, 403);
    console.log('standalone bin/plugin-server.js HTTP smoke: ok');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 200));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  testManifestAndStaticInvariants();
  await testStandaloneServer();
  console.log('plugin-standalone: all ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
