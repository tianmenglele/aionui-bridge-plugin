'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SUITES = [
  'plugin-standalone.js',
  'aionui-quota-widget.js',
  'aionui-db-slim.js',
  'side-question-engine.js',
  'live-events-sse.js',
  'live-activity.js',
];

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'aionui-plugin-tests-'));
const env = {
  ...process.env,
  CLAUDEBRIDGE_HOME: tmpHome,
  TAKT_HOME: tmpHome,
  CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
  CLAUDEBRIDGE_DISABLE_AIONUI_PATCH_GUARD: '1',
};

let failed = 0;
try {
  for (const name of SUITES) {
    const file = path.join(__dirname, name);
    console.log(`\n=== RUN ${name} ===`);
    const r = spawnSync(process.execPath, [file], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 120000,
    });
    if (r.status !== 0) {
      failed += 1;
      console.error(`FAIL ${name} exit=${r.status}`);
    }
  }
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}
console.log(`\naionui-bridge-plugin tests: passed=${SUITES.length - failed} failed=${failed}`);
process.exit(failed ? 1 : 0);
