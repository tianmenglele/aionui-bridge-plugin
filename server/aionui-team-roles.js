'use strict';
/**
 * 兼容门面：实际实现已沉入云桥台底层通用引擎 team-roles-engine.js 与
 * 可选适配器 team-roles-aionui-adapter.js，保持既有 require('./aionui-team-roles') 调用方 100% 兼容。
 */
const engine = require('./team-roles-engine');
const adapter = require('./team-roles-aionui-adapter');

module.exports = {
  ...engine,
  isAionUiAvailable: adapter.isAionUiAvailable,
  deriveUserDirId: adapter.deriveUserDirId,
  syncAionUiAssistantRules: adapter.syncAionUiAssistantRules,
  readAionUiSessionHealth: adapter.readAionUiSessionHealth,
  readAionUiSessionHealthAsync: adapter.readAionUiSessionHealthAsync,
  getCachedSessionHealth: adapter.getCachedSessionHealth,
  SESSION_HEALTH_DEFAULTS: adapter.SESSION_HEALTH_DEFAULTS,
};
