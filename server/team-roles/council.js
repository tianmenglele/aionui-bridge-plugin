'use strict';
/**
 * Pre-work council normalization, participant resolution, rule formatting,
 * and reusable division preset management for team-roles-engine.
 */
const crypto = require('node:crypto');
const aionuiAdapter = require('../team-roles-aionui-adapter');
const modelRouting = require('../model-routing-engine');

const { ensureBareId, readAionUiSnapshot } = aionuiAdapter;

const PRE_WORK_TOPIC_CATALOG = [
  { id: 'plan', label: '方案可行性', desc: '先对齐核心实现思路、技术方案与前置约束' },
  { id: 'risks', label: '架构与回归风险', desc: '提前排查核心契约冲突、边界漏洞与潜在回归' },
  { id: 'experience', label: '视觉与交互体验', desc: '先对齐界面排版、视觉质感与操作体验标准' },
  { id: 'division', label: '分工与文件边界', desc: '明确每位参与 AI 的职责拆解与不撞车改写边界' },
  { id: 'verify', label: '验收与测试标准', desc: '事先锁定可量化的自测项、实测证据与终审条件' },
];
const VALID_PRE_WORK_TOPICS = new Set(PRE_WORK_TOPIC_CATALOG.map((t) => t.id));
const PRE_WORK_TOPIC_LABELS = new Map(PRE_WORK_TOPIC_CATALOG.map((t) => [t.id, t.label]));

function normalizePreWorkCouncil(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled === true;
  const trigRaw = String(src.trigger || '').trim().toLowerCase();
  const trigger = (trigRaw === 'always' || trigRaw === 'manual') ? trigRaw : 'complex';
  const participantIds = [];
  const seenP = new Set();
  if (Array.isArray(src.participantIds)) {
    for (const pid of src.participantIds) {
      const bare = ensureBareId(pid);
      if (bare && !seenP.has(bare)) {
        seenP.add(bare);
        participantIds.push(bare);
      }
    }
  }
  const moderatorId = src.moderatorId ? ensureBareId(src.moderatorId) : '';
  const roundsNum = Number(src.maxRounds);
  const maxRounds = Number.isFinite(roundsNum) ? Math.max(1, Math.min(3, Math.round(roundsNum))) : 2;
  let topics = [];
  const seenT = new Set();
  if (Array.isArray(src.topics)) {
    for (const tid of src.topics) {
      const s = String(tid || '').trim();
      if (VALID_PRE_WORK_TOPICS.has(s) && !seenT.has(s)) {
        seenT.add(s);
        topics.push(s);
      }
    }
  } else {
    topics = ['plan', 'risks', 'division'];
  }
  if (enabled && !topics.length) topics = ['plan', 'risks', 'division'];
  const afterRaw = String(src.afterConsensus || '').trim().toLowerCase();
  const afterConsensus = afterRaw === 'wait_user' ? 'wait_user' : 'auto_start';
  const customPrompt = String(src.customPrompt == null ? '' : src.customPrompt)
    .replace(/[\r\n\0]+/g, ' ')
    .trim()
    .slice(0, 240);
  return {
    enabled,
    trigger,
    participantIds,
    moderatorId,
    maxRounds,
    topics,
    afterConsensus,
    customPrompt,
  };
}

function createCouncilPresetHelpers(deps) {
  const {
    normalizeMemberEntry,
    normalizeChecksForRole,
    parseAssistantIdParts,
    sanitizeSentenceForRemote,
    loadConfig,
    saveConfig,
    syncRulesToTargets,
  } = deps;

function normalizeDivisionPreset(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 40);
  if (!name) return null;
  const kind = raw.kind === 'conversation' ? 'conversation' : 'team';
  const id = String(raw.id || `dp_${crypto.randomBytes(6).toString('hex')}`).trim();
  if (!id) return null;

  const rawMembers = Array.isArray(raw.members) ? raw.members : [];
  const members = [];
  for (const rm of rawMembers) {
    if (!rm || typeof rm !== 'object') continue;
    const isLead = kind === 'conversation'
      ? false
      : (rm.isLead === true || rm.role === 'lead' || rm.role === 'leader');
    const cleanInput = {
      ...rm,
      slotId: '',
      conversationId: '',
      assistantId: ensureBareId(rm.assistantId || rm.assistant_id || ''),
      isLead,
    };
    const nm = normalizeMemberEntry(cleanInput);
    if (!nm) continue;
    nm.slotId = '';
    nm.conversationId = '';
    nm.assistantId = ensureBareId(nm.assistantId);
    if (kind === 'conversation') {
      nm.isLead = false;
      nm.checks = normalizeChecksForRole(rm.checks, false, true);
      members.push(nm);
      break;
    }
    members.push(nm);
  }
  if (!members.length) return null;

  let leadAssistantId = kind === 'team' ? ensureBareId(raw.leadAssistantId || '') : '';
  if (kind === 'team' && !leadAssistantId) {
    const leadM = members.find((m) => m.isLead === true);
    if (leadM && leadM.assistantId) leadAssistantId = ensureBareId(leadM.assistantId);
  }

  return {
    id,
    name,
    kind,
    leadAssistantId,
    members,
    modelRouting: (raw.modelRouting && typeof raw.modelRouting === 'object')
      ? modelRouting.normalizeModelRoutingConfig(raw.modelRouting)
      : undefined,
    preWorkCouncil: kind === 'team' ? normalizePreWorkCouncil(raw.preWorkCouncil) : undefined,
    updatedAt: String(raw.updatedAt || ''),
  };
}

function findDivisionPresetById(cfgObj, presetId, expectedKind) {
  const pid = String(presetId || '').trim();
  if (!pid || !cfgObj || !Array.isArray(cfgObj.divisionPresets)) return null;
  return cfgObj.divisionPresets.find(
    (p) => p && p.id === pid && (!expectedKind || p.kind === expectedKind),
  ) || null;
}

function getDefaultDivisionPreset(cfgObj, kind) {
  if (!cfgObj) return null;
  const k = kind === 'conversation' ? 'conversation' : 'team';
  const pid = k === 'conversation' ? cfgObj.defaultConvPresetId : cfgObj.defaultTeamPresetId;
  return findDivisionPresetById(cfgObj, pid, k);
}

function matchDivisionPresetMember(preset, target) {
  if (!preset || !Array.isArray(preset.members) || !preset.members.length) return null;
  if (preset.kind === 'conversation') {
    return preset.members[0] || null;
  }
  const t = target && typeof target === 'object' ? target : {};
  const aid = String(t.assistantId || t.assistant_id || '').trim();
  if (aid) {
    const tp = parseAssistantIdParts(aid);
    const byAid = preset.members.find((m) => {
      if (!m || !m.assistantId) return false;
      const mp = parseAssistantIdParts(m.assistantId);
      return (tp.full && mp.full === tp.full) || (tp.bare && mp.bare === tp.bare);
    });
    if (byAid) return byAid;
  }
  const tName = String(t.name || t.assistantName || '').trim().toLowerCase();
  if (tName) {
    const byName = preset.members.find(
      (m) => m && String(m.name || '').trim().toLowerCase() === tName,
    );
    if (byName) return byName;
  }
  const targetLead = Boolean(t.isLead);
  const byRole = preset.members.find((m) => m && Boolean(m.isLead) === targetLead);
  return byRole || null;
}

function resolveTeamCouncilParticipants(members, council) {
  const cfg = normalizePreWorkCouncil(council);
  if (!cfg.enabled) return null;
  const nonDisabled = (Array.isArray(members) ? members : []).filter((m) => m && m.status !== 'disabled');
  let participants = [];
  if (cfg.participantIds.length) {
    const pidSet = new Set(cfg.participantIds.map((id) => parseAssistantIdParts(id).bare.toLowerCase()).filter(Boolean));
    participants = nonDisabled.filter((m) => {
      const b = parseAssistantIdParts(m.assistantId).bare.toLowerCase();
      return b && pidSet.has(b);
    });
  } else {
    participants = nonDisabled.filter((m) => (m.status || 'active') === 'active');
  }
  if (participants.length < 2) return null;
  let moderator = null;
  if (cfg.moderatorId) {
    const modBare = parseAssistantIdParts(cfg.moderatorId).bare.toLowerCase();
    moderator = participants.find((m) => parseAssistantIdParts(m.assistantId).bare.toLowerCase() === modBare) || null;
  }
  if (!moderator) {
    moderator = participants.find((m) => m.isLead === true) || participants[0];
  }
  return { council: cfg, participants, moderator };
}

function formatPreWorkCouncilRule({ council, members, selfMember, assistantId, privacySafe = false } = {}) {
  const resolved = resolveTeamCouncilParticipants(members, council);
  if (!resolved) return '';
  const { council: cfg, participants, moderator } = resolved;
  const selfIdParts = parseAssistantIdParts((selfMember && selfMember.assistantId) || assistantId || '');
  const selfMatch = participants.find((p) => {
    if (selfMember && p === selfMember) return true;
    const pp = parseAssistantIdParts(p.assistantId);
    return (selfIdParts.full && pp.full === selfIdParts.full) || (selfIdParts.bare && pp.bare === selfIdParts.bare);
  });
  if (!selfMatch) return '';

  const partNames = participants.map((p) => p.name || p.assistantId).filter(Boolean).join('、');
  const modName = (moderator && (moderator.name || moderator.assistantId)) || '队长';
  const trigText = cfg.trigger === 'always'
    ? '每次新任务开始改文件前'
    : (cfg.trigger === 'manual'
      ? '指令中出现【发起开工前会商】时'
      : '复杂功能、跨模块改造、核心架构调整或视觉界面重构开工前（单模块不碰核心/受保护文件的轻小改可直接开工）');
  const topicText = cfg.topics.map((tid) => PRE_WORK_TOPIC_LABELS.get(tid) || tid).join('、') || '方案可行性、架构与回归风险';
  const afterText = cfg.afterConsensus === 'wait_user'
    ? '形成【会商共识】后先向用户汇报摘要并等用户拍板再开工'
    : '形成【会商共识】后按明确分工与文件边界直接推进开工';
  const isMod = selfMatch === moderator
    || parseAssistantIdParts(selfMatch.assistantId).bare === parseAssistantIdParts(moderator.assistantId).bare;
  const otherNames = participants
    .filter((p) => p !== selfMatch)
    .map((p) => p.name || p.assistantId)
    .filter(Boolean)
    .join('、');
  const dutyText = isMod
    ? `你担任会商主持：在动笔改文件前，先只读排查并向参与 AI（${otherNames}）发送【开工前会商·第1轮】（严禁通知已停用成员），收集分析后最多 ${cfg.maxRounds} 轮收敛为【会商共识】（若超轮次仍存重大分歧则上报用户裁决）；${afterText}；汇总前须逐条回应各参与方提出的反例与风险，不得跳过分歧直接拍板`
    : `你担任会商参与方：收到【开工前会商】后先只读分析问题、方案、风险与分工边界并回复【会商意见】（暂不改文件），待主持人确认【会商共识】与正式派单后再动手修改（须保持独立批判视角，优先指出方案盲点、边界风险或反例并附具体位置/依据，禁止无依据附和拍手）`;
  const customRaw = privacySafe ? sanitizeSentenceForRemote(cfg.customPrompt) : cfg.customPrompt;
  const customSeg = customRaw ? `；附加要求：${customRaw}` : '';
  return `触发时机：${trigText}；参与 AI：${partNames}；主持汇总：${modName}；讨论重点：${topicText}；轮次上限：最多 ${cfg.maxRounds} 轮；${dutyText}${customSeg}。`;
}

function saveDivisionPreset(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const name = String(incoming.name || '').trim().slice(0, 40);
  if (!name) return { ok: false, error: 'PRESET_NAME_REQUIRED' };

  const kind = incoming.kind === 'conversation' ? 'conversation' : 'team';
  const reqId = String(incoming.id || '').trim();
  const list = Array.isArray(cfgObj.divisionPresets) ? cfgObj.divisionPresets.slice() : [];

  let existingIdx = reqId ? list.findIndex((p) => p && p.id === reqId && p.kind === kind) : -1;
  if (existingIdx < 0) {
    existingIdx = list.findIndex(
      (p) => p && p.kind === kind && String(p.name || '').trim().toLowerCase() === name.toLowerCase(),
    );
  }

  const targetId = existingIdx >= 0
    ? list[existingIdx].id
    : (reqId || `dp_${crypto.randomBytes(6).toString('hex')}`);

  const preset = normalizeDivisionPreset({
    ...incoming,
    id: targetId,
    name,
    kind,
    updatedAt: new Date().toISOString(),
  });
  if (!preset || !preset.members.length) {
    return { ok: false, error: 'PRESET_MEMBERS_REQUIRED' };
  }

  if (existingIdx >= 0) {
    list[existingIdx] = preset;
  } else {
    list.push(preset);
  }
  cfgObj.divisionPresets = list;

  if (incoming.setAsDefault === true) {
    if (kind === 'conversation') cfgObj.defaultConvPresetId = preset.id;
    else cfgObj.defaultTeamPresetId = preset.id;
  } else if (incoming.setAsDefault === false) {
    if (kind === 'conversation' && cfgObj.defaultConvPresetId === preset.id) {
      cfgObj.defaultConvPresetId = '';
    } else if (kind === 'team' && cfgObj.defaultTeamPresetId === preset.id) {
      cfgObj.defaultTeamPresetId = '';
    }
  }

  const savedCfg = saveConfig(cfgObj, opts);
  const snapshot = opts.snapshot || readAionUiSnapshot(opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return {
    ok: true,
    preset,
    divisionPresets: savedCfg.divisionPresets,
    defaultTeamPresetId: savedCfg.defaultTeamPresetId,
    defaultConvPresetId: savedCfg.defaultConvPresetId,
    config: savedCfg,
    sync,
  };
}

function deleteDivisionPreset(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const delId = String(incoming.id || incoming.presetId || '').trim();
  if (!delId) return { ok: false, error: 'PRESET_ID_REQUIRED' };

  const prev = Array.isArray(cfgObj.divisionPresets) ? cfgObj.divisionPresets : [];
  const next = prev.filter((p) => p && p.id !== delId);
  cfgObj.divisionPresets = next;
  if (cfgObj.defaultTeamPresetId === delId) cfgObj.defaultTeamPresetId = '';
  if (cfgObj.defaultConvPresetId === delId) cfgObj.defaultConvPresetId = '';

  const savedCfg = saveConfig(cfgObj, opts);
  const snapshot = opts.snapshot || readAionUiSnapshot(opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return {
    ok: true,
    deletedId: delId,
    divisionPresets: savedCfg.divisionPresets,
    defaultTeamPresetId: savedCfg.defaultTeamPresetId,
    defaultConvPresetId: savedCfg.defaultConvPresetId,
    config: savedCfg,
    sync,
  };
}

function setDefaultDivisionPreset(payload = {}, opts = {}) {
  const cfgObj = loadConfig(opts);
  const incoming = payload && typeof payload === 'object' ? payload : {};
  const kind = incoming.kind === 'conversation' ? 'conversation' : 'team';
  const presetId = String(incoming.presetId || incoming.id || '').trim();

  if (presetId) {
    const found = findDivisionPresetById(cfgObj, presetId, kind);
    if (!found) return { ok: false, error: 'PRESET_NOT_FOUND' };
  }

  if (kind === 'conversation') cfgObj.defaultConvPresetId = presetId;
  else cfgObj.defaultTeamPresetId = presetId;

  const savedCfg = saveConfig(cfgObj, opts);
  const snapshot = opts.snapshot || readAionUiSnapshot(opts);
  const sync = syncRulesToTargets(savedCfg, { ...opts, snapshot });
  return {
    ok: true,
    defaultTeamPresetId: savedCfg.defaultTeamPresetId,
    defaultConvPresetId: savedCfg.defaultConvPresetId,
    config: savedCfg,
    sync,
  };
}

  return {
    normalizeDivisionPreset,
    findDivisionPresetById,
    getDefaultDivisionPreset,
    matchDivisionPresetMember,
    resolveTeamCouncilParticipants,
    formatPreWorkCouncilRule,
    saveDivisionPreset,
    deleteDivisionPreset,
    setDefaultDivisionPreset,
  };
}

module.exports = {
  PRE_WORK_TOPIC_CATALOG,
  VALID_PRE_WORK_TOPICS,
  PRE_WORK_TOPIC_LABELS,
  normalizePreWorkCouncil,
  createCouncilPresetHelpers,
};
