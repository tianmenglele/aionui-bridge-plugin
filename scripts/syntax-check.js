'use strict';
/**
 * Fast recursive syntax check for all plugin JS files.
 * Uses in-process vm.Script parsing with ESM fallback to node --check.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'releases',
  'coverage',
  '.cursor',
  '.agents',
  'work',
]);

const REQUIRED_ENTRIES = [
  'index.js',
  'bin/plugin-server.js',
  'bin/acp-stdio-proxy-entry.js',
  'public/aionui-team-roles.js',
];

function walkJsFiles(dir, root) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full, root));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

function checkJsFile(full) {
  const raw = fs.readFileSync(full, 'utf8');
  const code = raw.startsWith('#!') ? raw.replace(/^#![^\r\n]*/, '') : raw;
  try {
    // Wrap in function body to permit top-level return? No, JS files are modules/scripts.
    new vm.Script(code, { filename: full });
    return { ok: true };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    if (/Cannot use import statement|Unexpected token 'export'|await is only valid in async functions/i.test(msg)) {
      const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0) return { ok: true };
      return { ok: false, error: (r.stderr || r.stdout || msg).trim() };
    }
    return { ok: false, error: (err && err.stack ? String(err.stack).split('\n').slice(0, 5).join('\n') : msg) };
  }
}

const root = path.resolve(__dirname, '..');
const files = walkJsFiles(root, root).sort();
const fileSet = new Set(files);
let failed = 0;

for (const reqRel of REQUIRED_ENTRIES) {
  if (!fileSet.has(reqRel)) {
    failed += 1;
    console.error(`FAIL missing required entrypoint: ${reqRel}`);
  }
}

for (const rel of files) {
  const res = checkJsFile(path.join(root, rel));
  if (!res.ok) {
    failed += 1;
    console.error(`FAIL syntax-check ${rel}\n${res.error}`);
  }
}

if (failed) {
  process.exit(1);
}
console.log(`ok syntax-check (${files.length} js files)`);
