'use strict';
const { parentPort, workerData } = require('node:worker_threads');

try {
  const mod = require('./aionui-db-slim');
  const data = workerData || {};
  const result = data.action === 'run'
    ? mod.runAionUiDbSlim(data)
    : mod.inspectAionUiDbSlim(data);
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err && err.message ? String(err.message) : String(err),
  });
}
