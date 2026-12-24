#!/usr/bin/env node
'use strict';
/**
 * Standalone/extension ACP stdio proxy launcher for aionui-bridge-plugin.
 * Locates ClaudeBridge's server/acp-stdio-proxy.js via CLAUDEBRIDGE_ROOT or
 * standard sibling / bundled install locations.
 */
const fs = require('node:fs');
const path = require('node:path');

function resolveProxyEntry() {
  const candidates = [];
  const envRoot = String(process.env.CLAUDEBRIDGE_ROOT || '').trim();
  if (envRoot) {
    candidates.push(path.join(path.resolve(envRoot), 'server', 'acp-stdio-proxy.js'));
  }
  const envInstallRoot = String(process.env.CLAUDEBRIDGE_INSTALL_ROOT || '').trim();
  if (envInstallRoot) {
    candidates.push(path.join(path.resolve(envInstallRoot), 'server', 'acp-stdio-proxy.js'));
  }
  // Sibling checkout: <workspace>/aionui-bridge-plugin/bin -> <workspace>/ClaudeBridge/server/acp-stdio-proxy.js
  candidates.push(path.resolve(__dirname, '..', '..', 'ClaudeBridge', 'server', 'acp-stdio-proxy.js'));
  // Bundled inside ClaudeBridge install: <root>/plugins/aionui-bridge-plugin/bin -> <root>/server/acp-stdio-proxy.js
  candidates.push(path.resolve(__dirname, '..', '..', '..', 'server', 'acp-stdio-proxy.js'));
  candidates.push(path.resolve(__dirname, '..', '..', 'server', 'acp-stdio-proxy.js'));

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'ClaudeBridge', 'server', 'acp-stdio-proxy.js'));
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* ignore */ }
  }
  return '';
}

const target = resolveProxyEntry();
if (!target) {
  process.stderr.write(
    '[aionui-bridge-plugin] 未找到 ClaudeBridge 的 server/acp-stdio-proxy.js。'
    + '请设置环境变量 CLAUDEBRIDGE_ROOT 指向 ClaudeBridge 安装目录或源码目录后重试。\n',
  );
  process.exit(1);
}

require(target);
