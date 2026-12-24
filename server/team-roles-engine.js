'use strict';
/**
 * 云桥台底层多端 AI 分工、全局规则与运行时守卫引擎。
 * 纯中性自由勾选架构：零预设偏见、未配置目录零写入、绝不触碰 ~/.claude；
 * AionUi 数据库读取与助手规则同步通过 team-roles-aionui-adapter.js 可选接入。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const hostBridge = require('./host-bridge');
const aionuiAdapter = require('./team-roles-aionui-adapter');
const modelRouting = require('./model-routing-engine');
const { escapeRegExp, readJsonSafe } = require('./utils');
const { buildRuntimeGuardPythonSource: buildGuardPythonSource } = require('./team-roles/guard-script');
const {
  PRE_WORK_TOPIC_CATALOG,
  normalizePreWorkCouncil,
  createCouncilPresetHelpers,
} = require('./team-roles/council');

const {
  resolveHomeDir,
  defaultAionUiDbPath,
  defaultAssistantRulesBase,
  stripBarePrefix,
  ensureBareId,
  readAionUiSnapshot,
  swapAionUiTeamLeaderInDb,
  renameAionUiAgentInDb,
} = aionuiAdapter;

const RULE_CATALOG = [
  { id: 'zh', label: '简体中文', desc: '回答、文档与说明默认使用简体中文' },
  { id: 'report', label: '每轮汇报提醒', desc: '先说结论再给依据，区分实测与推断' },
  { id: 'step', label: '做一步说一步', desc: '关键节点简短同步进度，不沉默连调' },
  { id: 'mcp', label: 'MCP 优先自修', desc: '有工具先用并实测，故障先排查再切换' },
  { id: 'backup', label: '改前先备份', desc: '修改关键配置或既有文件前保留可回退备份' },
  { id: 'nogit', label: '拦截 git 提交', desc: '未经明确要求，禁止自动执行 git commit' },
  { id: 'lock', label: '受保护文件锁', desc: '禁止直接修改下方清单中列出的文件' },
  { id: 'fast_pace', label: '高效节拍', desc: '双池并行、轻单 3 项快车道、按需高性价比内置子代理（不强制，只读大范围用轻量模型、编码大活才并发）与锁外临时分身，兼顾提速与省额' },
];

const VALID_MEMBER_STATUSES = new Set(['active', 'standby', 'disabled']);
const DISABLED_STATUS_LABELS = new Set(['暂不启用']);
const STANDBY_STATUS_LABELS = new Set(['替补兜底待命', '仅作替补兜底']);
const READ_ONLY_LEGACY_LABELS = new Set(['仅分析与审查', '仅分析与建议']);

const ROLE_DEFS = [
  { id: 'core_dev', group: 'lead_core', groupLabel: '统筹攻坚', label: '核心攻坚', desc: '亲手写核心与高难代码，定位并修复疑难杂症' },
  { id: 'arch_decision', group: 'lead_core', groupLabel: '统筹攻坚', label: '方案拍板', desc: '定整体架构、技术方案与视觉审美方向，遇岔路拍板' },
  { id: 'task_dispatch', group: 'lead_core', groupLabel: '统筹攻坚', label: '拆单派活', desc: '按难度拆分任务并指派队员，统筹协作防撞车' },
  { id: 'review_accept', group: 'lead_core', groupLabel: '统筹攻坚', label: '审稿终验', desc: '审阅草稿与产出，终验把关并统一向用户汇报' },
  { id: 'main_impl', group: 'member_exec', groupLabel: '开发执行', label: '主力开发', desc: '承担主要开发量，负责复杂功能实装、重构与优化' },
  { id: 'root_cause_draft', group: 'member_exec', groupLabel: '开发执行', label: '深度排障', desc: '协助深查复杂报错与性能根因，推演修复方案' },
  { id: 'light_dev', group: 'member_exec', groupLabel: '开发执行', label: '轻改快办', desc: '按已定根因和改法做小改动，小单快接快交、阶段即报' },
  { id: 'chore_testing', group: 'member_exec', groupLabel: '开发执行', label: '跑测取证', desc: '照清单跑回归、写探针计时、截图对比、整理证据与回执' },
];

const ROLE_CATALOG = ROLE_DEFS.map((r) => r.label);

const LEGACY_ROLE_MAP = {
  '核心开发与攻坚': ['核心攻坚'],
  '仅复杂攻坚/重修': ['核心攻坚'],
  '定方案与拍板': ['方案拍板'],
  '拆任务与派单': ['拆单派活'],
  '审稿与终验汇报': ['审稿终验'],
  '主力开发落地': ['主力开发'],
  '主力优先调用': ['主力开发'],
  '排障分析与草稿': ['深度排障'],
  '轻度开发与小改': ['轻改快办'],
  '快速响应短单': ['轻改快办'],
  '轻量速办优先': ['轻改快办'],
  '打杂跑测与取证': ['跑测取证'],
  '仅分析与审查': ['方案拍板', '审稿终验'],
  '仅分析与建议': ['方案拍板', '审稿终验'],
  '统筹拍板与核心攻坚': ['核心攻坚', '方案拍板', '拆单派活', '审稿终验'],
  '主力执行与落地': ['主力开发', '深度排障'],
  '快速响应与复核': ['轻改快办', '跑测取证'],
  '独立全权处理': ['核心攻坚', '主力开发'],
};

const WORK_DUTY_CATALOG = [
  { id: 'fast_execution', label: '逻辑代码', desc: '核心脚本、业务逻辑与功能模块代码' },
  { id: 'ui_shader_vfx', label: '界面动效', desc: '界面排版、组件样式、交互与视觉动效' },
  { id: 'data_config', label: '配置数据', desc: '配置表结构、JSON/CSV 数据与参数配置' },
  { id: 'text_writing', label: '文档文案', desc: '方案文档、说明文案、提示词与多语言润色' },
  { id: 'image_generation', label: '图片素材', desc: '图片、图标、插画与贴图素材生成和设计' },
  { id: 'video_animation', label: '视频分镜', desc: '视频生成、镜头分镜与动态序列制作' },
  { id: 'audio_sfx_bgm', label: '音效语音', desc: '音效、背景配乐、语音合成与音频处理' },
  { id: 'model_3d_motion', label: '3D 模型', desc: '3D 建模脚本、材质绑定与骨骼动作处理' },
];

const MEMBER_PERMISSION_CATALOG = [
  { key: 'allowDirectWrite', label: '改文件', desc: '可直接编辑项目代码与配置；关闭即为只读模式，仅提方案与审查', defaultLead: true, defaultMember: true },
  { key: 'allowMultiDir', label: '跨目录', desc: '可访问关联项目目录；关闭后仅限当前工作区', defaultLead: true, defaultMember: false },
  { key: 'allowShellBuild', label: '跑命令', desc: '可在终端执行编译、构建、脚本和自动化测试', defaultLead: true, defaultMember: true },
  { key: 'hasVisualAccept', label: '截图验收', desc: '可调用预览或截图工具核对实际运行画面', defaultLead: false, defaultMember: false },
];

const MEMBER_CHECK_CATALOG = {
  lead: [
    { key: 'dispatch7', label: '派单写验收', desc: '重单写清目标、范围与验收 7 项；单模块无冲突轻小改可走 3 项快单' },
    { key: 'review', label: '独立复核', desc: '队员交稿后独立查改动与实测，不只听口头汇报' },
    { key: 'delegate_heavy', label: '轻控分流', desc: '超 3 步重活派给本机队员并锁外并行，本机检查合并为单次脚本' },
    { key: 'parallel_burst', label: '并发提速', desc: '按需高性价比启用内置子代理（不强制：只读大范围用轻量模型，编码 ≥3 独立大模块才并发）；队长遇批量无锁活可按需临时加 1-2 个轻量分身并用完解散' },
  ],
  teammate: [
    { key: 'draft', label: '大改先出稿', desc: '跨文件或核心改动前先说清思路再动手' },
    { key: 'nodone', label: '队长确认', desc: '做完只报改动与验证结果，由队长或你确认收尾' },
    { key: 'quiet_wait', label: '静默等待', desc: '非接棒成员收到锁占用或释放广播时不回「收到」，减少队列积压' },
  ],
  standalone: [
    { key: 'draft', label: '大改先出稿', desc: '跨文件或核心改动前先说清思路再动手' },
  ],
};

const VALID_RULE_IDS = new Set(RULE_CATALOG.map((r) => r.id));
const VALID_ROLES = new Set(ROLE_CATALOG);
const ROLE_ID_TO_LABEL = new Map(ROLE_DEFS.map((r) => [r.id, r.label]));
const ROLE_ORDER_MAP = new Map(ROLE_DEFS.map((r, idx) => [r.label, idx]));
const VALID_DUTY_IDS = new Set(WORK_DUTY_CATALOG.map((d) => d.id));
const DUTY_LABEL_MAP = new Map(WORK_DUTY_CATALOG.map((d) => [d.id, d.label]));

const MARK_START = '<!-- CLAUDEBRIDGE-TEAM-ROLES:START -->';
const MARK_END = '<!-- CLAUDEBRIDGE-TEAM-ROLES:END -->';
const BACKUP_SUFFIX = '.bak-before-team-roles';

const proxyCache = new Map();

function resolveDataHome(opts = {}) {
  if (opts.dataHome) return path.resolve(opts.dataHome);
  return hostBridge.resolveDataHome(opts);
}

function defaultStorePath(opts = {}) {
  if (opts.storePath) return path.resolve(opts.storePath);
  return path.join(resolveDataHome(opts), 'aionui-team-roles.json');
}

function defaultGuardScriptPath(opts = {}) {
  if (opts.guardScriptPath || opts.guardPath) return path.resolve(opts.guardScriptPath || opts.guardPath);
  return path.join(resolveDataHome(opts), 'team-roles-guard.py');
}

function defaultCursorHooksPath(opts = {}) {
  if (opts.cursorHooksPath) return path.resolve(opts.cursorHooksPath);
  return path.join(resolveHomeDir(opts), '.cursor', 'hooks.json');
}

function defaultAntigravityHooksPath(opts = {}) {
  if (opts.antigravityHooksPath) return path.resolve(opts.antigravityHooksPath);
  return path.join(resolveHomeDir(opts), '.gemini', 'antigravity', 'hooks.json');
}

function defaultAntigravityConfigHooksPath(opts = {}) {
  if (opts.antigravityConfigHooksPath) return path.resolve(opts.antigravityConfigHooksPath);
  if (opts.antigravityHooksPath && !opts.homedir) {
    const legacyDir = path.dirname(path.resolve(opts.antigravityHooksPath));
    if (path.basename(legacyDir).toLowerCase() === 'antigravity') {
      return path.join(path.dirname(legacyDir), 'config', 'hooks.json');
    }
    return '';
  }
  return path.join(resolveHomeDir(opts), '.gemini', 'config', 'hooks.json');
}

function normalizePathKey(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  let resolved;
  try {
    resolved = path.resolve(s);
  } catch {
    resolved = s;
  }
  const clean = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function normalizeRuleList(rawRules, fallback) {
  if (!Array.isArray(rawRules)) return Array.isArray(fallback) ? fallback.slice() : [];
  const seen = new Set();
  const out = [];
  for (const item of rawRules) {
    const id = String(item || '').trim();
    if (VALID_RULE_IDS.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function normalizeProtectedFiles(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const s = String(item == null ? '' : item).trim().replace(/[\r\n\0]/g, '');
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s.slice(0, 200));
  }
  return out;
}

function defaultDutiesFor(isLead) {
  return isLead
    ? ['fast_execution', 'data_config', 'text_writing']
    : ['fast_execution', 'ui_shader_vfx'];
}

function normalizeDutyList(rawDuties, isLead) {
  if (!Array.isArray(rawDuties)) {
    return defaultDutiesFor(Boolean(isLead));
  }
  if (rawDuties.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawDuties) {
    const id = String(item || '').trim();
    if (VALID_DUTY_IDS.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (!out.length) {
    return defaultDutiesFor(Boolean(isLead));
  }
  return out;
}

function normalizePermissions(rawPerms, isLead) {
  const src = rawPerms && typeof rawPerms === 'object' ? rawPerms : {};
  const out = {};
  for (const p of MEMBER_PERMISSION_CATALOG) {
    out[p.key] = typeof src[p.key] === 'boolean'
      ? src[p.key]
      : (isLead ? p.defaultLead : p.defaultMember);
  }
  return out;
}

function defaultRolesFor(isLead) {
  return isLead
    ? ['核心攻坚', '方案拍板', '拆单派活', '审稿终验']
    : ['主力开发', '深度排障'];
}

function normalizeMemberStatus(rawStatus) {
  const s = String(rawStatus == null ? '' : rawStatus).trim().toLowerCase();
  if (VALID_MEMBER_STATUSES.has(s)) return s;
  return '';
}

function parseRoleTokens(tokens) {
  const rolesOut = [];
  let statusSignal = '';
  let forcedReadOnly = false;
  let sawAnyToken = false;

  for (const tk of tokens) {
    const raw = String(tk == null ? '' : tk).trim();
    if (!raw) continue;
    const segs = raw.split(/[、,，]+/).map((s) => s.trim()).filter(Boolean);
    for (const s of segs) {
      sawAnyToken = true;
      if (DISABLED_STATUS_LABELS.has(s)) {
        statusSignal = 'disabled';
        continue;
      }
      if (STANDBY_STATUS_LABELS.has(s)) {
        if (statusSignal !== 'disabled') statusSignal = 'standby';
        continue;
      }
      if (READ_ONLY_LEGACY_LABELS.has(s)) {
        forcedReadOnly = true;
      }
      if (VALID_ROLES.has(s)) {
        if (statusSignal === 'disabled') statusSignal = 'active';
        rolesOut.push(s);
      } else if (ROLE_ID_TO_LABEL.has(s)) {
        if (statusSignal === 'disabled') statusSignal = 'active';
        rolesOut.push(ROLE_ID_TO_LABEL.get(s));
      } else if (Object.prototype.hasOwnProperty.call(LEGACY_ROLE_MAP, s)) {
        if (statusSignal === 'disabled') statusSignal = 'active';
        rolesOut.push(...LEGACY_ROLE_MAP[s]);
      }
    }
  }

  const unique = [];
  const seen = new Set();
  for (const lbl of rolesOut) {
    if (VALID_ROLES.has(lbl) && !seen.has(lbl)) {
      seen.add(lbl);
      unique.push(lbl);
    }
  }
  unique.sort((a, b) => (ROLE_ORDER_MAP.get(a) ?? 999) - (ROLE_ORDER_MAP.get(b) ?? 999));
  return { roles: unique, statusSignal, forcedReadOnly, sawAnyToken };
}

function normalizeRoleState(rawStatus, rawRoles, rawRole, isLead) {
  const explicitStatus = normalizeMemberStatus(rawStatus);
  const single = String(rawRole == null ? '' : rawRole).trim();
  const ignoreRole = single === 'lead' || single === 'leader' || single === 'teammate' ? '' : single;
  const tokens = Array.isArray(rawRoles) ? rawRoles : (ignoreRole ? [ignoreRole] : []);
  const parsed = parseRoleTokens(tokens);

  const status = explicitStatus || parsed.statusSignal || 'active';
  let roles = parsed.roles;
  if (Array.isArray(rawRoles)) {
    if (rawRoles.length === 0) roles = [];
    else if (!roles.length && parsed.statusSignal && !parsed.forcedReadOnly && status !== 'disabled') {
      roles = defaultRolesFor(Boolean(isLead));
    }
  } else if (!roles.length && status !== 'disabled') {
    roles = defaultRolesFor(Boolean(isLead));
  }

  return {
    status,
    roles,
    forcedReadOnly: parsed.forcedReadOnly,
  };
}

function normalizeRoleList(rawRoles, rawRole, isLead) {
  return normalizeRoleState(null, rawRoles, rawRole, isLead).roles;
}

function formatRoleSummary(status, roles) {
  if (status === 'disabled') return '暂不启用';
  const rText = Array.isArray(roles) && roles.length ? roles.join('、') : '';
  if (status === 'standby') return rText ? `替补待命（${rText}）` : '替补待命';
  return rText;
}

function normalizeMemberEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const assistantId = String(raw.assistantId || raw.assistant_id || '').trim();
  const name = String(raw.name || raw.assistant_name || assistantId || 'AI').trim();
  const isLead = raw.isLead === true || raw.role === 'lead' || raw.role === 'leader';
  const rawRoles = Array.isArray(raw.memberRoles)
    ? raw.memberRoles
    : (Array.isArray(raw.roles) ? raw.roles : null);
  const roleCandidate = raw.memberRole || raw.roleLabel || raw.duty
    || (raw.role !== 'lead' && raw.role !== 'leader' && raw.role !== 'teammate' ? raw.role : '');
  const state = normalizeRoleState(raw.status, rawRoles, roleCandidate, isLead);
  const role = formatRoleSummary(state.status, state.roles);
  const allowedKeys = (isLead ? MEMBER_CHECK_CATALOG.lead : MEMBER_CHECK_CATALOG.teammate).map((c) => c.key);
  const srcChecks = raw.checks && typeof raw.checks === 'object' ? raw.checks : {};
  const checks = {};
  for (const k of allowedKeys) {
    checks[k] = typeof srcChecks[k] === 'boolean' ? srcChecks[k] : true;
  }
  const duties = normalizeDutyList(raw.duties, isLead);
  const permissions = normalizePermissions(raw.permissions, isLead);
  if (state.forcedReadOnly && !(raw.permissions && raw.permissions.allowDirectWrite === true)) {
    permissions.allowDirectWrite = false;
  }
  return {
    slotId: String(raw.slotId || raw.slot_id || '').trim(),
    conversationId: String(raw.conversationId || raw.conversation_id || '').trim(),
    acpSessionId: String(raw.acpSessionId || raw.acp_session_id || '').trim(),
    assistantId,
    name,
    isLead,
    status: state.status,
    role,
    roles: state.roles,
    duties,
    permissions,
    checks,
    preferSubagent: raw.preferSubagent === true,
  };
}

function backfillTeamMemberMetadata(cfgObj, snapshot) {
  if (!cfgObj || !snapshot) return false;
  let changed = false;
  if (cfgObj.teams && Array.isArray(snapshot.teams)) {
    for (const snapTeam of snapshot.teams) {
      if (!snapTeam || !snapTeam.id) continue;
      const savedTeam = cfgObj.teams[snapTeam.id];
      if (!savedTeam) continue;
      const snapTeamName = String(snapTeam.name || '').trim();
      if (snapTeamName && savedTeam.name !== snapTeamName) {
        savedTeam.name = snapTeamName;
        changed = true;
      }
      if (!Array.isArray(savedTeam.members) || !Array.isArray(snapTeam.agents)) continue;
      for (const sa of snapTeam.agents) {
        if (!sa) continue;
        const saSlot = String(sa.slotId || '').trim();
        const saConv = String(sa.conversationId || '').trim();
        const saAcpSid = String(sa.acpSessionId || '').trim();
        const saAid = ensureBareId(sa.assistantId);
        let m = saSlot ? savedTeam.members.find((x) => x && x.slotId === saSlot) : null;
        if (!m && saAid) m = findMatchingMember(savedTeam.members, saAid);
        if (!m) continue;
        if (saSlot && !m.slotId) {
          m.slotId = saSlot;
          changed = true;
        }
        if (saConv && !m.conversationId) {
          m.conversationId = saConv;
          changed = true;
        }
        if (saAcpSid && m.acpSessionId !== saAcpSid) {
          m.acpSessionId = saAcpSid;
          changed = true;
        }
      }
    }
  }
  if (cfgObj.conversations && Array.isArray(snapshot.conversations)) {
    for (const sc of snapshot.conversations) {
      if (!sc || !sc.id) continue;
      const savedConv = cfgObj.conversations[sc.id];
      if (!savedConv) continue;
      const scAcpSid = String(sc.acpSessionId || '').trim();
      if (scAcpSid && savedConv.acpSessionId !== scAcpSid) {
        savedConv.acpSessionId = scAcpSid;
        changed = true;
      }
    }
  }
  return changed;
}

function normalizeTeamEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.teamId || fallbackId || '').trim();
  const workspace = String(raw.workspace || '').trim();
  const name = String(raw.name || '').trim();
  const inheritRules = raw.inheritRules === true || raw.rules === null;
  const rules = inheritRules ? null : normalizeRuleList(raw.rules, ['zh', 'report']);
  const protectedFiles = inheritRules ? null : normalizeProtectedFiles(raw.protectedFiles);
  const members = Array.isArray(raw.members)
    ? raw.members.map(normalizeMemberEntry).filter(Boolean)
    : [];
  const preWorkCouncil = normalizePreWorkCouncil(raw.preWorkCouncil);
  return {
    id,
    name,
    workspace,
    workspaceKey: normalizePathKey(workspace),
    inheritRules,
    rules,
    protectedFiles,
    members,
    preWorkCouncil,
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
  };
}

function normalizeConversationEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.conversationId || fallbackId || '').trim();
  if (!id) return null;
  const workspace = String(raw.workspace || '').trim();
  const name = String(raw.name || '').trim();
  const assistantId = String(raw.assistantId || raw.assistant_id || '').trim();
  const backend = String(raw.backend || '').trim();
  const inheritRules = raw.inheritRules === true || raw.rules === null;
  const rules = inheritRules ? null : normalizeRuleList(raw.rules, ['zh', 'report']);
  const protectedFiles = inheritRules ? null : normalizeProtectedFiles(raw.protectedFiles);
  const rawRoles = Array.isArray(raw.memberRoles)
    ? raw.memberRoles
    : (Array.isArray(raw.roles) ? raw.roles : null);
  const roleCandidate = raw.memberRole || raw.roleLabel || raw.role || raw.duty;
  const state = normalizeRoleState(raw.status, rawRoles, roleCandidate, false);
  const role = formatRoleSummary(state.status, state.roles);
  const duties = normalizeDutyList(raw.duties, false);
  const permissions = normalizePermissions(raw.permissions, false);
  if (state.forcedReadOnly && !(raw.permissions && raw.permissions.allowDirectWrite === true)) {
    permissions.allowDirectWrite = false;
  }
  const allowedKeys = MEMBER_CHECK_CATALOG.standalone.map((c) => c.key);
  const srcChecks = raw.checks && typeof raw.checks === 'object' ? raw.checks : {};
  const checks = {};
  for (const k of allowedKeys) {
    checks[k] = typeof srcChecks[k] === 'boolean' ? srcChecks[k] : true;
  }
  return {
    id,
    name,
    workspace,
    workspaceKey: normalizePathKey(workspace),
    assistantId,
    backend,
    inheritRules,
    rules,
    protectedFiles,
    status: state.status,
    role,
    roles: state.roles,
    duties,
    permissions,
    checks,
    preferSubagent: raw.preferSubagent === true,
    acpSessionId: String(raw.acpSessionId || raw.acp_session_id || '').trim(),
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
  };
}

function normalizeInputPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fm = String(src.followUpMode || '').trim().toLowerCase();
  const sk = String(src.sendKey || '').trim().toLowerCase();
  return {
    followUpMode: fm === 'smart' ? 'smart' : (fm === 'immediate' ? 'immediate' : 'queue'),
    sendKey: sk === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
  };
}

function normalizeChecksForRole(srcChecks, isLead, isStandalone) {
  const catalog = isStandalone
    ? MEMBER_CHECK_CATALOG.standalone
    : (isLead ? MEMBER_CHECK_CATALOG.lead : MEMBER_CHECK_CATALOG.teammate);
  const src = srcChecks && typeof srcChecks === 'object' ? srcChecks : {};
  const checks = {};
  for (const c of catalog) {
    checks[c.key] = typeof src[c.key] === 'boolean' ? src[c.key] : true;
  }
  return checks;
}

function normalizeAutoCompact(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : true;
  const rawMode = String(src.mode || '').trim().toLowerCase();
  const mode = (rawMode === 'notify' || rawMode === 'reset') ? rawMode : 'smart';
  const rawTok = Number(src.tokenThreshold);
  const tokenThreshold = Number.isFinite(rawTok) && rawTok > 0
    ? Math.max(60000, Math.min(800000, Math.round(rawTok)))
    : 250000;
  const rawPct = Number(src.pctThreshold);
  const pctThreshold = Number.isFinite(rawPct) && rawPct > 0
    ? Math.max(35, Math.min(95, Math.round(rawPct)))
    : 75;
  const rawCool = Number(src.cooldownMinutes);
  const cooldownMinutes = Number.isFinite(rawCool) && rawCool > 0
    ? Math.max(3, Math.min(120, Math.round(rawCool)))
    : 15;
  return { enabled, mode, tokenThreshold, pctThreshold, cooldownMinutes };
}

function defaultConfig() {
  return {
    version: 1,
    globalDefaults: {
      rules: ['zh', 'report'],
      protectedFiles: [],
      inputPrefs: normalizeInputPrefs(null),
      autoCompact: normalizeAutoCompact(null),
    },
    customPresets: [],
    divisionPresets: [],
    defaultTeamPresetId: '',
    defaultConvPresetId: '',
    directories: {},
    teams: {},
    conversations: {},
    projects: {},
    archivedTeamIds: [],
    archivedConvIds: [],
    pinnedTeamIds: [],
    pinnedConvIds: [],
    pendingDraft: null,
    modelRouting: modelRouting.defaultModelRoutingConfig(),
    updatedAt: '',
  };
}

function normalizeConfig(raw) {
  const base = defaultConfig();
  if (!raw || typeof raw !== 'object') return base;

  if (raw.globalDefaults && typeof raw.globalDefaults === 'object') {
    base.globalDefaults = {
      rules: normalizeRuleList(raw.globalDefaults.rules, ['zh', 'report']),
      protectedFiles: normalizeProtectedFiles(raw.globalDefaults.protectedFiles),
      inputPrefs: normalizeInputPrefs(raw.globalDefaults.inputPrefs),
      autoCompact: normalizeAutoCompact(raw.globalDefaults.autoCompact),
    };
  }

  if (Array.isArray(raw.customPresets)) {
    const seenIds = new Set();
    for (const p of raw.customPresets) {
      if (!p || typeof p !== 'object') continue;
      const name = String(p.name || '').trim().slice(0, 48);
      if (!name) continue;
      const id = String(p.id || crypto.randomBytes(6).toString('hex')).trim();
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      base.customPresets.push({
        id,
        name,
        rules: normalizeRuleList(p.rules, []),
        protectedFiles: normalizeProtectedFiles(p.protectedFiles),
      });
    }
  }

  if (Array.isArray(raw.divisionPresets)) {
    const seenDivIds = new Set();
    for (const dp of raw.divisionPresets) {
      const normalizedDp = normalizeDivisionPreset(dp);
      if (!normalizedDp || seenDivIds.has(normalizedDp.id)) continue;
      seenDivIds.add(normalizedDp.id);
      base.divisionPresets.push(normalizedDp);
    }
  }

  const rawDefTeamId = String(raw.defaultTeamPresetId || '').trim();
  const rawDefConvId = String(raw.defaultConvPresetId || '').trim();
  if (rawDefTeamId && base.divisionPresets.some((p) => p.id === rawDefTeamId && p.kind === 'team')) {
    base.defaultTeamPresetId = rawDefTeamId;
  }
  if (rawDefConvId && base.divisionPresets.some((p) => p.id === rawDefConvId && p.kind === 'conversation')) {
    base.defaultConvPresetId = rawDefConvId;
  }
  if (raw.modelRouting && typeof raw.modelRouting === 'object') {
    base.modelRouting = modelRouting.normalizeModelRoutingConfig(raw.modelRouting);
  }

  if (raw.directories && typeof raw.directories === 'object') {
    for (const [k, v] of Object.entries(raw.directories)) {
      if (!v || typeof v !== 'object') continue;
      const rawPath = String(v.path || k || '').trim();
      const key = normalizePathKey(rawPath);
      if (!key) continue;
      base.directories[key] = {
        path: rawPath,
        rules: normalizeRuleList(v.rules, ['zh', 'report']),
        protectedFiles: normalizeProtectedFiles(v.protectedFiles),
        updatedAt: String(v.updatedAt || ''),
      };
    }
  }

  if (raw.teams && typeof raw.teams === 'object') {
    for (const [k, v] of Object.entries(raw.teams)) {
      const entry = normalizeTeamEntry(v, k);
      if (entry && entry.id) {
        base.teams[entry.id] = entry;
      }
    }
  }

  if (raw.conversations && typeof raw.conversations === 'object') {
    for (const [k, v] of Object.entries(raw.conversations)) {
      const entry = normalizeConversationEntry(v, k);
      if (entry && entry.id) {
        base.conversations[entry.id] = entry;
      }
    }
  }

  if (raw.pendingDraft && typeof raw.pendingDraft === 'object') {
    const draft = normalizeTeamEntry(raw.pendingDraft, '__draft__');
    if (draft) {
      base.pendingDraft = draft;
    }
  }

  if (raw.projects && typeof raw.projects === 'object') {
    for (const [k, v] of Object.entries(raw.projects)) {
      const pEntry = normalizeProjectEntry(v, k);
      if (pEntry && pEntry.id) {
        base.projects[pEntry.id] = pEntry;
      }
    }
  }

  base.archivedTeamIds = normalizeIdArray(raw.archivedTeamIds);
  base.archivedConvIds = normalizeIdArray(raw.archivedConvIds);
  base.pinnedTeamIds = normalizeIdArray(raw.pinnedTeamIds);
  base.pinnedConvIds = normalizeIdArray(raw.pinnedConvIds);

  base.updatedAt = String(raw.updatedAt || '');
  return base;
}

function normalizeIdArray(arr) {
  const out = [];
  const seen = new Set();
  for (const item of (Array.isArray(arr) ? arr : [])) {
    const s = String(item || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizeProjectMember(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const assistantId = ensureBareId(raw.assistantId || raw.assistant_id || raw.id);
  if (!assistantId) return null;
  const name = String(raw.name || raw.assistant_name || assistantId).trim();
  return {
    assistantId,
    name,
    backend: String(raw.backend || '').trim(),
    model: String(raw.model || 'default').trim() || 'default',
    isLead: raw.isLead === true,
    enabled: raw.enabled !== false,
  };
}

function normalizeProjectEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || fallbackId || '').trim();
  if (!id) return null;
  const workspace = String(raw.workspace || '').trim();
  const name = String(raw.name || (workspace ? path.basename(workspace) : '') || '默认项目').trim().slice(0, 48);
  const seenMembers = new Set();
  const members = [];
  for (const rm of (Array.isArray(raw.members) ? raw.members : [])) {
    const pm = normalizeProjectMember(rm);
    if (!pm || seenMembers.has(pm.assistantId)) continue;
    seenMembers.add(pm.assistantId);
    members.push(pm);
  }
  let defaultLeadId = ensureBareId(raw.defaultLeadId || '');
  if (defaultLeadId) {
    let hasLead = false;
    for (const pm of members) {
      pm.isLead = pm.assistantId === defaultLeadId;
      if (pm.isLead) {
        pm.enabled = true;
        hasLead = true;
      }
    }
    if (!hasLead) defaultLeadId = '';
  }
  if (!defaultLeadId && members.length) {
    const leadItem = members.find((m) => m.isLead && m.enabled !== false)
      || members.find((m) => m.enabled !== false)
      || members[0];
    if (leadItem) {
      defaultLeadId = leadItem.assistantId;
      for (const pm of members) pm.isLead = pm.assistantId === defaultLeadId;
    }
  }
  const archivedTeamIds = normalizeIdArray(raw.archivedTeamIds);
  const archivedConvIds = normalizeIdArray(raw.archivedConvIds);
  const boundTeamIds = normalizeIdArray(raw.boundTeamIds);
  const boundConvIds = normalizeIdArray(raw.boundConvIds);
  return {
    id,
    name,
    workspace,
    workspaceKey: normalizePathKey(workspace),
    defaultLeadId,
    members,
    primaryTeamId: String(raw.primaryTeamId || '').trim(),
    archivedTeamIds,
    archivedConvIds,
    boundTeamIds,
    boundConvIds,
    archived: raw.archived === true,
    pinned: raw.pinned === true,
    color: String(raw.color || '').trim().slice(0, 16),
    collapsed: raw.collapsed === true,
    createdAt: String(raw.createdAt || ''),
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
  };
}

function ensureBackupOnce(targetPath) {
  try {
    if (!fs.existsSync(targetPath)) return null;
    const bakPath = `${targetPath}${BACKUP_SUFFIX}`;
    if (!fs.existsSync(bakPath)) {
      fs.copyFileSync(targetPath, bakPath);
    }
    return bakPath;
  } catch {
    return null;
  }
}

function writeFileAtomicSync(targetPath, content, { backup = false } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  if (backup) {
    ensureBackupOnce(targetPath);
  }
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch { /* ignore cleanup error */ }
    throw err;
  }
}

function loadConfig(opts = {}) {
  const storePath = defaultStorePath(opts);
  try {
    if (!fs.existsSync(storePath)) return defaultConfig();
    const raw = fs.readFileSync(storePath, 'utf8');
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return defaultConfig();
  }
}

function normalizeCacheKey(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function saveConfig(rawCfg, opts = {}) {
  const storePath = defaultStorePath(opts);
  const next = normalizeConfig(rawCfg);
  next.updatedAt = new Date().toISOString();
  writeFileAtomicSync(storePath, `${JSON.stringify(next, null, 2)}\n`, { backup: true });
  proxyCache.delete(normalizeCacheKey(storePath));
  return next;
}

function parseAssistantIdParts(id) {
  const raw = String(id || '').trim();
  return {
    full: raw,
    bare: stripBarePrefix(raw),
    prefixed: ensureBareId(raw),
  };
}

function isSameOrAncestorPath(ancestorKey, childKey) {
  if (!ancestorKey || !childKey) return false;
  if (ancestorKey === childKey) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = ancestorKey.endsWith(sep) ? ancestorKey : `${ancestorKey}${sep}`;
  return childKey.startsWith(prefix);
}

function findMatchingMember(members, agentId) {
  if (!Array.isArray(members) || !agentId) return null;
  const parts = parseAssistantIdParts(agentId);
  return members.find((m) => {
    const mp = parseAssistantIdParts(m.assistantId);
    return (
      (parts.full && mp.full === parts.full)
      || (parts.bare && mp.bare === parts.bare)
    );
  }) || null;
}

function getArchivedTeamSet(cfgObj) {
  const set = new Set(Array.isArray(cfgObj && cfgObj.archivedTeamIds) ? cfgObj.archivedTeamIds : []);
  for (const p of Object.values((cfgObj && cfgObj.projects) || {})) {
    if (p && Array.isArray(p.archivedTeamIds)) {
      for (const tid of p.archivedTeamIds) {
        if (tid) set.add(tid);
      }
    }
  }
  return set;
}

function getArchivedConvSet(cfgObj) {
  const set = new Set(Array.isArray(cfgObj && cfgObj.archivedConvIds) ? cfgObj.archivedConvIds : []);
  for (const p of Object.values((cfgObj && cfgObj.projects) || {})) {
    if (p && Array.isArray(p.archivedConvIds)) {
      for (const cid of p.archivedConvIds) {
        if (cid) set.add(cid);
      }
    }
  }
  return set;
}

function resolveEffectivePolicy({ cwd, teamId, conversationId, agentId, config, snapshot } = {}) {
  const cfgObj = normalizeConfig(config || loadConfig());
  const archivedTeamSet = getArchivedTeamSet(cfgObj);
  const cwdKey = normalizePathKey(cwd);
  const convKey = String(conversationId || '').trim();

  const matchedConv = (convKey && cfgObj.conversations)
    ? (cfgObj.conversations[convKey]
      || Object.values(cfgObj.conversations).find((c) => c && c.acpSessionId && c.acpSessionId === convKey)
      || null)
    : null;

  let matchedTeam = null;
  let matchedByConversationId = false;
  let matchedSnapTeam = null;
  let matchedSnapConv = null;
  const defaultTeamPreset = getDefaultDivisionPreset(cfgObj, 'team');
  const defaultConvPreset = getDefaultDivisionPreset(cfgObj, 'conversation');

  if (!matchedConv) {
    if (teamId && cfgObj.teams[teamId] && !archivedTeamSet.has(teamId)) {
      matchedTeam = cfgObj.teams[teamId];
    } else if (convKey) {
      for (const t of Object.values(cfgObj.teams)) {
        if (!t || archivedTeamSet.has(t.id) || !Array.isArray(t.members)) continue;
        if (t.members.some((m) => m && ((m.conversationId && m.conversationId === convKey) || (m.acpSessionId && m.acpSessionId === convKey)))) {
          matchedTeam = t;
          matchedByConversationId = true;
          break;
        }
      }
    }
    if (!matchedTeam) {
      const snapTeams = Array.isArray(snapshot && snapshot.teams) ? snapshot.teams : [];
      const snapConvs = Array.isArray(snapshot && snapshot.conversations) ? snapshot.conversations : [];
      if (teamId) {
        matchedSnapTeam = snapTeams.find((t) => t && t.id === teamId) || null;
      } else if (convKey) {
        matchedSnapTeam = snapTeams.find(
          (t) => t && Array.isArray(t.agents) && t.agents.some((sa) => sa && sa.conversationId === convKey),
        ) || null;
      }
      if (!matchedSnapTeam && convKey) {
        matchedSnapConv = snapConvs.find((c) => c && c.id === convKey) || null;
      }
    }
    const preferSnapshotDefaultTeam = Boolean(matchedSnapTeam && defaultTeamPreset);
    const preferSnapshotDefaultConv = Boolean(matchedSnapConv && defaultConvPreset);
    const preferExplicitNoSnapTeam = Boolean(!snapshot && teamId && defaultTeamPreset);
    const preferExplicitNoSnapConv = Boolean(!snapshot && convKey && !teamId && defaultConvPreset);

    if (!matchedTeam && cwdKey
      && !preferSnapshotDefaultTeam && !preferSnapshotDefaultConv
      && !preferExplicitNoSnapTeam) {
      let bestLen = -1;
      const snapOrder = Array.isArray(snapshot && snapshot.teams) ? snapshot.teams : [];
      const byRecency = new Map(snapOrder.map((t, idx) => [t.id, idx]));
      for (const t of Object.values(cfgObj.teams)) {
        if (!t || archivedTeamSet.has(t.id)) continue;
        const wsKey = t.workspaceKey || normalizePathKey(t.workspace);
        if (!isSameOrAncestorPath(wsKey, cwdKey)) continue;
        if (wsKey.length > bestLen) {
          bestLen = wsKey.length;
          matchedTeam = t;
        } else if (wsKey.length === bestLen && matchedTeam) {
          const curHasAgent = Boolean(agentId && findMatchingMember(t.members, agentId));
          const prevHasAgent = Boolean(agentId && findMatchingMember(matchedTeam.members, agentId));
          if (curHasAgent !== prevHasAgent) {
            if (curHasAgent) matchedTeam = t;
          } else {
            const curRank = byRecency.has(t.id) ? byRecency.get(t.id) : 999999;
            const prevRank = byRecency.has(matchedTeam.id) ? byRecency.get(matchedTeam.id) : 999999;
            if (curRank < prevRank) matchedTeam = t;
          }
        }
      }
    }
  }

  let matchedDir = null;
  if (cwdKey) {
    let bestLen = -1;
    for (const [dirKey, d] of Object.entries(cfgObj.directories)) {
      const k = normalizePathKey(d.path || dirKey);
      if (!isSameOrAncestorPath(k, cwdKey)) continue;
      if (k.length > bestLen) {
        bestLen = k.length;
        matchedDir = { ...d, key: k };
      }
    }
  }

  const inheritedRules = matchedDir ? matchedDir.rules.slice() : cfgObj.globalDefaults.rules.slice();
  const inheritedProtected = matchedDir
    ? matchedDir.protectedFiles.slice()
    : cfgObj.globalDefaults.protectedFiles.slice();

  let scope = 'global';
  let scopeLabel = '全局默认';
  let rules = inheritedRules.slice();
  let protectedFiles = inheritedProtected.slice();
  let memberInfo = null;
  let disabledMembers = [];
  let activeMembers = [];
  let presetScopeId = '';
  let preWorkCouncil = null;
  let policyMembers = [];

  if (matchedConv) {
    scope = 'conversation';
    scopeLabel = matchedConv.name || matchedConv.id;
    const useInherit = matchedConv.inheritRules === true || !Array.isArray(matchedConv.rules);
    rules = useInherit ? inheritedRules.slice() : matchedConv.rules.slice();
    protectedFiles = useInherit
      ? inheritedProtected.slice()
      : (Array.isArray(matchedConv.protectedFiles) ? matchedConv.protectedFiles.slice() : []);
    memberInfo = matchedConv;
  } else if (matchedTeam) {
    scope = 'team';
    scopeLabel = matchedTeam.name || matchedTeam.id;
    const useInherit = matchedTeam.inheritRules === true || !Array.isArray(matchedTeam.rules);
    rules = useInherit ? inheritedRules.slice() : matchedTeam.rules.slice();
    protectedFiles = useInherit
      ? inheritedProtected.slice()
      : (Array.isArray(matchedTeam.protectedFiles) ? matchedTeam.protectedFiles.slice() : []);
    if (convKey && matchedByConversationId) {
      memberInfo = (matchedTeam.members || []).find((m) => m && (m.conversationId === convKey || (m.acpSessionId && m.acpSessionId === convKey)))
        || findMatchingMember(matchedTeam.members, agentId);
    } else {
      memberInfo = findMatchingMember(matchedTeam.members, agentId);
    }
    const slimMember = (m) => ({
      slotId: String(m.slotId || ''),
      assistantId: String(m.assistantId || ''),
      conversationId: String(m.conversationId || ''),
      name: String(m.name || m.assistantId || ''),
      isLead: m.isLead === true,
      status: String(m.status || 'active'),
      roles: Array.isArray(m.roles) ? m.roles.slice() : [],
      preferSubagent: m.preferSubagent === true,
    });
    disabledMembers = (matchedTeam.members || []).filter((m) => m && m.status === 'disabled').map(slimMember);
    activeMembers = (matchedTeam.members || []).filter((m) => m && m.status !== 'disabled').map(slimMember);
    preWorkCouncil = normalizePreWorkCouncil(matchedTeam.preWorkCouncil);
    policyMembers = Array.isArray(matchedTeam.members) ? matchedTeam.members : [];
  } else if (matchedDir) {
    scope = 'directory';
    scopeLabel = matchedDir.path || matchedDir.key;
    rules = matchedDir.rules.slice();
    protectedFiles = matchedDir.protectedFiles.slice();
  }

  if (!matchedConv && !matchedTeam) {
    if (defaultTeamPreset && (matchedSnapTeam || (!snapshot && teamId))) {
      scope = 'team';
      presetScopeId = (matchedSnapTeam && matchedSnapTeam.id) || teamId;
      scopeLabel = (matchedSnapTeam && matchedSnapTeam.name) || teamId || '默认团队方案';
      let targetSa = null;
      if (matchedSnapTeam && Array.isArray(matchedSnapTeam.agents)) {
        if (convKey) {
          targetSa = matchedSnapTeam.agents.find((sa) => sa && sa.conversationId === convKey) || null;
        }
        if (!targetSa && agentId) {
          targetSa = findMatchingMember(matchedSnapTeam.agents, agentId);
        }
      }
      const isTargetLead = targetSa
        ? (targetSa.role === 'lead' || targetSa.role === 'leader' || (matchedSnapTeam && matchedSnapTeam.leadAgentId === targetSa.slotId))
        : false;
      const pm = matchDivisionPresetMember(defaultTeamPreset, {
        assistantId: agentId || (targetSa && targetSa.assistantId) || '',
        name: (targetSa && targetSa.name) || '',
        isLead: isTargetLead,
      });
      if (pm) {
        memberInfo = {
          ...pm,
          isLead: isTargetLead,
          checks: normalizeChecksForRole(pm.checks, isTargetLead, false),
        };
      }
      if (defaultTeamPreset.preWorkCouncil && defaultTeamPreset.preWorkCouncil.enabled) {
        preWorkCouncil = normalizePreWorkCouncil(defaultTeamPreset.preWorkCouncil);
        policyMembers = Array.isArray(defaultTeamPreset.members) ? defaultTeamPreset.members : [];
      }
    } else if (defaultConvPreset && (matchedSnapConv || (!snapshot && convKey && !teamId))) {
      if (matchedSnapConv) {
        scope = 'conversation';
        presetScopeId = matchedSnapConv.id;
        scopeLabel = matchedSnapConv.name || matchedSnapConv.id;
      } else if (convKey) {
        scope = 'conversation';
        presetScopeId = convKey;
      }
      const pm = matchDivisionPresetMember(defaultConvPreset, matchedSnapConv || { assistantId: agentId });
      if (pm) {
        memberInfo = {
          ...pm,
          isLead: false,
          checks: normalizeChecksForRole(pm.checks, false, true),
        };
      }
    }
  }

  return {
    scope,
    scopeId: matchedConv
      ? matchedConv.id
      : (matchedTeam ? matchedTeam.id : (presetScopeId || (matchedDir ? matchedDir.key : 'global'))),
    scopeLabel,
    rules,
    protectedFiles,
    matchedByConversationId,
    disabledMembers,
    activeMembers,
    memberStatus: memberInfo ? (memberInfo.status || 'active') : 'active',
    memberRole: memberInfo
      ? (memberInfo.role || formatRoleSummary(memberInfo.status || 'active', memberInfo.roles))
      : '',
    memberRoles: memberInfo && Array.isArray(memberInfo.roles) ? memberInfo.roles.slice() : [],
    memberDuties: memberInfo ? (memberInfo.duties || []) : [],
    memberPermissions: memberInfo ? (memberInfo.permissions || null) : null,
    memberChecks: memberInfo ? memberInfo.checks : null,
    memberPreferSubagent: Boolean(memberInfo && memberInfo.preferSubagent === true),
    isLead: memberInfo ? memberInfo.isLead === true : false,
    preWorkCouncil,
    policyMembers,
  };
}

function buildRuntimeGuardPythonSource(storePath) {
  return buildGuardPythonSource(storePath || defaultStorePath(), RULE_CATALOG);
}

function upsertMarkedBlock(existing, innerText) {
  const block = `${MARK_START}\n${String(innerText || '').trim()}\n${MARK_END}`;
  const src = String(existing || '');
  if (src.includes(MARK_START) && src.includes(MARK_END)) {
    return src.replace(
      new RegExp(`${escapeRegExp(MARK_START)}[\\s\\S]*?${escapeRegExp(MARK_END)}`),
      block,
    );
  }
  const trimmed = src.replace(/\s*$/, '');
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

function formatRuleLabels(ruleIds) {
  const labelMap = new Map(RULE_CATALOG.map((r) => [r.id, r.label]));
  return (Array.isArray(ruleIds) ? ruleIds : []).map((id) => labelMap.get(id) || id);
}

function formatMemberCheckLabels(member, isStandalone = false) {
  const defs = isStandalone
    ? MEMBER_CHECK_CATALOG.standalone
    : (member && member.isLead === true ? MEMBER_CHECK_CATALOG.lead : MEMBER_CHECK_CATALOG.teammate);
  const checks = (member && member.checks) || {};
  return defs.filter((d) => checks[d.key] === true).map((d) => d.label);
}

function formatDutyLabels(dutyIds) {
  return (Array.isArray(dutyIds) ? dutyIds : []).map((id) => DUTY_LABEL_MAP.get(id) || id).filter(Boolean);
}

function formatPermissionSummary(permissions) {
  if (!permissions || typeof permissions !== 'object') return [];
  const parts = [];
  for (const p of MEMBER_PERMISSION_CATALOG) {
    if (permissions[p.key] === true) parts.push(p.label);
  }
  if (permissions.allowDirectWrite === false) parts.push('禁止直接改文件（只读，仅提方案与审查）');
  return parts;
}

function formatEntryPolicySegments(entry, isStandalone) {
  const status = (entry && entry.status) || 'active';
  if (status === 'disabled') {
    return '参与状态：暂不启用（暂停参与当前协作，不执行修改）';
  }
  const cLabels = formatMemberCheckLabels(entry, isStandalone);
  const dLabels = formatDutyLabels(entry.duties);
  const permLabels = formatPermissionSummary(entry.permissions);
  const roleText = (Array.isArray(entry.roles) && entry.roles.length
    ? entry.roles.join('、')
    : entry.role) || '未指定';
  const statusPrefix = status === 'standby' ? '参与状态：替补待命（主力繁忙或受阻时顶上）；' : '';
  const subSeg = entry && entry.preferSubagent === true
    ? '；子代理策略：优先开子代理提速（内置 1x 安全，可拆出 ≥2 个独立子项优先并行）'
    : '';
  return `${statusPrefix}协作角色：${roleText}`
    + `${dLabels.length ? `；负责领域：${dLabels.join('、')}` : ''}`
    + `${permLabels.length ? `；操作权限：${permLabels.join('、')}` : ''}`
    + `${cLabels.length ? `；协作护栏：${cLabels.join('、')}` : ''}`
    + subSeg;
}

function sanitizeSentenceForRemote(raw) {
  let s = String(raw == null ? '' : raw).replace(/[\r\n\0]+/g, ' ').trim();
  if (!s) return '';
  s = s
    .replace(/[A-Za-z]:[\\/][^\s,，;；)）\]】]*/g, (m) => {
      const seg = m.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '项目路径';
      return /AppData|Users|Administrator|\.ssh|\.claude|\.gemini/i.test(m) ? '[已脱敏路径]' : seg;
    })
    .replace(/\/(?:Users|home)\/[^\s,，;；)）\]】]*/gi, '[已脱敏路径]')
    .replace(/(?:AppData|Administrator|\.ssh|\.claude|\.gemini)/gi, '[已脱敏]')
    .replace(/(?:北京时间|东八区|UTC\+8|\+08:00)/gi, '');
  return s.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function detectSubagentClientKind(assistantId) {
  const parts = parseAssistantIdParts(assistantId);
  const hay = `${parts.full || ''} ${parts.bare || ''}`.toLowerCase();
  if (hay.includes('a9f3c21e') || hay.includes('antigravity')) return 'antigravity';
  if (hay.includes('claude') || hay.includes('vps_claude')) return 'claude';
  if (hay.includes('codex') || hay.includes('openai')) return 'codex';
  if (hay.includes('gemini')) return 'gemini';
  return 'generic';
}

const PROMPT_POLICY_STRIP_RE = /<team-roles-policy>[\s\S]*?<\/team-roles-policy>/gi;
const PROMPT_CODE_FENCE_STRIP_RE = /```[\s\S]*?```/g;
const PROMPT_IDLE_MAIL_RE = /<teammate-message[^>]*>\s*(?:idle|standby|waiting)\s*<\/teammate-message>/gi;

function resolveQuotaPosture(quota, clientKind, opts = {}) {
  const preferSub = Boolean(opts && opts.preferSubagent);
  if (!quota || typeof quota !== 'object') return { state: 'healthy', ownPoolPct: null };
  const pickMinPct = (vals) => {
    let minVal = null;
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > 100) continue;
      if (minVal === null || n < minVal) minVal = n;
    }
    return minVal;
  };
  let ownPoolPct = null;
  if (clientKind === 'claude') {
    ownPoolPct = pickMinPct([quota.vpsGeneralPct, quota.vpsFablePct]);
  } else if (clientKind === 'antigravity' || clientKind === 'gemini') {
    ownPoolPct = pickMinPct([quota.localGeminiPct]);
    if (ownPoolPct === null) ownPoolPct = pickMinPct([quota.localClaudePct]);
  }
  if (ownPoolPct === null) return { state: 'healthy', ownPoolPct: null };
  const criticalThreshold = preferSub ? 10 : 15;
  if (ownPoolPct < criticalThreshold) return { state: 'critical', ownPoolPct };
  if (ownPoolPct < 35 && !preferSub) return { state: 'tight', ownPoolPct };
  return { state: 'healthy', ownPoolPct };
}

function analyzePromptOrchestrationHint(promptText, {
  orchestrationMode = 'auto',
  clientKind = 'generic',
  isLead = false,
  activeTeammateCount = 0,
  preferSubagent = false,
  quota = null,
  speedBoost = false,
} = {}) {
  const mode = modelRouting.normalizeOrchestrationMode
    ? modelRouting.normalizeOrchestrationMode(orchestrationMode, 'auto')
    : (['auto', 'lean', 'parallel', 'hive'].includes(String(orchestrationMode || '').trim().toLowerCase())
      ? String(orchestrationMode).trim().toLowerCase()
      : 'auto');
  const effectiveMode = (preferSubagent && (mode === 'auto' || mode === 'lean')) ? 'parallel' : mode;
  const quotaPosture = resolveQuotaPosture(quota, clientKind, { preferSubagent });
  let score = 0;
  const makeRes = (topology, hint, extra = {}) => ({
    topology,
    mode: effectiveMode,
    score,
    quotaState: quotaPosture.state,
    ownPoolPct: quotaPosture.ownPoolPct,
    autoEscalated: false,
    reason: 'simple_direct',
    hint: hint || '',
    ...extra,
  });
  const cleaned = String(promptText || '')
    .replace(PROMPT_POLICY_STRIP_RE, ' ')
    .replace(PROMPT_IDLE_MAIL_RE, ' ')
    .replace(PROMPT_CODE_FENCE_STRIP_RE, ' [code] ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length < 6 || /^\s*\//.test(cleaned)) {
    return makeRes('direct_fast', '', { score: 0, reason: 'too_short_or_command' });
  }

  const explicitHive = /(?:蜂巢|丰巢|蜂群|hive[\s_-]*mind|hive\s*mode|swarm\s*mode|多路并发|全火力并行|并发扇出)/i.test(cleaned);
  const explicitSubagent = /(?:开子代理|多起几个子代理|拉子代理|并发子代理|并行跑|提速|加速|赶快|着急|加急)/i.test(cleaned);
  const explicitWorkflow = /(?:run_workflow|工作流脚本|批量(?:检查|巡检|迁移|重构|替换|修复|审校|审计)|逐一(?:排查|检查|修复)|所有(?:模块|脚本|页面|接口|测试)|全量(?:检查|替换|迁移))/i.test(cleaned);
  const fanoutProbe = /(?:全网|全库|全局|跨模块|深度(?:分析|排查|审计|检查|检索|调研)|全面(?:排查|检查|优化|梳理)|翻.*日志|对比分析|找出所有|还有(?:啥|什么)(?:问题|bug|漏洞|能优化)|彻底排查|逐个核对)/i.test(cleaned);
  const archHeavy = /(?:架构重构|整体重构|深度优化|解耦|前后端|多模块|全链路|端到端|并行(?:修改|开发|重构|实现)|独立模块|分头|一边.*一边|系统性(?:优化|重构))/i.test(cleaned);
  const fileMatches = cleaned.match(/\b[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|gd|tscn|tres|gdshader|json|md|ps1|sh|css|html|vue|rs|go|java|cpp|h|sql)\b/gi) || [];
  const fileCount = new Set(fileMatches.map((x) => x.toLowerCase())).size;
  const multiStepSignals = (cleaned.match(/(?:[1-9][.、）)]|[①②③④⑤⑥]|(?:第一|第二|第三|同时|另外|并且|顺便|还要|分别|以及))/g) || []).length;
  const hasActionVerb = /(?:开启|打开|启用|切到|切换|进入|帮我(?:改|写|修|做|查|跑|建|搭|重构|优化)|重构|修改|修复|排查|检查|实现|创建|跑一下|执行|批量)/.test(cleaned);
  const isPureQa = !hasActionVerb && fileCount < 2 && cleaned.length < 60
    && /(?:啥意思|什么意思|有啥区别|有什么区别|为什么会|解释一下|怎么用|原理是什么|是什么情况|啥情况|有什么不同)/.test(cleaned);
  if (isPureQa) {
    return makeRes('direct_fast', '', { score: 0, reason: 'pure_qa' });
  }

  score += fileCount >= 4 ? 4 : (fileCount >= 2 ? 2 : 0);
  score += multiStepSignals >= 4 ? 3 : ((multiStepSignals >= 2 && cleaned.length >= 16) ? 2 : 0);
  if (fanoutProbe) score += 3;
  if (explicitWorkflow) score += 3;
  if (archHeavy) score += 3;
  if (explicitSubagent) score += 2;
  if (speedBoost) score += 1;
  if (preferSubagent) score += 2;

  const waveParallel = preferSubagent
    ? ((multiStepSignals >= 2 && cleaned.length >= 16)
      || archHeavy
      || fileCount >= 2
      || /(?:同时|多个|批量|分别|逐个)/i.test(cleaned))
    : ((multiStepSignals >= 3 && cleaned.length >= 36)
      || archHeavy
      || fileCount >= 3
      || (fileCount >= 2 && multiStepSignals >= 2));

  let topology = 'direct_fast';
  let autoEscalated = false;
  let reason = 'simple_direct';
  if (explicitHive) {
    topology = 'hive_swarm';
    reason = 'explicit_hive';
  } else if (quotaPosture.state === 'critical' && !explicitSubagent && effectiveMode !== 'hive') {
    const pctText = quotaPosture.ownPoolPct !== null ? Math.round(quotaPosture.ownPoolPct) : 0;
    return makeRes(
      'direct_fast',
      `当前额度池剩余约 ${pctText}%，智能自适应已自动切入【低额护航省流】：本轮优先主线程直做并精简输出，暂不并发多路重型子代理。`,
      { reason: 'quota_critical_guard' },
    );
  } else if (effectiveMode === 'hive' && cleaned.length >= 16) {
    topology = 'hive_swarm';
    reason = 'mode_hive';
  } else if (
    effectiveMode !== 'lean'
    && quotaPosture.state === 'healthy'
    && isLead && Number(activeTeammateCount || 0) >= 1
    && score >= 6 && (archHeavy || explicitWorkflow || fileCount >= 3)
  ) {
    topology = 'hive_swarm';
    autoEscalated = true;
    reason = 'auto_escalate_team_hive';
  } else if (
    preferSubagent
    && quotaPosture.state === 'healthy'
    && (score >= 5 || archHeavy || (fanoutProbe && (multiStepSignals >= 2 || fileCount >= 2)) || fileCount >= 3 || multiStepSignals >= 3)
  ) {
    topology = 'hive_swarm';
    autoEscalated = true;
    reason = (isLead && Number(activeTeammateCount || 0) >= 1) ? 'auto_escalate_team_hive' : 'auto_escalate_solo_hive';
  } else if (
    effectiveMode !== 'lean'
    && quotaPosture.state === 'healthy'
    && score >= 7 && archHeavy && (fanoutProbe || explicitWorkflow || fileCount >= 4)
  ) {
    topology = 'hive_swarm';
    autoEscalated = true;
    reason = 'auto_escalate_solo_hive';
  } else if (explicitWorkflow && effectiveMode !== 'lean') {
    topology = 'batch_workflow';
    reason = 'batch_workflow';
  } else if (fanoutProbe && (effectiveMode !== 'lean' || score >= 4)) {
    topology = 'fanout_probe';
    reason = 'fanout_probe';
  } else if (quotaPosture.state === 'tight') {
    if (explicitSubagent || preferSubagent || effectiveMode === 'parallel') {
      topology = 'wave_parallel';
      reason = 'tight_quota_parallel';
    }
  } else if (
    (waveParallel && effectiveMode !== 'lean')
    || (score >= 3 && effectiveMode !== 'lean' && (archHeavy || fileCount >= 2 || multiStepSignals >= 2 || explicitSubagent))
    || (effectiveMode === 'parallel' && cleaned.length >= 24 && (fileCount >= 2 || multiStepSignals >= 2 || archHeavy || explicitSubagent || fanoutProbe || explicitWorkflow || /(?:多文件|独立模块|分别|同时|批量|并行)/.test(cleaned)))
    || (preferSubagent && cleaned.length >= 16 && (fileCount >= 2 || multiStepSignals >= 1 || archHeavy || explicitSubagent || fanoutProbe || explicitWorkflow || /(?:多文件|独立模块|分别|同时|批量|并行|排查|检查|修复|优化|重构|实现|验证|回归|对比|测试|脚本|探针)/.test(cleaned)))
  ) {
    topology = 'wave_parallel';
    reason = 'wave_parallel';
  }

  if (topology === 'direct_fast') {
    return makeRes('direct_fast', '', { reason });
  }

  let hint = '';
  const hasTeam = isLead && Number(activeTeammateCount || 0) >= 1;
  if (topology === 'hive_swarm') {
    if (clientKind === 'claude') {
      hint = hasTeam
        ? '本单激活【蜂巢协同战术】：请先拆解无文件交集的波次（Wave DAG），优先通过任务板并发派发启用队友，并同回合并发 2-4 路 Agent(subagent_type="Explore", model="haiku"|"sonnet", run_in_background=true) 探针摸底；独立写模块可用 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true) 隔离防撞车，子任务仅回传精简验证回执。'
        : '本单激活【蜂巢协同战术】：请按「同回合并发 2-4 路 Agent(subagent_type="Explore", model="haiku"|"sonnet", run_in_background=true) 探针扇出 → 零交集模块 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true) 波次并发 → 回旋镖独立验证回执」三段闭环推进，严禁把长日志原样灌入主上下文。';
    } else if (clientKind === 'antigravity') {
      hint = hasTeam
        ? '本单激活【蜂巢协同战术（内置 1x 安全）】：队长先按 Wave 波次拆解无交集任务并发派发启用队友，同时同回合并发 2-4 路 invoke_subagent(TypeName="research", Model="Gemini Helium (High)") 探针；批量/分阶段编排优先用 run_workflow(phase + parallel/pipeline, model="Gemini Helium (High)")，并发写用 invoke_subagent(TypeName="self", Workspace="share") 防撞车（严禁 .agents/agents/* 与 --agent）。'
        : '本单激活【蜂巢协同战术（内置 1x 安全）】：请按「同回合并发 2-4 路 invoke_subagent(TypeName="research", Model="Gemini Helium (High)") 探针 → run_workflow(phase + parallel/pipeline) 或 invoke_subagent(TypeName="self", Workspace="share") 波次实施 → 回旋镖独立验证」推进（严禁 .agents/agents/* 与 --agent）。';
    } else {
      hint = '本单激活【蜂巢协同战术】：请先拆解零文件交集波次，同回合并发轻量只读探针扇出摸底，独立子任务采用隔离沙箱/worktree 并行推进，仅汇总精简实测回执。';
    }
    if (autoEscalated) {
      hint = hint.replace('本单激活【蜂巢协同战术', `本单复杂度高（评分 ${score}），智能自适应已自动升档【蜂巢协同战术`);
    }
  } else if (topology === 'batch_workflow') {
    if (clientKind === 'antigravity') {
      hint = '本单命中【批量/多阶段编排】：推荐使用 run_workflow（Python 脚本 phase + await parallel/pipeline + model="Gemini Helium (High)"，注意设置必填 schema 并在退出前通过 finish 回传结果）或分波次并发子代理高效收口。';
    } else if (clientKind === 'claude') {
      hint = '本单命中【批量/多阶段编排】：推荐先用并发 Agent(subagent_type="Explore", model="haiku"|"sonnet") 分片盘点清单，再按无冲突分片并发 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true) 批量执行并统一跑门禁验收。';
    } else {
      hint = '本单命中【批量/多阶段编排】：推荐先分片盘点目标清单，再按无交集批次并行处理并统一执行回归门禁。';
    }
  } else if (topology === 'fanout_probe') {
    if (clientKind === 'claude') {
      hint = '本单命中【大范围深度调研】：推荐在同一回合一次性并发拉起 2-4 个 Agent(subagent_type="Explore", model="haiku"|"sonnet", run_in_background=true) 按维度分片扫描，仅回传精简证据摘录，避免主会话串行翻大文件。';
    } else if (clientKind === 'antigravity') {
      hint = '本单命中【大范围深度调研】：推荐在同一回合一次性并发拉起 2-4 个内置 invoke_subagent(TypeName="research", Model="Gemini Helium (High)") 按模块分片只读扫描，仅回传结构化结论与行号。';
    } else {
      hint = '本单命中【大范围深度调研】：推荐同回合并发分片检索与只读探针，汇总精简证据后再落盘修改，避免串行翻长文件污染主上下文。';
    }
    if (quotaPosture.state === 'tight' && quotaPosture.ownPoolPct !== null) {
      hint += `（当前额度约 ${Math.round(quotaPosture.ownPoolPct)}%，优先用最轻只读探针省额）`;
    }
  } else if (topology === 'wave_parallel') {
    if (clientKind === 'claude') {
      hint = hasTeam
        ? '本单含【多独立子项】：可按 Wave 波次将无共享写文件的子项并发派给空闲启用队友或 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true)，写明文件独占边界，收尾统一跑验证门禁。'
        : '本单含【多独立子项】：若各子项修改文件零交集，可按 Wave 波次同回合并发 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true) 分头实施，收尾统一跑测试验收。';
    } else if (clientKind === 'antigravity') {
      hint = preferSubagent
        ? '本单含【多独立子项】：若拆分出 ≥2 个零文件交集子项或跨文件排查，优先同回合并发 invoke_subagent(TypeName="self"|"research", Model="Gemini Helium (High)"|"inherit", Workspace="share"|"inherit") 或 run_workflow(parallel) 分波次推进，收尾统一跑验证门禁。'
        : '本单含【多独立子项】：若拆分出 ≥3 个零文件交集模块，可同回合并发 invoke_subagent(TypeName="self", Model="Gemini Helium (High)"|"inherit", Workspace="share"|"inherit") 或 run_workflow(parallel) 分波次推进，收尾统一跑验证门禁。';
    } else {
      hint = '本单含【多独立子项】：建议先划分文件独占边界，零交集子任务分波次并行推进，合并后统一跑回归验证。';
    }
    if (quotaPosture.state === 'tight' && quotaPosture.ownPoolPct !== null) {
      hint += `（当前额度约 ${Math.round(quotaPosture.ownPoolPct)}%，优先用轻量模型并控制并发路数）`;
    }
  }

  return makeRes(topology, hint, { autoEscalated, reason });
}

function buildMandatorySubagentPolicyLines(assistantId, {
  isLead = false,
  includeTempClone = false,
  privacySafe = false,
  orchestrationMode = 'auto',
  preferSubagent = false,
} = {}) {
  const kind = detectSubagentClientKind(assistantId);
  const mode = modelRouting.normalizeOrchestrationMode
    ? modelRouting.normalizeOrchestrationMode(orchestrationMode, 'auto')
    : 'auto';
  const prefix = privacySafe ? '并发提速：' : '- ';
  const prefPrefix = privacySafe ? '专属提速策略（优先开子代理提速 · 内置 1x 安全）：' : '- 专属提速策略（优先开子代理提速 · 内置 1x 安全）：';
  const subPrefix = privacySafe ? '蜂巢编排：' : '  * 蜂巢与五类编排：';
  const lines = [];
  if (preferSubagent) {
    if (kind === 'antigravity') {
      lines.push(`${prefPrefix}本 AI 已单独开启「优先开子代理提速」（优先级高于默认 1-2 文件单线程保守习惯，必须强优先开启多子代理并行或蜂巢协同战术）：① 凡有 ≥2 个独立只读排查、跨模块调研、核对数据基线、翻长日志或审校维度，首回合立即同回合并发 2-4 路内置 invoke_subagent(TypeName="research", Model="Gemini Helium (High)") 提速并隔离脏上下文；② 凡有 ≥2 个零文件交集改动/脚本/文档子项，或「主线跑独占引擎（如独占编辑器或构建进程）+ 旁路同步写探针脚本、核查数据、准备回执」，立即并发拉起 invoke_subagent(TypeName="self", Model="Gemini Helium (High)"|"inherit", Workspace="share"|"inherit") 或 run_workflow(phase + parallel/pipeline, model="Gemini Helium (High)")（独占引擎仅限主线单实例防撞锁）；③ 凡涉及多步骤（≥3 步）、跨模块或调研+实装+验证复合任务，直接升档【蜂巢模式（探针扇出 → 无冲突波次并行 → 回旋镖独立验证）】全火力推进；仅整单 100% 只有单点几行字面替换且无任何旁路工作时才主线直做（内置 1x 安全，严禁 .agents/agents/*、agy --agent、插件自定义 Agent 及盲目高配 /swarm）。`);
    } else if (kind === 'claude') {
      lines.push(`${prefPrefix}本 AI 已单独开启「优先开子代理提速」（优先级高于默认 1-2 文件单线程保守习惯，必须强优先开启多子代理并行或蜂巢协同战术）：① 凡有 ≥2 个独立只读排查或检索维度，首回合立即同回合并发 2-4 路 Agent(subagent_type="Explore", model="haiku"|"sonnet", run_in_background=true)；② 凡有 ≥2 个零文件交集改动模块或旁路脚本/数据准备/验证任务，立即并发 Agent(subagent_type="general-purpose", isolation="worktree", run_in_background=true) 波次推进并回旋镖验证；③ 多步骤或跨模块任务直接升档【蜂巢模式（探针扇出 → 无冲突波次并发 → 回旋镖独立验证）】；仅整单 100% 只有单点几行字面替换且无任何旁路工作时才主线程直做。`);
    } else if (kind === 'codex') {
      lines.push(`${prefPrefix}本 AI 已单独开启「优先开子代理提速」（强优先多子代理并行或蜂巢协同）：遇到 ≥2 个独立排查、零文件交集改动或旁路验证/数据准备维度，优先并发批量检索、独立沙箱/worktree 波次推进与后台回归验证；多步骤或跨模块任务直接按蜂巢三段协同推进；仅整单纯单点几行字面替换才主线程直做。`);
    } else {
      lines.push(`${prefPrefix}本 AI 已单独开启「优先开子代理提速」（强优先多子代理并行或蜂巢协同）：只要任务可拆出 ≥2 个独立只读排查、零文件交集子任务或旁路准备维度，优先并发调用内置轻量只读/并行子代理分波次提速并回传精简实测回执；多步骤或跨模块任务直接升档蜂巢三段协同；仅整单纯单点几行字面替换才主线程直做。`);
    }
  }
  if (!preferSubagent) {
    if (kind === 'antigravity') {
      lines.push(`${prefix}按需合理启用内置子代理（性价比优先、不强制；内置 1x 安全，非 4 倍自定义 Agent；并发提速 · 内置轻量只读子代理）：① 并发探针：≥3 个大文件只读排查、跨模块调研、翻长日志或批量审稿且会撑胖主对话时，推荐同回合并发拉起 2-4 个内置 invoke_subagent(TypeName="research", Model="Gemini Helium (High)") 隔离脏上下文，仅回传结构化结论；② 动态工作流：对文件列表扇出审计或多阶段流水线（发现→并发处理→复核），优先用 run_workflow（Python 脚本 phase + await parallel/pipeline + model="Gemini Helium (High)"，必填 schema 并在退出前经 finish 回传）；③ 波次沙箱并发：常规 1-2 个中小文件主线程直改，≥3 个独立大模块零交集或耗时长活按 Wave 波次用 invoke_subagent(TypeName="self", Model="Gemini Helium (High)"|"inherit", Workspace="share"|"inherit")（并发写用 share 防撞车，能降档优先 Gemini Helium (High)）；④ 回旋镖验证门：重型回归/盲审交后台任务或只读子代理执行，只回退出码与根因回执；⑤ 严禁 .agents/agents/*、agy --agent、插件自定义 Agent 及盲目高配 /swarm。`);
    } else if (kind === 'claude') {
      lines.push(`${prefix}按需合理启用内置子代理（性价比优先、不强制；内置轻量只读子代理；并发提速）：① 并发探针：≥3 个大文件只读排查、跨模块调研、翻长日志或批量审稿且会撑胖主对话时，推荐同回合并发拉起 2-4 个 Agent(subagent_type="Explore", model="haiku"|"sonnet", run_in_background=true) 隔离脏上下文，仅回传结构化摘要；② 波次沙箱并发：常规 1-2 个中小文件直接主线程修改，≥3 个独立大模块零交集或明确耗时长活按 Wave 波次并发 Agent(subagent_type="general-purpose"|"Plan", model="sonnet"|"inherit", run_in_background=true)（并发写代码配合 isolation="worktree" 独立工作树防覆写撞车）；③ 回旋镖验证门：长耗时测试套件与盲审交独立子代理或后台命令执行，仅回传退出码、变更 diff 与失败根因回执，不硬凑子代理。`);
    } else if (kind === 'codex') {
      lines.push(`${prefix}按需合理启用内置子代理与并行沙箱（性价比优先、不强制；并发提速 · 内置轻量只读子代理）：① ≥3 个大文件只读排查或长日志检索时，优先单轮并发批量检索或轻量只读探针隔离长输出；② 常规 1-2 个中小文件主线程直改，跨多个零交集模块大改优先借 git worktree / 独立后台验证进程分波次推进，仅汇总退出码与精简回执，不硬凑子代理。`);
    } else {
      lines.push(`${prefix}按需合理启用内置子代理（性价比优先、不强制；并发提速 · 内置轻量只读子代理）：① ≥3 个大文件只读排查、跨模块调研、翻长日志或批量审稿且会撑胖主对话时，推荐同回合并发拉起 2-4 个内置轻量只读子代理隔离脏上下文；② 常规 1-2 个中小文件直接主线程修改，≥3 个零交集独立大模块按波次隔离并行 + 回旋镖独立验证，仅回传精简实测回执，不硬凑子代理。`);
    }
  }
  if (mode === 'hive') {
    lines.push(`${subPrefix}${isLead ? '当前已开启【蜂巢模式（Hive Swarm）】：你作为蜂王主脑，收到复杂多模块任务须先拆解无文件冲突的 Wave 波次并写入任务板，优先并发扇出给启用队友与轻量探针，不亲自包揽多文件串行苦力；队员与子代理统一按回旋镖协议仅交「改动文件 + 实测证据 + 残留风险」精简回执，波次交界跑验证门禁。' : '当前已开启【蜂巢模式（Hive Swarm）】：遇到多模块任务主动采用「并发探针摸底 → 无冲突波次并发/工作流编排 → 独立验证门禁」三段式闭环；作为团队队员时严守分配的文件写边界，完工仅交精简实测回执。'}`);
  } else if (mode === 'parallel') {
    lines.push(`${subPrefix}当前已开启【并发子代理档】：多维度调研默认同回合并发扇出只读探针，无文件交集的多子项改动优先按波次并行推进并独立跑回归验证。`);
  } else if (mode === 'lean' && !preferSubagent) {
    lines.push(`${subPrefix}当前已开启【省流单兵档】：以主线程直做与单轮批量工具调用为主，仅在超大日志或跨多目录检索确实会污染上下文时才按需启用最轻量只读探针。`);
  } else if (mode === 'auto' && !preferSubagent) {
    lines.push(`${subPrefix}当前已开启【智能自适应（复杂度 + 四池额度双感知）】：① 单文件小改与纯问答主线程直做省额；② 大范围只读排查自动扇出 2-4 路轻量探针；③ 多独立模块/批量任务走波次并行或工作流；④ 高复杂多模块攻坚或队长多队友任务自动升档蜂巢三段协同；额度低于 15% 时自动切入低额护航省流。`);
  }
  if (isLead && includeTempClone) {
    lines.push(`${privacySafe ? '临时分身约定：' : '  * 临时分身约定：'}同时积压 ≥2 个无锁并行池单（不占独占运行环境、各单将改文件零交集、不碰受保护文件）时，可免再次询问临时拉起 1-2 个启用中 AI 的无锁分身并行执行（严禁绕过已停用成员），验收完成后立即正式解散临时分身。`);
  }
  return lines;
}

function buildAssistantRuleBlock(assistantId, cfgObj) {
  const parts = parseAssistantIdParts(assistantId);
  const globalLabels = formatRuleLabels(cfgObj.globalDefaults.rules);
  const lines = [
    '【云桥台多端分工与规则同步（自动生成，仅更新标记段）】',
    `- 全局默认规则（未单独配置的目录自动沿用，绝不向外部仓库写入隐藏文件）：${globalLabels.length ? globalLabels.join('、') : '无'}`,
  ];
  if (cfgObj.globalDefaults.rules.includes('lock') && cfgObj.globalDefaults.protectedFiles.length) {
    lines.push(`- 全局受保护文件：${cfgObj.globalDefaults.protectedFiles.join('、')}`);
  }

  const archivedTeamSet = getArchivedTeamSet(cfgObj);
  const archivedConvSet = getArchivedConvSet(cfgObj);
  const activeTeams = Object.values(cfgObj.teams || {}).filter((t) => t && !archivedTeamSet.has(t.id));

  const teamLines = [];
  for (const team of activeTeams) {
    const member = findMatchingMember(team.members, parts.full);
    if (!member) continue;
    let ruleSeg = '；启用规则：沿用全局/目录规则';
    if (!team.inheritRules && Array.isArray(team.rules)) {
      const tLabels = formatRuleLabels(team.rules);
      const protText = team.rules.includes('lock') && Array.isArray(team.protectedFiles) && team.protectedFiles.length
        ? `；受保护文件：${team.protectedFiles.join('、')}`
        : '';
      ruleSeg = `；启用规则：${tLabels.length ? tLabels.join('、') : '无'}${protText}`;
    }
    let disabledPeerSeg = '';
    let activePeerSeg = '';
    if (member.status !== 'disabled') {
      const peers = (team.members || []).filter((m) => m && m !== member && m.status === 'disabled');
      if (peers.length) {
        const peerTags = peers.map((p) => {
          const nm = p.name || p.assistantId || p.slotId;
          const slotPart = p.slotId ? `(slot:${p.slotId})` : '';
          const leadPart = p.isLead ? '[原队长]' : '';
          return `${nm}${slotPart}${leadPart}`;
        });
        const enabledOthers = (team.members || [])
          .filter((m) => m && m !== member && m.status !== 'disabled')
          .map((m) => m.name || m.assistantId)
          .filter(Boolean);
        const leadStopped = peers.some((p) => p.isLead);
        disabledPeerSeg = `；已停用队友（严禁发消息、派单、@提及、广播或发锁占用/释放通知）：${peerTags.join('、')}`;
        if (leadStopped) {
          disabledPeerSeg += '；原队长已停用，锁占用/释放与完成汇报改为直接向用户回报';
        }
        disabledPeerSeg += enabledOthers.length
          ? `；当前可协作启用成员：${enabledOthers.join('、')}`
          : '；当前仅你 1 名启用成员，无需发送任何团队内部消息，直接向用户汇报即可';
      }
      const activeOthers = (team.members || []).filter((m) => m && m !== member && m.status === 'active');
      const standbyOthers = (team.members || []).filter((m) => m && m !== member && m.status === 'standby');
      if (activeOthers.length) {
        const actTags = activeOthers.map((p) => {
          const nm = p.name || p.assistantId || p.slotId;
          const rList = (Array.isArray(p.roles) && p.roles.length ? p.roles.join('、') : p.role) || '常规协作';
          return `${nm}（${rList}）`;
        });
        activePeerSeg += `；启用协作成员：${actTags.join('、')}`;
      }
      if (standbyOthers.length) {
        activePeerSeg += `；替补待命成员：${standbyOthers.map((p) => p.name || p.assistantId || p.slotId).filter(Boolean).join('、')}`;
      }
    }
    teamLines.push(
      `  * 团队「${team.name || team.id}」（工作区：${team.workspace || '未绑定'}）→ ${formatEntryPolicySegments(member, false)}${ruleSeg}${disabledPeerSeg}${activePeerSeg}`,
    );
    const councilLine = formatPreWorkCouncilRule({
      council: team.preWorkCouncil,
      members: team.members,
      selfMember: member,
      assistantId: parts.full,
      privacySafe: false,
    });
    if (councilLine) {
      teamLines.push(`    - 开工前多 AI 会商闸门（团队「${team.name || team.id}」）：${councilLine}`);
    }
  }

  if (teamLines.length) {
    lines.push('- 已加入团队分工与规则：');
    lines.push(...teamLines);
  } else {
    lines.push('- 当前未绑定专属团队，默认按上方全局规则执行。');
  }

  const convLines = [];
  for (const conv of Object.values(cfgObj.conversations || {})) {
    if (!conv || archivedConvSet.has(conv.id)) continue;
    if (conv.assistantId) {
      const cp = parseAssistantIdParts(conv.assistantId);
      if (cp.full !== parts.full && cp.bare !== parts.bare) continue;
    }
    const ruleSeg = (!conv.inheritRules && Array.isArray(conv.rules))
      ? `；启用规则：${formatRuleLabels(conv.rules).join('、') || '无'}`
      : '；启用规则：沿用全局/目录规则';
    convLines.push(
      `  * 独立对话「${conv.name || conv.id}」（工作区：${conv.workspace || '未绑定'}）→ ${formatEntryPolicySegments(conv, true)}${ruleSeg}`,
    );
  }
  if (convLines.length) {
    lines.push('- 独立对话规则：');
    lines.push(...convLines);
  }

  if (cfgObj.globalDefaults.rules.includes('zh')) {
    lines.push('- 执行约定：回答与说明默认使用简体中文，并优先给出实测与实际依据。');
  }
  const hasFastPace = cfgObj.globalDefaults.rules.includes('fast_pace')
    || activeTeams.some((t) => {
      if (!t || !findMatchingMember(t.members, parts.full)) return false;
      const eff = (!t.inheritRules && Array.isArray(t.rules)) ? t.rules : cfgObj.globalDefaults.rules;
      return eff.includes('fast_pace');
    });
  if (hasFastPace) {
    lines.push('- 高效节拍与双池并行约定：① 本机多项检查合并为单次脚本调用；② 独占运行环境单（最多 1 单）与无锁并行单（纯代码/静态测试/文档/草稿，不碰同文件）双池并行，有空闲队员立即派无锁单；③ 锁交接定向发给启用成员并顺带给出下一棒指令（严禁通知已停用成员，无其他启用成员时直接向用户汇报），非接棒成员严禁回「收到/已阅/待机」；④ 单模块且不碰受保护/热点文件的轻小改允许走「轻单 3 项（目标/将改文件/验收）」免退单直开，重单仍须 7 项齐全；⑤ 常规单做完一次交完整回执（仅超 15 分钟发中途简报）。');
  }
  const mrRoot = modelRouting.normalizeModelRoutingConfig(cfgObj.modelRouting);
  if (mrRoot.speedBoost === true) {
    lines.push('- 极速并行节拍（已开启）：多文件只读排查与多条命令行检查必须在同一轮内并发批量执行；小改与局部修补跳过冗余铺垫直奔改写与精炼实测汇报，减少串行多轮空耗；长耗时测试或外部引擎命令行加 <=180 秒硬超时防后台挂死。');
  }
  const matchedMembers = activeTeams
    .map((t) => findMatchingMember(t.members, parts.full))
    .filter(Boolean);
  const activeMemberships = matchedMembers.filter((m) => m.status !== 'disabled');
  const allTeamsDisabled = matchedMembers.length > 0 && activeMemberships.length === 0;
  const allExplicitlyOff = activeMemberships.length > 0
    && activeMemberships.every((m) => m.checks && m.checks.parallel_burst === false);
  const hasLeadParallelBurst = activeMemberships.some((m) => (
    m.isLead === true && (!m.checks || m.checks.parallel_burst !== false)
  ));
  const hasOrchActive = mrRoot.orchestrationMode === 'hive'
    || mrRoot.orchestrationMode === 'parallel'
    || (mrRoot.orchestrationMode === 'auto' && (cfgObj.globalDefaults.rules.length > 0 || activeMemberships.length > 0));
  const matchingActiveConvs = Object.values(cfgObj.conversations || {}).filter((conv) => {
    if (!conv || archivedConvSet.has(conv.id) || conv.status === 'disabled') return false;
    if (!conv.assistantId) return false;
    const cp = parseAssistantIdParts(conv.assistantId);
    return cp.full === parts.full || cp.bare === parts.bare;
  });
  const hasPreferSubagent = activeMemberships.some((m) => m.preferSubagent === true)
    || matchingActiveConvs.some((c) => c.preferSubagent === true);
  if (!allTeamsDisabled && (!allExplicitlyOff || hasPreferSubagent) && (hasFastPace || mrRoot.speedBoost === true || hasOrchActive || hasLeadParallelBurst || hasPreferSubagent)) {
    lines.push(...buildMandatorySubagentPolicyLines(parts.full, {
      isLead: hasLeadParallelBurst,
      includeTempClone: hasLeadParallelBurst,
      privacySafe: false,
      orchestrationMode: mrRoot.orchestrationMode,
      preferSubagent: hasPreferSubagent,
    }));
  }
  const hasMandatoryReviewGate = activeTeams.some((t) => {
    if (!t || !Array.isArray(t.members)) return false;
    const m = findMatchingMember(t.members, parts.full);
    if (!m || m.status === 'disabled' || m.isLead !== true) return false;
    if (m.checks && m.checks.review === false) return false;
    return t.members.some((p) => (
      p
      && p !== m
      && p.status === 'active'
      && Array.isArray(p.roles)
      && p.roles.includes('审稿终验')
    ));
  });
  if (hasMandatoryReviewGate) {
    lines.push('- 独立复核强制交付闸门（分级执行，防小改空等）：里程碑定版、新界面/新场景首版、公共热点或核心架构大改，仍须建单唤醒启用中的「审稿终验」成员并拿到明确 [通过] 后交付；日常参数、边缘、样式或单点局部微调，队长本地改完自测拍图后可直接先交付用户看图确认，待定版或用户点名再送终审（若返回 [打回返工] / [视觉不过] 则当场调优复验）。');
  }
  const hasReportRule = cfgObj.globalDefaults.rules.includes('report')
    || activeTeams.some((t) => {
      if (!t || !findMatchingMember(t.members, parts.full)) return false;
      const eff = (!t.inheritRules && Array.isArray(t.rules)) ? t.rules : cfgObj.globalDefaults.rules;
      return eff.includes('report');
    })
    || Object.values(cfgObj.conversations || {}).some((conv) => {
      if (!conv) return false;
      if (conv.assistantId) {
        const cp = parseAssistantIdParts(conv.assistantId);
        if (cp.full !== parts.full && cp.bare !== parts.bare) return false;
      }
      const eff = (!conv.inheritRules && Array.isArray(conv.rules)) ? conv.rules : cfgObj.globalDefaults.rules;
      return eff.includes('report');
    });
  const hasNodoneOrLeadReview = activeMemberships.some((m) => (
    (m.isLead === true && (!m.checks || m.checks.review !== false))
    || (m.isLead !== true && m.checks && m.checks.nodone === true)
  ));
  if (!allTeamsDisabled && (hasReportRule || hasNodoneOrLeadReview)) {
    lines.push('- 盲审、反自夸与四态回执约定：① 仅对队友/队长的内部任务回执必须显式标注 `[DONE]`、`[DONE_WITH_CONCERNS]`、`[NEEDS_CONTEXT]` 或 `[BLOCKED]` 之一（面向用户的中文汇报严禁在正文开头带此类英文机器标签），严禁未验证自夸（如「完美」「彻底解决」「零问题」）；② 独立复核与终审派单须遵循盲审协议，仅传递原始用户目标、改动范围与 `git diff`、验收标准及实测证据路径，剥离执行者自评；③ 审稿方提出的 P0/P1 打回项必须附源码文件与行号、复现命令或实测输出证据，无证据项仅作建议不得阻断。');
  }
  if (!allTeamsDisabled) {
    lines.push('- 本地确定性闸门：若当前工作区存在 `.claude-bridge/delivery-gate.py`，交付或送审前须先运行该本地闸门并确保零阻断（未配置工作区严禁自动创建该目录）。');
    lines.push('- 回复末尾状态标记：每轮回复最后单独一行写 [//]: # (cb-state:状态)，状态取 waiting_user（等用户拍板）/waiting_member（等队员回执）/working（仍在执行）/done（本轮完成无待决）/blocked（受阻），该行界面不显示，只供状态栏识别，严禁写在正文中间。');
    lines.push('- 三行踩坑自动沉淀：凡审稿打回确认根因，或同类非显然环境/API 陷阱排障达 2 轮及以上，须向工作区踩坑账本（优先 `.cursor/memory/shared-pitfalls.md`，否则 `work/shared-pitfalls.md`）追加紧凑 3 行记录（现象 / 根因 / 规避；仅用项目相对路径，严禁写入本机盘符或时区信息）。');
  }
  const defTeamPreset = getDefaultDivisionPreset(cfgObj, 'team');
  if (defTeamPreset) {
    const defTeamMem = matchDivisionPresetMember(defTeamPreset, { assistantId: parts.full, isLead: false })
      || defTeamPreset.members[0];
    if (defTeamMem) {
      lines.push(`- 新建团队默认分工方案「${defTeamPreset.name}」：未单独保存的团队按此默认方案执行 → ${formatEntryPolicySegments(defTeamMem, false)}`);
      const defCouncilLine = formatPreWorkCouncilRule({
        council: defTeamPreset.preWorkCouncil,
        members: defTeamPreset.members,
        selfMember: defTeamMem,
        assistantId: parts.full,
        privacySafe: false,
      });
      if (defCouncilLine) {
        lines.push(`- 新建团队默认会商约定（方案「${defTeamPreset.name}」）：${defCouncilLine}`);
      }
    }
  }
  const defConvPreset = getDefaultDivisionPreset(cfgObj, 'conversation');
  if (defConvPreset) {
    const defConvMem = matchDivisionPresetMember(defConvPreset, { assistantId: parts.full });
    if (defConvMem) {
      lines.push(`- 新建单聊默认分工方案「${defConvPreset.name}」：未单独保存的单聊按此默认方案执行 → ${formatEntryPolicySegments(defConvMem, true)}`);
    }
  }
  const mr = modelRouting.normalizeModelRoutingConfig(cfgObj.modelRouting);
  if (mr.enabled) {
    lines.push('- 智能切档约定：派单时可在正文标明【功能：核心架构|审美定调|疑难排障|高危审稿|3D与视觉|常规逻辑|严谨逻辑|配表跑测】或【档位：轻量|标准|攻坚|旗舰】，也可先调用 team_set_member_model 工具提前切好队员模型与思考强度（优先传该成员的 slot_id，从 team_members 获取；传成员名时必须同时提供 team_id）；审计或验收完成可调 team_report_task_outcome 上报通过/返工以便自动校准档位。');
  }
  return lines.join('\n');
}

const FAST_GUARD_CS_SOURCE = [
  'using System;',
  'using System.Diagnostics;',
  'using System.IO;',
  'using System.Text;',
  'using System.Text.RegularExpressions;',
  'using System.Threading;',
  '',
  'internal static class TeamRolesFastGuard {',
  '  private static readonly Regex InvRegex = new Regex("\\\"invocation(?:Num|_num)\\\"\\\\s*:\\\\s*(-?\\\\d+)", RegexOptions.Compiled);',
  '  private static readonly Regex ToolCallNameRegex = new Regex("\\\"toolCall\\\"\\\\s*:\\\\s*\\\\{[^{}]*?\\\"name\\\"\\\\s*:\\\\s*\\\"([^\\\"\\\\\\\\]+)\\\\\\\"", RegexOptions.Compiled);',
  '  private static readonly Regex ToolNameRegex = new Regex("\\\"tool_name\\\"\\\\s*:\\\\s*\\\"([^\\\"\\\\\\\\]+)\\\\\\\"", RegexOptions.Compiled);',
  '  private static readonly Regex ReadToolsRegex = new Regex("^(?:read|read_?file|view_?file|view_file_outline|view_code_item|read_resource|list_resources|mcp_agy-dart_fast_read_slices|mcp_agy-dart_fast_batch_search|grep|grep_search|glob|ls|list_?dir|find_by_name|search|semantic_?search|codebase_?search|web_?search|web_?fetch|fetch|mcp__\\\\w+__(?:read|grep|glob))$", RegexOptions.Compiled | RegexOptions.IgnoreCase);',
  '',
  '  private static string QuoteArg(string s) {',
  '    if (string.IsNullOrEmpty(s)) return "\\\"\\\"";',
  '    if (s.IndexOfAny(new char[] { \' \', \'\\t\', \'\\n\', \'\\v\', \'\\\"\' }) < 0) return s;',
  '    StringBuilder sb = new StringBuilder();',
  '    sb.Append(\'\\\"\');',
  '    int backslashes = 0;',
  '    for (int i = 0; i < s.Length; i++) {',
  '      char c = s[i];',
  '      if (c == \'\\\\\') { backslashes++; }',
  '      else if (c == \'\\\"\') { sb.Append(\'\\\\\', backslashes * 2 + 1); sb.Append(\'\\\"\'); backslashes = 0; }',
  '      else { sb.Append(\'\\\\\', backslashes); sb.Append(c); backslashes = 0; }',
  '    }',
  '    sb.Append(\'\\\\\', backslashes * 2);',
  '    sb.Append(\'\\\"\');',
  '    return sb.ToString();',
  '  }',
  '',
  '  private static void WriteStdoutUtf8(string text) {',
  '    byte[] bytes = Encoding.UTF8.GetBytes(text);',
  '    using (Stream stdout = Console.OpenStandardOutput()) {',
  '      stdout.Write(bytes, 0, bytes.Length);',
  '      stdout.Flush();',
  '    }',
  '  }',
  '',
  '  public static int Main(string[] args) {',
  '    string raw = string.Empty;',
  '    try {',
  '      using (StreamReader sr = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {',
  '        raw = sr.ReadToEnd();',
  '      }',
  '    } catch { raw = string.Empty; }',
  '',
  '    string mode = args.Length > 0 ? args[0] : "guard";',
  '    string client = args.Length > 1 ? args[1].ToLowerInvariant() : "cursor";',
  '    bool knownClient = (client == "antigravity" || client == "cursor");',
  '',
  '    if (knownClient && mode == "pre_invoke" && raw.Length > 0) {',
  '      MatchCollection invMatches = InvRegex.Matches(raw);',
  '      if (invMatches.Count == 1) {',
  '        int invNum;',
  '        if (int.TryParse(invMatches[0].Groups[1].Value, out invNum) && invNum != 0) {',
  '          WriteStdoutUtf8("{}\\n");',
  '          return 0;',
  '        }',
  '      }',
  '    }',
  '',
  '    if (knownClient && mode == "guard" && raw.Length > 0) {',
  '      string rawLow = raw.ToLowerInvariant();',
  '      if (rawLow.IndexOf(".claude", StringComparison.Ordinal) < 0 && rawLow.IndexOf("\\\\u002e", StringComparison.Ordinal) < 0) {',
  '        string toolName = string.Empty;',
  '        if (raw.IndexOf("\\\"toolCall\\\"", StringComparison.Ordinal) >= 0) {',
  '          MatchCollection mTc = ToolCallNameRegex.Matches(raw);',
  '          if (mTc.Count == 1) toolName = mTc[0].Groups[1].Value;',
  '        } else {',
  '          MatchCollection mTn = ToolNameRegex.Matches(raw);',
  '          if (mTn.Count == 1) toolName = mTn[0].Groups[1].Value;',
  '        }',
  '        if (toolName.Length > 0 && ReadToolsRegex.IsMatch(toolName)) {',
  '          WriteStdoutUtf8(client == "cursor" ? "{\\\"permission\\\":\\\"allow\\\"}\\n" : "{\\\"decision\\\":\\\"allow\\\"}\\n");',
  '          return 0;',
  '        }',
  '      }',
  '    }',
  '',
  '    string exeDir = AppDomain.CurrentDomain.BaseDirectory;',
  '    string pyScript = Path.Combine(exeDir, "team-roles-guard.py");',
  '    StringBuilder argBuf = new StringBuilder();',
  '    argBuf.Append(QuoteArg(pyScript));',
  '    for (int i = 0; i < args.Length; i++) {',
  '      argBuf.Append(\' \');',
  '      argBuf.Append(QuoteArg(args[i]));',
  '    }',
  '',
  '    ProcessStartInfo psi = new ProcessStartInfo();',
  '    psi.FileName = "python";',
  '    psi.Arguments = argBuf.ToString();',
  '    psi.UseShellExecute = false;',
  '    psi.CreateNoWindow = true;',
  '    psi.RedirectStandardInput = true;',
  '    psi.RedirectStandardOutput = true;',
  '    psi.RedirectStandardError = true;',
  '    psi.StandardOutputEncoding = Encoding.UTF8;',
  '    psi.StandardErrorEncoding = Encoding.UTF8;',
  '',
  '    try {',
  '      using (Process proc = Process.Start(psi)) {',
  '        if (proc == null) return 0;',
  '        string outText = string.Empty;',
  '        string errText = string.Empty;',
  '        Thread outReader = new Thread(delegate() { try { outText = proc.StandardOutput.ReadToEnd(); } catch { } });',
  '        Thread errReader = new Thread(delegate() { try { errText = proc.StandardError.ReadToEnd(); } catch { } });',
  '        outReader.Start();',
  '        errReader.Start();',
  '        try {',
  '          byte[] inBytes = Encoding.UTF8.GetBytes(raw);',
  '          proc.StandardInput.BaseStream.Write(inBytes, 0, inBytes.Length);',
  '          proc.StandardInput.BaseStream.Flush();',
  '          proc.StandardInput.Close();',
  '        } catch { }',
  '        outReader.Join();',
  '        errReader.Join();',
  '        proc.WaitForExit();',
  '        if (!string.IsNullOrEmpty(outText)) WriteStdoutUtf8(outText);',
  '        if (!string.IsNullOrEmpty(errText)) {',
  '          byte[] errBytes = Encoding.UTF8.GetBytes(errText);',
  '          using (Stream stderr = Console.OpenStandardError()) { stderr.Write(errBytes, 0, errBytes.Length); stderr.Flush(); }',
  '        }',
  '        return proc.ExitCode;',
  '      }',
  '    } catch {',
  '      return 0;',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

function ensureWindowsFastGuardExe(guardPyPath) {
  if (process.platform !== 'win32' || !guardPyPath) return '';
  const winRoot = process.env.SystemRoot || 'C:\\Windows';
  const cscPath = path.join(winRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(cscPath)) return '';
  const dir = path.dirname(guardPyPath);
  const exePath = path.join(dir, 'team-roles-guard.exe');
  const shaPath = `${exePath}.sha256`;
  const srcHash = crypto.createHash('sha256').update(FAST_GUARD_CS_SOURCE, 'utf8').digest('hex').slice(0, 16);
  try {
    if (fs.existsSync(exePath) && fs.existsSync(shaPath)) {
      if (fs.readFileSync(shaPath, 'utf8').trim() === srcHash) return exePath;
    }
  } catch { /* rebuild below */ }

  const tmpCs = path.join(dir, `team-roles-guard.${process.pid}.cs`);
  const tmpExe = path.join(dir, `team-roles-guard.${process.pid}.tmp.exe`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpCs, FAST_GUARD_CS_SOURCE, 'utf8');
    const res = spawnSync(cscPath, ['/nologo', '/target:exe', '/optimize+', `/out:${tmpExe}`, tmpCs], {
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
    });
    if (res && res.status === 0 && fs.existsSync(tmpExe)) {
      try {
        fs.renameSync(tmpExe, exePath);
        writeFileAtomicSync(shaPath, `${srcHash}\n`, { backup: false });
      } catch (renErr) {
        const code = renErr && renErr.code;
        try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
        if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && fs.existsSync(exePath)) {
          return exePath;
        }
        return fs.existsSync(exePath) ? exePath : '';
      }
      return exePath;
    }
    try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
    return fs.existsSync(exePath) ? exePath : '';
  } catch {
    try { fs.rmSync(tmpExe, { force: true }); } catch { /* ignore */ }
    return fs.existsSync(exePath) ? exePath : '';
  } finally {
    try { fs.rmSync(tmpCs, { force: true }); } catch { /* ignore */ }
  }
}

function syncRulesToTargets(config, opts = {}) {
  const cfgObj = normalizeConfig(config);
  const snapshot = opts.snapshot || readAionUiSnapshot(opts);
  const guardPath = defaultGuardScriptPath(opts);
  const storePath = defaultStorePath(opts);

  if (snapshot && Array.isArray(snapshot.teams)) {
    const backfilled = backfillTeamMemberMetadata(cfgObj, snapshot);
    if (backfilled && opts.persistBackfill !== false && fs.existsSync(storePath)) {
      try {
        saveConfig(cfgObj, opts);
      } catch { /* keep non-fatal during read/sync */ }
    }
  }

  // 目标 A：仅在内容有变化时原子写入云桥台底层动态 Python 守卫脚本
  const nextGuardSource = buildRuntimeGuardPythonSource(storePath);
  let guardIdentical = false;
  try {
    if (fs.existsSync(guardPath)) {
      const existingBuf = fs.readFileSync(guardPath);
      const nextBuf = Buffer.from(nextGuardSource, 'utf8');
      guardIdentical = existingBuf.equals(nextBuf);
    }
  } catch { guardIdentical = false; }
  if (!guardIdentical) {
    writeFileAtomicSync(guardPath, nextGuardSource, { backup: false });
  }

  // 目标 B：按需通过 AionUi 适配器同步 assistant-rules（无 AionUi 环境安全跳过，不空建目录）
  const aionSync = aionuiAdapter.syncAionUiAssistantRules(cfgObj, {
    ...opts,
    snapshot,
    formatBlock: buildAssistantRuleBlock,
    upsertMarkedBlock,
    writeFileAtomicSync,
  });

  // 目标 C：本机 Cursor 与 Antigravity hooks.json 安全增量合并（严禁触碰 ~/.claude）
  const hooksUpdated = [];
  if (opts.syncLocalHooks === true) {
    const isDefaultHostSync = !opts.antigravityHooksPath
      && !opts.cursorHooksPath
      && (!opts.homedir || path.resolve(opts.homedir).toLowerCase() === path.resolve(os.homedir()).toLowerCase());
    const fastGuardExe = isDefaultHostSync ? ensureWindowsFastGuardExe(guardPath) : '';
    const fastGuardCmdPrefix = fastGuardExe ? `"${fastGuardExe.replace(/\\/g, '/')}"` : '';
    const normGuard = guardPath.replace(/\\/g, '/');
    const preInvokeCmd = fastGuardCmdPrefix
      ? `${fastGuardCmdPrefix} pre_invoke antigravity`
      : `python "${normGuard}" pre_invoke antigravity`;
    const preToolCmdAgy = fastGuardCmdPrefix
      ? `${fastGuardCmdPrefix} guard antigravity`
      : `python "${normGuard}" guard antigravity`;
    const preToolCmdCursor = fastGuardCmdPrefix
      ? `${fastGuardCmdPrefix} guard cursor`
      : `python "${normGuard}" guard cursor`;

    const cursorPath = defaultCursorHooksPath(opts);
    try {
      let curObj = { version: 1, hooks: { preToolUse: [] } };
      const exists = fs.existsSync(cursorPath);
      if (exists) {
        const parsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
        if (parsed && typeof parsed === 'object') curObj = parsed;
      }
      if (!curObj.hooks || typeof curObj.hooks !== 'object') curObj.hooks = {};
      if (!Array.isArray(curObj.hooks.preToolUse)) curObj.hooks.preToolUse = [];
      const guardCmd = preToolCmdCursor;
      const isGuardEntry = (it) => it && typeof it.command === 'string' && it.command.includes('team-roles-guard');
      const existingGuardEntries = curObj.hooks.preToolUse.filter(isGuardEntry);
      const alreadyCanonical = existingGuardEntries.length === 1
        && existingGuardEntries[0].command === guardCmd
        && Object.keys(existingGuardEntries[0]).length === 1;
      if (!alreadyCanonical) {
        curObj.hooks.preToolUse = [
          ...curObj.hooks.preToolUse.filter((it) => !isGuardEntry(it)),
          { command: guardCmd },
        ];
        writeFileAtomicSync(cursorPath, `${JSON.stringify(curObj, null, 2)}\n`, { backup: exists });
        hooksUpdated.push(cursorPath);
      }
    } catch { /* keep fail-safe */ }

    const nextHookEntry = {
      PreInvocation: [
        { type: 'command', command: preInvokeCmd, timeout: 6 },
      ],
      PreToolUse: [
        {
          matcher: 'run_command|run_terminal_command|bash|powershell|shell|terminal|read_file|view_file|view_file_outline|view_code_item|read_resource|write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|grep|grep_search|glob|ls|list_dir|find_by_name|invoke_subagent|Agent|Task|send_message|call_mcp_tool|mcp_.*',
          hooks: [{ type: 'command', command: preToolCmdAgy, timeout: 8 }],
        },
      ],
      PostToolUse: [
        {
          matcher: 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|mcp_.*apply_edits',
          hooks: [{ type: 'command', command: `python "${normGuard}" post_edit antigravity`, timeout: 12 }],
        },
      ],
      SessionStart: [
        { type: 'command', command: `python "${normGuard}" remind antigravity`, timeout: 8 },
      ],
    };
    const upsertAntigravityHookFile = (targetPath) => {
      if (!targetPath) return false;
      try {
        let agyObj = {};
        const exists = fs.existsSync(targetPath);
        if (exists) {
          const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) agyObj = parsed;
        }
        const prevJson = JSON.stringify(agyObj['claudebridge-team-roles'] || null);
        const nextJson = JSON.stringify(nextHookEntry);
        if (prevJson !== nextJson) {
          agyObj['claudebridge-team-roles'] = nextHookEntry;
          writeFileAtomicSync(targetPath, `${JSON.stringify(agyObj, null, 2)}\n`, { backup: exists });
          hooksUpdated.push(targetPath);
        }
        return true;
      } catch {
        return false;
      }
    };
    if (opts.antigravityHooksPath) {
      upsertAntigravityHookFile(path.resolve(opts.antigravityHooksPath));
    } else {
      const configHooksPath = defaultAntigravityConfigHooksPath(opts);
      const legacyHooksPath = defaultAntigravityHooksPath(opts);
      const configOk = upsertAntigravityHookFile(configHooksPath);
      if (
        configOk
        && legacyHooksPath
        && (!configHooksPath || normalizeCacheKey(legacyHooksPath) !== normalizeCacheKey(configHooksPath))
        && fs.existsSync(legacyHooksPath)
      ) {
        try {
          const legacyParsed = JSON.parse(fs.readFileSync(legacyHooksPath, 'utf8'));
          if (
            legacyParsed
            && typeof legacyParsed === 'object'
            && !Array.isArray(legacyParsed)
            && Object.prototype.hasOwnProperty.call(legacyParsed, 'claudebridge-team-roles')
          ) {
            delete legacyParsed['claudebridge-team-roles'];
            writeFileAtomicSync(legacyHooksPath, `${JSON.stringify(legacyParsed, null, 2)}\n`, { backup: true });
            hooksUpdated.push(legacyHooksPath);
          }
        } catch { /* keep fail-safe */ }
      }
    }
  }

  return {
    ok: true,
    guardPath,
    aionUiSkipped: Boolean(aionSync.skipped),
    assistantCount: aionSync.assistantCount,
    assistantFilesUpdated: aionSync.assistantFilesUpdated,
    hooksUpdated,
  };
}

function loadConfigCached(storePath) {
  if (!fs.existsSync(storePath)) return null;
  let st;
  try {
    st = fs.statSync(storePath);
  } catch {
    return null;
  }
  const cacheKey = normalizeCacheKey(storePath);
  const hit = proxyCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.config;
  try {
    const raw = readJsonSafe(storePath, null);
    if (!raw) return null;
    const cfgObj = normalizeConfig(raw);
    proxyCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, config: cfgObj });
    return cfgObj;
  } catch {
    return null;
  }
}

function sanitizeProtectedNameForRemote(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  if (!s) return '';
  if (/^[A-Za-z]:/i.test(s) || /^\/[A-Za-z]:/i.test(s)) {
    const seg = s.split('/').filter(Boolean).pop() || '';
    return /^[.\w-]+$/.test(seg) ? seg : '';
  }
  if (/AppData|Users|Administrator|\.ssh|\.claude|\.gemini|UTC\s*\+\s*8|北京时间|东八区/i.test(s)) return '';
  if (/[A-Za-z]:\//.test(s)) return '';
  if (s.split('/').some((seg) => seg === '..')) return '';
  if (s.startsWith('/')) {
    const seg = s.split('/').filter(Boolean).pop() || '';
    return /^[.\w-]+$/.test(seg) ? seg : '';
  }
  return s;
}

function buildPrivacySafeProxyReminder({ cwd, conversationId, assistantId, isFirstTurn = true, promptText = '', storePath, quota = null, limitsSnapshotPath = '' } = {}) {
  const sp = storePath ? path.resolve(storePath) : defaultStorePath();
  const cfgObj = loadConfigCached(sp);
  if (!cfgObj) return '';

  const selfId = assistantId || 'bare:vps_claude_cc_remote';
  const selfParts = parseAssistantIdParts(selfId);
  const selfClientKind = detectSubagentClientKind(selfId);
  const mr = modelRouting.normalizeModelRoutingConfig(cfgObj.modelRouting);
  let effectiveQuota = quota || null;
  if (!effectiveQuota && modelRouting && typeof modelRouting.extractFourPoolQuota === 'function') {
    try {
      effectiveQuota = modelRouting.extractFourPoolQuota(null, {
        limitsSnapshotPath: limitsSnapshotPath || undefined,
        ignoreLimitsCache: Boolean(limitsSnapshotPath),
      });
    } catch { effectiveQuota = null; }
  }
  const policy = resolveEffectivePolicy({
    cwd: cwd || '',
    conversationId: conversationId || '',
    agentId: selfId,
    config: cfgObj,
  });

  const status = policy.memberStatus || 'active';
  const roleText = (Array.isArray(policy.memberRoles) && policy.memberRoles.length
    ? policy.memberRoles.join('、')
    : policy.memberRole) || '';
  const disabledPeers = (policy.disabledMembers || []).filter((m) => {
    const mp = parseAssistantIdParts(m.assistantId);
    return (!selfParts.full || mp.full !== selfParts.full) && (!selfParts.bare || mp.bare !== selfParts.bare);
  });
  const activePeers = (policy.activeMembers || []).filter((m) => {
    const mp = parseAssistantIdParts(m.assistantId);
    return (!selfParts.full || mp.full !== selfParts.full) && (!selfParts.bare || mp.bare !== selfParts.bare);
  });
  const activeOnlyPeersCount = activePeers.filter((m) => (m.status || 'active') === 'active').length;
  const hasCouncilEnabled = Boolean(policy.preWorkCouncil && policy.preWorkCouncil.enabled);
  const preferSubagent = status !== 'disabled' && policy.memberPreferSubagent === true;
  const allowParallelHint = status !== 'disabled'
    && (preferSubagent || !(policy.memberChecks && policy.memberChecks.parallel_burst === false))
    && (
      preferSubagent
      || policy.rules.includes('fast_pace')
      || mr.speedBoost === true
      || mr.orchestrationMode === 'auto'
      || mr.orchestrationMode === 'parallel'
      || mr.orchestrationMode === 'hive'
      || (policy.memberChecks && policy.memberChecks.parallel_burst === true)
    );
  const dynOrch = (allowParallelHint && promptText)
    ? analyzePromptOrchestrationHint(promptText, {
      orchestrationMode: mr.orchestrationMode,
      clientKind: selfClientKind,
      isLead: Boolean(policy.isLead),
      activeTeammateCount: activeOnlyPeersCount,
      preferSubagent,
      quota: effectiveQuota,
      speedBoost: mr.speedBoost === true,
    })
    : { topology: 'direct_fast', mode: mr.orchestrationMode, hint: '' };

  if (!policy.rules.length && !roleText && status === 'active' && !disabledPeers.length && !hasCouncilEnabled && !preferSubagent && !dynOrch.hint) return '';

  const formatPeerTag = (m) => {
    const nm = m.name || m.assistantId || m.slotId;
    const slotPart = m.slotId ? `(slot:${m.slotId})` : '';
    const leadPart = m.isLead ? '[原队长]' : '';
    return `${nm}${slotPart}${leadPart}`;
  };

  if (!isFirstTurn) {
    const segs = [];
    if (policy.rules.includes('report')) {
      segs.push('本轮继续执行已勾选规则：回复先给结论、仅内部回执附四态标签（[DONE]/[DONE_WITH_CONCERNS]/[NEEDS_CONTEXT]/[BLOCKED]；对用户禁带英文前缀）、展示图片直用 Markdown 图片语法、区分实测与推断、严格使用简体中文。');
    }
    if (preferSubagent && dynOrch.reason !== 'quota_critical_guard') {
      segs.push('本成员已开启【优先开子代理提速（强优先多子代理/蜂巢协同）】：本轮高于默认单线程保守习惯，凡有 ≥2 个排查/核对维度、零交集子项或旁路探针/数据准备工作，必须优先同回合并发多路内置子代理或升档蜂巢三段式推进！');
    } else if (status !== 'disabled' && dynOrch.reason !== 'quota_critical_guard' && (policy.rules.includes('fast_pace') || mr.orchestrationMode === 'hive' || mr.orchestrationMode === 'parallel')) {
      segs.push('大范围只读排查或多模块大活可按需启用内置子代理，小改主线程直做更省额。');
    }
    if (dynOrch.hint) {
      segs.push(dynOrch.hint);
    }
    if (status !== 'disabled' && disabledPeers.length) {
      segs.push(`已停用队友（禁发消息/派单/广播）：${disabledPeers.map((m) => m.name || m.assistantId || m.slotId).join('、')}。`);
    }
    if (!segs.length) return '';
    return `<team-roles-policy>${segs.join('')}</team-roles-policy>`;
  }

  const ruleText = formatRuleLabels(policy.rules).join('、') || '无';
  const safeLocks = policy.protectedFiles.map(sanitizeProtectedNameForRemote).filter(Boolean);
  const lines = ['<team-roles-policy>'];
  if (status === 'disabled') {
    lines.push('参与状态：暂不启用（暂停参与当前协作，不执行修改）');
  } else {
    if (status === 'standby') {
      lines.push('参与状态：替补待命（主力繁忙或受阻时顶上）');
    }
    if (roleText) {
      lines.push(`协作角色：${roleText}`);
    }
    const dutyText = formatDutyLabels(policy.memberDuties).join('、');
    const permText = formatPermissionSummary(policy.memberPermissions).join('、');
    if (dutyText) {
      lines.push(`负责领域：${dutyText}`);
    }
    if (permText) {
      lines.push(`操作权限：${permText}`);
    }
    if (disabledPeers.length) {
      let peerLine = `已停用队友（严禁发消息、派单、广播或发锁通知）：${disabledPeers.map(formatPeerTag).join('、')}`;
      if (!activePeers.length) {
        peerLine += '；当前仅你 1 名启用成员，直接向用户汇报即可';
      }
      lines.push(peerLine);
    }
    const activeOnlyPeers = activePeers.filter((m) => (m.status || 'active') === 'active');
    if (activeOnlyPeers.length) {
      const peerDesc = activeOnlyPeers.map((m) => {
        const nm = m.name || m.assistantId || m.slotId;
        const r = Array.isArray(m.roles) && m.roles.length ? `（${m.roles.join('、')}）` : '';
        return `${nm}${r}`;
      }).join('、');
      lines.push(`启用协作成员：${peerDesc}`);
    }
    if (
      policy.isLead
      && (!policy.memberChecks || policy.memberChecks.review !== false)
      && activeOnlyPeers.some((m) => Array.isArray(m.roles) && m.roles.includes('审稿终验'))
    ) {
      lines.push('独立复核硬闸门：里程碑定版、新界面/新场景首版或核心架构大改须先派「审稿终验」成员拿 [通过] 再交付；日常局部参数/视觉微调本地自测拍图后先给用户看图确认，定版再统一终审。');
    }
    if (hasCouncilEnabled) {
      const councilProxyText = formatPreWorkCouncilRule({
        council: policy.preWorkCouncil,
        members: policy.policyMembers,
        assistantId: selfId,
        privacySafe: true,
      });
      if (councilProxyText) {
        lines.push(`开工前多 AI 会商闸门：${councilProxyText}`);
      }
    }
  }
  if (policy.scope === 'team') {
    lines.push('生效范围：当前团队');
  } else if (policy.scope === 'directory') {
    lines.push('生效范围：目录覆盖');
  } else {
    lines.push('生效范围：全局默认');
  }
  lines.push(`已启用规则：${ruleText}`);
  const checkLabels = policy.memberChecks
    ? formatMemberCheckLabels({ isLead: policy.isLead, checks: policy.memberChecks }, policy.scope === 'conversation')
    : [];
  if (checkLabels.length) {
    lines.push(`协作护栏：${checkLabels.join('、')}`);
  }
  if (status !== 'disabled' && policy.rules.includes('fast_pace')) {
    lines.push('协作节拍：独占环境单与无锁单双池并行、空闲队员即派锁外单；重单 7 项齐全直开、单模块无冲突轻小改可走【轻单·3项】免退单直开；锁交接定向发启用成员并顺带派下一棒，非接棒不回「收到/已阅/待机」，合并零碎本机检查。');
    lines.push('防撞车与收敛护栏：并行派活写明各成员独占修改文件/目录边界（跨模块冲突改用分支/worktree 隔离）；审稿打回同一问题最多 2 轮，以实测输出/报错/指标为唯一裁决依据，超 2 轮列 A/B 交主脑或用户拍板；交棒与压缩续跑统一给「目标 + 已改文件与实测证据 + 已知雷区 + 下一步写边界」四要素，禁倾倒原始长日志。');
  }
  if (allowParallelHint) {
    const quotaGuardActive = dynOrch.reason === 'quota_critical_guard';
    lines.push(...buildMandatorySubagentPolicyLines(selfId, {
      isLead: Boolean(policy.isLead),
      includeTempClone: Boolean(!quotaGuardActive && policy.isLead && (!policy.memberChecks || policy.memberChecks.parallel_burst !== false)),
      privacySafe: true,
      orchestrationMode: quotaGuardActive ? 'lean' : mr.orchestrationMode,
      preferSubagent: preferSubagent && !quotaGuardActive,
    }));
    if (dynOrch.hint) {
      lines.push(`当轮拓扑建议：${dynOrch.hint}`);
    }
  }
  const hasReportOrReview = policy.rules.includes('report')
    || (policy.isLead && (!policy.memberChecks || policy.memberChecks.review !== false))
    || (!policy.isLead && policy.memberChecks && policy.memberChecks.nodone === true);
  if (status !== 'disabled' && hasReportOrReview) {
    lines.push('盲审、反自夸与四态回执：仅对队友/队长的内部任务回执必须显式标注 [DONE]、[DONE_WITH_CONCERNS]、[NEEDS_CONTEXT] 或 [BLOCKED] 之一（面向用户的中文汇报严禁在正文开头带此类英文机器标签），严禁未验证自夸（如「完美」「彻底解决」「零问题」）；独立复核与终审派单须遵循盲审协议，仅传递原始目标、改动范围与 git diff、验收标准及实测证据相对路径，剥离执行者自评；审稿方提出的 P0/P1 打回项必须附源码文件与行号、复现命令或实测输出证据，无证据项仅作建议不得阻断。');
  }
  if (status !== 'disabled') {
    lines.push('本地确定性闸门：若当前工作区存在 .claude-bridge/delivery-gate.py，交付或送审前须先运行该本地闸门并确保零阻断（未配置工作区严禁自动创建该目录）。');
    lines.push('回复末尾状态标记：每轮回复最后单独一行写 [//]: # (cb-state:状态)，状态取 waiting_user（等用户拍板）/waiting_member（等队员回执）/working（仍在执行）/done（本轮完成无待决）/blocked（受阻），该行界面不显示，只供状态栏识别，严禁写在正文中间。');
    lines.push('三行踩坑自动沉淀：凡审稿打回确认根因，或同类非显然环境/API 陷阱排障达 2 轮及以上，须向工作区踩坑账本（优先 .cursor/memory/shared-pitfalls.md，否则 work/shared-pitfalls.md）追加紧凑 3 行记录（现象 / 根因 / 规避；仅用项目相对路径，严禁写入本机盘符或时区信息）。');
  }
  if (status !== 'disabled') {
    if (policy.rules.includes('lock') && safeLocks.length) {
      lines.push(`受保护文件：${safeLocks.join('、')}`);
    }
    if (mr.speedBoost === true) {
      lines.push('极速并行节拍：多文件只读查询与验证命令必须在单轮并发批量完成；常规小改跳过冗余长篇推演，改完直接简洁汇报实测结果；长耗时测试或外部引擎命令行加 <=180 秒硬超时防后台挂死。');
    }
    if (mr.enabled && policy.isLead) {
      lines.push('智能切档提示：派单携带【功能：核心架构|审美定调|疑难排障|高危审稿|3D与视觉|常规逻辑|严谨逻辑|配表跑测】或先调用 team_set_member_model（优先传该成员 slot_id，传成员名时必须同时提供 team_id），系统将按四池余额与审美保底锁自动匹配队员模型与思考强度。');
    }
  }
  lines.push('</team-roles-policy>');
  return lines.join('\n');
}

const BLOCKABLE_TEAM_TOOL_RE = /(?:^|__)(?:team_send_message|team_broadcast|team_task_create|team_task_update|team_interrupt_agent|team_clear_agent_context|team_shutdown_agent)$/i;
const BROADCAST_TEAM_TOOL_RE = /(?:^|__)team_broadcast$/i;
const TEAM_TARGET_FIELD_RE = /^(?:to|to_agent_id|to_slot|recipient|owner|assignee|target|slot_id|agent_id|member)$/i;

function collectTargetValues(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectTargetValues(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string' && TEAM_TARGET_FIELD_RE.test(k)) {
      const s = v.trim();
      if (s) out.push(s);
    } else if (v && typeof v === 'object') {
      collectTargetValues(v, out);
    }
  }
  return out;
}

function checkTeamMessageTargetBlocked({ toolName, args, cwd, teamId, conversationId, storePath, config } = {}) {
  const tName = String(toolName || '').trim();
  if (!BLOCKABLE_TEAM_TOOL_RE.test(tName)) return { blocked: false };

  let cfgObj = null;
  if (config) {
    cfgObj = normalizeConfig(config);
  } else {
    const sp = storePath ? path.resolve(storePath) : defaultStorePath();
    cfgObj = loadConfigCached(sp) || loadConfig({ storePath: sp });
  }
  if (!cfgObj || !cfgObj.teams) return { blocked: false };

  const disabledBySlot = new Map();
  for (const team of Object.values(cfgObj.teams)) {
    if (!team || !Array.isArray(team.members)) continue;
    const actNames = team.members
      .filter((m) => m && m.status !== 'disabled')
      .map((m) => String(m.name || m.assistantId || '').trim())
      .filter(Boolean);
    for (const m of team.members) {
      if (!m || m.status !== 'disabled') continue;
      const sid = String(m.slotId || '').trim();
      if (sid) {
        disabledBySlot.set(sid, {
          slotId: sid,
          memberName: String(m.name || m.assistantId || sid).trim(),
          teamName: String(team.name || team.id || '团队').trim(),
          activeNames: actNames,
        });
      }
    }
  }

  let curTeam = null;
  const tidKey = String(teamId || '').trim();
  const convKey = String(conversationId || '').trim();
  const cwdKey = normalizePathKey(cwd);
  if (tidKey && cfgObj.teams[tidKey]) {
    curTeam = cfgObj.teams[tidKey];
  } else if (convKey) {
    for (const t of Object.values(cfgObj.teams)) {
      if (t && Array.isArray(t.members) && t.members.some((m) => m && m.conversationId === convKey)) {
        curTeam = t;
        break;
      }
    }
  }
  if (!curTeam && cwdKey) {
    let bestLen = -1;
    for (const t of Object.values(cfgObj.teams)) {
      const wsKey = t.workspaceKey || normalizePathKey(t.workspace);
      if (!isSameOrAncestorPath(wsKey, cwdKey)) continue;
      if (wsKey.length > bestLen) {
        bestLen = wsKey.length;
        curTeam = t;
      } else if (wsKey.length === bestLen && curTeam) {
        const curHasDis = Array.isArray(t.members) && t.members.some((m) => m && m.status === 'disabled');
        const prevHasDis = Array.isArray(curTeam.members) && curTeam.members.some((m) => m && m.status === 'disabled');
        if (curHasDis && !prevHasDis) curTeam = t;
      }
    }
  }

  const curDisabled = curTeam && Array.isArray(curTeam.members)
    ? curTeam.members.filter((m) => m && m.status === 'disabled')
    : [];
  const curActiveNames = curTeam && Array.isArray(curTeam.members)
    ? curTeam.members
      .filter((m) => m && m.status !== 'disabled')
      .map((m) => String(m.name || m.assistantId || '').trim())
      .filter(Boolean)
    : [];

  const targets = collectTargetValues(args);
  const formatTail = (actList) => (actList && actList.length
    ? `请改发给启用成员（${actList.join('、')}）`
    : '当前无其他启用成员，请直接向用户汇报');

  for (const rawT of targets) {
    if (disabledBySlot.has(rawT)) {
      const hit = disabledBySlot.get(rawT);
      const acts = hit.activeNames.length ? hit.activeNames : curActiveNames;
      return {
        blocked: true,
        memberName: hit.memberName,
        slotId: hit.slotId,
        activeNames: acts,
        reason: `已拦截：目标成员「${hit.memberName}」（slot: ${hit.slotId}）已停用，禁止发送消息/派单，以免唤醒停用 AI；${formatTail(acts)}。`,
      };
    }

    const tl = rawT.toLowerCase();
    const tb = stripBarePrefix(rawT).toLowerCase();
    for (const dm of curDisabled) {
      const dmName = String(dm.name || '').trim();
      const dmAid = String(dm.assistantId || '').trim();
      const dmBare = stripBarePrefix(dmAid).toLowerCase();
      if ((dmName && dmName.toLowerCase() === tl) || (dmAid && dmAid.toLowerCase() === tl) || (dmBare && dmBare === tb)) {
        const displayName = dmName || rawT;
        return {
          blocked: true,
          memberName: displayName,
          slotId: String(dm.slotId || ''),
          activeNames: curActiveNames,
          reason: `已拦截：成员「${displayName}」在当前团队已停用，禁止发送消息/派单；${formatTail(curActiveNames)}。`,
        };
      }
    }

    if ((tl === 'lead' || tl === 'leader' || tl === '队长') && curDisabled.some((d) => d.isLead)) {
      const leadNames = curDisabled.filter((d) => d.isLead).map((d) => d.name || d.assistantId).filter(Boolean);
      return {
        blocked: true,
        memberName: leadNames.join('、') || '队长',
        slotId: String((curDisabled.find((d) => d.isLead) || {}).slotId || ''),
        activeNames: curActiveNames,
        reason: `已拦截：团队原队长（${leadNames.join('、') || 'leader'}）已停用，禁止向队长发消息或锁通知；${formatTail(curActiveNames)}。`,
      };
    }

    if ((tl === '*' || tl === 'all' || tl === 'broadcast' || tl === 'everyone' || tl === '所有人') && curDisabled.length) {
      const disNames = curDisabled.map((d) => d.name || d.assistantId).filter(Boolean);
      return {
        blocked: true,
        memberName: disNames.join('、'),
        slotId: '',
        activeNames: curActiveNames,
        reason: `已拦截：当前团队存在已停用成员（${disNames.join('、')}），禁止群发广播以免唤醒停用 AI；请改为定向发给启用成员（${curActiveNames.join('、') || '无'}），无其他启用成员请直接向用户汇报。`,
      };
    }
  }

  if (BROADCAST_TEAM_TOOL_RE.test(tName) && curDisabled.length) {
    const disNames = curDisabled.map((d) => d.name || d.assistantId).filter(Boolean);
    return {
      blocked: true,
      memberName: disNames.join('、'),
      slotId: '',
      activeNames: curActiveNames,
      reason: `已拦截：当前团队存在已停用成员（${disNames.join('、')}），禁止群发广播以免唤醒停用 AI；请改为定向发给启用成员（${curActiveNames.join('、') || '无'}），无其他启用成员请直接向用户汇报。`,
    };
  }

  return { blocked: false };
}

function resolveTeamMemberDisabledState({ cwd, conversationId, assistantId, storePath, config } = {}) {
  let cfgObj = null;
  if (config) {
    cfgObj = normalizeConfig(config);
  } else {
    const sp = storePath ? path.resolve(storePath) : defaultStorePath();
    cfgObj = loadConfigCached(sp) || loadConfig({ storePath: sp });
  }
  if (!cfgObj || !cfgObj.teams) return { disabled: false };

  const convKey = String(conversationId || '').trim();
  const aid = assistantId || 'bare:vps_claude_cc_remote';
  if (convKey) {
    for (const t of Object.values(cfgObj.teams)) {
      if (!t || !Array.isArray(t.members)) continue;
      const hit = t.members.find((m) => m && m.conversationId === convKey);
      if (hit) {
        return {
          disabled: hit.status === 'disabled',
          matchedByConversationId: true,
          teamId: String(t.id || ''),
          teamName: String(t.name || t.id || ''),
          memberName: String(hit.name || hit.assistantId || ''),
          slotId: String(hit.slotId || ''),
        };
      }
    }
    return { disabled: false, isStandaloneConversation: true };
  }

  const policy = resolveEffectivePolicy({ cwd: cwd || '', agentId: aid, config: cfgObj });
  if (policy.scope === 'team' && policy.memberStatus === 'disabled') {
    const selfParts = parseAssistantIdParts(aid);
    const selfEntry = (policy.disabledMembers || []).find((m) => {
      const mp = parseAssistantIdParts(m.assistantId);
      return (selfParts.full && mp.full === selfParts.full) || (selfParts.bare && mp.bare === selfParts.bare);
    });
    return {
      disabled: true,
      matchedByConversationId: false,
      teamId: String(policy.scopeId || ''),
      teamName: String(policy.scopeLabel || ''),
      memberName: String((selfEntry && selfEntry.name) || aid),
      slotId: String((selfEntry && selfEntry.slotId) || ''),
    };
  }

  return { disabled: false };
}

function buildAgentIconLookup(snapshot) {
  const byBareId = new Map();
  const byBackend = new Map();
  for (const a of (snapshot && Array.isArray(snapshot.agents) ? snapshot.agents : [])) {
    const ic = String(a && a.icon ? a.icon : '').trim();
    if (!ic) continue;
    const bare = stripBarePrefix(a.assistantId || a.id);
    if (bare && !byBareId.has(bare)) byBareId.set(bare, ic);
    const bk = String(a.backend || '').trim().toLowerCase();
    if (bk && !byBackend.has(bk)) byBackend.set(bk, ic);
  }
  return { byBareId, byBackend };
}

function lookupAgentIcon(lookup, assistantId, backend) {
  const bare = stripBarePrefix(assistantId);
  if (bare && lookup.byBareId.has(bare)) return lookup.byBareId.get(bare);
  const bk = String(backend || '').trim().toLowerCase();
  if (bk && lookup.byBackend.has(bk)) return lookup.byBackend.get(bk);
  return '';
}

function enrichTeamsWithConfig(cfgObj, snapshot) {
  const snapTeams = Array.isArray(snapshot && snapshot.teams) ? snapshot.teams : [];
  const iconLookup = buildAgentIconLookup(snapshot);
  const defaultTeamPreset = getDefaultDivisionPreset(cfgObj, 'team');
  const merged = [];
  const seen = new Set();

  for (const st of snapTeams) {
    seen.add(st.id);
    const saved = cfgObj.teams[st.id];
    const presetForNew = !saved ? defaultTeamPreset : null;
    const members = [];
    for (const sa of st.agents || []) {
      const savedMember = saved ? findMatchingMember(saved.members, sa.assistantId) : null;
      const isLead = sa.role === 'lead' || sa.role === 'leader' || st.leadAgentId === sa.slotId;
      const presetMember = (!savedMember && presetForNew)
        ? matchDivisionPresetMember(presetForNew, { assistantId: sa.assistantId, name: sa.name, isLead })
        : null;
      const srcMember = savedMember || presetMember;
      const defaultChecks = isLead
        ? { dispatch7: true, review: true, delegate_heavy: true, parallel_burst: true }
        : { draft: true, nodone: true, quiet_wait: true };
      const status = srcMember ? (srcMember.status || 'active') : 'active';
      const roles = srcMember && Array.isArray(srcMember.roles) ? srcMember.roles.slice() : defaultRolesFor(isLead);
      members.push({
        slotId: sa.slotId,
        conversationId: String(sa.conversationId || '').trim(),
        assistantId: ensureBareId(sa.assistantId),
        name: sa.name || sa.assistantId,
        backend: sa.backend || '',
        icon: lookupAgentIcon(iconLookup, sa.assistantId, sa.backend),
        isLead,
        isNewlyJoined: Boolean(saved && !savedMember),
        status,
        role: formatRoleSummary(status, roles),
        roles,
        duties: srcMember && Array.isArray(srcMember.duties) ? srcMember.duties.slice() : normalizeDutyList(null, isLead),
        permissions: srcMember && srcMember.permissions ? { ...srcMember.permissions } : normalizePermissions(null, isLead),
        checks: srcMember ? normalizeChecksForRole(srcMember.checks, isLead, false) : defaultChecks,
        preferSubagent: Boolean(srcMember && srcMember.preferSubagent === true),
      });
    }
    const inh = saved ? saved.inheritRules === true || !Array.isArray(saved.rules) : true;
    const archIdsSet = new Set(Array.isArray(cfgObj.archivedTeamIds) ? cfgObj.archivedTeamIds.map((x) => String(x || '').trim()) : []);
    for (const pr of Object.values(cfgObj.projects || {})) {
      if (pr && Array.isArray(pr.archivedTeamIds)) {
        for (const aid of pr.archivedTeamIds) archIdsSet.add(String(aid || '').trim());
      }
    }
    const enabledMembers = members.filter((m) => m && m.status !== 'disabled');
    let liveRunningCount = 0;
    let liveErrorCount = 0;
    const rtBySlot = new Map();
    const rtByCid = new Map();
    let hasAgentRt = false;
    for (const ra of (Array.isArray(st.agents) ? st.agents : [])) {
      if (!ra) continue;
      const rts = String(ra.runtimeStatus || '').trim();
      if (rts) hasAgentRt = true;
      if (ra.slotId) rtBySlot.set(String(ra.slotId), rts);
      if (ra.conversationId) rtByCid.set(String(ra.conversationId), rts);
    }
    if (hasAgentRt) {
      for (const em of enabledMembers) {
        const rt = (em.slotId && rtBySlot.get(String(em.slotId)))
          || (em.conversationId && rtByCid.get(String(em.conversationId)))
          || '';
        if (rt === 'running') liveRunningCount += 1;
        else if (rt === 'error') liveErrorCount += 1;
      }
    }
    const computedLiveSummary = hasAgentRt
      ? { total: enabledMembers.length, runningCount: liveRunningCount, errorCount: liveErrorCount }
      : (st.liveSummary && typeof st.liveSummary === 'object' ? { ...st.liveSummary, total: enabledMembers.length } : undefined);
    merged.push({
      id: st.id,
      name: st.name,
      workspace: st.workspace,
      updatedAt: Number(st.updatedAt || 0),
      archived: archIdsSet.has(String(st.id || '')),
      configured: Boolean(saved),
      appliedDefaultPresetId: presetForNew ? presetForNew.id : '',
      appliedDefaultPresetName: presetForNew ? presetForNew.name : '',
      inheritRules: inh,
      rules: (!inh && saved) ? saved.rules : cfgObj.globalDefaults.rules.slice(),
      protectedFiles: (!inh && saved && Array.isArray(saved.protectedFiles))
        ? saved.protectedFiles
        : cfgObj.globalDefaults.protectedFiles.slice(),
      members,
      liveSummary: computedLiveSummary,
      preWorkCouncil: saved
        ? normalizePreWorkCouncil(saved.preWorkCouncil)
        : (presetForNew && presetForNew.preWorkCouncil
          ? normalizePreWorkCouncil(presetForNew.preWorkCouncil)
          : normalizePreWorkCouncil(null)),
    });
  }

  for (const saved of Object.values(cfgObj.teams || {})) {
    if (seen.has(saved.id)) continue;
    const inh = saved.inheritRules === true || !Array.isArray(saved.rules);
    merged.push({
      id: saved.id,
      name: saved.name,
      workspace: saved.workspace,
      configured: true,
      appliedDefaultPresetId: '',
      appliedDefaultPresetName: '',
      inheritRules: inh,
      rules: inh ? cfgObj.globalDefaults.rules.slice() : saved.rules,
      protectedFiles: inh ? cfgObj.globalDefaults.protectedFiles.slice() : (saved.protectedFiles || []),
      members: (saved.members || []).map((m) => ({
        ...m,
        icon: m.icon || lookupAgentIcon(iconLookup, m.assistantId, m.backend),
      })),
      preWorkCouncil: normalizePreWorkCouncil(saved.preWorkCouncil),
    });
  }

  return merged;
}

function enrichConversationsWithConfig(cfgObj, snapshot) {
  const snapConvs = Array.isArray(snapshot && snapshot.conversations) ? snapshot.conversations : [];
  const iconLookup = buildAgentIconLookup(snapshot);
  const defaultConvPreset = getDefaultDivisionPreset(cfgObj, 'conversation');
  const merged = [];
  const seen = new Set();

  for (const sc of snapConvs) {
    seen.add(sc.id);
    const saved = cfgObj.conversations && cfgObj.conversations[sc.id];
    const presetForNew = !saved ? defaultConvPreset : null;
    const presetMember = presetForNew ? matchDivisionPresetMember(presetForNew, sc) : null;
    const srcMember = saved || presetMember;
    const inh = saved ? saved.inheritRules === true || !Array.isArray(saved.rules) : true;
    const base = normalizeConversationEntry({
      id: sc.id,
      name: sc.name,
      workspace: sc.workspace,
      assistantId: sc.assistantId,
      backend: sc.backend,
      inheritRules: inh,
      rules: (!inh && saved) ? saved.rules : cfgObj.globalDefaults.rules.slice(),
      protectedFiles: (!inh && saved && Array.isArray(saved.protectedFiles))
        ? saved.protectedFiles
        : cfgObj.globalDefaults.protectedFiles.slice(),
      status: srcMember ? srcMember.status : undefined,
      memberRoles: srcMember ? srcMember.roles : undefined,
      memberRole: srcMember ? srcMember.role : undefined,
      duties: srcMember ? srcMember.duties : undefined,
      permissions: srcMember ? srcMember.permissions : undefined,
      checks: srcMember ? normalizeChecksForRole(srcMember.checks, false, true) : undefined,
      preferSubagent: Boolean(srcMember && srcMember.preferSubagent === true),
    }, sc.id);
    merged.push({
      ...base,
      icon: lookupAgentIcon(iconLookup, sc.assistantId, sc.backend),
      inheritRules: inh,
      pinned: Boolean(sc.pinned),
      runtimeStatus: sc.runtimeStatus ? String(sc.runtimeStatus) : undefined,
      rules: inh ? cfgObj.globalDefaults.rules.slice() : base.rules,
      protectedFiles: inh ? cfgObj.globalDefaults.protectedFiles.slice() : (base.protectedFiles || []),
      configured: Boolean(saved),
      appliedDefaultPresetId: (presetForNew && presetMember) ? presetForNew.id : '',
      appliedDefaultPresetName: (presetForNew && presetMember) ? presetForNew.name : '',
    });
  }

  for (const saved of Object.values(cfgObj.conversations || {})) {
    if (seen.has(saved.id)) continue;
    const inh = saved.inheritRules === true || !Array.isArray(saved.rules);
    merged.push({
      ...saved,
      icon: saved.icon || lookupAgentIcon(iconLookup, saved.assistantId, saved.backend),
      inheritRules: inh,
      rules: inh ? cfgObj.globalDefaults.rules.slice() : saved.rules,
      protectedFiles: inh ? cfgObj.globalDefaults.protectedFiles.slice() : (saved.protectedFiles || []),
      configured: true,
    });
  }

  return merged;
}

function enrichProjectsWithSnapshot(cfgObj, snapshot, enrichedTeams, enrichedConvs) {
  const iconLookup = buildAgentIconLookup(snapshot);
  const allTeams = Array.isArray(enrichedTeams) ? enrichedTeams : [];
  const allConvs = Array.isArray(enrichedConvs) ? enrichedConvs : [];
  const globalArchTeams = new Set(cfgObj.archivedTeamIds || []);
  const globalArchConvs = new Set(cfgObj.archivedConvIds || []);
  const allProjs = Object.values(cfgObj.projects || {});

  const explicitTeamOwner = new Map();
  const explicitConvOwner = new Map();
  for (const p of allProjs) {
    if (p.primaryTeamId) explicitTeamOwner.set(p.primaryTeamId, p.id);
    for (const tid of (p.boundTeamIds || [])) explicitTeamOwner.set(tid, p.id);
    for (const cid of (p.boundConvIds || [])) explicitConvOwner.set(cid, p.id);
  }

  const list = [];
  for (const proj of allProjs) {
    const archTeamSet = new Set([...globalArchTeams, ...(proj.archivedTeamIds || [])]);
    const archConvSet = new Set([...globalArchConvs, ...(proj.archivedConvIds || [])]);
    const boundTSet = new Set(proj.boundTeamIds || []);
    const boundCSet = new Set(proj.boundConvIds || []);
    const matchedTeams = allTeams.filter((t) => {
      const owner = explicitTeamOwner.get(t.id);
      if (owner && owner !== proj.id) return false;
      return (
        t.id === proj.primaryTeamId
        || boundTSet.has(t.id)
        || archTeamSet.has(t.id)
        || (proj.workspaceKey && normalizePathKey(t.workspace) === proj.workspaceKey)
      );
    });
    const matchedConvs = allConvs.filter((c) => {
      const owner = explicitConvOwner.get(c.id);
      if (owner && owner !== proj.id) return false;
      return (
        boundCSet.has(c.id)
        || archConvSet.has(c.id)
        || (proj.workspaceKey && normalizePathKey(c.workspace) === proj.workspaceKey)
      );
    });
    let primaryTeamId = proj.primaryTeamId || '';
    if (primaryTeamId && (!allTeams.some((t) => t.id === primaryTeamId) || archTeamSet.has(primaryTeamId))) {
      primaryTeamId = '';
    }
    if (!primaryTeamId) {
      const candidate = matchedTeams.find((t) => !archTeamSet.has(t.id));
      if (candidate) primaryTeamId = candidate.id;
    }
    const members = (proj.members || []).map((m) => ({
      ...m,
      icon: lookupAgentIcon(iconLookup, m.assistantId, m.backend),
    }));
    list.push({
      ...proj,
      primaryTeamId,
      members,
      teamIds: matchedTeams.map((t) => t.id),
      convIds: matchedConvs.map((c) => c.id),
    });
  }

  list.sort((a, b) => {
    if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  return list;
}

function getState(opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const teams = enrichTeamsWithConfig(cfgObj, snapshot);
  const conversations = enrichConversationsWithConfig(cfgObj, snapshot);
  const projects = enrichProjectsWithSnapshot(cfgObj, snapshot, teams, conversations);
  const archivedTeamSet = new Set(cfgObj.archivedTeamIds || []);
  const archivedConvSet = new Set(cfgObj.archivedConvIds || []);
  for (const p of projects) {
    for (const tid of p.archivedTeamIds || []) archivedTeamSet.add(tid);
    for (const cid of p.archivedConvIds || []) archivedConvSet.add(cid);
  }
  const nativePinnedConvIds = conversations.filter((c) => Boolean(c.pinned)).map((c) => c.id);
  return {
    ok: true,
    catalogs: {
      rules: RULE_CATALOG,
      roles: ROLE_CATALOG,
      roleDefs: ROLE_DEFS,
      duties: WORK_DUTY_CATALOG,
      permissions: MEMBER_PERMISSION_CATALOG,
      memberChecks: MEMBER_CHECK_CATALOG,
      preWorkTopics: PRE_WORK_TOPIC_CATALOG,
    },
    config: cfgObj,
    snapshot: {
      ok: snapshot.ok,
      userDirId: snapshot.userDirId,
      language: snapshot.language,
      teams,
      conversations,
      projects,
      archivedTeamIds: Array.from(archivedTeamSet),
      archivedConvIds: Array.from(archivedConvSet),
      pinnedTeamIds: normalizeIdArray(cfgObj.pinnedTeamIds),
      pinnedConvIds: normalizeIdArray([...(cfgObj.pinnedConvIds || []), ...nativePinnedConvIds]),
      agents: snapshot.agents || [],
    },
  };
}

function checkHookConfigured(filePath, needle) {
  try {
    if (!fs.existsSync(filePath)) return false;
    return fs.readFileSync(filePath, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

function getSummary(opts = {}) {
  const storePath = defaultStorePath(opts);
  const guardPath = defaultGuardScriptPath(opts);
  const configured = fs.existsSync(storePath);
  const cfgObj = loadConfig(opts);
  const enabledRuleIds = (cfgObj.globalDefaults && Array.isArray(cfgObj.globalDefaults.rules))
    ? cfgObj.globalDefaults.rules.slice()
    : [];
  const protectedFiles = (cfgObj.globalDefaults && Array.isArray(cfgObj.globalDefaults.protectedFiles))
    ? cfgObj.globalDefaults.protectedFiles.slice()
    : [];
  const cursorPath = defaultCursorHooksPath(opts);
  const agyPath = defaultAntigravityHooksPath(opts);
  let sessionHealth = null;
  try {
    const sh = opts.sessionHealthSync === true
      ? aionuiAdapter.readAionUiSessionHealth({ ...opts, limit: 3 })
      : aionuiAdapter.getCachedSessionHealth({ ...opts, limit: 3 });
    if (sh && sh.ok) {
      sessionHealth = {
        available: Boolean(sh.available),
        status: sh.status,
        dbFileMb: sh.dbFileMb,
        warnCount: sh.warnCount,
        criticalCount: sh.criticalCount,
        topSizeMb: sh.topSizeMb,
        oversizedToolCount: sh.oversizedToolCount,
        estReclaimableMb: sh.estReclaimableMb,
      };
    }
  } catch { sessionHealth = null; }
  return {
    ok: true,
    configured,
    enabledRuleCount: enabledRuleIds.length,
    totalRuleCount: RULE_CATALOG.length,
    enabledRuleIds,
    enabledRuleLabels: formatRuleLabels(enabledRuleIds),
    protectedCount: protectedFiles.length,
    protectedFiles,
    teamCount: Object.keys(cfgObj.teams || {}).length,
    directoryOverrideCount: Object.keys(cfgObj.directories || {}).length,
    guardExists: fs.existsSync(guardPath),
    guardPath,
    cursorHookReady: checkHookConfigured(cursorPath, 'team-roles-guard.py'),
    antigravityHookReady: checkHookConfigured(defaultAntigravityConfigHooksPath(opts), 'team-roles-guard.py') || checkHookConfigured(agyPath, 'team-roles-guard.py'),
    aionUiConnected: aionuiAdapter.isAionUiAvailable(opts),
    sessionHealth,
    updatedAt: cfgObj.updatedAt || '',
  };
}

function saveTeamConfig(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  let teamId = String(incoming.teamId || incoming.id || '').trim();

  if (!teamId && incoming.name && incoming.workspace) {
    const wsKey = normalizePathKey(incoming.workspace);
    const match = (snapshot.teams || []).find(
      (t) => t.name === String(incoming.name).trim() && normalizePathKey(t.workspace) === wsKey,
    );
    if (match) teamId = match.id;
  }

  const prevSavedTeam = (teamId && cfgObj.teams && cfgObj.teams[teamId]) ? cfgObj.teams[teamId] : null;
  const entry = normalizeTeamEntry({
    id: teamId || '__draft__',
    name: incoming.name || '',
    workspace: incoming.workspace || '',
    inheritRules: incoming.inheritRules === true || incoming.rules === null,
    rules: incoming.rules,
    protectedFiles: incoming.protectedFiles,
    members: incoming.members,
    preWorkCouncil: incoming.preWorkCouncil !== undefined
      ? incoming.preWorkCouncil
      : (prevSavedTeam ? prevSavedTeam.preWorkCouncil : undefined),
  }, teamId || '__draft__');

  if (!teamId) {
    cfgObj.pendingDraft = entry;
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, isDraft: true, config: savedCfg, sync: null };
  }

  const snapTeam = (snapshot.teams || []).find((t) => t.id === teamId);
  if (snapTeam) {
    if (!entry.workspace && snapTeam.workspace) {
      entry.workspace = snapTeam.workspace;
      entry.workspaceKey = normalizePathKey(snapTeam.workspace);
    }
    if (!entry.name && snapTeam.name) entry.name = snapTeam.name;
    for (const sa of snapTeam.agents || []) {
      const aid = ensureBareId(sa.assistantId);
      if (!aid) continue;
      const existing = findMatchingMember(entry.members, aid);
      if (existing) {
        if (sa.slotId && !existing.slotId) existing.slotId = sa.slotId;
        if (sa.conversationId && !existing.conversationId) existing.conversationId = sa.conversationId;
        continue;
      }
      const isLead = sa.role === 'lead' || sa.role === 'leader' || snapTeam.leadAgentId === sa.slotId;
      entry.members.push(normalizeMemberEntry({
        slotId: sa.slotId,
        conversationId: sa.conversationId,
        assistantId: aid,
        name: sa.name,
        isLead,
      }));
    }
  }

  cfgObj.teams[teamId] = entry;
  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return { ok: true, isDraft: false, teamId, config: savedCfg, sync };
}

function bindPendingDraft(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const teamId = String((payload && (payload.teamId || payload.id)) || '').trim();
  if (!teamId) return { ok: false, error: 'MISSING_TEAM_ID' };

  const draft = cfgObj.pendingDraft;
  if (!draft) {
    return { ok: true, bound: false, reason: 'NO_PENDING_DRAFT', config: cfgObj };
  }

  const snapTeam = (snapshot.teams || []).find((t) => t.id === teamId);
  const mergedMembers = [];
  if (snapTeam && Array.isArray(snapTeam.agents)) {
    for (const sa of snapTeam.agents) {
      const aid = ensureBareId(sa.assistantId);
      const fromDraft = findMatchingMember(draft.members, aid)
        || (draft.members || []).find((m) => m.name && sa.name && m.name === sa.name);
      const isLead = sa.role === 'lead' || sa.role === 'leader' || snapTeam.leadAgentId === sa.slotId;
      mergedMembers.push(normalizeMemberEntry({
        slotId: sa.slotId,
        conversationId: sa.conversationId,
        assistantId: aid,
        name: sa.name || (fromDraft && fromDraft.name) || aid,
        isLead,
        status: fromDraft ? fromDraft.status : undefined,
        memberRoles: fromDraft ? fromDraft.roles : undefined,
        memberRole: fromDraft ? fromDraft.role : undefined,
        duties: fromDraft ? fromDraft.duties : undefined,
        permissions: fromDraft ? fromDraft.permissions : undefined,
        checks: fromDraft ? fromDraft.checks : undefined,
        preferSubagent: Boolean(fromDraft && fromDraft.preferSubagent === true),
      }));
    }
  } else {
    mergedMembers.push(...(draft.members || []));
  }

  cfgObj.teams[teamId] = normalizeTeamEntry({
    id: teamId,
    name: (snapTeam && snapTeam.name) || draft.name || '',
    workspace: (snapTeam && snapTeam.workspace) || draft.workspace || '',
    inheritRules: draft.inheritRules === true || draft.rules === null,
    rules: draft.rules,
    protectedFiles: draft.protectedFiles,
    members: mergedMembers,
    preWorkCouncil: draft.preWorkCouncil,
  }, teamId);
  cfgObj.pendingDraft = null;

  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return { ok: true, bound: true, teamId, config: savedCfg, sync };
}

function saveConversationConfig(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const convId = String(incoming.conversationId || incoming.id || '').trim();
  if (!convId) return { ok: false, error: 'MISSING_CONVERSATION_ID' };

  const snapConv = (snapshot.conversations || []).find((c) => c.id === convId);
  const entry = normalizeConversationEntry({
    id: convId,
    name: incoming.name || (snapConv && snapConv.name) || '',
    workspace: incoming.workspace || (snapConv && snapConv.workspace) || '',
    assistantId: incoming.assistantId || (snapConv && snapConv.assistantId) || '',
    backend: incoming.backend || (snapConv && snapConv.backend) || '',
    inheritRules: incoming.inheritRules === true || incoming.rules === null,
    rules: incoming.rules,
    protectedFiles: incoming.protectedFiles,
    status: incoming.status,
    memberRoles: incoming.memberRoles || incoming.roles,
    memberRole: incoming.memberRole || incoming.role,
    duties: incoming.duties,
    permissions: incoming.permissions,
    checks: incoming.checks,
    preferSubagent: incoming.preferSubagent === true,
  }, convId);

  if (!cfgObj.conversations || typeof cfgObj.conversations !== 'object') cfgObj.conversations = {};
  cfgObj.conversations[convId] = entry;
  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return { ok: true, conversationId: convId, config: savedCfg, sync };
}

function saveGlobalConfig(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  if (incoming.globalDefaults && typeof incoming.globalDefaults === 'object') {
    const prevGd = cfgObj.globalDefaults || {};
    cfgObj.globalDefaults = {
      rules: incoming.globalDefaults.rules !== undefined
        ? normalizeRuleList(incoming.globalDefaults.rules, prevGd.rules)
        : normalizeRuleList(prevGd.rules, ['zh', 'report']),
      protectedFiles: incoming.globalDefaults.protectedFiles !== undefined
        ? normalizeProtectedFiles(incoming.globalDefaults.protectedFiles)
        : normalizeProtectedFiles(prevGd.protectedFiles),
      inputPrefs: incoming.globalDefaults.inputPrefs !== undefined
        ? normalizeInputPrefs(incoming.globalDefaults.inputPrefs)
        : normalizeInputPrefs(prevGd.inputPrefs),
      autoCompact: incoming.globalDefaults.autoCompact !== undefined
        ? normalizeAutoCompact(incoming.globalDefaults.autoCompact)
        : normalizeAutoCompact(prevGd.autoCompact),
    };
  }
  if (Array.isArray(incoming.customPresets)) {
    cfgObj.customPresets = incoming.customPresets;
  }
  if (incoming.directories && typeof incoming.directories === 'object') {
    cfgObj.directories = incoming.directories;
  }
  const savedCfg = saveConfig(cfgObj, opts);
  const snapshot = readAionUiSnapshot(opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return { ok: true, config: savedCfg, sync };
}

function testColdStart(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const cwd = String((payload && payload.cwd) || '').trim();
  const teamId = String((payload && payload.teamId) || '').trim();
  const conversationId = String((payload && payload.conversationId) || '').trim();
  const agentId = String((payload && payload.agentId) || 'bare:vps_claude_cc_remote').trim();
  const effective = resolveEffectivePolicy({
    cwd,
    teamId,
    conversationId,
    agentId,
    config: cfgObj,
    snapshot,
  });
  const proxyReminderPreview = buildPrivacySafeProxyReminder({
    cwd,
    assistantId: agentId,
    isFirstTurn: true,
    storePath: defaultStorePath(opts),
  });
  return {
    ok: true,
    effective,
    proxyReminderPreview,
    wouldTouchRepoFiles: false,
  };
}

function syncProjectMembersToTeam(cfgObj, snapshot, entry) {
  const teamId = String(entry && entry.primaryTeamId || '').trim();
  if (!teamId) return false;
  const savedTeam = cfgObj.teams && cfgObj.teams[teamId];
  const snapTeam = (snapshot.teams || []).find((t) => t.id === teamId);
  if (!savedTeam && !snapTeam) return false;

  const existingMembers = savedTeam && Array.isArray(savedTeam.members)
    ? savedTeam.members.map((m) => normalizeMemberEntry(m)).filter(Boolean)
    : [];

  if (snapTeam && Array.isArray(snapTeam.agents)) {
    for (const sa of snapTeam.agents) {
      const aid = ensureBareId(sa.assistantId);
      if (!aid) continue;
      const existing = findMatchingMember(existingMembers, aid);
      if (existing) {
        if (sa.slotId && !existing.slotId) existing.slotId = sa.slotId;
        if (sa.conversationId && !existing.conversationId) existing.conversationId = sa.conversationId;
        continue;
      }
      const isLead = sa.role === 'lead' || sa.role === 'leader' || snapTeam.leadAgentId === sa.slotId;
      existingMembers.push(normalizeMemberEntry({
        slotId: sa.slotId,
        conversationId: sa.conversationId,
        assistantId: aid,
        name: sa.name,
        isLead,
      }));
    }
  }

  let changed = false;
  for (const pm of entry.members || []) {
    const matched = findMatchingMember(existingMembers, pm.assistantId);
    if (!matched) continue;
    const nextStatus = pm.enabled === false ? 'disabled' : (matched.status === 'disabled' ? 'active' : matched.status);
    if (matched.status !== nextStatus) {
      matched.status = nextStatus;
      if (nextStatus === 'active' && (!Array.isArray(matched.roles) || !matched.roles.length)) {
        matched.roles = defaultRolesFor(Boolean(matched.isLead));
      }
      matched.role = formatRoleSummary(matched.status, matched.roles);
      changed = true;
    }
  }

  if (!changed && savedTeam) return false;

  cfgObj.teams[teamId] = normalizeTeamEntry({
    id: teamId,
    name: (savedTeam && savedTeam.name) || (snapTeam && snapTeam.name) || entry.name,
    workspace: (savedTeam && savedTeam.workspace) || (snapTeam && snapTeam.workspace) || entry.workspace,
    inheritRules: savedTeam ? savedTeam.inheritRules : true,
    rules: savedTeam ? savedTeam.rules : null,
    protectedFiles: savedTeam ? savedTeam.protectedFiles : null,
    members: existingMembers,
  }, teamId);
  return true;
}

function saveProjectConfig(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  let projectId = String(incoming.id || incoming.projectId || '').trim();
  const isNew = !projectId;
  if (!projectId) {
    projectId = `proj_${crypto.randomBytes(4).toString('hex')}`;
  }

  const prev = cfgObj.projects[projectId];
  const mergedRaw = {
    ...(prev || {}),
    ...incoming,
    id: projectId,
    createdAt: (prev && prev.createdAt) || incoming.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (incoming.archivedTeamIds === undefined && prev && Array.isArray(prev.archivedTeamIds)) {
    mergedRaw.archivedTeamIds = prev.archivedTeamIds.slice();
  }
  if (incoming.archivedConvIds === undefined && prev && Array.isArray(prev.archivedConvIds)) {
    mergedRaw.archivedConvIds = prev.archivedConvIds.slice();
  }
  if (incoming.boundTeamIds === undefined && prev && Array.isArray(prev.boundTeamIds)) {
    mergedRaw.boundTeamIds = prev.boundTeamIds.slice();
  }
  if (incoming.boundConvIds === undefined && prev && Array.isArray(prev.boundConvIds)) {
    mergedRaw.boundConvIds = prev.boundConvIds.slice();
  }
  if (incoming.archived === undefined && prev) {
    mergedRaw.archived = prev.archived === true;
  }
  if (incoming.pinned === undefined && prev) {
    mergedRaw.pinned = prev.pinned === true;
  }
  if (incoming.color === undefined && prev && prev.color) {
    mergedRaw.color = prev.color;
  }

  const entry = normalizeProjectEntry(mergedRaw, projectId);
  if (!entry) return { ok: false, error: 'INVALID_PROJECT' };

  cfgObj.projects[projectId] = entry;
  const teamSynced = syncProjectMembersToTeam(cfgObj, snapshot, entry);
  const savedCfg = saveConfig(cfgObj, opts);
  const sync = teamSynced ? syncRulesToTargets(savedCfg, { ...opts, snapshot }) : null;
  return { ok: true, isNew, projectId, project: entry, config: savedCfg, sync };
}

function deleteProjectConfig(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const projectId = String(incoming.id || incoming.projectId || '').trim();
  if (!projectId) return { ok: false, error: 'MISSING_PROJECT_ID' };
  const existed = Object.prototype.hasOwnProperty.call(cfgObj.projects, projectId);
  if (existed) {
    delete cfgObj.projects[projectId];
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, removed: true, projectId, config: savedCfg };
  }
  return { ok: true, removed: false, projectId, config: cfgObj };
}

function bootstrapProjectsFromSnapshot(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const iconLookup = buildAgentIconLookup(snapshot);
  const teams = Array.isArray(snapshot.teams) ? snapshot.teams : [];
  const byWs = new Map();

  for (const t of teams) {
    const ws = String(t.workspace || '').trim();
    const key = normalizePathKey(ws);
    if (!key) continue;
    if (!byWs.has(key)) byWs.set(key, []);
    byWs.get(key).push(t);
  }

  let createdCount = 0;
  let updatedCount = 0;

  for (const [wsKey, wsTeams] of byWs.entries()) {
    wsTeams.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const newestTeam = wsTeams[0];
    const existing = Object.values(cfgObj.projects || {}).find((p) => p.workspaceKey === wsKey);
    if (existing) {
      if (!existing.primaryTeamId && newestTeam) {
        existing.primaryTeamId = newestTeam.id;
        existing.updatedAt = new Date().toISOString();
        updatedCount += 1;
      }
      continue;
    }

    const memberMap = new Map();
    let defaultLeadId = '';
    for (const sa of newestTeam.agents || []) {
      const aid = ensureBareId(sa.assistantId);
      if (!aid) continue;
      const isLead = sa.role === 'lead' || sa.role === 'leader' || newestTeam.leadAgentId === sa.slotId;
      if (isLead) defaultLeadId = aid;
      const savedTeam = cfgObj.teams && cfgObj.teams[newestTeam.id];
      const savedM = savedTeam ? findMatchingMember(savedTeam.members || [], aid) : null;
      memberMap.set(aid, {
        assistantId: aid,
        name: sa.name || aid,
        backend: sa.backend || '',
        model: sa.model || 'default',
        isLead,
        enabled: !(savedM && savedM.status === 'disabled'),
      });
    }

    const id = `proj_${crypto.createHash('md5').update(wsKey).digest('hex').slice(0, 8)}`;
    const workspace = newestTeam.workspace || '';
    const entry = normalizeProjectEntry({
      id,
      name: (workspace ? path.basename(workspace) : '') || newestTeam.name || '默认项目',
      workspace,
      defaultLeadId,
      members: Array.from(memberMap.values()).map((m) => ({
        ...m,
        icon: lookupAgentIcon(iconLookup, m.assistantId, m.backend),
      })),
      primaryTeamId: newestTeam.id,
      archivedTeamIds: wsTeams.slice(1).map((t) => t.id),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }, id);

    if (entry) {
      cfgObj.projects[entry.id] = entry;
      createdCount += 1;
    }
  }

  const savedCfg = (createdCount > 0 || updatedCount > 0) ? saveConfig(cfgObj, opts) : cfgObj;
  return {
    ok: true,
    createdCount,
    updatedCount,
    projects: Object.values(savedCfg.projects || {}),
    config: savedCfg,
  };
}

function recordTeamHandover(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const newTeamId = String(incoming.newTeamId || '').trim();
  const oldTeamId = String(incoming.oldTeamId || '').trim();
  if (!newTeamId) return { ok: false, error: 'MISSING_NEW_TEAM_ID' };

  const newLeadId = ensureBareId(incoming.newLeadId || '');
  let projectId = String(incoming.projectId || '').trim();
  const ws = String(incoming.workspace || '').trim();
  const wsKey = normalizePathKey(ws);

  if (!projectId && wsKey) {
    const byWs = Object.values(cfgObj.projects || {}).find((p) => p.workspaceKey === wsKey);
    if (byWs) projectId = byWs.id;
  }
  if (!projectId && oldTeamId) {
    const byTeam = Object.values(cfgObj.projects || {}).find(
      (p) => p.primaryTeamId === oldTeamId || (p.archivedTeamIds || []).includes(oldTeamId),
    );
    if (byTeam) projectId = byTeam.id;
  }
  if (!projectId) {
    projectId = `proj_${crypto.randomBytes(4).toString('hex')}`;
  }

  const snapNewTeam = (snapshot.teams || []).find((t) => t.id === newTeamId);
  const oldTeamCfg = (oldTeamId && cfgObj.teams && cfgObj.teams[oldTeamId]) || null;
  const oldSnapTeam = (oldTeamId && (snapshot.teams || []).find((t) => t.id === oldTeamId)) || null;
  const prevProj = cfgObj.projects[projectId];

  const archSet = new Set(prevProj ? (prevProj.archivedTeamIds || []) : []);
  if (incoming.archiveOld !== false && oldTeamId && oldTeamId !== newTeamId) {
    archSet.add(oldTeamId);
  }
  archSet.delete(newTeamId);

  const nextMembers = [];
  const seenAid = new Set();
  const prevProjMembers = prevProj && Array.isArray(prevProj.members) ? prevProj.members : [];
  for (const pm of prevProjMembers) {
    const aid = ensureBareId(pm.assistantId);
    if (!aid || seenAid.has(aid)) continue;
    seenAid.add(aid);
    const isLead = newLeadId ? aid === newLeadId : pm.isLead;
    nextMembers.push({
      ...pm,
      isLead,
      enabled: isLead ? true : pm.enabled,
    });
  }

  const teamMembersForNew = [];
  const sourceAgents = (snapNewTeam && Array.isArray(snapNewTeam.agents) && snapNewTeam.agents.length)
    ? snapNewTeam.agents
    : nextMembers.filter((m) => m.enabled !== false).map((m) => ({
      slotId: '',
      assistantId: m.assistantId,
      name: m.name,
      role: m.isLead ? 'lead' : 'teammate',
    }));

  const explicitPreset = incoming.presetId
    ? findDivisionPresetById(cfgObj, incoming.presetId, 'team')
    : null;
  const sourcePreset = explicitPreset || getDefaultDivisionPreset(cfgObj, 'team');

  for (const sa of sourceAgents) {
    const aid = ensureBareId(sa.assistantId);
    if (!aid) continue;
    const isLead = newLeadId
      ? aid === newLeadId
      : (sa.role === 'lead' || sa.role === 'leader' || (snapNewTeam && snapNewTeam.leadAgentId === sa.slotId));
    if (!seenAid.has(aid)) {
      seenAid.add(aid);
      nextMembers.push({
        assistantId: aid,
        name: sa.name || aid,
        backend: sa.backend || '',
        model: sa.model || 'default',
        isLead,
        enabled: true,
      });
    }
    const presetMember = sourcePreset
      ? matchDivisionPresetMember(sourcePreset, { assistantId: aid, name: sa.name, isLead })
      : null;
    const oldMember = oldTeamCfg ? findMatchingMember(oldTeamCfg.members || [], aid) : null;
    const chosenMember = presetMember || oldMember;
    let inheritedRoles = (chosenMember && Array.isArray(chosenMember.roles) && chosenMember.roles.length)
      ? chosenMember.roles.slice()
      : defaultRolesFor(Boolean(isLead));
    if (isLead && (!presetMember || Boolean(presetMember.isLead) !== Boolean(isLead)) && !inheritedRoles.includes('方案拍板')) {
      inheritedRoles.unshift('方案拍板');
    }
    const memberStatus = presetMember
      ? (isLead ? 'active' : (presetMember.status || 'active'))
      : 'active';
    teamMembersForNew.push(normalizeMemberEntry({
      slotId: sa.slotId || '',
      assistantId: aid,
      name: sa.name || (chosenMember && chosenMember.name) || aid,
      isLead,
      status: memberStatus,
      roles: inheritedRoles,
      duties: chosenMember ? chosenMember.duties : undefined,
      permissions: chosenMember ? chosenMember.permissions : undefined,
      checks: chosenMember ? normalizeChecksForRole(chosenMember.checks, Boolean(isLead), false) : undefined,
      preferSubagent: Boolean(chosenMember && chosenMember.preferSubagent === true),
    }));
  }

  const effectiveWorkspace = ws
    || (snapNewTeam && snapNewTeam.workspace)
    || (oldTeamCfg && oldTeamCfg.workspace)
    || (oldSnapTeam && oldSnapTeam.workspace)
    || (prevProj && prevProj.workspace)
    || '';
  const effectiveName = String(incoming.name || (prevProj && prevProj.name) || (effectiveWorkspace ? path.basename(effectiveWorkspace) : '') || '默认项目').trim();

  cfgObj.projects[projectId] = normalizeProjectEntry({
    id: projectId,
    name: effectiveName,
    workspace: effectiveWorkspace,
    defaultLeadId: newLeadId || (prevProj && prevProj.defaultLeadId) || '',
    members: nextMembers,
    primaryTeamId: newTeamId,
    archivedTeamIds: Array.from(archSet),
    createdAt: (prevProj && prevProj.createdAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, projectId);

  cfgObj.teams[newTeamId] = normalizeTeamEntry({
    id: newTeamId,
    name: String((snapNewTeam && snapNewTeam.name) || incoming.teamName || effectiveName).trim(),
    workspace: effectiveWorkspace,
    inheritRules: oldTeamCfg ? oldTeamCfg.inheritRules : true,
    rules: oldTeamCfg ? oldTeamCfg.rules : null,
    protectedFiles: oldTeamCfg ? oldTeamCfg.protectedFiles : null,
    preWorkCouncil: incoming.preWorkCouncil
      || (sourcePreset && sourcePreset.preWorkCouncil)
      || (oldTeamCfg && oldTeamCfg.preWorkCouncil)
      || undefined,
    members: teamMembersForNew,
  }, newTeamId);

  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return {
    ok: true,
    projectId,
    oldTeamId,
    newTeamId,
    project: savedCfg.projects[projectId],
    config: savedCfg,
    sync,
  };
}

/**
 * 原地将指定团队的队长切换给队内另一启用成员，100% 保留原有聊天记录与置顶状态。
 */
function swapTeamLeaderInPlace(payload = {}, opts = {}) {
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const teamId = String(incoming.teamId || '').trim();
  const newLeadSlotId = String(incoming.newLeadSlotId || incoming.slotId || '').trim();
  const newLeadAssistantId = String(incoming.newLeadAssistantId || incoming.assistantId || '').trim();
  if (!teamId || (!newLeadSlotId && !stripBarePrefix(newLeadAssistantId))) {
    return { ok: false, error: 'INVALID_PARAMS' };
  }

  const cfgObj = loadConfig(opts);
  const targetBare = stripBarePrefix(newLeadAssistantId);
  const existingTeam = cfgObj.teams && cfgObj.teams[teamId];
  if (existingTeam && Array.isArray(existingTeam.members)) {
    const matchedMember = existingTeam.members.find((m) => (
      (newLeadSlotId && String(m.slotId || '').trim() === newLeadSlotId)
      || (targetBare && stripBarePrefix(m.assistantId) === targetBare)
    ));
    if (matchedMember && matchedMember.status === 'disabled') {
      return { ok: false, error: 'TARGET_MEMBER_DISABLED' };
    }
  }

  const dbRes = swapAionUiTeamLeaderInDb({
    teamId,
    newLeadSlotId,
    newLeadAssistantId,
    dbPath: opts.dbPath || opts.aionUiDbPath,
    aionUiDbPath: opts.aionUiDbPath,
    appDataDir: opts.appDataDir,
    homedir: opts.homedir,
  });
  if (!dbRes || !dbRes.ok) {
    return { ok: false, error: (dbRes && dbRes.error) || 'SWAP_DB_FAILED' };
  }

  const resolvedLeadSlotId = String(dbRes.newLeadSlotId || '');
  const resolvedLeadBare = stripBarePrefix(dbRes.newLeadAssistantId || newLeadAssistantId);
  const prevMembers = existingTeam && Array.isArray(existingTeam.members) ? existingTeam.members : [];
  const nextTeamMembers = [];
  for (const ag of (dbRes.agents || [])) {
    const slotId = String(ag.slot_id || '').trim();
    const aid = ensureBareId(ag.assistant_id || ag.assistantId || '');
    const isLead = slotId ? slotId === resolvedLeadSlotId : (stripBarePrefix(aid) === resolvedLeadBare);
    const oldMem = prevMembers.find((m) => (
      (slotId && String(m.slotId || '').trim() === slotId)
      || stripBarePrefix(m.assistantId) === stripBarePrefix(aid)
    )) || findMatchingMember(prevMembers, aid);

    let nextRoles;
    if (oldMem && Array.isArray(oldMem.roles) && oldMem.roles.length) {
      nextRoles = oldMem.roles.slice();
      if (isLead && !nextRoles.includes('方案拍板')) nextRoles.unshift('方案拍板');
    } else {
      nextRoles = defaultRolesFor(Boolean(isLead));
    }

    nextTeamMembers.push(normalizeMemberEntry({
      ...(oldMem || {}),
      slotId,
      conversationId: String(ag.conversation_id || (oldMem && oldMem.conversationId) || '').trim(),
      assistantId: aid,
      name: String(ag.name || (oldMem && oldMem.name) || aid).trim(),
      isLead,
      status: isLead ? 'active' : ((oldMem && oldMem.status) || 'active'),
      roles: nextRoles,
      duties: oldMem ? oldMem.duties : undefined,
      permissions: oldMem ? oldMem.permissions : undefined,
      checks: oldMem ? oldMem.checks : undefined,
      preferSubagent: Boolean(oldMem && oldMem.preferSubagent === true),
    }));
  }

  const baseTeam = existingTeam || {
    id: teamId,
    name: dbRes.teamName || teamId,
    workspace: '',
    inheritRules: true,
    rules: null,
    protectedFiles: null,
  };
  cfgObj.teams[teamId] = normalizeTeamEntry({
    ...baseTeam,
    name: dbRes.teamName || baseTeam.name || teamId,
    members: nextTeamMembers,
  }, teamId);

  const postSnapshot = readAionUiSnapshot(opts);
  const teamWsKey = normalizePathKey(
    cfgObj.teams[teamId].workspace
    || ((postSnapshot.teams || []).find((t) => t.id === teamId) || {}).workspace
    || '',
  );
  if (resolvedLeadBare) {
    for (const pKey of Object.keys(cfgObj.projects || {})) {
      const proj = cfgObj.projects[pKey];
      if (!proj) continue;
      const matchesProj = proj.primaryTeamId === teamId
        || (teamWsKey && proj.workspaceKey && proj.workspaceKey === teamWsKey && !(proj.archivedTeamIds || []).includes(teamId));
      if (!matchesProj) continue;
      const projMembers = Array.isArray(proj.members) ? proj.members.map((pm) => {
        const isL = stripBarePrefix(pm.assistantId) === resolvedLeadBare;
        return {
          ...pm,
          isLead: isL,
          enabled: isL ? true : pm.enabled,
        };
      }) : [];
      if (!projMembers.some((pm) => stripBarePrefix(pm.assistantId) === resolvedLeadBare)) {
        const leadMeta = nextTeamMembers.find((m) => m.isLead);
        projMembers.unshift({
          assistantId: ensureBareId(resolvedLeadBare),
          name: (leadMeta && leadMeta.name) || resolvedLeadBare,
          backend: '',
          model: 'default',
          isLead: true,
          enabled: true,
        });
      }
      cfgObj.projects[pKey] = normalizeProjectEntry({
        ...proj,
        defaultLeadId: ensureBareId(resolvedLeadBare),
        members: projMembers,
        updatedAt: new Date().toISOString(),
      }, pKey);
    }
  }

  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot: postSnapshot });
  return {
    ok: true,
    teamId,
    teamName: dbRes.teamName || baseTeam.name || teamId,
    oldLeadSlotId: dbRes.oldLeadSlotId || '',
    newLeadSlotId: resolvedLeadSlotId,
    newLeadAssistantId: ensureBareId(dbRes.newLeadAssistantId || resolvedLeadBare),
    config: savedCfg,
    sync,
  };
}

function renameAgentInPlace(payload = {}, opts = {}) {
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const bareId = stripBarePrefix(incoming.agentId || incoming.assistantId || '');
  const trimmedName = String(incoming.newName || incoming.name || '').trim();
  if (!bareId || !trimmedName || trimmedName.length > 48) {
    return { ok: false, error: 'INVALID_PARAMS' };
  }

  const dbRes = renameAionUiAgentInDb({
    agentId: bareId,
    assistantId: ensureBareId(bareId),
    newName: trimmedName,
    dbPath: opts.dbPath || opts.aionUiDbPath,
    aionUiDbPath: opts.aionUiDbPath,
    appDataDir: opts.appDataDir,
    homedir: opts.homedir,
  });
  if (!dbRes || !dbRes.ok) {
    return { ok: false, error: (dbRes && dbRes.error) || 'RENAME_DB_FAILED' };
  }

  const cfgObj = loadConfig(opts);
  const oldName = String(dbRes.oldName || '').trim();

  for (const tKey of Object.keys(cfgObj.teams || {})) {
    const team = cfgObj.teams[tKey];
    if (!team || !Array.isArray(team.members)) continue;
    let changed = false;
    const nextMembers = team.members.map((m) => {
      if (!m || stripBarePrefix(m.assistantId) !== bareId) return m;
      if (m.name === trimmedName) return m;
      changed = true;
      return { ...m, name: trimmedName };
    });
    if (changed) {
      cfgObj.teams[tKey] = normalizeTeamEntry({ ...team, members: nextMembers }, tKey);
    }
  }

  if (Array.isArray(cfgObj.divisionPresets)) {
    cfgObj.divisionPresets = cfgObj.divisionPresets.map((preset) => {
      if (!preset || !Array.isArray(preset.members)) return preset;
      let changed = false;
      const nextMembers = preset.members.map((m) => {
        if (!m || stripBarePrefix(m.assistantId) !== bareId) return m;
        if (m.name === trimmedName) return m;
        changed = true;
        return { ...m, name: trimmedName };
      });
      return changed ? normalizeDivisionPreset({ ...preset, members: nextMembers }) : preset;
    });
  }

  for (const cKey of Object.keys(cfgObj.conversations || {})) {
    const conv = cfgObj.conversations[cKey];
    if (!conv || stripBarePrefix(conv.assistantId) !== bareId) continue;
    if (oldName && conv.name === oldName) {
      cfgObj.conversations[cKey] = normalizeConversationEntry({ ...conv, name: trimmedName }, cKey);
    }
  }

  for (const pKey of Object.keys(cfgObj.projects || {})) {
    const proj = cfgObj.projects[pKey];
    if (!proj || !Array.isArray(proj.members)) continue;
    let changed = false;
    const nextMembers = proj.members.map((pm) => {
      if (!pm || stripBarePrefix(pm.assistantId) !== bareId) return pm;
      if (pm.name === trimmedName) return pm;
      changed = true;
      return { ...pm, name: trimmedName };
    });
    if (changed) {
      cfgObj.projects[pKey] = normalizeProjectEntry({ ...proj, members: nextMembers }, pKey);
    }
  }

  const savedCfg = saveConfig(cfgObj, opts);
  const sync = syncRulesToTargets(savedCfg, opts);
  const state = getState({ ...opts, config: savedCfg });
  return {
    ok: true,
    ...dbRes,
    config: savedCfg,
    sync,
    state,
  };
}

function findProjectForItem(cfgObj, snapshot, kind, itemId, projectId) {
  if (projectId && cfgObj.projects[projectId]) return cfgObj.projects[projectId];
  const allProjects = Object.values(cfgObj.projects || {});
  if (kind === 'team') {
    const direct = allProjects.find(
      (p) => p.primaryTeamId === itemId || (p.archivedTeamIds || []).includes(itemId),
    );
    if (direct) return direct;
    const tObj = (snapshot.teams || []).find((t) => t.id === itemId) || (cfgObj.teams && cfgObj.teams[itemId]);
    const wsKey = tObj ? normalizePathKey(tObj.workspace) : '';
    if (wsKey) return allProjects.find((p) => p.workspaceKey === wsKey) || null;
  } else if (kind === 'conversation') {
    const direct = allProjects.find((p) => (p.archivedConvIds || []).includes(itemId));
    if (direct) return direct;
    const cObj = (snapshot.conversations || []).find((c) => c.id === itemId)
      || (cfgObj.conversations && cfgObj.conversations[itemId]);
    const wsKey = cObj ? normalizePathKey(cObj.workspace) : '';
    if (wsKey) return allProjects.find((p) => p.workspaceKey === wsKey) || null;
  }
  return null;
}

function pickNextPrimaryTeam(proj, cfgObj, snapshot, excludedTeamId) {
  const archSet = new Set([...(cfgObj.archivedTeamIds || []), ...(proj.archivedTeamIds || [])]);
  if (excludedTeamId) archSet.add(excludedTeamId);
  const snapTeams = Array.isArray(snapshot && snapshot.teams) ? snapshot.teams : [];
  for (const t of snapTeams) {
    if (archSet.has(t.id)) continue;
    if (proj.workspaceKey && normalizePathKey(t.workspace) === proj.workspaceKey) return t.id;
  }
  for (const t of Object.values(cfgObj.teams || {})) {
    if (archSet.has(t.id)) continue;
    if (proj.workspaceKey && normalizePathKey(t.workspace) === proj.workspaceKey) return t.id;
  }
  return '';
}

function setItemArchiveState(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const kind = String(incoming.kind || '').trim();
  const id = String(incoming.id || incoming.itemId || '').trim();
  const archived = incoming.archived !== false;
  if (!id) return { ok: false, error: 'MISSING_ID' };

  if (kind === 'project') {
    const proj = cfgObj.projects[id];
    if (!proj) return { ok: false, error: 'PROJECT_NOT_FOUND' };
    proj.archived = archived;
    proj.updatedAt = new Date().toISOString();
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, archived, project: proj, config: savedCfg };
  }

  const proj = findProjectForItem(cfgObj, snapshot, kind, id, incoming.projectId);
  if (kind === 'team') {
    if (archived) {
      cfgObj.archivedTeamIds = normalizeIdArray([...(cfgObj.archivedTeamIds || []), id]);
      if (proj) {
        proj.archivedTeamIds = normalizeIdArray([...(proj.archivedTeamIds || []), id]);
        if (proj.primaryTeamId === id) {
          proj.primaryTeamId = pickNextPrimaryTeam(proj, cfgObj, snapshot, id);
        }
        proj.updatedAt = new Date().toISOString();
      }
    } else {
      cfgObj.archivedTeamIds = (cfgObj.archivedTeamIds || []).filter((x) => x !== id);
      for (const p of Object.values(cfgObj.projects || {})) {
        if ((p.archivedTeamIds || []).includes(id)) {
          p.archivedTeamIds = p.archivedTeamIds.filter((x) => x !== id);
          p.updatedAt = new Date().toISOString();
        }
      }
      if (proj && incoming.activateAsPrimary !== false) {
        proj.primaryTeamId = id;
        proj.updatedAt = new Date().toISOString();
      }
    }
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, archived, projectId: proj ? proj.id : '', config: savedCfg };
  }

  if (kind === 'conversation') {
    if (archived) {
      cfgObj.archivedConvIds = normalizeIdArray([...(cfgObj.archivedConvIds || []), id]);
      if (proj) {
        proj.archivedConvIds = normalizeIdArray([...(proj.archivedConvIds || []), id]);
        proj.updatedAt = new Date().toISOString();
      }
    } else {
      cfgObj.archivedConvIds = (cfgObj.archivedConvIds || []).filter((x) => x !== id);
      for (const p of Object.values(cfgObj.projects || {})) {
        if ((p.archivedConvIds || []).includes(id)) {
          p.archivedConvIds = p.archivedConvIds.filter((x) => x !== id);
          p.updatedAt = new Date().toISOString();
        }
      }
    }
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, archived, projectId: proj ? proj.id : '', config: savedCfg };
  }

  return { ok: false, error: 'UNSUPPORTED_KIND' };
}

function cleanupDeletedItem(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const kind = String(incoming.kind || '').trim();
  const id = String(incoming.id || incoming.itemId || '').trim();
  if (!id) return { ok: false, error: 'MISSING_ID' };

  if (kind === 'team') {
    if (cfgObj.teams && cfgObj.teams[id]) delete cfgObj.teams[id];
    cfgObj.archivedTeamIds = (cfgObj.archivedTeamIds || []).filter((x) => x !== id);
    cfgObj.pinnedTeamIds = (cfgObj.pinnedTeamIds || []).filter((x) => x !== id);
    for (const p of Object.values(cfgObj.projects || {})) {
      let touched = false;
      if ((p.archivedTeamIds || []).includes(id)) {
        p.archivedTeamIds = p.archivedTeamIds.filter((x) => x !== id);
        touched = true;
      }
      if ((p.boundTeamIds || []).includes(id)) {
        p.boundTeamIds = p.boundTeamIds.filter((x) => x !== id);
        touched = true;
      }
      if (p.primaryTeamId === id) {
        p.primaryTeamId = pickNextPrimaryTeam(p, cfgObj, snapshot, id);
        touched = true;
      }
      if (touched) p.updatedAt = new Date().toISOString();
    }
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, config: savedCfg };
  }

  if (kind === 'conversation') {
    if (cfgObj.conversations && cfgObj.conversations[id]) delete cfgObj.conversations[id];
    cfgObj.archivedConvIds = (cfgObj.archivedConvIds || []).filter((x) => x !== id);
    cfgObj.pinnedConvIds = (cfgObj.pinnedConvIds || []).filter((x) => x !== id);
    for (const p of Object.values(cfgObj.projects || {})) {
      let touched = false;
      if ((p.archivedConvIds || []).includes(id)) {
        p.archivedConvIds = p.archivedConvIds.filter((x) => x !== id);
        touched = true;
      }
      if ((p.boundConvIds || []).includes(id)) {
        p.boundConvIds = p.boundConvIds.filter((x) => x !== id);
        touched = true;
      }
      if (touched) p.updatedAt = new Date().toISOString();
    }
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, config: savedCfg };
  }

  return { ok: false, error: 'UNSUPPORTED_KIND' };
}

function setItemPinState(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const kind = String(incoming.kind || '').trim();
  const id = String(incoming.id || incoming.itemId || '').trim();
  const pinned = incoming.pinned !== false;
  if (!id) return { ok: false, error: 'MISSING_ID' };

  if (kind === 'project') {
    const proj = cfgObj.projects[id];
    if (!proj) return { ok: false, error: 'PROJECT_NOT_FOUND' };
    proj.pinned = pinned;
    proj.updatedAt = new Date().toISOString();
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, pinned, project: proj, config: savedCfg };
  }
  if (kind === 'team') {
    cfgObj.pinnedTeamIds = pinned
      ? normalizeIdArray([...(cfgObj.pinnedTeamIds || []), id])
      : (cfgObj.pinnedTeamIds || []).filter((x) => x !== id);
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, pinned, config: savedCfg };
  }
  if (kind === 'conversation') {
    cfgObj.pinnedConvIds = pinned
      ? normalizeIdArray([...(cfgObj.pinnedConvIds || []), id])
      : (cfgObj.pinnedConvIds || []).filter((x) => x !== id);
    const savedCfg = saveConfig(cfgObj, opts);
    return { ok: true, kind, id, pinned, config: savedCfg };
  }
  return { ok: false, error: 'UNSUPPORTED_KIND' };
}

function moveItemToProject(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const snapshot = readAionUiSnapshot(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const kind = String(incoming.kind || '').trim();
  const id = String(incoming.id || incoming.itemId || '').trim();
  const targetProjectId = String(incoming.projectId || '').trim();
  if (!id) return { ok: false, error: 'MISSING_ID' };
  if (kind !== 'team' && kind !== 'conversation') return { ok: false, error: 'UNSUPPORTED_KIND' };
  if (targetProjectId && !cfgObj.projects[targetProjectId]) {
    return { ok: false, error: 'PROJECT_NOT_FOUND' };
  }

  const nowIso = new Date().toISOString();
  for (const p of Object.values(cfgObj.projects || {})) {
    if (p.id === targetProjectId) continue;
    if (kind === 'team') {
      p.boundTeamIds = (p.boundTeamIds || []).filter((x) => x !== id);
      p.archivedTeamIds = (p.archivedTeamIds || []).filter((x) => x !== id);
      if (p.primaryTeamId === id) {
        p.primaryTeamId = pickNextPrimaryTeam(p, cfgObj, snapshot, id);
      }
    } else {
      p.boundConvIds = (p.boundConvIds || []).filter((x) => x !== id);
      p.archivedConvIds = (p.archivedConvIds || []).filter((x) => x !== id);
    }
    p.updatedAt = nowIso;
  }

  if (targetProjectId) {
    const dest = cfgObj.projects[targetProjectId];
    if (kind === 'team') {
      dest.boundTeamIds = normalizeIdArray([...(dest.boundTeamIds || []), id]);
      if ((cfgObj.archivedTeamIds || []).includes(id)) {
        dest.archivedTeamIds = normalizeIdArray([...(dest.archivedTeamIds || []), id]);
      } else if (!dest.primaryTeamId) {
        dest.primaryTeamId = id;
      }
    } else {
      dest.boundConvIds = normalizeIdArray([...(dest.boundConvIds || []), id]);
      if ((cfgObj.archivedConvIds || []).includes(id)) {
        dest.archivedConvIds = normalizeIdArray([...(dest.archivedConvIds || []), id]);
      }
    }
    dest.updatedAt = nowIso;
  }

  const savedCfg = saveConfig(cfgObj, opts);
  return { ok: true, kind, id, projectId: targetProjectId, config: savedCfg };
}

function searchDialogs(payload = {}, opts = {}) {
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const q = String(incoming.q || incoming.keyword || '').trim();
  const scopeRaw = String(incoming.scope || 'all').trim().toLowerCase();
  const scope = (scopeRaw === 'active' || scopeRaw === 'archived') ? scopeRaw : 'all';
  const filterProjectId = String(incoming.projectId || '').trim();
  const limit = Math.min(Math.max(Number(incoming.limit) || 30, 1), 80);
  if (!q) return { ok: true, query: '', scope, projectId: filterProjectId, total: 0, items: [] };

  const st = getState(opts);
  const snap = st.snapshot || {};
  const projects = snap.projects || [];
  const teams = snap.teams || [];
  const conversations = snap.conversations || [];
  const archTeamSet = new Set(snap.archivedTeamIds || []);
  const archConvSet = new Set(snap.archivedConvIds || []);
  const qLow = q.toLowerCase();

  const teamToProj = new Map();
  const convToProj = new Map();
  const wsToProj = new Map();
  for (const p of projects) {
    if (p.workspaceKey) wsToProj.set(p.workspaceKey, p);
    for (const tid of (p.teamIds || [])) teamToProj.set(tid, p);
    for (const cid of (p.convIds || [])) convToProj.set(cid, p);
  }

  const byKey = new Map();
  const putItem = (item) => {
    const key = `${item.kind}:${item.id}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
      return;
    }
    if (!prev.snippet && item.snippet) prev.snippet = item.snippet;
    if (prev.matchType === 'message' && item.matchType !== 'message') {
      prev.matchType = item.matchType;
    }
    if (!prev.projectId && item.projectId) {
      prev.projectId = item.projectId;
      prev.projectName = item.projectName;
    }
  };

  for (const p of projects) {
    const titleHit = String(p.name || '').toLowerCase().includes(qLow)
      || String(p.workspace || '').toLowerCase().includes(qLow);
    const memberHit = (p.members || []).some((m) => String(m.name || m.assistantId || '').toLowerCase().includes(qLow));
    if (titleHit || memberHit) {
      putItem({
        kind: 'project',
        id: p.id,
        title: p.name || '未命名项目',
        workspace: p.workspace || '',
        projectId: p.id,
        projectName: p.name || '',
        archived: Boolean(p.archived),
        matchType: titleHit ? 'title' : 'member',
        snippet: p.workspace || '',
        updatedAt: Date.parse(p.updatedAt || '') || 0,
      });
    }
  }

  for (const t of teams) {
    const proj = teamToProj.get(t.id) || (t.workspace ? wsToProj.get(normalizePathKey(t.workspace)) : null) || null;
    const isArch = archTeamSet.has(t.id) || Boolean(proj && proj.archived);
    const titleHit = String(t.name || '').toLowerCase().includes(qLow)
      || String(t.workspace || '').toLowerCase().includes(qLow);
    const memberHit = (t.members || []).some((m) => String(m.name || m.assistantId || '').toLowerCase().includes(qLow));
    if (titleHit || memberHit) {
      putItem({
        kind: 'team',
        id: t.id,
        title: t.name || '团队会话',
        workspace: t.workspace || '',
        projectId: proj ? proj.id : '',
        projectName: proj ? proj.name : '',
        archived: isArch,
        matchType: titleHit ? 'title' : 'member',
        snippet: memberHit && !titleHit
          ? `成员匹配：${(t.members || []).filter((m) => String(m.name || '').toLowerCase().includes(qLow)).map((m) => m.name).join('、')}`
          : '',
        updatedAt: Date.parse(t.updatedAt || '') || Number(t.updatedAt || 0),
      });
    }
  }

  for (const c of conversations) {
    const proj = convToProj.get(c.id) || (c.workspace ? wsToProj.get(normalizePathKey(c.workspace)) : null) || null;
    const isArch = archConvSet.has(c.id) || Boolean(proj && proj.archived);
    const titleHit = String(c.name || '').toLowerCase().includes(qLow)
      || String(c.workspace || '').toLowerCase().includes(qLow);
    if (titleHit) {
      putItem({
        kind: 'conversation',
        id: c.id,
        title: c.name || '单聊对话',
        workspace: c.workspace || '',
        projectId: proj ? proj.id : '',
        projectName: proj ? proj.name : '',
        archived: isArch,
        matchType: 'title',
        snippet: '',
        updatedAt: Date.parse(c.updatedAt || '') || Number(c.updatedAt || 0),
      });
    }
  }

  const msgRes = aionuiAdapter.searchAionUiMessages({ ...opts, keyword: q, limit });
  if (msgRes && Array.isArray(msgRes.items)) {
    for (const mi of msgRes.items) {
      const proj = (mi.kind === 'team' ? teamToProj.get(mi.id) : convToProj.get(mi.id))
        || (mi.workspace ? wsToProj.get(normalizePathKey(mi.workspace)) : null)
        || null;
      const isArch = (mi.kind === 'team' ? archTeamSet.has(mi.id) : archConvSet.has(mi.id))
        || Boolean(proj && proj.archived);
      putItem({
        kind: mi.kind,
        id: mi.id,
        title: mi.title || '对话',
        workspace: mi.workspace || '',
        projectId: proj ? proj.id : '',
        projectName: proj ? proj.name : '',
        archived: isArch,
        matchType: 'message',
        snippet: mi.memberName ? `${mi.memberName}：${mi.snippet}` : mi.snippet,
        updatedAt: Number(mi.updatedAt || 0),
      });
    }
  }

  const rankWeight = { title: 0, member: 1, message: 2 };
  const filtered = Array.from(byKey.values()).filter((it) => {
    if (filterProjectId && it.projectId !== filterProjectId) return false;
    if (scope === 'active') return !it.archived;
    if (scope === 'archived') return Boolean(it.archived);
    return true;
  });
  filtered.sort((a, b) => {
    const wa = rankWeight[a.matchType] ?? 9;
    const wb = rankWeight[b.matchType] ?? 9;
    if (wa !== wb) return wa - wb;
    if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });

  return {
    ok: true,
    query: q,
    scope,
    projectId: filterProjectId,
    total: filtered.length,
    items: filtered.slice(0, limit),
  };
}

const {
  normalizeDivisionPreset,
  findDivisionPresetById,
  getDefaultDivisionPreset,
  matchDivisionPresetMember,
  resolveTeamCouncilParticipants,
  formatPreWorkCouncilRule,
  saveDivisionPreset,
  deleteDivisionPreset,
  setDefaultDivisionPreset,
} = createCouncilPresetHelpers({
  normalizeMemberEntry,
  normalizeChecksForRole,
  parseAssistantIdParts,
  sanitizeSentenceForRemote,
  loadConfig,
  saveConfig,
  syncRulesToTargets,
});

module.exports = {
  RULE_CATALOG,
  ROLE_DEFS,
  ROLE_CATALOG,
  WORK_DUTY_CATALOG,
  PRE_WORK_TOPIC_CATALOG,
  MEMBER_PERMISSION_CATALOG,
  MEMBER_CHECK_CATALOG,
  MARK_START,
  MARK_END,
  BACKUP_SUFFIX,
  defaultStorePath,
  defaultGuardScriptPath,
  defaultAionUiDbPath,
  defaultAssistantRulesBase,
  defaultCursorHooksPath,
  defaultAntigravityHooksPath,
  defaultAntigravityConfigHooksPath,
  defaultConfig,
  normalizeConfig,
  normalizePreWorkCouncil,
  normalizeAutoCompact,
  defaultRolesFor,
  normalizeRoleState,
  normalizeRoleList,
  formatRoleSummary,
  loadConfig,
  saveConfig,
  readAionUiSnapshot,
  enrichTeamsWithConfig,
  resolveEffectivePolicy,
  buildRuntimeGuardPythonSource,
  detectSubagentClientKind,
  analyzePromptOrchestrationHint,
  buildMandatorySubagentPolicyLines,
  upsertMarkedBlock,
  buildAssistantRuleBlock,
  syncRulesToTargets,
  buildPrivacySafeProxyReminder,
  checkTeamMessageTargetBlocked,
  resolveTeamMemberDisabledState,
  backfillTeamMemberMetadata,
  getState,
  getSummary,
  saveTeamConfig,
  saveConversationConfig,
  saveGlobalConfig,
  saveDivisionPreset,
  deleteDivisionPreset,
  setDefaultDivisionPreset,
  matchDivisionPresetMember,
  saveProjectConfig,
  deleteProjectConfig,
  bootstrapProjectsFromSnapshot,
  recordTeamHandover,
  swapTeamLeaderInPlace,
  renameAgentInPlace,
  setItemArchiveState,
  setItemPinState,
  moveItemToProject,
  cleanupDeletedItem,
  searchDialogs,
  bindPendingDraft,
  testColdStart,
  readAionUiSessionHealth: aionuiAdapter.readAionUiSessionHealth,
  readAionUiSessionHealthAsync: aionuiAdapter.readAionUiSessionHealthAsync,
  getCachedSessionHealth: aionuiAdapter.getCachedSessionHealth,
  invalidateSessionHealthCache: aionuiAdapter.invalidateSessionHealthCache,
  readConversationEfficiency: aionuiAdapter.readConversationEfficiency,
  SESSION_HEALTH_DEFAULTS: aionuiAdapter.SESSION_HEALTH_DEFAULTS,
};
