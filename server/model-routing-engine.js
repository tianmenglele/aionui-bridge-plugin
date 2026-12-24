'use strict';
/**
 * Multi-pool model routing, task-domain auto switching, aesthetic floor guard,
 * and telemetry-driven dynamic tier adjustment engine.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const hostBridge = require('./host-bridge');

const TIER_ORDER = ['light', 'standard', 'heavy', 'flagship'];
const EFFORT_ORDER = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
const TRIAL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CLAUDE_OVERRIDE_TTL_MS = 30 * 60 * 1000;
const PENDING_SWITCH_TTL_MS = 10 * 60 * 1000;

const DEFAULT_LOCAL_CLAUDE_MODELS = {
  light: 'claude-sonnet-5-5-low',
  standard: 'claude-sonnet-5-5-medium',
  heavy: 'claude-opus-5-5-high',
  flagship: 'claude-opus-5-5-high',
};

const TIER_DEFS = {
  light: {
    id: 'light',
    label: '轻量档',
    claude: { model: 'sonnet', effort: 'low' },
    antigravity: { model: 'gemini-helium-medium' },
  },
  standard: {
    id: 'standard',
    label: '标准档',
    claude: { model: 'opus', effort: 'medium' },
    antigravity: { model: 'gemini-helium-high' },
  },
  heavy: {
    id: 'heavy',
    label: '攻坚档',
    claude: { model: 'opus', effort: 'high' },
    antigravity: { model: 'gemini-4-neon-high' },
  },
  flagship: {
    id: 'flagship',
    label: '旗舰档',
    claude: { model: 'fable', effort: 'high' },
    antigravity: { model: 'gemini-4-carbon-high' },
  },
};

const DOMAIN_DEFS = [
  {
    id: 'arch_core',
    label: '核心架构',
    desc: '关键状态链路、存档安全、核心基类与底层契约',
    tier: 'flagship',
    minTier: 'heavy',
    maxTier: 'flagship',
    locked: false,
    noAutoDowngrade: true,
    aestheticFloor: false,
    preferredPool: 'vps_claude',
  },
  {
    id: 'aesthetic_review',
    label: '审美定调与终审',
    desc: '新界面视觉定调、整体排版构图与关键大图终审',
    tier: 'flagship',
    minTier: 'flagship',
    maxTier: 'flagship',
    locked: true,
    noAutoDowngrade: true,
    aestheticFloor: true,
    preferredPool: 'vps_claude',
  },
  {
    id: 'deep_debug',
    label: '疑难排障',
    desc: '连续未果的复杂错误、竞态死锁与性能根因深查',
    tier: 'heavy',
    minTier: 'standard',
    maxTier: 'flagship',
    locked: false,
    noAutoDowngrade: false,
    aestheticFloor: false,
    preferredPool: 'local_claude',
    localClaudeModels: {
      light: 'claude-sonnet-5-5-medium',
      standard: 'claude-opus-5-5-medium',
      heavy: 'claude-opus-5-5-high',
      flagship: 'claude-opus-5-5-high',
    },
  },
  {
    id: 'core_review',
    label: '高危审稿',
    desc: '核心热点文件修改前方案评审与改后差异终审',
    tier: 'heavy',
    minTier: 'standard',
    maxTier: 'flagship',
    locked: false,
    noAutoDowngrade: false,
    aestheticFloor: false,
    preferredPool: 'vps_claude',
  },
  {
    id: 'visual_3d',
    label: '3D与视觉实装',
    desc: '场景搭建、光影材质、着色器迭代与画面质感调试',
    tier: 'heavy',
    minTier: 'standard',
    maxTier: 'flagship',
    locked: false,
    noAutoDowngrade: true,
    aestheticFloor: true,
    preferredPool: 'local_gemini',
  },
  {
    id: 'logic_ui',
    label: '常规逻辑与界面',
    desc: '常见功能模块开发、页面组件交互与日常重构',
    tier: 'standard',
    minTier: 'standard',
    maxTier: 'heavy',
    locked: false,
    noAutoDowngrade: false,
    aestheticFloor: false,
    preferredPool: 'local_gemini',
  },
  {
    id: 'local_claude_logic',
    label: '严谨逻辑与常规审稿',
    desc: '需要严谨边缘检查的单模块实装与本地预审',
    tier: 'standard',
    minTier: 'light',
    maxTier: 'heavy',
    locked: false,
    noAutoDowngrade: false,
    aestheticFloor: false,
    preferredPool: 'local_claude',
    localClaudeModels: {
      light: 'claude-sonnet-5-5-low',
      standard: 'claude-sonnet-5-5-medium',
      heavy: 'claude-opus-5-5-high',
      flagship: 'claude-opus-5-5-high',
    },
  },
  {
    id: 'data_test_docs',
    label: '配表跑测与文档',
    desc: '批量配置数据、自动化测试、探针脚本与文档小修',
    tier: 'light',
    minTier: 'light',
    maxTier: 'standard',
    locked: false,
    noAutoDowngrade: false,
    aestheticFloor: false,
    preferredPool: 'local_gemini',
  },
];

const DOMAIN_MAP = new Map(DOMAIN_DEFS.map((d) => [d.id, d]));

function cloneJson(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function defaultModelRoutingConfig() {
  const tiers = {};
  for (const tk of TIER_ORDER) {
    tiers[tk] = cloneJson(TIER_DEFS[tk]);
  }
  const domains = {};
  for (const d of DOMAIN_DEFS) {
    domains[d.id] = cloneJson(d);
  }
  return {
    enabled: true,
    speedBoost: false,
    orchestrationMode: 'auto',
    autoTuneMode: 'auto',
    quotaGuardEnabled: true,
    lowQuotaThresholdPct: 20,
    fableReservePct: 15,
    quotaImbalanceGapPct: 30,
    tempWorkerTier: 'light',
    tiers,
    domains,
  };
}

function clampTierId(t, fallback = 'standard') {
  const s = String(t || '').trim().toLowerCase();
  return TIER_ORDER.includes(s) ? s : fallback;
}

function tierIndex(t) {
  const idx = TIER_ORDER.indexOf(clampTierId(t));
  return idx < 0 ? 1 : idx;
}

function tierAtOffset(baseTier, delta, minTier = 'light', maxTier = 'flagship') {
  const minIdx = tierIndex(minTier);
  const maxIdx = Math.max(minIdx, tierIndex(maxTier));
  const nextIdx = Math.max(minIdx, Math.min(maxIdx, tierIndex(baseTier) + delta));
  return TIER_ORDER[nextIdx];
}

function stepEffortDown(effort) {
  const s = String(effort || 'high').trim().toLowerCase();
  const idx = EFFORT_ORDER.indexOf(s);
  if (idx <= 1) return 'low';
  return EFFORT_ORDER[idx - 1];
}

const ORCHESTRATION_MODES = ['auto', 'lean', 'parallel', 'hive'];

function normalizeOrchestrationMode(rawVal, fallback = 'auto') {
  const s = String(rawVal || '').trim().toLowerCase();
  if (s === 'swarm' || s === 'hive_mind' || s === 'hivemind') return 'hive';
  if (ORCHESTRATION_MODES.includes(s)) return s;
  return fallback;
}

function normalizeModelRoutingConfig(raw) {
  const base = defaultModelRoutingConfig();
  if (!raw || typeof raw !== 'object') return base;

  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled;
  if (typeof raw.speedBoost === 'boolean') base.speedBoost = raw.speedBoost;
  if (raw.orchestrationMode !== undefined) {
    base.orchestrationMode = normalizeOrchestrationMode(raw.orchestrationMode, 'auto');
  }
  if (['auto', 'suggest', 'off'].includes(String(raw.autoTuneMode || '').trim())) {
    base.autoTuneMode = String(raw.autoTuneMode).trim();
  }
  if (typeof raw.quotaGuardEnabled === 'boolean') base.quotaGuardEnabled = raw.quotaGuardEnabled;
  if (Number.isFinite(Number(raw.lowQuotaThresholdPct))) {
    base.lowQuotaThresholdPct = Math.max(5, Math.min(60, Math.round(Number(raw.lowQuotaThresholdPct))));
  }
  if (Number.isFinite(Number(raw.fableReservePct))) {
    base.fableReservePct = Math.max(5, Math.min(60, Math.round(Number(raw.fableReservePct))));
  }
  if (Number.isFinite(Number(raw.quotaImbalanceGapPct))) {
    base.quotaImbalanceGapPct = Math.max(10, Math.min(80, Math.round(Number(raw.quotaImbalanceGapPct))));
  }
  if (raw.tempWorkerTier) {
    base.tempWorkerTier = clampTierId(raw.tempWorkerTier, 'light');
  }

  if (raw.tiers && typeof raw.tiers === 'object') {
    for (const tk of TIER_ORDER) {
      const src = raw.tiers[tk];
      if (!src || typeof src !== 'object') continue;
      if (src.label) base.tiers[tk].label = String(src.label).trim().slice(0, 20) || base.tiers[tk].label;
      if (src.claude && typeof src.claude === 'object') {
        if (src.claude.model) base.tiers[tk].claude.model = String(src.claude.model).trim();
        if (src.claude.effort && EFFORT_ORDER.includes(String(src.claude.effort).trim())) {
          base.tiers[tk].claude.effort = String(src.claude.effort).trim();
        }
      }
      if (src.antigravity && typeof src.antigravity === 'object') {
        if (src.antigravity.model) base.tiers[tk].antigravity.model = String(src.antigravity.model).trim();
      }
    }
  }

  if (raw.domains && typeof raw.domains === 'object') {
    for (const def of DOMAIN_DEFS) {
      const src = raw.domains[def.id];
      if (!src || typeof src !== 'object') continue;
      const cur = base.domains[def.id];
      if (typeof src.locked === 'boolean') cur.locked = src.locked;
      if (src.minTier) cur.minTier = clampTierId(src.minTier, def.minTier);
      if (src.maxTier) cur.maxTier = clampTierId(src.maxTier, def.maxTier);
      if (tierIndex(cur.minTier) > tierIndex(cur.maxTier)) cur.minTier = cur.maxTier;
      if (src.tier) {
        const clamped = tierAtOffset(clampTierId(src.tier, def.tier), 0, cur.minTier, cur.maxTier);
        cur.tier = clamped;
      }
      if (src.preferredPool && ['vps_claude', 'local_claude', 'local_gemini'].includes(String(src.preferredPool))) {
        cur.preferredPool = String(src.preferredPool);
      }
      if (src.localClaudeModels && typeof src.localClaudeModels === 'object') {
        if (!cur.localClaudeModels || typeof cur.localClaudeModels !== 'object') {
          cur.localClaudeModels = { ...DEFAULT_LOCAL_CLAUDE_MODELS };
        }
        for (const tk of TIER_ORDER) {
          if (src.localClaudeModels[tk]) cur.localClaudeModels[tk] = String(src.localClaudeModels[tk]).trim();
        }
      } else if (cur.preferredPool === 'local_claude' && (!cur.localClaudeModels || typeof cur.localClaudeModels !== 'object')) {
        cur.localClaudeModels = { ...DEFAULT_LOCAL_CLAUDE_MODELS };
      }
    }
  }

  return base;
}

function mergeModelRoutingConfig(existing, patch) {
  const cur = normalizeModelRoutingConfig(existing);
  if (!patch || typeof patch !== 'object') return cur;
  const merged = cloneJson(cur);
  for (const k of [
    'enabled', 'speedBoost', 'orchestrationMode', 'autoTuneMode',
    'quotaGuardEnabled', 'lowQuotaThresholdPct', 'fableReservePct',
    'quotaImbalanceGapPct', 'tempWorkerTier',
  ]) {
    if (patch[k] !== undefined) merged[k] = patch[k];
  }
  if (patch.tiers && typeof patch.tiers === 'object') {
    merged.tiers = merged.tiers || {};
    for (const tk of Object.keys(patch.tiers)) {
      const pTier = patch.tiers[tk];
      if (!pTier || typeof pTier !== 'object') continue;
      const eTier = merged.tiers[tk] && typeof merged.tiers[tk] === 'object' ? merged.tiers[tk] : {};
      merged.tiers[tk] = {
        ...eTier,
        ...pTier,
        claude: { ...(eTier.claude || {}), ...(pTier.claude || {}) },
        antigravity: { ...(eTier.antigravity || {}), ...(pTier.antigravity || {}) },
      };
    }
  }
  if (patch.domains && typeof patch.domains === 'object') {
    merged.domains = merged.domains || {};
    for (const dk of Object.keys(patch.domains)) {
      const pDom = patch.domains[dk];
      if (!pDom || typeof pDom !== 'object') continue;
      const eDom = merged.domains[dk] && typeof merged.domains[dk] === 'object' ? merged.domains[dk] : {};
      merged.domains[dk] = {
        ...eDom,
        ...pDom,
        ...(pDom.localClaudeModels || eDom.localClaudeModels
          ? { localClaudeModels: { ...(eDom.localClaudeModels || {}), ...(pDom.localClaudeModels || {}) } }
          : {}),
      };
    }
  }
  return normalizeModelRoutingConfig(merged);
}

function defaultDataDir(opts = {}) {
  if (opts.dataHome) return path.resolve(String(opts.dataHome));
  if (opts.storePath) return path.dirname(path.resolve(String(opts.storePath)));
  if (opts.homedir && !process.env.CLAUDEBRIDGE_HOME && !process.env.TAKT_HOME) {
    const taktDir = path.join(opts.homedir, '.takt-ai');
    if (fs.existsSync(taktDir)) return taktDir;
    return path.join(opts.homedir, '.claudebridge');
  }
  return hostBridge.resolveDataHome(opts);
}

function defaultTelemetryPath(opts = {}) {
  if (opts.telemetryPath) return path.resolve(String(opts.telemetryPath));
  return path.join(defaultDataDir(opts), 'model-routing-telemetry.json');
}

function defaultRuntimePath(opts = {}) {
  if (opts.runtimePath) return path.resolve(String(opts.runtimePath));
  return path.join(defaultDataDir(opts), 'model-routing-runtime.json');
}

function defaultLimitsSnapshotPath(opts = {}) {
  if (opts.limitsSnapshotPath) return path.resolve(String(opts.limitsSnapshotPath));
  if (opts.homedir) {
    const base = process.env.CLAUDEBRIDGE_HOME || process.env.TAKT_HOME || path.join(opts.homedir, '.claudebridge');
    return path.join(base, 'ai-limits-snapshot.json');
  }
  return path.join(hostBridge.resolveDataHome(opts), 'ai-limits-snapshot.json');
}

function writeFileAtomicSync(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tmp, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
        } catch { /* ignore backoff unavailable */ }
        continue;
      }
      break;
    }
  }
  try {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  } catch { /* ignore cleanup */ }
  if (lastErr) throw lastErr;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function readStoreModelRouting(opts = {}) {
  const sp = opts.storePath
    ? path.resolve(String(opts.storePath))
    : path.join(defaultDataDir(opts), 'aionui-team-roles.json');
  const raw = readJsonSafe(sp, null);
  return normalizeModelRoutingConfig(raw && raw.modelRouting);
}

function persistModelRoutingToStore(nextRouting, opts = {}) {
  if (typeof opts.onSaveRoutingConfig === 'function') {
    opts.onSaveRoutingConfig(nextRouting);
    return;
  }
  const sp = opts.storePath
    ? path.resolve(String(opts.storePath))
    : path.join(defaultDataDir(opts), 'aionui-team-roles.json');
  const existing = readJsonSafe(sp, { version: 1, globalDefaults: { rules: ['zh', 'report'], protectedFiles: [] } });
  existing.modelRouting = normalizeModelRoutingConfig(nextRouting);
  existing.updatedAt = new Date().toISOString();
  writeFileAtomicSync(sp, `${JSON.stringify(existing, null, 2)}\n`);
}

function loadTelemetry(opts = {}) {
  const fp = defaultTelemetryPath(opts);
  const raw = readJsonSafe(fp, null);
  const out = {
    version: 1,
    stats: {},
    adjustments: [],
    suggestions: [],
    updatedAt: '',
  };
  if (raw && typeof raw === 'object') {
    if (raw.stats && typeof raw.stats === 'object') out.stats = raw.stats;
    if (Array.isArray(raw.adjustments)) out.adjustments = raw.adjustments;
    if (Array.isArray(raw.suggestions)) out.suggestions = raw.suggestions;
    out.updatedAt = String(raw.updatedAt || '');
  }
  for (const d of DOMAIN_DEFS) {
    const s = out.stats[d.id];
    out.stats[d.id] = {
      total: Number(s && s.total) || 0,
      ok: Number(s && s.ok) || 0,
      retry: Number(s && s.retry) || 0,
      escalated: Number(s && s.escalated) || 0,
      timeout: Number(s && s.timeout) || 0,
      aestheticReject: Number(s && s.aestheticReject) || 0,
      consecutiveOk: Number(s && s.consecutiveOk) || 0,
      consecutiveFail: Number(s && s.consecutiveFail) || 0,
      consecutiveTimeout: Number(s && s.consecutiveTimeout) || 0,
      avgDurationMs: Number(s && s.avgDurationMs) || 0,
      trialDowngrade: Boolean(s && s.trialDowngrade),
      trialPrevTier: String((s && s.trialPrevTier) || ''),
      cooldownUntil: String((s && s.cooldownUntil) || ''),
      lastOutcomeAt: String((s && s.lastOutcomeAt) || ''),
    };
  }
  return out;
}

function saveTelemetry(tel, opts = {}) {
  const fp = defaultTelemetryPath(opts);
  tel.updatedAt = new Date().toISOString();
  writeFileAtomicSync(fp, `${JSON.stringify(tel, null, 2)}\n`);
  return tel;
}

function loadRuntimeState(opts = {}) {
  const fp = defaultRuntimePath(opts);
  const raw = readJsonSafe(fp, null);
  const now = Date.now();
  const pendingSwitches = [];
  const claudeOverrides = {};
  if (raw && typeof raw === 'object') {
    for (const item of (Array.isArray(raw.pendingSwitches) ? raw.pendingSwitches : [])) {
      if (!item || typeof item !== 'object' || !item.id) continue;
      if (item.expiresAt && Number(item.expiresAt) < now) continue;
      pendingSwitches.push(item);
    }
    if (raw.claudeOverrides && typeof raw.claudeOverrides === 'object') {
      for (const [k, v] of Object.entries(raw.claudeOverrides)) {
        if (!v || typeof v !== 'object') continue;
        if (v.expiresAt && Number(v.expiresAt) < now) continue;
        claudeOverrides[k] = v;
      }
    }
  }
  return { pendingSwitches, claudeOverrides };
}

const runtimeChangeListeners = new Set();

function onRuntimeStateChange(listener) {
  if (typeof listener !== 'function') return () => {};
  runtimeChangeListeners.add(listener);
  return () => { runtimeChangeListeners.delete(listener); };
}

function saveRuntimeState(st, opts = {}) {
  const fp = defaultRuntimePath(opts);
  writeFileAtomicSync(fp, `${JSON.stringify(st, null, 2)}\n`);
  for (const fn of runtimeChangeListeners) {
    try { fn(st, fp); } catch { /* isolate listener failure */ }
  }
  return st;
}

function minWindowPct(tool, kinds) {
  if (!tool || !Array.isArray(tool.windows)) return null;
  let minVal = null;
  for (const w of tool.windows) {
    if (!w || !kinds.includes(w.kind)) continue;
    const n = Number(w.remainingPercent);
    if (!Number.isFinite(n)) continue;
    if (minVal === null || n < minVal) minVal = n;
  }
  return minVal;
}

function extractFourPoolQuota(limitsPayload, opts = {}) {
  let payload = limitsPayload;
  if (!payload && opts.ignoreLimitsCache !== true) {
    try {
      payload = hostBridge.getCachedToolLimits(opts);
    } catch { payload = null; }
  }
  if (!payload) {
    payload = readJsonSafe(defaultLimitsSnapshotPath(opts), null);
  }
  const tools = payload && Array.isArray(payload.tools) ? payload.tools : [];
  const claudeTool = tools.find((t) => t && t.id === 'claude') || null;
  const agyTool = tools.find((t) => t && t.id === 'antigravity') || null;

  return {
    available: Boolean(claudeTool || agyTool),
    fetchedAt: String((payload && payload.fetchedAt) || ''),
    vpsFablePct: minWindowPct(claudeTool, ['scoped-fable']),
    vpsGeneralPct: minWindowPct(claudeTool, ['fiveHour', 'sevenDay']),
    localGeminiPct: minWindowPct(agyTool, ['gemini-5h', 'gemini-weekly']),
    localClaudePct: minWindowPct(agyTool, ['3p-5h', '3p-weekly']),
  };
}

function normalizeDomainAlias(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (DOMAIN_MAP.has(s)) return s;
  if (/核心架构|架构|骨架|状态链|存档|背包|词条/.test(s)) return 'arch_core';
  if (/审美|视觉定调|视觉终审|大片终审|定调|排版审美/.test(s)) return 'aesthetic_review';
  if (/排障|怪错|死锁|卡死|性能瓶颈|根因/.test(s)) return 'deep_debug';
  if (/高危审稿|高危|热点审稿|终审代码/.test(s)) return 'core_review';
  if (/3d|视觉实装|着色器|光影|材质|场景实装|特效/.test(s)) return 'visual_3d';
  if (/严谨逻辑|常规审稿|本地审/.test(s)) return 'local_claude_logic';
  if (/常规逻辑|界面|常规开发|玩法实装|前端/.test(s)) return 'logic_ui';
  if (/配表|跑测|回归|测试|文档|小改|轻单/.test(s)) return 'data_test_docs';
  return '';
}

function normalizeTierAlias(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (TIER_ORDER.includes(s)) return s;
  if (/轻量|快省|low|light/.test(s)) return 'light';
  if (/标准|常规|日常|medium|standard/.test(s)) return 'standard';
  if (/攻坚|强力|深度|heavy|high/.test(s)) return 'heavy';
  if (/旗舰|顶配|最高|flagship/.test(s)) return 'flagship';
  return '';
}

function stripInjectedPolicyBlocks(text) {
  return String(text || '')
    .replace(/<team-roles-policy>[\s\S]*?<\/team-roles-policy>/gi, ' ')
    .replace(/【团队规则[\s\S]*?】/g, ' ')
    .replace(/【工作区协同约束[^】]*】(?:\s*\r?\n(?:\s*(?:[-*•]|\d+[.、])\s*[^\r\n]*))*/g, ' ')
    .replace(/【本单红线[^】]*】(?:\s*\r?\n(?:\s*(?:[-*•]|\d+[.、])\s*[^\r\n]*))*/g, ' ');
}

const NEGATED_KEYWORD_RE = /(?:不要|不许|不可|不得|严禁|禁止|勿|别|不用|无需|不)(?:触?碰|改动?|修改?|动|涉及|影响|变更|重写|重构|调整)\s*(?:[:：]\s*)?(?:任何|现有|原有)?\s*(?:存档防刷|安全箱|保险箱|死亡掉落|撤离入仓|格子背包|词条乘区|核心状态机|核心架构|顶层基类|审美定调|视觉终审|审美把关|配色定调|新UI风格|改版风格|大片终审|着色器|shader|光影|材质|环境光|3D地形|模型校准|render_preview|高危审稿|热点文件审|diff终审|架构审稿)/gi;

function parseTaskRoutingHints(text) {
  const clean = stripInjectedPolicyBlocks(text);
  const result = {
    explicitModel: '',
    explicitEffort: '',
    explicitTier: '',
    explicitDomain: '',
    inferredDomain: '',
    source: 'none',
  };
  if (!clean.trim()) return result;

  const modelMatch = clean.match(/(?:【|\[)\s*模型\s*[：:]\s*([^｜|\s】\]]+)(?:\s*[｜|]\s*强度\s*[：:]\s*([^\s】\]]+))?\s*(?:】|\])/);
  if (modelMatch) {
    result.explicitModel = String(modelMatch[1] || '').trim();
    if (modelMatch[2]) result.explicitEffort = String(modelMatch[2] || '').trim().toLowerCase();
    result.source = 'explicit_model';
  }

  if (!result.explicitEffort) {
    const effortMatch = clean.match(/(?:【|\[)\s*强度\s*[：:]\s*([^\s】\]]+)\s*(?:】|\])/);
    if (effortMatch) {
      result.explicitEffort = String(effortMatch[1] || '').trim().toLowerCase();
    }
  }

  const tierMatch = clean.match(/(?:【|\[)\s*档位\s*[：:]\s*([^】\]\r\n]+)\s*(?:】|\])/);
  if (tierMatch) {
    const t = normalizeTierAlias(tierMatch[1]);
    if (t) {
      result.explicitTier = t;
      if (result.source === 'none') result.source = 'explicit_tier';
    }
  }

  const domainRe = /(?:【|\[)\s*(?:功能|领域|域)\s*[：:]\s*([^】\]\r\n]+)\s*(?:】|\])/g;
  for (const domainMatch of clean.matchAll(domainRe)) {
    const d = normalizeDomainAlias(domainMatch[1]);
    if (d) {
      result.explicitDomain = d;
      if (result.source === 'none') result.source = 'explicit_domain';
      return result;
    }
  }

  if (result.explicitModel || result.explicitTier) return result;

  // Keyword inference on clean task body (strip negated constraint mentions first)
  const keywordClean = clean.replace(NEGATED_KEYWORD_RE, ' ');
  if (/(?:审美定调|视觉终审|审美把关|配色定调|新UI风格|改版风格|大片终审)/.test(keywordClean)) {
    result.inferredDomain = 'aesthetic_review';
    result.source = 'keyword';
  } else if (/(?:【\s*轻单\s*[·・•\-]?\s*3\s*项\s*】|\[\s*轻单\s*[·・•\-]?\s*3\s*项\s*\])/.test(keywordClean)) {
    result.inferredDomain = 'data_test_docs';
    result.source = 'keyword';
  } else if (/(?:存档防刷|安全箱|保险箱|死亡掉落|撤离入仓|格子背包|词条乘区|核心状态机|核心架构|顶层基类)/.test(keywordClean)) {
    result.inferredDomain = 'arch_core';
    result.source = 'keyword';
  } else if (/(?:着色器|shader|光影|材质|环境光|3D地形|模型校准|render_preview)/i.test(keywordClean)) {
    result.inferredDomain = 'visual_3d';
    result.source = 'keyword';
  } else if (/(?:死锁|竞态|卡死|连错两次|连续两次未|根因定位|性能瓶颈)/.test(keywordClean)) {
    result.inferredDomain = 'deep_debug';
    result.source = 'keyword';
  } else if (/(?:高危审稿|热点文件审|diff终审|架构审稿)/.test(keywordClean)) {
    result.inferredDomain = 'core_review';
    result.source = 'keyword';
  } else if (/(?:严谨逻辑|边界检查|本地预审|常规审稿|边界条件|状态机校验)/i.test(keywordClean)) {
    result.inferredDomain = 'local_claude_logic';
    result.source = 'keyword';
  } else if (/(?:批量配表|配表数据|自动化测试|回归测试|静态测试|探针计时|文档更新)/.test(keywordClean)) {
    result.inferredDomain = 'data_test_docs';
    result.source = 'keyword';
  }

  return result;
}

function detectVerdictHint(text) {
  const s = String(text || '');
  if (/\[审美不达标\]|【审美不达标】|\[视觉不过\]|【视觉不过】|审美打回/.test(s)) return 'aesthetic_reject';
  if (/\[审美通过\]|【审美通过】/.test(s)) return 'aesthetic_pass';
  if (/\[打回返工\]|【打回返工】|\[退单\]|【退单】/.test(s)) return 'retry';
  if (/【请求升级】|\[请求升级\]/.test(s)) return 'escalated';
  if (/\[通过\]|【通过】|\[一次通过\]|【一次通过】/.test(s)) return 'ok';
  return '';
}

function resolveTaskRoute({
  routingConfig,
  targetAgentKind = 'claude',
  text = '',
  domainId = '',
  tier = '',
  explicitModel = '',
  explicitEffort = '',
  quota = null,
  isTempWorker = false,
} = {}) {
  const cfg = normalizeModelRoutingConfig(routingConfig);
  const hints = text ? parseTaskRoutingHints(text) : null;
  const q = quota || { available: false, vpsFablePct: null, vpsGeneralPct: null, localGeminiPct: null, localClaudePct: null };
  const agentKind = String(targetAgentKind || 'claude').toLowerCase().includes('antigravity') || String(targetAgentKind || '').toLowerCase().includes('gemini')
    ? 'antigravity'
    : 'claude';

  const finalExplicitModel = String(explicitModel || (hints && hints.explicitModel) || '').trim();
  const finalExplicitEffort = String(explicitEffort || (hints && hints.explicitEffort) || '').trim().toLowerCase();

  let resolvedDomainId = normalizeDomainAlias(domainId)
    || (hints && (hints.explicitDomain || hints.inferredDomain))
    || '';
  if (!resolvedDomainId && isTempWorker) resolvedDomainId = 'data_test_docs';
  if (!resolvedDomainId) resolvedDomainId = agentKind === 'claude' ? 'core_review' : 'logic_ui';

  const domDef = cfg.domains[resolvedDomainId] || cfg.domains.logic_ui;
  const baseTier = clampTierId(
    tier || (hints && hints.explicitTier) || (isTempWorker ? cfg.tempWorkerTier : domDef.tier),
    domDef.tier,
  );
  let effectiveTier = (domDef.minTier || domDef.maxTier)
    ? (!domDef.locked
      ? tierAtOffset(baseTier, 0, domDef.minTier, domDef.maxTier)
      : (tier ? baseTier : tierAtOffset(baseTier, 0, domDef.minTier, domDef.maxTier)))
    : baseTier;

  if (finalExplicitModel) {
    return {
      ok: true,
      agentKind,
      domainId: domDef.id,
      domainLabel: domDef.label,
      tier: effectiveTier,
      model: finalExplicitModel,
      effort: finalExplicitEffort || (agentKind === 'claude' ? (cfg.tiers[effectiveTier].claude.effort || 'high') : ''),
      pool: agentKind === 'claude' ? (/fable/i.test(finalExplicitModel) ? 'vps_fable' : 'vps_claude') : (/claude/i.test(finalExplicitModel) ? 'local_claude' : 'local_gemini'),
      downgradedByQuota: false,
      aestheticProtected: Boolean(domDef.aestheticFloor),
      reason: '显式指定模型覆盖',
    };
  }

  let downgradedByQuota = false;
  let quotaNote = '';
  const hasExplicitTier = Boolean(tier || (hints && hints.explicitTier));

  if (agentKind === 'claude') {
    const tierSpec = cfg.tiers[effectiveTier] || cfg.tiers.standard;
    let model = tierSpec.claude.model;
    let effort = finalExplicitEffort || tierSpec.claude.effort;

    // 审美定调硬锁：只要 Fable >= 10% 锁死 Fable 5.2，仅 < 10% 急救平滑降至 Opus
    if (domDef.aestheticFloor && domDef.id === 'aesthetic_review') {
      if (q.vpsFablePct !== null && q.vpsFablePct < 10) {
        effectiveTier = 'heavy';
        model = cfg.tiers.heavy.claude.model || 'opus';
        effort = 'high';
        downgradedByQuota = true;
        quotaNote = `Fable余量${q.vpsFablePct}%<10%急救降为Opus·高`;
      } else {
        effectiveTier = 'flagship';
        model = cfg.tiers.flagship.claude.model || 'fable';
        effort = cfg.tiers.flagship.claude.effort || 'high';
      }
    } else if (cfg.quotaGuardEnabled && !hasExplicitTier) {
      if (/fable/i.test(model)) {
        if (q.vpsFablePct !== null && q.vpsFablePct < cfg.fableReservePct) {
          effectiveTier = tierAtOffset(effectiveTier, -1, domDef.minTier, domDef.maxTier);
          const tierClaude = cfg.tiers[effectiveTier] && cfg.tiers[effectiveTier].claude;
          if (effectiveTier === 'flagship' && domDef.minTier === 'flagship') {
            model = (tierClaude && tierClaude.model) || 'fable';
            effort = (tierClaude && tierClaude.effort) || 'high';
          } else {
            model = (tierClaude && tierClaude.model) || 'opus';
            effort = (tierClaude && tierClaude.effort) || 'high';
            downgradedByQuota = true;
            quotaNote = `Fable专池${q.vpsFablePct}%<${cfg.fableReservePct}%预留给审美`;
          }
        }
      } else if (!domDef.noAutoDowngrade && q.vpsGeneralPct !== null && q.vpsGeneralPct < cfg.lowQuotaThresholdPct) {
        if (effectiveTier === 'flagship') {
          effectiveTier = 'heavy';
          model = cfg.tiers.heavy.claude.model;
          effort = cfg.tiers.heavy.claude.effort;
          downgradedByQuota = true;
          quotaNote = `VPS 5x余量${q.vpsGeneralPct}%<${cfg.lowQuotaThresholdPct}%降为攻坚档`;
        } else if (effectiveTier === 'heavy') {
          const nextT = tierAtOffset('heavy', -1, domDef.minTier, domDef.maxTier);
          if (nextT !== 'heavy') {
            effectiveTier = nextT;
            model = cfg.tiers[nextT].claude.model;
            effort = cfg.tiers[nextT].claude.effort;
            downgradedByQuota = true;
            quotaNote = `VPS 5x余量${q.vpsGeneralPct}%<${cfg.lowQuotaThresholdPct}%自动省额`;
          } else {
            // arch_core minTier=heavy: keep Opus but step effort to medium
            model = cfg.tiers.heavy.claude.model;
            effort = 'medium';
            downgradedByQuota = true;
            quotaNote = `VPS 5x低余量保底Opus·中强度`;
          }
        }
      } else if (
        domDef.id === 'core_review'
        && q.vpsGeneralPct !== null && q.vpsGeneralPct >= 70
        && q.vpsFablePct !== null && q.vpsFablePct >= 60
        && q.localGeminiPct !== null && q.localGeminiPct <= 40
      ) {
        effectiveTier = 'flagship';
        model = cfg.tiers.flagship.claude.model;
        effort = cfg.tiers.flagship.claude.effort;
        quotaNote = 'VPS余量充裕上浮高危审稿至旗舰档';
      }
    }

    let speedNote = '';
    if (
      cfg.speedBoost === true
      && !finalExplicitEffort
      && !hasExplicitTier
      && !domDef.aestheticFloor
      && domDef.id !== 'aesthetic_review'
      && !domDef.noAutoDowngrade
      && tierIndex(effectiveTier) < tierIndex('heavy')
    ) {
      const fastEff = stepEffortDown(effort);
      if (fastEff !== effort) {
        effort = fastEff;
        speedNote = '（已开启极速提效）';
      }
    }

    return {
      ok: true,
      agentKind,
      domainId: domDef.id,
      domainLabel: domDef.label,
      tier: effectiveTier,
      model,
      effort,
      pool: /fable/i.test(model) ? 'vps_fable' : 'vps_claude',
      downgradedByQuota,
      aestheticProtected: Boolean(domDef.aestheticFloor),
      reason: (quotaNote || `按功能「${domDef.label}」→ ${cfg.tiers[effectiveTier].label}`) + speedNote,
    };
  }

  // Antigravity (handles both Local Gemini 20x pool and Local Claude pool)
  const useLocalClaude = domDef.preferredPool === 'local_claude';
  const lcMap = (domDef.localClaudeModels && typeof domDef.localClaudeModels === 'object')
    ? domDef.localClaudeModels
    : DEFAULT_LOCAL_CLAUDE_MODELS;
  let chosenPool = useLocalClaude ? 'local_claude' : 'local_gemini';
  let model = useLocalClaude
    ? (lcMap[effectiveTier] || cfg.tiers[effectiveTier].antigravity.model)
    : cfg.tiers[effectiveTier].antigravity.model;

  if (cfg.quotaGuardEnabled && !hasExplicitTier) {
    if (
      chosenPool === 'local_gemini'
      && !domDef.aestheticFloor
      && !domDef.noAutoDowngrade
      && q.localGeminiPct !== null && q.localGeminiPct < 25
      && q.localClaudePct !== null && q.localClaudePct >= 55
    ) {
      chosenPool = 'local_claude';
      model = lcMap[effectiveTier] || DEFAULT_LOCAL_CLAUDE_MODELS[effectiveTier] || 'claude-sonnet-5-5-medium';
      downgradedByQuota = true;
      quotaNote = `本机Gemini(${q.localGeminiPct}%)偏紧，分流至本机Claude(${q.localClaudePct}%)`;
    } else if (
      chosenPool === 'local_claude'
      && q.localClaudePct !== null && q.localClaudePct < cfg.lowQuotaThresholdPct
      && (q.localGeminiPct === null || q.localGeminiPct >= 50)
    ) {
      chosenPool = 'local_gemini';
      model = cfg.tiers[effectiveTier].antigravity.model;
      downgradedByQuota = true;
      quotaNote = `本机Claude(${q.localClaudePct}%)偏紧，分流回本机Gemini`;
    }
  }

  let speedNote = '';
  if (
    cfg.speedBoost === true
    && !hasExplicitTier
    && !domDef.aestheticFloor
    && !domDef.noAutoDowngrade
    && tierIndex(effectiveTier) < tierIndex('heavy')
  ) {
    const fastModel = chosenPool === 'local_claude'
      ? ((lcMap && lcMap.light) || DEFAULT_LOCAL_CLAUDE_MODELS.light || 'claude-sonnet-5-5-low')
      : ((cfg.tiers.light && cfg.tiers.light.antigravity && cfg.tiers.light.antigravity.model) || 'gemini-helium-medium');
    if (fastModel && fastModel !== model) {
      model = fastModel;
      speedNote = '（已开启极速提效）';
    }
  }

  // Aesthetic floor for visual implementation: NEVER drop to Hydrogen
  if (domDef.aestheticFloor && /hydrogen/i.test(model)) {
    model = (cfg.tiers.heavy && cfg.tiers.heavy.antigravity && cfg.tiers.heavy.antigravity.model) || 'gemini-4-neon-high';
    if (tierIndex(effectiveTier) < tierIndex('standard')) effectiveTier = 'standard';
    quotaNote = quotaNote || '视觉审美保底禁止降为Hydrogen';
  }

  return {
    ok: true,
    agentKind,
    domainId: domDef.id,
    domainLabel: domDef.label,
    tier: effectiveTier,
    model,
    effort: '',
    pool: chosenPool,
    downgradedByQuota,
    aestheticProtected: Boolean(domDef.aestheticFloor),
    reason: (quotaNote || `按功能「${domDef.label}」→ ${cfg.tiers[effectiveTier].label}`) + speedNote,
  };
}

function makeAdjId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
}

function evaluateDynamicAdjustments(routingCfg, tel, opts = {}) {
  const cfg = normalizeModelRoutingConfig(routingCfg);
  const mode = cfg.autoTuneMode || 'auto';
  const now = Number(opts.now || Date.now());
  const newEvents = [];
  let configChanged = false;

  for (const def of DOMAIN_DEFS) {
    const dom = cfg.domains[def.id];
    const st = tel.stats[def.id];
    if (!dom || !st) continue;
    const inCooldown = st.cooldownUntil && Date.parse(st.cooldownUntil) > now;

    // Rule 1: Two consecutive fails OR trial downgrade first fail -> upgrade / revert trial
    if (st.consecutiveFail >= 2 || (st.trialDowngrade && st.consecutiveFail >= 1)) {
      const targetTier = st.trialDowngrade && st.trialPrevTier
        ? clampTierId(st.trialPrevTier, dom.tier)
        : tierAtOffset(dom.tier, 1, dom.minTier, dom.maxTier);
      const wasTrial = st.trialDowngrade;
      if (targetTier !== dom.tier && !dom.locked) {
        const fromTier = dom.tier;
        const reason = wasTrial
          ? `试探降档后出现返工，自动弹回「${cfg.tiers[targetTier].label}」并锁定24小时`
          : `连续 ${st.consecutiveFail} 次返工/升级，自动升至「${cfg.tiers[targetTier].label}」`;
        const evidence = `总计${st.total}次｜连续失败${st.consecutiveFail}次`;
        if (mode === 'auto') {
          dom.tier = targetTier;
          st.trialDowngrade = false;
          st.trialPrevTier = '';
          st.cooldownUntil = new Date(now + TRIAL_COOLDOWN_MS).toISOString();
          st.consecutiveFail = 0;
          configChanged = true;
          const adj = {
            id: makeAdjId('adj'),
            at: new Date(now).toISOString(),
            domainId: dom.id,
            domainLabel: dom.label,
            kind: 'tier_up',
            fromTier,
            toTier: targetTier,
            reason,
            evidence,
            autoApplied: true,
            reverted: false,
          };
          tel.adjustments.unshift(adj);
          newEvents.push(adj);
        } else if (mode === 'suggest') {
          const dup = tel.suggestions.some((sg) => sg && !sg.handled && sg.domainId === dom.id && sg.toTier === targetTier);
          if (!dup) {
            const sg = {
              id: makeAdjId('sug'),
              at: new Date(now).toISOString(),
              domainId: dom.id,
              domainLabel: dom.label,
              kind: 'tier_up',
              fromTier,
              toTier: targetTier,
              reason,
              evidence,
              handled: false,
            };
            tel.suggestions.unshift(sg);
            newEvents.push(sg);
          }
        }
        continue;
      }
      if (wasTrial) {
        st.trialDowngrade = false;
        st.trialPrevTier = '';
        st.cooldownUntil = new Date(now + TRIAL_COOLDOWN_MS).toISOString();
      }
    }

    // Rule 2: Five consecutive wins on non-protected, non-aesthetic domains -> trial downgrade
    if (
      st.consecutiveOk >= 5
      && !dom.locked
      && !dom.noAutoDowngrade
      && !dom.aestheticFloor
      && !inCooldown
    ) {
      const downTier = tierAtOffset(dom.tier, -1, dom.minTier, dom.maxTier);
      if (downTier !== dom.tier) {
        const fromTier = dom.tier;
        const reason = `连续 ${st.consecutiveOk} 次一次通过，试探降至「${cfg.tiers[downTier].label}」以节省额度`;
        const evidence = `总计${st.total}次｜连续通过${st.consecutiveOk}次`;
        if (mode === 'auto') {
          st.trialDowngrade = true;
          st.trialPrevTier = fromTier;
          st.consecutiveOk = 0;
          dom.tier = downTier;
          configChanged = true;
          const adj = {
            id: makeAdjId('adj'),
            at: new Date(now).toISOString(),
            domainId: dom.id,
            domainLabel: dom.label,
            kind: 'tier_down',
            fromTier,
            toTier: downTier,
            reason,
            evidence,
            autoApplied: true,
            reverted: false,
          };
          tel.adjustments.unshift(adj);
          newEvents.push(adj);
        } else if (mode === 'suggest') {
          const dup = tel.suggestions.some((sg) => sg && !sg.handled && sg.domainId === dom.id && sg.toTier === downTier);
          if (!dup) {
            const sg = {
              id: makeAdjId('sug'),
              at: new Date(now).toISOString(),
              domainId: dom.id,
              domainLabel: dom.label,
              kind: 'tier_down',
              fromTier,
              toTier: downTier,
              reason,
              evidence,
              handled: false,
            };
            tel.suggestions.unshift(sg);
            newEvents.push(sg);
          }
        }
      }
    }

    // Rule 3: Two consecutive timeouts -> step down effort one notch (respecting aestheticFloor, noAutoDowngrade & shared protected VPS tiers)
    const sharesProtectedVpsTier = Object.values(cfg.domains || {}).some(
      (other) => other && other.id !== dom.id && other.tier === dom.tier && other.locked && other.aestheticFloor && other.preferredPool === 'vps_claude',
    );
    if (st.consecutiveTimeout >= 2 && !dom.locked && !dom.aestheticFloor && !dom.noAutoDowngrade) {
      const curTierObj = cfg.tiers[dom.tier];
      const curEffort = curTierObj && curTierObj.claude ? curTierObj.claude.effort : 'high';
      const nextEffort = stepEffortDown(curEffort);
      if (nextEffort !== curEffort) {
        const reason = `连续 ${st.consecutiveTimeout} 次超时，建议将「${cfg.tiers[dom.tier].label}」思考强度由 ${curEffort} 降至 ${nextEffort}`;
        const evidence = `平均耗时${Math.round(st.avgDurationMs / 1000)}s｜连超时${st.consecutiveTimeout}次`;
        if (mode === 'auto' && !sharesProtectedVpsTier) {
          curTierObj.claude.effort = nextEffort;
          st.consecutiveTimeout = 0;
          configChanged = true;
          const adj = {
            id: makeAdjId('adj'),
            at: new Date(now).toISOString(),
            domainId: dom.id,
            domainLabel: dom.label,
            kind: 'effort_down',
            tier: dom.tier,
            fromEffort: curEffort,
            toEffort: nextEffort,
            reason,
            evidence,
            autoApplied: true,
            reverted: false,
          };
          tel.adjustments.unshift(adj);
          newEvents.push(adj);
        } else if (mode === 'suggest') {
          const dup = tel.suggestions.some((sg) => sg && !sg.handled && sg.kind === 'effort_down' && sg.tier === dom.tier);
          if (!dup) {
            const sg = {
              id: makeAdjId('sug'),
              at: new Date(now).toISOString(),
              domainId: dom.id,
              domainLabel: dom.label,
              kind: 'effort_down',
              tier: dom.tier,
              fromEffort: curEffort,
              toEffort: nextEffort,
              reason,
              evidence,
              handled: false,
            };
            tel.suggestions.unshift(sg);
            newEvents.push(sg);
          }
        }
      }
    }
  }

  tel.adjustments = tel.adjustments.slice(0, 60);
  tel.suggestions = tel.suggestions.slice(0, 30);
  return { cfg, tel, configChanged, newEvents };
}

function recordTaskOutcome(payload = {}, opts = {}) {
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const domainId = normalizeDomainAlias(incoming.domainId || incoming.domain) || 'logic_ui';
  const outcome = String(incoming.outcome || 'ok').trim().toLowerCase();
  const durationMs = Math.max(0, Number(incoming.durationMs || 0));
  const now = Number(opts.now || Date.now());

  const cfg = opts.routingConfig
    ? normalizeModelRoutingConfig(opts.routingConfig)
    : readStoreModelRouting(opts);
  const tel = loadTelemetry(opts);
  const st = tel.stats[domainId];
  if (!st) return { ok: false, error: 'UNKNOWN_DOMAIN' };

  st.total += 1;
  st.lastOutcomeAt = new Date(now).toISOString();
  if (durationMs > 0) {
    st.avgDurationMs = st.total <= 1
      ? durationMs
      : Math.round((st.avgDurationMs * (st.total - 1) + durationMs) / st.total);
  }

  if (outcome === 'ok' || outcome === 'aesthetic_pass') {
    st.ok += 1;
    st.consecutiveOk += 1;
    st.consecutiveFail = 0;
    st.consecutiveTimeout = 0;
  } else if (outcome === 'timeout') {
    st.timeout += 1;
    st.consecutiveTimeout += 1;
    st.consecutiveOk = 0;
  } else if (outcome === 'escalated') {
    st.escalated += 1;
    st.consecutiveFail += 2;
    st.consecutiveOk = 0;
  } else if (outcome === 'aesthetic_reject') {
    st.aestheticReject += 1;
    st.retry += 1;
    st.consecutiveFail += 2;
    st.consecutiveOk = 0;
  } else {
    st.retry += 1;
    st.consecutiveFail += 1;
    st.consecutiveOk = 0;
  }

  const evalRes = evaluateDynamicAdjustments(cfg, tel, { now });
  saveTelemetry(evalRes.tel, opts);
  if (evalRes.configChanged) {
    persistModelRoutingToStore(evalRes.cfg, opts);
  }

  return {
    ok: true,
    domainId,
    outcome,
    stat: evalRes.tel.stats[domainId],
    configChanged: evalRes.configChanged,
    modelRouting: evalRes.cfg,
    adjustments: evalRes.tel.adjustments,
    suggestions: evalRes.tel.suggestions,
    newEvents: evalRes.newEvents,
  };
}

function applySuggestion(id, opts = {}) {
  const sugId = String(id || '').trim();
  const now = Number(opts.now || Date.now());
  const tel = loadTelemetry(opts);
  const sg = tel.suggestions.find((x) => x && x.id === sugId);
  if (!sg) return { ok: false, error: 'SUGGESTION_NOT_FOUND' };
  if (sg.handled) return { ok: false, error: 'SUGGESTION_ALREADY_HANDLED' };
  const cfg = opts.routingConfig
    ? normalizeModelRoutingConfig(opts.routingConfig)
    : readStoreModelRouting(opts);

  if (sg.kind === 'effort_down' && cfg.tiers[sg.tier] && cfg.tiers[sg.tier].claude) {
    cfg.tiers[sg.tier].claude.effort = sg.toEffort;
  } else if (cfg.domains[sg.domainId]) {
    cfg.domains[sg.domainId].tier = clampTierId(sg.toTier, cfg.domains[sg.domainId].tier);
  }
  const st = tel.stats && tel.stats[sg.domainId];
  if (st) {
    const cooldownIso = new Date(now + TRIAL_COOLDOWN_MS).toISOString();
    if (sg.kind === 'tier_up') {
      st.consecutiveFail = 0;
      st.trialDowngrade = false;
      st.trialPrevTier = '';
      st.cooldownUntil = cooldownIso;
    } else if (sg.kind === 'tier_down') {
      st.consecutiveOk = 0;
      st.trialDowngrade = true;
      st.trialPrevTier = sg.fromTier || '';
      st.cooldownUntil = cooldownIso;
    } else if (sg.kind === 'effort_down') {
      st.consecutiveTimeout = 0;
      st.cooldownUntil = cooldownIso;
    }
  }
  sg.handled = true;
  sg.appliedAt = new Date(now).toISOString();
  const adj = {
    id: makeAdjId('adj'),
    at: sg.appliedAt,
    domainId: sg.domainId,
    domainLabel: sg.domainLabel,
    kind: sg.kind,
    fromTier: sg.fromTier || '',
    toTier: sg.toTier || '',
    tier: sg.tier || '',
    fromEffort: sg.fromEffort || '',
    toEffort: sg.toEffort || '',
    reason: `人工采纳：${sg.reason}`,
    evidence: sg.evidence,
    autoApplied: false,
    reverted: false,
  };
  tel.adjustments.unshift(adj);
  saveTelemetry(tel, opts);
  persistModelRoutingToStore(cfg, opts);
  return { ok: true, modelRouting: cfg, adjustments: tel.adjustments, suggestions: tel.suggestions };
}

function dismissSuggestion(id, opts = {}) {
  const sugId = String(id || '').trim();
  const tel = loadTelemetry(opts);
  const sg = tel.suggestions.find((x) => x && x.id === sugId);
  if (!sg) return { ok: false, error: 'SUGGESTION_NOT_FOUND' };
  sg.handled = true;
  sg.dismissedAt = new Date().toISOString();
  saveTelemetry(tel, opts);
  return { ok: true, suggestions: tel.suggestions };
}

function revertAdjustment(id, opts = {}) {
  const adjId = String(id || '').trim();
  const tel = loadTelemetry(opts);
  const adj = tel.adjustments.find((x) => x && x.id === adjId);
  if (!adj || adj.reverted) return { ok: false, error: 'ADJUSTMENT_NOT_FOUND' };
  const cfg = opts.routingConfig
    ? normalizeModelRoutingConfig(opts.routingConfig)
    : readStoreModelRouting(opts);

  if (adj.kind === 'effort_down' && cfg.tiers[adj.tier] && adj.fromEffort) {
    cfg.tiers[adj.tier].claude.effort = adj.fromEffort;
  } else if (cfg.domains[adj.domainId] && adj.fromTier) {
    cfg.domains[adj.domainId].tier = clampTierId(adj.fromTier, cfg.domains[adj.domainId].tier);
    if (tel.stats[adj.domainId]) {
      tel.stats[adj.domainId].trialDowngrade = false;
      tel.stats[adj.domainId].trialPrevTier = '';
      tel.stats[adj.domainId].cooldownUntil = new Date(Date.now() + TRIAL_COOLDOWN_MS).toISOString();
    }
  }
  adj.reverted = true;
  adj.revertedAt = new Date().toISOString();
  saveTelemetry(tel, opts);
  persistModelRoutingToStore(cfg, opts);
  return { ok: true, modelRouting: cfg, adjustments: tel.adjustments };
}

function isUuidLike(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || '').trim());
}

function getMemberConvId(m) {
  return String((m && (m.conversationId || m.conversation_id)) || '').trim();
}

function getMemberSlotId(m) {
  return String((m && (m.slotId || m.slot_id)) || '').trim();
}

function getMemberAssistantId(m) {
  return String((m && (m.assistantId || m.assistant_id)) || '').trim();
}

function matchRoutingMemberAlias(member, rawQuery) {
  if (!member || !rawQuery) return false;
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return false;
  const aid = getMemberAssistantId(member).toLowerCase();
  const name = String(member.name || '').trim().toLowerCase();
  const backend = String(member.backend || '').trim().toLowerCase();
  if (aid && aid.includes(q)) return true;
  if (name && name.includes(q)) return true;
  const isAgyQuery = /^(?:反重力|agy|antigravity|gemini)$/i.test(q) || q.includes('反重力') || q.includes('antigravity') || q.includes('a9f3c21e');
  if (isAgyQuery) {
    if (backend === 'antigravity' || /a9f3c21e|antigravity|gemini/.test(`${aid} ${name}`)) return true;
  }
  const isClaudeQuery = /^(?:claude|克劳德|vps[\s_-]*claude)$/i.test(q) || q.includes('克劳德') || q.includes('vps_claude');
  if (isClaudeQuery) {
    if ((backend === 'claude' || /vps_claude|claude/.test(`${aid} ${name}`)) && !/a9f3c21e|antigravity|gemini/.test(`${aid} ${name}`)) {
      return true;
    }
  }
  return false;
}

function pickPreferredTeamMember(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const active = list.find((m) => m && m.status !== 'disabled');
  return active || list[0];
}

function inferRoutingAgentKind({ targetMem, targetConv, body, assistRaw }) {
  const b = body && typeof body === 'object' ? body : {};
  const explicitKind = String(b.agentKind || '').trim().toLowerCase();
  const memBackend = String((targetMem && targetMem.backend) || (targetConv && targetConv.backend) || '').trim().toLowerCase();
  const memSig = [
    getMemberAssistantId(targetMem),
    String((targetMem && targetMem.name) || ''),
    String((targetConv && targetConv.assistantId) || ''),
    String((targetConv && targetConv.name) || ''),
    String(assistRaw || ''),
  ].join(' ');
  const fallbackSig = `${memSig} ${String(b.assistantId || b.assistant_id || '')} ${String(b.target || '')}`;

  if (memBackend === 'antigravity') return 'antigravity';
  if (memBackend === 'claude') return 'claude';
  if (/a9f3c21e|antigravity|gemini|反重力/i.test(memSig)) return 'antigravity';
  if (/vps_claude|claude|克劳德/i.test(memSig)) return 'claude';
  if (explicitKind.includes('antigravity') || explicitKind.includes('gemini')) return 'antigravity';
  if (explicitKind.includes('claude')) return 'claude';
  if (/a9f3c21e|antigravity|gemini|反重力/i.test(fallbackSig)) return 'antigravity';
  if (/vps_claude|claude|克劳德/i.test(fallbackSig)) return 'claude';
  return 'claude';
}

function formatMatchedTarget(teamObj, targetMem, targetConv, assistRaw) {
  if (targetMem) {
    return {
      teamId: teamObj ? String(teamObj.id || '') : '',
      teamName: teamObj ? String(teamObj.name || '') : '',
      slotId: getMemberSlotId(targetMem),
      conversationId: getMemberConvId(targetMem),
      name: String(targetMem.name || ''),
      backend: String(targetMem.backend || ''),
      assistantId: getMemberAssistantId(targetMem) || String(assistRaw || ''),
    };
  }
  if (targetConv) {
    return {
      teamId: '',
      teamName: '',
      slotId: '',
      conversationId: String(targetConv.id || ''),
      name: String(targetConv.name || ''),
      backend: String(targetConv.backend || ''),
      assistantId: String(targetConv.assistantId || assistRaw || ''),
    };
  }
  return null;
}

function resolveRoutingSwitchTarget({ snapTeams, snapConvs, body } = {}) {
  const teams = Array.isArray(snapTeams) ? snapTeams : [];
  const convs = Array.isArray(snapConvs) ? snapConvs : [];
  const b = body && typeof body === 'object' ? body : {};

  const rawTeam = String(b.teamId || b.team_id || '').trim();
  const rawSlot = String(b.slotId || b.slot_id || '').trim();
  const rawConv = String(b.conversationId || b.conversation_id || '').trim();
  const rawAid = String(b.assistantId || b.assistant_id || '').trim();
  const rawTarget = String(b.target || '').trim();

  let teamObj = null;
  let targetMem = null;
  let targetConv = null;

  if (rawTeam) {
    teamObj = teams.find((t) => t && String(t.id || '') === rawTeam) || null;
    if (!teamObj && teams.length > 0) {
      return {
        ok: false,
        status: 404,
        error: 'team_not_found',
        message: `未找到指定团队（team_id=${rawTeam}），已拒绝切档以防串台。`,
      };
    }
  }

  const slotCandidate = rawSlot || rawTarget;
  if (slotCandidate) {
    if (teamObj) {
      const m = (Array.isArray(teamObj.members) ? teamObj.members : []).find((x) => getMemberSlotId(x) === slotCandidate) || null;
      if (m) targetMem = m;
    } else if (teams.length > 0) {
      for (const t of teams) {
        if (!t || !Array.isArray(t.members)) continue;
        const m = t.members.find((x) => getMemberSlotId(x) === slotCandidate) || null;
        if (m) {
          teamObj = t;
          targetMem = m;
          break;
        }
      }
    }
  }

  const convCandidate = rawConv || rawTarget;
  if (!targetMem && convCandidate) {
    if (teamObj) {
      const m = (Array.isArray(teamObj.members) ? teamObj.members : []).find((x) => getMemberConvId(x) === convCandidate) || null;
      if (m) targetMem = m;
    } else {
      for (const t of teams) {
        if (!t || !Array.isArray(t.members)) continue;
        const m = t.members.find((x) => getMemberConvId(x) === convCandidate) || null;
        if (m) {
          teamObj = t;
          targetMem = m;
          break;
        }
      }
      if (!targetMem) {
        targetConv = convs.find((c) => c && String(c.id || '') === convCandidate) || null;
      }
    }
  }

  if (!targetMem && !targetConv) {
    if (rawSlot && teamObj) {
      return {
        ok: false,
        status: 404,
        error: 'target_not_found',
        message: `在团队「${teamObj.name || teamObj.id}」中未找到 slot_id=${rawSlot} 对应的成员。`,
      };
    }
    const queryStr = rawAid || rawTarget;
    if (queryStr) {
      if (teamObj) {
        const hits = (Array.isArray(teamObj.members) ? teamObj.members : []).filter((m) => matchRoutingMemberAlias(m, queryStr));
        targetMem = pickPreferredTeamMember(hits);
        if (!targetMem) {
          return {
            ok: false,
            status: 404,
            error: 'target_not_found',
            message: `在团队「${teamObj.name || teamObj.id}」中未找到匹配「${queryStr}」的成员，已拒绝切档。`,
          };
        }
      } else {
        const activeTeams = teams.filter((t) => t && !t.archived);
        const searchTeams = activeTeams.length ? activeTeams : teams;
        const matches = [];
        for (const t of searchTeams) {
          if (!t || !Array.isArray(t.members)) continue;
          const hits = t.members.filter((m) => matchRoutingMemberAlias(m, queryStr));
          const chosen = pickPreferredTeamMember(hits);
          if (chosen) matches.push({ team: t, member: chosen });
        }
        if (matches.length === 1) {
          teamObj = matches[0].team;
          targetMem = matches[0].member;
        } else if (matches.length > 1) {
          return {
            ok: false,
            status: 400,
            error: 'ambiguous_target',
            message: '多个团队都有匹配成员，已拒绝盲切以防串台；请改传成员 slot_id（从 team_members 获取）或补充 team_id。',
            candidates: matches.map(({ team, member }) => ({
              teamId: String(team.id || ''),
              teamName: String(team.name || ''),
              slotId: getMemberSlotId(member),
              conversationId: getMemberConvId(member),
              name: String(member.name || ''),
              backend: String(member.backend || ''),
            })),
          };
        }
      }
    }
  }

  if (!targetMem && !targetConv && teams.length > 0) {
    const unknownId = rawSlot || (isUuidLike(rawTarget) ? rawTarget : '');
    if (unknownId && (!rawAid || isUuidLike(rawAid)) && !String(b.agentKind || '').trim()) {
      return {
        ok: false,
        status: 404,
        error: 'target_not_found',
        message: `未找到目标 ID（${unknownId}）对应的团队成员或会话，已拒绝猜成 claude 切档。`,
      };
    }
  }

  const assistRaw = String(
    getMemberAssistantId(targetMem)
    || (targetConv && targetConv.assistantId)
    || rawAid
    || rawTarget
    || '',
  ).trim();
  const agentKind = inferRoutingAgentKind({ targetMem, targetConv, body: b, assistRaw });
  return {
    ok: true,
    teamObj,
    targetMem,
    targetConv,
    assistRaw,
    agentKind,
    matchedTarget: formatMatchedTarget(teamObj, targetMem, targetConv, assistRaw),
  };
}

function enqueueMemberSwitch(item = {}, opts = {}) {
  const st = loadRuntimeState(opts);
  const now = Date.now();
  const entry = {
    id: makeAdjId('sw'),
    kind: 'switch_model',
    teamId: String(item.teamId || '').trim(),
    slotId: String(item.slotId || '').trim(),
    conversationId: String(item.conversationId || '').trim(),
    assistantId: String(item.assistantId || '').trim(),
    agentKind: String(item.agentKind || '').trim(),
    domainId: String(item.domainId || '').trim(),
    tier: String(item.tier || '').trim(),
    model: String(item.model || '').trim(),
    effort: String(item.effort || '').trim(),
    reason: String(item.reason || '').trim(),
    createdAt: new Date(now).toISOString(),
    expiresAt: now + PENDING_SWITCH_TTL_MS,
  };
  // Deduplicate same slot/conversation pending switch
  st.pendingSwitches = st.pendingSwitches.filter((x) => !(
    x.kind === 'switch_model'
    && ((entry.slotId && x.slotId === entry.slotId)
      || (entry.conversationId && x.conversationId === entry.conversationId))
  ));
  st.pendingSwitches.push(entry);

  if (entry.agentKind === 'claude' && entry.conversationId && entry.model) {
    st.claudeOverrides[entry.conversationId] = {
      model: entry.model,
      effort: entry.effort || 'high',
      domainId: entry.domainId,
      tier: entry.tier,
      reason: entry.reason,
      updatedAt: entry.createdAt,
      expiresAt: now + CLAUDE_OVERRIDE_TTL_MS,
    };
  }
  saveRuntimeState(st, opts);
  return entry;
}

function enqueueTeamAction(action = {}, opts = {}) {
  const st = loadRuntimeState(opts);
  const now = Date.now();
  const entry = {
    id: makeAdjId('ta'),
    kind: String(action.kind || 'create_team').trim(),
    payload: cloneJson(action.payload || {}),
    createdAt: new Date(now).toISOString(),
    expiresAt: now + PENDING_SWITCH_TTL_MS,
  };
  st.pendingSwitches.push(entry);
  saveRuntimeState(st, opts);
  return entry;
}

function listPendingSwitches(opts = {}) {
  const st = loadRuntimeState(opts);
  return st.pendingSwitches;
}

function ackPendingSwitches(ids = [], opts = {}) {
  const set = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean));
  const st = loadRuntimeState(opts);
  const before = st.pendingSwitches.length;
  st.pendingSwitches = st.pendingSwitches.filter((x) => !set.has(x.id));
  saveRuntimeState(st, opts);
  return { ok: true, removed: before - st.pendingSwitches.length, remaining: st.pendingSwitches.length };
}

function peekClaudeOverride(conversationId, opts = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const st = loadRuntimeState(opts);
  return st.claudeOverrides[cid] || null;
}

function consumeClaudeOverride(conversationId, opts = {}) {
  const cid = String(conversationId || '').trim();
  if (!cid) return null;
  const st = loadRuntimeState(opts);
  const ov = st.claudeOverrides[cid] || null;
  if (ov) {
    delete st.claudeOverrides[cid];
    saveRuntimeState(st, opts);
  }
  return ov;
}

module.exports = {
  TIER_ORDER,
  EFFORT_ORDER,
  ORCHESTRATION_MODES,
  TIER_DEFS,
  DOMAIN_DEFS,
  DOMAIN_MAP,
  TRIAL_COOLDOWN_MS,
  defaultModelRoutingConfig,
  normalizeOrchestrationMode,
  normalizeModelRoutingConfig,
  mergeModelRoutingConfig,
  clampTierId,
  tierIndex,
  tierAtOffset,
  stepEffortDown,
  loadTelemetry,
  saveTelemetry,
  extractFourPoolQuota,
  normalizeDomainAlias,
  normalizeTierAlias,
  parseTaskRoutingHints,
  detectVerdictHint,
  resolveTaskRoute,
  resolveRoutingSwitchTarget,
  evaluateDynamicAdjustments,
  recordTaskOutcome,
  applySuggestion,
  dismissSuggestion,
  revertAdjustment,
  enqueueMemberSwitch,
  enqueueTeamAction,
  listPendingSwitches,
  ackPendingSwitches,
  peekClaudeOverride,
  consumeClaudeOverride,
  onRuntimeStateChange,
};
