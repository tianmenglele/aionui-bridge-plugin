'use strict';
const { parentPort, workerData } = require('node:worker_threads');

try {
  const result = require('./team-roles-aionui-adapter').readAionUiSessionHealth(workerData || {});
  parentPort.postMessage({ ok: true, result });
} catch (err) {
  parentPort.postMessage({
    ok: false,
    error: err && err.message ? String(err.message) : String(err),
  });
}
