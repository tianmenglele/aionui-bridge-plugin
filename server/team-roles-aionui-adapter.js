'use strict';
/**
 * AionUi 适配器：只读探测本地 AionUi SQLite 数据库与助手规则目录，
 * 并按标记块增量同步各助手专属 .md 规则文件；无 AionUi 环境时不空建目录。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

function resolveHomeDir(opts = {}) {
  return path.resolve(opts.homedir || os.homedir());
}

function resolveAppDataDir(opts = {}) {
  if (opts.appDataDir) return path.resolve(opts.appDataDir);
  if (process.env.APPDATA) return path.resolve(process.env.APPDATA);
  return path.join(resolveHomeDir(opts), 'AppData', 'Roaming');
}

function defaultAionUiDbPath(opts = {}) {
  if (opts.aionUiDbPath) return path.resolve(opts.aionUiDbPath);
  return path.join(resolveAppDataDir(opts), 'AionUi', 'aionui', 'aionui-backend.db');
}

function defaultAssistantRulesBase(opts = {}) {
  if (opts.assistantRulesBase) return path.resolve(opts.assistantRulesBase);
  return path.join(resolveAppDataDir(opts), 'AionUi', 'aionui', 'assistant-rules', 'users');
}

function stripBarePrefix(id) {
  return String(id || '').trim().replace(/^bare:/i, '');
}

function ensureBareId(id) {
  const s = String(id || '').trim();
  if (!s) return '';
  return s.startsWith('bare:') ? s : `bare:${s}`;
}

function deriveUserDirId(userId, assistantRulesBase) {
  const stripped = String(userId || '').trim().replace(/^user_/, '');
  try {
    if (assistantRulesBase && fs.existsSync(assistantRulesBase)) {
      const dirs = fs.readdirSync(assistantRulesBase, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
      if (stripped && dirs.includes(stripped)) return stripped;
      if (dirs.length > 0) return dirs[0];
    }
  } catch { /* ignore */ }
  return stripped || 'system_default_user';
}

function isAionUiAvailable(opts = {}) {
  const dbPath = defaultAionUiDbPath(opts);
  const rulesBase = defaultAssistantRulesBase(opts);
  try {
    if (fs.existsSync(dbPath) || fs.existsSync(rulesBase)) return true;
  } catch { /* ignore */ }
  return false;
}

function readAionUiSnapshot(opts = {}) {
  const dbPath = defaultAionUiDbPath(opts);
  const rulesBase = defaultAssistantRulesBase(opts);
  const empty = {
    ok: false,
    dbPath,
    teams: [],
    conversations: [],
    agents: [],
    userId: '',
    userDirId: deriveUserDirId('', rulesBase),
    language: 'zh-CN',
  };
  if (!fs.existsSync(dbPath)) {
    return { ...empty, error: 'AionUi 数据库不存在' };
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    let userId = '';
    let language = 'zh-CN';
    try {
      const sys = db.prepare('SELECT user_id, language FROM system_settings LIMIT 1').get();
      if (sys) {
        if (sys.user_id) userId = String(sys.user_id);
        if (sys.language) language = String(sys.language);
      }
    } catch { /* table optional in minimal mock db */ }

    const convStatusMap = new Map();
    const acpStatusMap = new Map();
    const acpSessionIdMap = new Map();
    const classifyRuntimeState = (raw) => {
      const s = String(raw || '').trim().toLowerCase();
      if (s === 'running' || s === 'busy' || s === 'streaming') return 'running';
      if (s === 'error' || s === 'failed') return 'error';
      return 'idle';
    };
    const resolveMemberRuntimeStatus = (cid) => {
      if (!cid) return 'idle';
      const cs = convStatusMap.get(cid) || 'idle';
      const as = acpStatusMap.get(cid) || 'idle';
      if (cs === 'running' || as === 'running') return 'running';
      if (cs === 'error' || as === 'error') return 'error';
      return 'idle';
    };
    try {
      const stRows = db.prepare('SELECT id, status, updated_at FROM conversations').all();
      for (const sr of stRows) {
        if (!sr || !sr.id) continue;
        convStatusMap.set(String(sr.id), classifyRuntimeState(sr.status));
      }
    } catch { /* status column optional in legacy db */ }
    try {
      let acpRows = [];
      try {
        acpRows = db.prepare('SELECT conversation_id, session_id, session_status FROM acp_session').all();
      } catch {
        acpRows = db.prepare('SELECT conversation_id, session_status FROM acp_session').all();
      }
      for (const ar of acpRows) {
        if (!ar || !ar.conversation_id) continue;
        const cidKey = String(ar.conversation_id);
        acpStatusMap.set(cidKey, classifyRuntimeState(ar.session_status));
        const sidVal = String(ar.session_id || '').trim();
        if (sidVal) acpSessionIdMap.set(cidKey, sidVal);
      }
    } catch { /* acp_session optional in legacy db */ }

    const teams = [];
    try {
      const rows = db.prepare('SELECT id, name, workspace, lead_agent_id, agents, updated_at FROM teams ORDER BY updated_at DESC').all();
      for (const r of rows) {
        let parsedAgents = [];
        try {
          const arr = JSON.parse(String(r.agents || '[]'));
          if (Array.isArray(arr)) {
            parsedAgents = arr.map((a) => ({
              slotId: String(a.slot_id || ''),
              name: String(a.name || a.assistant_name || ''),
              role: String(a.role || 'teammate'),
              backend: String(a.backend || ''),
              assistantId: String(a.assistant_id || a.agent_id || ''),
              conversationId: String(a.conversation_id || ''),
              acpSessionId: acpSessionIdMap.get(String(a.conversation_id || '')) || '',
              model: String(a.model || ''),
              runtimeStatus: resolveMemberRuntimeStatus(String(a.conversation_id || '')),
            }));
          }
        } catch { /* ignore invalid agents JSON */ }
        let runningCount = 0;
        let errorCount = 0;
        for (const a of parsedAgents) {
          const rt = resolveMemberRuntimeStatus(a.conversationId);
          if (rt === 'running') runningCount += 1;
          else if (rt === 'error') errorCount += 1;
        }
        teams.push({
          id: String(r.id || ''),
          name: String(r.name || ''),
          workspace: String(r.workspace || ''),
          leadAgentId: String(r.lead_agent_id || ''),
          updatedAt: Number(r.updated_at || 0),
          agents: parsedAgents,
          liveSummary: {
            total: parsedAgents.length,
            runningCount,
            errorCount,
          },
        });
      }
    } catch { /* teams optional */ }

    const agents = [];
    try {
      let aRows = [];
      try {
        aRows = db.prepare('SELECT id, name, backend, agent_type, agent_source, enabled, command, icon, behavior_policy, last_check_status, last_check_error_code, last_check_error_message, available_models, config_options FROM agent_metadata WHERE enabled = 1 ORDER BY sort_order ASC').all();
      } catch {
        try {
          aRows = db.prepare('SELECT id, name, backend, agent_type, agent_source, enabled, command, icon, behavior_policy, last_check_status, last_check_error_code, last_check_error_message FROM agent_metadata WHERE enabled = 1 ORDER BY sort_order ASC').all();
        } catch {
          try {
            aRows = db.prepare('SELECT id, name, backend, agent_type, agent_source, enabled, command, icon FROM agent_metadata WHERE enabled = 1 ORDER BY sort_order ASC').all();
          } catch {
            aRows = db.prepare('SELECT id, name, backend, agent_type, agent_source, enabled, command FROM agent_metadata WHERE enabled = 1 ORDER BY sort_order ASC').all();
          }
        }
      }
      for (const a of aRows) {
        let bp = {};
        if (a.behavior_policy) {
          try { bp = JSON.parse(String(a.behavior_policy || '{}')); } catch { bp = {}; }
        }
        const availableModels = [];
        const effortOptions = [];
        const seenModelIds = new Set();
        const pushModel = (idVal, labelVal, descVal) => {
          const idStr = String(idVal || '').trim();
          if (!idStr || seenModelIds.has(idStr)) return;
          seenModelIds.add(idStr);
          availableModels.push({
            id: idStr,
            label: String(labelVal || idStr).trim(),
            description: String(descVal || '').trim(),
          });
        };
        if (a.available_models) {
          try {
            const parsedM = JSON.parse(String(a.available_models || '{}'));
            const mArr = Array.isArray(parsedM)
              ? parsedM
              : (Array.isArray(parsedM.available_models) ? parsedM.available_models : []);
            for (const m of mArr) {
              if (!m || typeof m !== 'object') continue;
              pushModel(m.id || m.value, m.label || m.name, m.description);
            }
          } catch { /* ignore malformed available_models */ }
        }
        if (a.config_options) {
          try {
            const parsedCfg = JSON.parse(String(a.config_options || '{}'));
            const cfgArr = Array.isArray(parsedCfg)
              ? parsedCfg
              : (Array.isArray(parsedCfg.config_options) ? parsedCfg.config_options : []);
            for (const opt of cfgArr) {
              if (!opt || typeof opt !== 'object') continue;
              if (opt.id === 'effort' || opt.category === 'thought_level') {
                for (const v of (Array.isArray(opt.options) ? opt.options : [])) {
                  const val = String((v && (v.value || v.id)) || '').trim();
                  if (val && !effortOptions.includes(val)) effortOptions.push(val);
                }
              } else if (opt.id === 'model' && !availableModels.length) {
                for (const v of (Array.isArray(opt.options) ? opt.options : [])) {
                  if (!v || typeof v !== 'object') continue;
                  pushModel(v.value || v.id, v.name || v.label, v.description);
                }
              }
            }
          } catch { /* ignore malformed config_options */ }
        }
        agents.push({
          id: String(a.id || ''),
          assistantId: ensureBareId(a.id),
          name: String(a.name || ''),
          backend: String(a.backend || ''),
          agentType: String(a.agent_type || ''),
          agentSource: String(a.agent_source || ''),
          command: a.command ? String(a.command) : '',
          icon: a.icon ? String(a.icon) : '',
          checkStatus: a.last_check_status ? String(a.last_check_status).trim().toLowerCase() : '',
          checkErrorCode: a.last_check_error_code ? String(a.last_check_error_code).trim() : '',
          checkErrorMessage: a.last_check_error_message ? String(a.last_check_error_message).trim() : '',
          supportsTeam: !(bp && bp.supports_team === false),
          availableModels,
          effortOptions,
        });
      }
    } catch { /* agent_metadata optional */ }

    const conversations = [];
    try {
      let cRows = [];
      try {
        cRows = db.prepare('SELECT id, name, type, extra, pinned, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 80').all();
      } catch {
        cRows = db.prepare('SELECT id, name, type, extra, updated_at FROM conversations ORDER BY updated_at DESC LIMIT 80').all();
      }
      for (const c of cRows) {
        let ex = {};
        try { ex = JSON.parse(String(c.extra || '{}')); } catch { ex = {}; }
        if (ex && (ex.teamId || ex.team_id)) continue;
        const isPinned = (ex && typeof ex.pinned === 'boolean') ? ex.pinned : (Number(c.pinned || 0) === 1);
        const cidStr = String(c.id || '');
        conversations.push({
          id: cidStr,
          name: String(c.name || ''),
          type: String(c.type || ''),
          workspace: String((ex && ex.workspace) || ''),
          backend: String((ex && ex.backend) || ''),
          assistantId: String((ex && (ex.presetAssistantId || ex.customAgentId || ex.assistantId || ex.assistant_id)) || ''),
          pinned: Boolean(isPinned),
          acpSessionId: acpSessionIdMap.get(cidStr) || '',
          updatedAt: Number(c.updated_at || 0),
          runtimeStatus: resolveMemberRuntimeStatus(cidStr),
        });
      }
    } catch { /* conversations optional */ }

    return {
      ok: true,
      dbPath,
      teams,
      conversations,
      agents,
      userId,
      userDirId: deriveUserDirId(userId, rulesBase),
      language: language || 'zh-CN',
    };
  } catch (err) {
    return {
      ...empty,
      error: err && err.message ? String(err.message) : String(err),
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function buildTableColSet(db, tableName) {
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
    if (!exists) return new Set();
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => String(c.name || '')));
  } catch {
    return new Set();
  }
}

function syncAionUiConversationRuleSnapshots(cfgObj, opts = {}) {
  const {
    formatBlock,
    upsertMarkedBlock,
    blockByAid,
  } = opts;
  if (opts.skipDbSnapshotSync === true || typeof formatBlock !== 'function' || typeof upsertMarkedBlock !== 'function') {
    return { skipped: true, conversationsUpdated: 0, snapshotsUpdated: 0 };
  }
  const dbPath = opts.dbPath ? path.resolve(opts.dbPath) : defaultAionUiDbPath(opts);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { skipped: true, conversationsUpdated: 0, snapshotsUpdated: 0 };
  }
  const cache = blockByAid instanceof Map ? blockByAid : new Map();
  const resolveBlock = (aid) => {
    const bare = ensureBareId(aid);
    if (!bare) return '';
    if (cache.has(bare)) return cache.get(bare);
    const computed = formatBlock(bare, cfgObj);
    cache.set(bare, computed);
    return computed;
  };

  let db = null;
  let inTx = false;
  let conversationsUpdated = 0;
  let snapshotsUpdated = 0;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 8000;');
    db.exec('BEGIN IMMEDIATE;');
    inTx = true;

    const convCols = buildTableColSet(db, 'conversations');
    const archivedConvIds = new Set();
    if (convCols.has('id') && convCols.has('extra')) {
      const hasArchived = convCols.has('archived_at');
      if (hasArchived) {
        for (const r of db.prepare('SELECT id FROM conversations WHERE archived_at IS NOT NULL').all()) {
          if (r && r.id) archivedConvIds.add(String(r.id));
        }
      }
      const sql = hasArchived
        ? 'SELECT id, extra FROM conversations WHERE archived_at IS NULL'
        : 'SELECT id, extra FROM conversations';
      const rows = db.prepare(sql).all();
      const updConv = db.prepare('UPDATE conversations SET extra = ? WHERE id = ?');
      for (const row of rows) {
        if (!row || !row.id || !row.extra) continue;
        let extraObj = null;
        try {
          const parsed = JSON.parse(String(row.extra));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) extraObj = parsed;
        } catch {
          extraObj = null;
        }
        if (!extraObj) continue;
        const aid = ensureBareId(extraObj.assistant_id || extraObj.assistantId || '');
        if (!aid) continue;
        if (typeof extraObj.preset_context !== 'string' && !extraObj.teamId) continue;
        const blockText = resolveBlock(aid);
        if (!blockText) continue;
        const prevPc = String(extraObj.preset_context || '');
        const nextPc = upsertMarkedBlock(prevPc, blockText);
        if (nextPc !== prevPc) {
          extraObj.preset_context = nextPc;
          updConv.run(JSON.stringify(extraObj), String(row.id));
          conversationsUpdated += 1;
        }
      }
    }

    const snapCols = buildTableColSet(db, 'conversation_assistant_snapshots');
    if (snapCols.has('conversation_id') && snapCols.has('assistant_id') && snapCols.has('rules_content')) {
      const hasUpdAt = snapCols.has('updated_at');
      const snapRows = db.prepare('SELECT conversation_id, assistant_id, rules_content FROM conversation_assistant_snapshots').all();
      const updSnap = hasUpdAt
        ? db.prepare('UPDATE conversation_assistant_snapshots SET rules_content = ?, updated_at = ? WHERE conversation_id = ?')
        : db.prepare('UPDATE conversation_assistant_snapshots SET rules_content = ? WHERE conversation_id = ?');
      const now = Date.now();
      for (const sr of snapRows) {
        if (!sr || !sr.conversation_id) continue;
        const cid = String(sr.conversation_id);
        if (archivedConvIds.has(cid)) continue;
        const aid = ensureBareId(sr.assistant_id || '');
        if (!aid) continue;
        const blockText = resolveBlock(aid);
        if (!blockText) continue;
        const prevRc = String(sr.rules_content || '');
        const nextRc = upsertMarkedBlock(prevRc, blockText);
        if (nextRc !== prevRc) {
          if (hasUpdAt) updSnap.run(nextRc, now, cid);
          else updSnap.run(nextRc, cid);
          snapshotsUpdated += 1;
        }
      }
    }

    db.exec('COMMIT;');
    inTx = false;
    return { skipped: false, conversationsUpdated, snapshotsUpdated };
  } catch (err) {
    if (db && inTx) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    }
    return {
      skipped: false,
      error: err && err.message ? String(err.message) : String(err),
      conversationsUpdated,
      snapshotsUpdated,
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function syncAionUiAssistantRules(cfgObj, opts = {}) {
  const {
    snapshot,
    formatBlock,
    upsertMarkedBlock,
    writeFileAtomicSync,
  } = opts;
  const rulesBase = defaultAssistantRulesBase(opts);
  const explicitRulesBase = Boolean(opts.assistantRulesBase);
  if (!explicitRulesBase && !isAionUiAvailable(opts)) {
    return {
      skipped: true,
      assistantCount: 0,
      assistantFilesUpdated: [],
      conversationsUpdated: 0,
      snapshotsUpdated: 0,
    };
  }

  const userDirId = opts.userDirId || (snapshot && snapshot.userDirId) || 'system_default_user';
  const language = opts.language || (snapshot && snapshot.language) || 'zh-CN';
  const userRulesDir = path.join(rulesBase, userDirId);
  fs.mkdirSync(userRulesDir, { recursive: true });

  const assistantSet = new Set();
  for (const team of Object.values((cfgObj && cfgObj.teams) || {})) {
    for (const m of team.members || []) {
      const bare = ensureBareId(m.assistantId);
      if (bare) assistantSet.add(bare);
    }
  }
  for (const conv of Object.values((cfgObj && cfgObj.conversations) || {})) {
    const bare = ensureBareId(conv.assistantId);
    if (bare) assistantSet.add(bare);
  }
  if (Array.isArray(snapshot && snapshot.teams)) {
    for (const t of snapshot.teams) {
      if (!cfgObj || !cfgObj.teams || !cfgObj.teams[t.id]) continue;
      for (const a of t.agents || []) {
        const bare = ensureBareId(a.assistantId);
        if (bare) assistantSet.add(bare);
      }
    }
  }
  try {
    for (const fname of fs.readdirSync(userRulesDir)) {
      if (!fname.endsWith(`.${language}.md`)) continue;
      const encodedId = fname.slice(0, fname.length - (`.${language}.md`).length);
      try {
        const decoded = decodeURIComponent(encodedId);
        if (decoded) assistantSet.add(ensureBareId(decoded));
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const assistantFilesUpdated = [];
  const blockByAid = new Map();
  for (const aid of assistantSet) {
    const fileName = `${encodeURIComponent(aid)}.${language}.md`;
    const filePath = path.join(userRulesDir, fileName);
    let existing = '';
    try {
      if (fs.existsSync(filePath)) existing = fs.readFileSync(filePath, 'utf8');
    } catch { existing = ''; }
    const blockText = formatBlock(aid, cfgObj);
    blockByAid.set(ensureBareId(aid), blockText);
    const nextText = upsertMarkedBlock(existing, blockText);
    if (nextText !== existing) {
      writeFileAtomicSync(filePath, nextText, { backup: fs.existsSync(filePath) });
      assistantFilesUpdated.push(filePath);
    }
  }

  const dbSync = syncAionUiConversationRuleSnapshots(cfgObj, {
    ...opts,
    formatBlock,
    upsertMarkedBlock,
    blockByAid,
  });

  return {
    skipped: false,
    assistantCount: assistantSet.size,
    assistantFilesUpdated,
    conversationsUpdated: Number(dbSync && dbSync.conversationsUpdated) || 0,
    snapshotsUpdated: Number(dbSync && dbSync.snapshotsUpdated) || 0,
  };
}

const SESSION_HEALTH_DEFAULTS = {
  warnMb: 30,
  criticalMb: 100,
  warnMsgs: 1500,
  criticalMsgs: 5000,
  limit: 12,
};

function statSizeSafe(p) {
  try {
    return fs.existsSync(p) ? (fs.statSync(p).size || 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * 严格只读统计本地 AionUi 会话体积、消息条数与内嵌大图占比，绝不修改数据库或空建目录。
 */
function readAionUiSessionHealth(opts = {}) {
  const warnMb = Math.max(1, Number(opts.warnMb) || SESSION_HEALTH_DEFAULTS.warnMb);
  const criticalMb = Math.max(warnMb, Number(opts.criticalMb) || SESSION_HEALTH_DEFAULTS.criticalMb);
  const warnMsgs = Math.max(50, Number(opts.warnMsgs) || SESSION_HEALTH_DEFAULTS.warnMsgs);
  const criticalMsgs = Math.max(warnMsgs, Number(opts.criticalMsgs) || SESSION_HEALTH_DEFAULTS.criticalMsgs);
  const limit = Math.min(50, Math.max(1, Number(opts.limit) || SESSION_HEALTH_DEFAULTS.limit));
  const thresholds = { warnMb, criticalMb, warnMsgs, criticalMsgs };
  const dbPath = defaultAionUiDbPath(opts);

  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      available: false,
      dbPath,
      dbFileBytes: 0,
      dbFileMb: 0,
      status: 'unavailable',
      warnCount: 0,
      criticalCount: 0,
      totalSessions: 0,
      topSizeMb: 0,
      thresholds,
      sessions: [],
    };
  }

  const dbFileBytes = statSizeSafe(dbPath)
    + statSizeSafe(`${dbPath}-wal`)
    + statSizeSafe(`${dbPath}-shm`);
  const dbFileMb = Number((dbFileBytes / 1048576).toFixed(1));

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const teamByConv = new Map();
    try {
      const tRows = db.prepare('SELECT id, name, agents FROM teams').all();
      for (const tr of tRows) {
        const tId = String(tr.id || '');
        const tName = String(tr.name || '');
        let arr = [];
        try { arr = JSON.parse(String(tr.agents || '[]')); } catch { arr = []; }
        if (!Array.isArray(arr)) continue;
        for (const a of arr) {
          const cid = String((a && (a.conversation_id || a.conversationId)) || '').trim();
          if (!cid) continue;
          teamByConv.set(cid, {
            teamId: tId,
            slotId: String((a && (a.slot_id || a.slotId)) || ''),
            teamName: tName,
            memberName: String((a && (a.name || a.assistant_name || a.assistantId)) || ''),
            role: String((a && a.role) || ''),
          });
        }
      }
    } catch { /* teams table optional */ }

    let hasTypeCol = false;
    try {
      const mCols = db.prepare('PRAGMA table_info(messages)').all();
      hasTypeCol = mCols.some((c) => c && c.name === 'type');
    } catch { hasTypeCol = false; }

    const toolSizeExpr = hasTypeCol
      ? `COALESCE(SUM(CASE
          WHEN m.type IN ('acp_tool_call', 'tool_call') AND length(m.content) > 16384
          THEN length(m.content) ELSE 0 END), 0)`
      : '0';
    const toolCntExpr = hasTypeCol
      ? `COALESCE(SUM(CASE
          WHEN m.type IN ('acp_tool_call', 'tool_call') AND length(m.content) > 16384
          THEN 1 ELSE 0 END), 0)`
      : '0';
    const toolSizeExprPlain = hasTypeCol
      ? `COALESCE(SUM(CASE
          WHEN type IN ('acp_tool_call', 'tool_call') AND length(content) > 16384
          THEN length(content) ELSE 0 END), 0)`
      : '0';
    const toolCntExprPlain = hasTypeCol
      ? `COALESCE(SUM(CASE
          WHEN type IN ('acp_tool_call', 'tool_call') AND length(content) > 16384
          THEN 1 ELSE 0 END), 0)`
      : '0';

    let aggRows = [];
    const aggSqlWithConv = `
      SELECT
        m.conversation_id AS id,
        COALESCE(c.name, '') AS name,
        COUNT(m.id) AS msg_count,
        COALESCE(SUM(length(m.content)), 0) AS total_bytes,
        COALESCE(SUM(CASE
          WHEN length(m.content) > 65536 AND (
            m.content LIKE '%base64%' OR m.content LIKE '%data:image/%' OR m.content LIKE '%iVBORw0KGgo%'
          ) THEN length(m.content) ELSE 0 END), 0) AS image_bytes,
        COALESCE(SUM(CASE
          WHEN length(m.content) > 65536 AND (
            m.content LIKE '%base64%' OR m.content LIKE '%data:image/%' OR m.content LIKE '%iVBORw0KGgo%'
          ) THEN 1 ELSE 0 END), 0) AS image_msg_count,
        ${toolSizeExpr} AS oversized_tool_bytes,
        ${toolCntExpr} AS oversized_tool_count,
        MAX(m.created_at) AS last_msg_at
      FROM messages m
      LEFT JOIN conversations c ON c.id = m.conversation_id
      GROUP BY m.conversation_id
      ORDER BY total_bytes DESC
    `;
    try {
      aggRows = db.prepare(aggSqlWithConv).all();
    } catch {
      try {
        aggRows = db.prepare(`
          SELECT
            conversation_id AS id,
            '' AS name,
            COUNT(id) AS msg_count,
            COALESCE(SUM(length(content)), 0) AS total_bytes,
            COALESCE(SUM(CASE
              WHEN length(content) > 65536 AND (
                content LIKE '%base64%' OR content LIKE '%data:image/%' OR content LIKE '%iVBORw0KGgo%'
              ) THEN length(content) ELSE 0 END), 0) AS image_bytes,
            COALESCE(SUM(CASE
              WHEN length(content) > 65536 AND (
                content LIKE '%base64%' OR content LIKE '%data:image/%' OR content LIKE '%iVBORw0KGgo%'
              ) THEN 1 ELSE 0 END), 0) AS image_msg_count,
            ${toolSizeExprPlain} AS oversized_tool_bytes,
            ${toolCntExprPlain} AS oversized_tool_count,
            MAX(created_at) AS last_msg_at
          FROM messages
          GROUP BY conversation_id
          ORDER BY total_bytes DESC
        `).all();
      } catch {
        aggRows = [];
      }
    }

    let warnCount = 0;
    let criticalCount = 0;
    let totalOversizedToolBytes = 0;
    let totalOversizedToolCount = 0;
    const allSessions = [];
    for (const r of aggRows) {
      const id = String(r.id || '');
      const msgCount = Number(r.msg_count || 0);
      const totalBytes = Number(r.total_bytes || 0);
      const imageBytes = Number(r.image_bytes || 0);
      const imageMsgCount = Number(r.image_msg_count || 0);
      totalOversizedToolBytes += Number(r.oversized_tool_bytes || 0);
      totalOversizedToolCount += Number(r.oversized_tool_count || 0);
      const sizeMb = Number((totalBytes / 1048576).toFixed(1));
      const imageMb = Number((imageBytes / 1048576).toFixed(1));
      const imageRatioPct = totalBytes > 0 ? Math.min(100, Math.round((imageBytes / totalBytes) * 100)) : 0;

      let level = 'ok';
      if (sizeMb >= criticalMb || msgCount >= criticalMsgs) {
        level = 'critical';
        criticalCount += 1;
      } else if (sizeMb >= warnMb || msgCount >= warnMsgs) {
        level = 'warn';
        warnCount += 1;
      }

      const teamMeta = teamByConv.get(id);
      const teamLabel = teamMeta
        ? [teamMeta.teamName, teamMeta.memberName].filter(Boolean).join(' · ')
        : '';

      allSessions.push({
        id,
        name: String(r.name || '') || (teamMeta && teamMeta.memberName) || id,
        teamId: teamMeta ? teamMeta.teamId : '',
        slotId: teamMeta ? teamMeta.slotId : '',
        teamLabel,
        role: teamMeta ? teamMeta.role : '',
        msgCount,
        totalBytes,
        sizeMb,
        imageBytes,
        imageMb,
        imageMsgCount,
        imageRatioPct,
        lastMsgAt: Number(r.last_msg_at || 0),
        level,
      });
    }

    const status = criticalCount > 0 ? 'critical' : (warnCount > 0 ? 'warn' : 'ok');
    const topSizeMb = allSessions.length ? allSessions[0].sizeMb : 0;
    const oversizedToolMb = Number((totalOversizedToolBytes / 1048576).toFixed(1));
    const estReclaimableMb = Number(((totalOversizedToolBytes * 0.8) / 1048576).toFixed(1));

    return {
      ok: true,
      available: true,
      dbPath,
      dbFileBytes,
      dbFileMb,
      status,
      warnCount,
      criticalCount,
      totalSessions: allSessions.length,
      topSizeMb,
      oversizedToolMb,
      oversizedToolCount: totalOversizedToolCount,
      estReclaimableMb,
      thresholds,
      sessions: allSessions.slice(0, limit),
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      dbPath,
      dbFileBytes,
      dbFileMb,
      status: 'error',
      warnCount: 0,
      criticalCount: 0,
      totalSessions: 0,
      topSizeMb: 0,
      thresholds,
      sessions: [],
      error: err && err.message ? String(err.message) : String(err),
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function extractMessageSearchText(rawContent) {
  const s = String(rawContent == null ? '' : rawContent).trim();
  if (!s) return '';
  if (s[0] === '{' || s[0] === '[') {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object') {
        const direct = parsed.content || parsed.text || parsed.message || parsed.title || '';
        if (typeof direct === 'string' && direct.trim()) {
          return direct.replace(/\s+/g, ' ').trim();
        }
        if (Array.isArray(parsed.parts)) {
          const joined = parsed.parts
            .map((pt) => (typeof pt === 'string' ? pt : (pt && (pt.text || pt.content)) || ''))
            .filter(Boolean)
            .join(' ');
          if (joined.trim()) return joined.replace(/\s+/g, ' ').trim();
        }
      }
    } catch { /* fallback to raw string */ }
  }
  return s.replace(/[\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildSearchSnippet(text, kwLow) {
  if (!text) return '';
  const idx = text.toLowerCase().indexOf(kwLow);
  if (idx < 0) return text.slice(0, 80);
  const start = Math.max(0, idx - 24);
  const end = Math.min(text.length, idx + kwLow.length + 56);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < text.length ? '...' : '';
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function searchAionUiMessages(opts = {}) {
  const keyword = String(opts.keyword || '').trim();
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 80);
  const dbPath = defaultAionUiDbPath(opts);
  if (!keyword) return { ok: true, keyword: '', items: [] };
  if (!fs.existsSync(dbPath)) return { ok: false, keyword, items: [], error: 'AionUi 数据库不存在' };

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const teamConvMap = new Map();
    try {
      const tRows = db.prepare('SELECT id, name, workspace, agents, updated_at FROM teams').all();
      for (const tr of tRows) {
        let arr = [];
        try { arr = JSON.parse(String(tr.agents || '[]')); } catch { arr = []; }
        if (!Array.isArray(arr)) continue;
        for (const a of arr) {
          const cid = String(a.conversation_id || '').trim();
          if (!cid) continue;
          teamConvMap.set(cid, {
            teamId: String(tr.id || ''),
            teamName: String(tr.name || ''),
            workspace: String(tr.workspace || ''),
            memberName: String(a.name || a.assistant_name || ''),
            teamUpdatedAt: Number(tr.updated_at || 0),
          });
        }
      }
    } catch { /* ignore */ }

    const convMetaMap = new Map();
    try {
      const cRows = db.prepare('SELECT id, name, extra, updated_at FROM conversations').all();
      for (const cr of cRows) {
        let ex = {};
        try { ex = JSON.parse(String(cr.extra || '{}')); } catch { ex = {}; }
        convMetaMap.set(String(cr.id || ''), {
          id: String(cr.id || ''),
          name: String(cr.name || ''),
          workspace: String((ex && ex.workspace) || ''),
          teamId: String((ex && (ex.teamId || ex.team_id)) || ''),
          updatedAt: Number(cr.updated_at || 0),
        });
      }
    } catch { /* ignore */ }

    const likePattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const rows = db.prepare(
      "SELECT conversation_id, type, content, created_at FROM messages WHERE COALESCE(hidden, 0) = 0 AND content LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
    ).all(likePattern, limit * 4);

    const kwLow = keyword.toLowerCase();
    const seen = new Set();
    const items = [];
    for (const r of rows) {
      const cid = String(r.conversation_id || '').trim();
      if (!cid) continue;
      const plain = extractMessageSearchText(r.content);
      if (!plain || !plain.toLowerCase().includes(kwLow)) continue;

      const tInfo = teamConvMap.get(cid);
      const cMeta = convMetaMap.get(cid);
      const teamId = (tInfo && tInfo.teamId) || (cMeta && cMeta.teamId) || '';
      const kind = teamId ? 'team' : 'conversation';
      const targetId = teamId || cid;
      const dedupeKey = `${kind}:${targetId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      items.push({
        kind,
        id: targetId,
        title: (tInfo && tInfo.teamName) || (cMeta && cMeta.name) || (teamId ? '团队会话' : '对话'),
        memberName: (tInfo && tInfo.memberName) || '',
        workspace: (tInfo && tInfo.workspace) || (cMeta && cMeta.workspace) || '',
        snippet: buildSearchSnippet(plain, kwLow),
        updatedAt: Number(r.created_at || (cMeta && cMeta.updatedAt) || (tInfo && tInfo.teamUpdatedAt) || 0),
      });
      if (items.length >= limit) break;
    }

    return { ok: true, keyword, items };
  } catch (err) {
    return {
      ok: false,
      keyword,
      items: [],
      error: err && err.message ? String(err.message) : String(err),
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

const _sessionHealthInflight = new Map();
const _sessionHealthCache = new Map();
const EFFICIENCY_CACHE_MAX = 80;

function normalizeDbCacheKey(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function statMetaSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return { size: 0, mtimeMs: 0 };
    return { size: Number(st.size || 0), mtimeMs: Number(st.mtimeMs || 0) };
  } catch {
    return { size: 0, mtimeMs: 0 };
  }
}

function buildSessionHealthWorkerOpts(opts = {}) {
  const out = {};
  for (const k of ['aionUiDbPath', 'appDataDir', 'homedir', 'warnMb', 'criticalMb', 'warnMsgs', 'criticalMsgs', 'limit']) {
    if (opts[k] !== undefined) out[k] = opts[k];
  }
  return out;
}

/**
 * 在 Worker 线程中只读统计 AionUi 会话体积，避免 sqlite 全表扫描卡住主事件循环。
 */
function readAionUiSessionHealthAsync(opts = {}) {
  const dbPath = defaultAionUiDbPath(opts);
  if (!fs.existsSync(dbPath)) {
    return Promise.resolve(readAionUiSessionHealth(opts));
  }
  const warnMb = Math.max(1, Number(opts.warnMb) || SESSION_HEALTH_DEFAULTS.warnMb);
  const criticalMb = Math.max(warnMb, Number(opts.criticalMb) || SESSION_HEALTH_DEFAULTS.criticalMb);
  const warnMsgs = Math.max(50, Number(opts.warnMsgs) || SESSION_HEALTH_DEFAULTS.warnMsgs);
  const criticalMsgs = Math.max(warnMsgs, Number(opts.criticalMsgs) || SESSION_HEALTH_DEFAULTS.criticalMsgs);
  const limit = Math.min(50, Math.max(1, Number(opts.limit) || SESSION_HEALTH_DEFAULTS.limit));
  const normDbPath = normalizeDbCacheKey(dbPath);
  const dedupeKey = JSON.stringify({ db: normDbPath, limit, warnMb, criticalMb, warnMsgs, criticalMsgs });
  if (_sessionHealthInflight.has(dedupeKey)) {
    return _sessionHealthInflight.get(dedupeKey);
  }
  const workerData = buildSessionHealthWorkerOpts(opts);
  const p = new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let worker = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      _sessionHealthInflight.delete(dedupeKey);
      resolve(val);
    };
    try {
      worker = new Worker(path.join(__dirname, 'session-health-worker.js'), { workerData });
      worker.unref();
      timer = setTimeout(() => {
        try { worker.terminate(); } catch { /* ignore */ }
        finish({ ok: false, error: 'session_health_worker_timeout' });
      }, 30000);
      if (timer && typeof timer.unref === 'function') timer.unref();
      worker.on('message', (msg) => {
        if (msg && msg.ok && msg.result) {
          finish(msg.result);
        } else {
          finish({ ok: false, error: (msg && msg.error) || 'session_health_worker_failed' });
        }
      });
      worker.on('error', (err) => {
        finish({ ok: false, error: err && err.message ? String(err.message) : String(err) });
      });
      worker.on('exit', (code) => {
        if (!settled) {
          finish({ ok: false, error: `session_health_worker_exit_${code}` });
        }
      });
    } catch (err) {
      finish({ ok: false, error: err && err.message ? String(err.message) : String(err) });
    }
  });
  _sessionHealthInflight.set(dedupeKey, p);
  return p;
}

/**
 * 带文件指纹校验的内存缓存读取（stale-while-revalidate）：绝不阻塞主线程。
 */
function getCachedSessionHealth(opts = {}, { maxAgeMs = 60000 } = {}) {
  const dbPath = defaultAionUiDbPath(opts);
  if (!fs.existsSync(dbPath)) {
    return readAionUiSessionHealth(opts);
  }
  const limit = Math.min(50, Math.max(1, Number(opts.limit) || SESSION_HEALTH_DEFAULTS.limit));
  const dbMeta = statMetaSafe(dbPath);
  const walMeta = statMetaSafe(`${dbPath}-wal`);
  const normDbPath = normalizeDbCacheKey(dbPath);
  const fingerprint = `${normDbPath}|${dbMeta.size}:${dbMeta.mtimeMs}|${walMeta.size}:${walMeta.mtimeMs}`;
  const cacheKey = JSON.stringify({ db: normDbPath, limit });
  const entry = _sessionHealthCache.get(cacheKey);
  const now = Date.now();
  const triggerRefresh = () => {
    const cur = _sessionHealthCache.get(cacheKey);
    if (cur && cur.refreshing) return;
    if (cur) cur.refreshing = true;
    else _sessionHealthCache.set(cacheKey, { at: 0, fingerprint: '', value: null, refreshing: true });
    readAionUiSessionHealthAsync(opts)
      .then((res) => {
        if (res && res.ok) {
          _sessionHealthCache.set(cacheKey, { at: Date.now(), fingerprint, value: res, refreshing: false });
        } else {
          const latest = _sessionHealthCache.get(cacheKey);
          if (latest) latest.refreshing = false;
        }
      })
      .catch(() => {
        const latest = _sessionHealthCache.get(cacheKey);
        if (latest) latest.refreshing = false;
      });
  };
  if (entry && entry.value) {
    const fresh = entry.fingerprint === fingerprint && (now - entry.at) < maxAgeMs;
    if (!fresh) triggerRefresh();
    return entry.value;
  }
  triggerRefresh();
  return null;
}

const _efficiencyCache = new Map();
const _effIncrementalByDb = new Map();
const EFF_INCR_DB_MAX = 8;
const EFF_INCR_CID_MAX = 512;
const EFF_SUBAGENT_LIMIT = 120;

function invalidateSessionHealthCache() {
  _sessionHealthCache.clear();
  _efficiencyCache.clear();
  _effIncrementalByDb.clear();
}

function classifySizeLevel(sizeMb, msgCount, thresholds) {
  if (sizeMb >= thresholds.criticalMb || msgCount >= thresholds.criticalMsgs) return 'critical';
  if (sizeMb >= thresholds.warnMb || msgCount >= thresholds.warnMsgs) return 'warn';
  return 'ok';
}

function parseSubagentRow(row) {
  if (!row || !row.content) return null;
  let obj;
  try { obj = JSON.parse(String(row.content)); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;

  if (row.type === 'tool_call') {
    const rawName = String(obj.name || '');
    const lowName = rawName.trim().toLowerCase();
    const isSubName = /^subagent:/i.test(rawName)
      || lowName === 'invoke_subagent'
      || lowName === 'run_workflow'
      || lowName === 'swarm'
      || lowName === 'agent'
      || lowName === 'task';
    if (!isSubName) return null;
    const firstArg = Array.isArray(obj.args)
      ? obj.args[0]
      : (obj.args && typeof obj.args === 'object' ? obj.args : null);
    if (lowName === 'swarm' && firstArg && firstArg.action && String(firstArg.action).trim().toLowerCase() !== 'add') {
      return null;
    }
    const subType = String(
      (firstArg && (firstArg.type || firstArg.TypeName || firstArg.subagent_type))
      || (lowName === 'run_workflow' ? 'workflow' : (lowName === 'swarm' ? 'swarm' : 'subagent'))
    ).trim();
    const stripped = rawName.replace(/^subagent:\s*/i, '').trim();
    const label = (stripped && !/^(?:invoke_subagent|run_workflow|swarm|agent|task)$/i.test(stripped) ? stripped : '')
      || String((firstArg && (firstArg.role || firstArg.Role || firstArg.description || firstArg.Description || firstArg.name)) || '').trim()
      || subType;
    return {
      id: String(row.id || ''),
      source: 'antigravity',
      subagentType: subType,
      label,
      rawName,
      status: String(obj.status || ''),
      createdAt: Number(row.created_at || 0),
    };
  }

  if (row.type === 'acp_tool_call') {
    const u = obj.update && typeof obj.update === 'object' ? obj.update : {};
    const ri = (u.raw_input && typeof u.raw_input === 'object' ? u.raw_input : null)
      || (u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null)
      || {};
    const rawName = String(u.title || '').trim();
    const ccTool = String((u._meta && u._meta.claudeCode && u._meta.claudeCode.toolName) || '').trim();
    const isSubTitle = /^(?:subagent:|invoke_subagent$|run_workflow$|swarm$|agent(?:$|\s*[:(])|task(?:$|\s*[:(]))/i.test(rawName);
    const isSubCc = /^(?:Agent|Task)$/i.test(ccTool);
    if (/^swarm$/i.test(rawName) && ri.action && String(ri.action).trim().toLowerCase() !== 'add') {
      return null;
    }
    const subType = String(ri.subagent_type || ri.TypeName || ri.type || (isSubTitle || isSubCc ? (ccTool || (/^run_workflow$/i.test(rawName) ? 'workflow' : (/^swarm$/i.test(rawName) ? 'swarm' : 'subagent'))) : '')).trim();
    if (!subType && !isSubTitle && !isSubCc) return null;
    const label = rawName || String(ri.description || ri.Role || ri.role || '').trim() || subType;
    return {
      id: String(row.id || ''),
      source: 'claude',
      subagentType: subType || 'subagent',
      label,
      rawName,
      status: String(u.status || ''),
      createdAt: Number(row.created_at || 0),
    };
  }

  return null;
}

/**
 * 轻量查询当前团队/对话的体积水平与内部子代理调用记录（带 15 秒及文件指纹缓存）。
 */
function readConversationEfficiency(opts = {}) {
  const dbPath = defaultAionUiDbPath(opts);
  const teamId = String(opts.teamId || '').trim();
  const conversationId = String(opts.conversationId || '').trim();
  const thresholds = { ...SESSION_HEALTH_DEFAULTS };

  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      available: false,
      dbFileMb: 0,
      thresholds,
      teamId,
      conversationId,
      current: null,
      teamMembers: {},
      subagents: [],
      subagentCount: 0,
    };
  }

  const dbMeta = statMetaSafe(dbPath);
  const walMeta = statMetaSafe(`${dbPath}-wal`);
  const shmMeta = statMetaSafe(`${dbPath}-shm`);
  const normDbPath = normalizeDbCacheKey(dbPath);
  const fingerprint = `${normDbPath}|${dbMeta.size}:${dbMeta.mtimeMs}|${walMeta.size}:${walMeta.mtimeMs}`;
  const cacheKey = `${normDbPath}|${teamId}|${conversationId}`;
  const cached = _efficiencyCache.get(cacheKey);
  if (cached && cached.fingerprint === fingerprint && (Date.now() - cached.at) < 15000) {
    return cached.value;
  }

  const dbFileMb = Number(((dbMeta.size + walMeta.size + shmMeta.size) / 1048576).toFixed(1));
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const hasMessagesTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get());
    let hasTypeCol = false;
    if (hasMessagesTable) {
      try {
        const mCols = db.prepare('PRAGMA table_info(messages)').all();
        hasTypeCol = mCols.some((c) => c && c.name === 'type');
      } catch { hasTypeCol = false; }
    }

    let dbIno = 0;
    try {
      const dst = fs.statSync(dbPath);
      dbIno = Number(dst.ino || 0);
    } catch { dbIno = 0; }
    let dbIncr = _effIncrementalByDb.get(normDbPath);
    if (!dbIncr || (dbIno > 0 && dbIncr.dbIno !== dbIno) || dbMeta.size < dbIncr.lastDbSize) {
      if (_effIncrementalByDb.has(normDbPath)) _effIncrementalByDb.delete(normDbPath);
      else if (_effIncrementalByDb.size >= EFF_INCR_DB_MAX) {
        const oldestDbKey = _effIncrementalByDb.keys().next().value;
        if (oldestDbKey !== undefined) _effIncrementalByDb.delete(oldestDbKey);
      }
      dbIncr = { dbIno, lastDbSize: dbMeta.size, byCid: new Map() };
      _effIncrementalByDb.set(normDbPath, dbIncr);
    } else {
      dbIncr.lastDbSize = dbMeta.size;
    }

    const probeStmt = hasMessagesTable
      ? db.prepare('SELECT COUNT(*) AS totalMsgs, COALESCE(MAX(rowid), 0) AS maxRowId FROM messages WHERE conversation_id = ?')
      : null;
    const coldAggStmt = hasMessagesTable
      ? db.prepare('SELECT COUNT(*) AS totalMsgs, COALESCE(MAX(rowid), 0) AS maxRowId, COALESCE(SUM(length(content)), 0) AS totalBytes FROM messages WHERE conversation_id = ?')
      : null;
    const deltaBytesStmt = hasMessagesTable
      ? db.prepare('SELECT COALESCE(SUM(length(content)), 0) AS deltaBytes FROM messages WHERE conversation_id = ? AND rowid > ?')
      : null;
    const coldToolStmt = (hasMessagesTable && hasTypeCol)
      ? db.prepare("SELECT rowid, id, type, content, created_at FROM messages WHERE conversation_id = ? AND type IN ('tool_call', 'acp_tool_call') ORDER BY rowid ASC")
      : null;
    const deltaToolStmt = (hasMessagesTable && hasTypeCol)
      ? db.prepare("SELECT rowid, id, type, content, created_at FROM messages WHERE conversation_id = ? AND rowid > ? AND type IN ('tool_call', 'acp_tool_call') ORDER BY rowid ASC")
      : null;

    const syncCidEntry = (cid) => {
      if (!cid || !hasMessagesTable) {
        return {
          totalMsgs: 0,
          totalBytes: 0,
          maxRowId: 0,
          hasTypeCol,
          subagentCount: 0,
          subagents: [],
        };
      }
      const probe = probeStmt.get(cid) || { totalMsgs: 0, maxRowId: 0 };
      const totalMsgs = Number(probe.totalMsgs || 0);
      const maxRowId = Number(probe.maxRowId || 0);
      let entry = dbIncr.byCid.get(cid);
      const needsReset = !entry
        || entry.hasTypeCol !== hasTypeCol
        || totalMsgs < entry.totalMsgs
        || maxRowId < entry.maxRowId
        || (maxRowId === entry.maxRowId && totalMsgs !== entry.totalMsgs);
      if (needsReset) {
        const agg = coldAggStmt.get(cid) || { totalMsgs: 0, maxRowId: 0, totalBytes: 0 };
        const subs = [];
        let subCount = 0;
        if (coldToolStmt) {
          const tRows = coldToolStmt.all(cid);
          for (const r of tRows) {
            const parsed = parseSubagentRow(r);
            if (parsed) {
              subCount += 1;
              subs.push(parsed);
            }
          }
          if (subs.length > 1) {
            subs.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
          }
          if (subs.length > EFF_SUBAGENT_LIMIT) {
            subs.length = EFF_SUBAGENT_LIMIT;
          }
        }
        entry = {
          totalMsgs: Number(agg.totalMsgs || 0),
          totalBytes: Number(agg.totalBytes || 0),
          maxRowId: Number(agg.maxRowId || 0),
          hasTypeCol,
          subagentCount: subCount,
          subagents: subs,
        };
        if (dbIncr.byCid.has(cid)) {
          dbIncr.byCid.delete(cid);
        } else if (dbIncr.byCid.size >= EFF_INCR_CID_MAX) {
          const oldestCid = dbIncr.byCid.keys().next().value;
          if (oldestCid !== undefined) dbIncr.byCid.delete(oldestCid);
        }
        dbIncr.byCid.set(cid, entry);
      } else if (maxRowId > entry.maxRowId) {
        const dbRow = deltaBytesStmt.get(cid, entry.maxRowId);
        let addedSubs = false;
        if (deltaToolStmt) {
          const dRows = deltaToolStmt.all(cid, entry.maxRowId);
          for (const r of dRows) {
            const parsed = parseSubagentRow(r);
            if (parsed) {
              entry.subagentCount += 1;
              entry.subagents.push(parsed);
              addedSubs = true;
            }
          }
          if (addedSubs) {
            if (entry.subagents.length > 1) {
              entry.subagents.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
            }
            if (entry.subagents.length > EFF_SUBAGENT_LIMIT) {
              entry.subagents.length = EFF_SUBAGENT_LIMIT;
            }
          }
        }
        entry.totalMsgs = totalMsgs;
        entry.maxRowId = maxRowId;
        entry.totalBytes += Number((dbRow && dbRow.deltaBytes) || 0);
      }
      return entry;
    };

    const toStat = (entry) => {
      const msgCount = Number((entry && entry.totalMsgs) || 0);
      const sizeMb = Number((Number((entry && entry.totalBytes) || 0) / 1048576).toFixed(1));
      return {
        msgCount,
        sizeMb,
        level: classifySizeLevel(sizeMb, msgCount, thresholds),
        subagentCount: Number((entry && entry.subagentCount) || 0),
      };
    };

    const teamMembers = {};
    const entryByCid = new Map();
    let targetConvId = conversationId;

    if (teamId) {
      let agentRows = [];
      try {
        const tRow = db.prepare('SELECT agents, lead_agent_id FROM teams WHERE id = ?').get(teamId);
        if (tRow && tRow.agents) {
          agentRows = JSON.parse(String(tRow.agents || '[]'));
        }
      } catch { agentRows = []; }

      if (Array.isArray(agentRows) && agentRows.length > 0) {
        for (const a of agentRows) {
          const cid = String((a && (a.conversation_id || a.conversationId)) || '').trim();
          if (cid && !entryByCid.has(cid)) {
            entryByCid.set(cid, syncCidEntry(cid));
          }
          if (!targetConvId && a && a.role === 'lead' && cid) targetConvId = cid;
        }
        for (const a of agentRows) {
          if (!a) continue;
          const slotId = String(a.slot_id || a.slotId || '').trim();
          const cid = String(a.conversation_id || a.conversationId || '').trim();
          if (!slotId) continue;
          const st = entryByCid.has(cid)
            ? toStat(entryByCid.get(cid))
            : { msgCount: 0, sizeMb: 0, level: 'ok', subagentCount: 0 };
          teamMembers[slotId] = {
            slotId,
            conversationId: cid,
            name: String(a.name || a.assistant_name || ''),
            role: String(a.role || ''),
            msgCount: st.msgCount,
            sizeMb: st.sizeMb,
            level: st.level,
            subagentCount: st.subagentCount,
          };
        }
      }
    }

    let targetEntry = targetConvId ? (entryByCid.get(targetConvId) || null) : null;
    if (hasMessagesTable && targetConvId && !targetEntry) {
      targetEntry = syncCidEntry(targetConvId);
      entryByCid.set(targetConvId, targetEntry);
    }
    const current = targetEntry ? toStat(targetEntry) : null;
    const subagents = (targetEntry && hasTypeCol) ? targetEntry.subagents.slice() : [];

    const result = {
      ok: true,
      available: true,
      dbFileMb,
      thresholds,
      teamId,
      conversationId: targetConvId,
      current,
      teamMembers,
      subagents,
      subagentCount: current ? current.subagentCount : subagents.length,
    };
    if (_efficiencyCache.has(cacheKey)) {
      _efficiencyCache.delete(cacheKey);
    } else if (_efficiencyCache.size >= EFFICIENCY_CACHE_MAX) {
      const oldestKey = _efficiencyCache.keys().next().value;
      if (oldestKey !== undefined) _efficiencyCache.delete(oldestKey);
    }
    _efficiencyCache.set(cacheKey, { at: Date.now(), fingerprint, value: result });
    return result;
  } catch (err) {
    return {
      ok: false,
      available: true,
      dbFileMb,
      thresholds,
      teamId,
      conversationId,
      current: null,
      teamMembers: {},
      subagents: [],
      subagentCount: 0,
      error: err && err.message ? String(err.message) : String(err),
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

/**
 * 原地切换 AionUi 团队的队长：在单次 SQLite 事务中原子更新
 * `teams.agents` / `teams.lead_agent_id` 与各成员 `conversations.extra.role`，
 * 绝不触碰 `messages`、`mailbox`、`team_tasks`、`acp_session`，100% 保留聊天记录。
 */
function swapAionUiTeamLeaderInDb(opts = {}) {
  const teamId = String(opts.teamId || '').trim();
  const newLeadSlotId = String(opts.newLeadSlotId || '').trim();
  const targetBareAid = stripBarePrefix(opts.newLeadAssistantId || '');
  if (!teamId || (!newLeadSlotId && !targetBareAid)) {
    return { ok: false, error: 'INVALID_PARAMS' };
  }
  const dbPath = opts.dbPath ? path.resolve(opts.dbPath) : defaultAionUiDbPath(opts);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, error: 'AIONUI_DB_NOT_FOUND' };
  }
  let db = null;
  let inTx = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 8000;');
    db.exec('BEGIN IMMEDIATE;');
    inTx = true;

    const row = db.prepare('SELECT id, name, agents, lead_agent_id FROM teams WHERE id = ?').get(teamId);
    if (!row) {
      db.exec('ROLLBACK;');
      inTx = false;
      return { ok: false, error: 'TEAM_NOT_FOUND' };
    }

    let rawAgents = [];
    try {
      const parsed = JSON.parse(String(row.agents || '[]'));
      if (Array.isArray(parsed)) rawAgents = parsed;
    } catch {
      rawAgents = [];
    }

    let targetIdx = -1;
    if (newLeadSlotId) {
      targetIdx = rawAgents.findIndex((a) => String((a && a.slot_id) || '').trim() === newLeadSlotId);
    }
    if (targetIdx < 0 && targetBareAid) {
      targetIdx = rawAgents.findIndex((a) => stripBarePrefix((a && (a.assistant_id || a.assistantId)) || '') === targetBareAid);
    }
    if (targetIdx < 0) {
      db.exec('ROLLBACK;');
      inTx = false;
      return { ok: false, error: 'MEMBER_NOT_IN_TEAM' };
    }

    const targetRaw = rawAgents[targetIdx];
    const resolvedLeadSlotId = String(targetRaw.slot_id || '').trim();
    const resolvedLeadAid = String(targetRaw.assistant_id || targetRaw.assistantId || '').trim();
    const now = Date.now();

    const ordered = [targetRaw, ...rawAgents.filter((_, idx) => idx !== targetIdx)];
    const nextAgents = ordered.map((ag) => ({
      ...ag,
      role: String(ag.slot_id || '').trim() === resolvedLeadSlotId ? 'lead' : 'teammate',
    }));

    db.prepare('UPDATE teams SET agents = ?, lead_agent_id = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nextAgents), resolvedLeadSlotId, now, teamId);

    const hasConversations = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'").get(),
    );
    if (hasConversations) {
      const getConv = db.prepare('SELECT extra FROM conversations WHERE id = ?');
      const updConv = db.prepare('UPDATE conversations SET extra = ?, updated_at = ? WHERE id = ?');
      for (const ag of nextAgents) {
        const cid = String(ag.conversation_id || '').trim();
        if (!cid) continue;
        const cRow = getConv.get(cid);
        if (!cRow) continue;
        let extraObj = {};
        try {
          const parsedExtra = JSON.parse(String(cRow.extra || '{}'));
          if (parsedExtra && typeof parsedExtra === 'object' && !Array.isArray(parsedExtra)) {
            extraObj = parsedExtra;
          }
        } catch {
          extraObj = {};
        }
        extraObj.role = String(ag.slot_id || '').trim() === resolvedLeadSlotId ? 'lead' : 'teammate';
        updConv.run(JSON.stringify(extraObj), now, cid);
      }
    }

    db.exec('COMMIT;');
    inTx = false;
    invalidateSessionHealthCache();
    return {
      ok: true,
      teamId,
      teamName: String(row.name || ''),
      oldLeadSlotId: String(row.lead_agent_id || ''),
      newLeadSlotId: resolvedLeadSlotId,
      newLeadAssistantId: resolvedLeadAid,
      agents: nextAgents,
    };
  } catch (err) {
    if (db && inTx) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err) };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function renameAionUiAgentInDb(opts = {}) {
  const bareId = stripBarePrefix(opts.agentId || opts.assistantId || '');
  const trimmedName = String(opts.newName || opts.name || '').trim();
  if (!bareId || !trimmedName || trimmedName.length > 48) {
    return { ok: false, error: 'INVALID_PARAMS' };
  }
  const dbPath = opts.dbPath ? path.resolve(opts.dbPath) : defaultAionUiDbPath(opts);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: false, error: 'AIONUI_DB_NOT_FOUND' };
  }
  let db = null;
  let inTx = false;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 8000;');
    db.exec('BEGIN IMMEDIATE;');
    inTx = true;

    const now = Date.now();
    let oldName = '';
    const amCols = buildTableColSet(db, 'agent_metadata');
    const hasAidCol = amCols.has('agent_id');
    const hasIdCol = amCols.has('id');
    if ((hasAidCol || hasIdCol) && amCols.has('name')) {
      const whereClause = hasAidCol && hasIdCol
        ? 'agent_id = ? OR id = ?'
        : (hasAidCol ? 'agent_id = ?' : 'id = ?');
      const whereArgs = hasAidCol && hasIdCol ? [bareId, bareId] : [bareId];
      const existing = db.prepare(`SELECT name FROM agent_metadata WHERE ${whereClause} LIMIT 1`).get(...whereArgs);
      if (!existing) {
        db.exec('ROLLBACK;');
        inTx = false;
        return { ok: false, error: 'AGENT_NOT_FOUND' };
      }
      oldName = String(existing.name || '').trim();
      const setParts = ['name = ?'];
      const vals = [trimmedName];
      if (amCols.has('updated_at')) {
        setParts.push('updated_at = ?');
        vals.push(now);
      }
      vals.push(...whereArgs);
      db.prepare(`UPDATE agent_metadata SET ${setParts.join(', ')} WHERE ${whereClause}`).run(...vals);
    } else {
      db.exec('ROLLBACK;');
      inTx = false;
      return { ok: false, error: 'AGENT_METADATA_UNAVAILABLE' };
    }

    let teamsUpdated = 0;
    const teamCols = buildTableColSet(db, 'teams');
    if (teamCols.has('id') && teamCols.has('agents')) {
      const hasTeamUpd = teamCols.has('updated_at');
      const teamRows = db.prepare('SELECT id, agents FROM teams').all();
      const updTeam = hasTeamUpd
        ? db.prepare('UPDATE teams SET agents = ?, updated_at = ? WHERE id = ?')
        : db.prepare('UPDATE teams SET agents = ? WHERE id = ?');
      for (const tr of teamRows) {
        if (!tr || !tr.id) continue;
        let arr = null;
        try {
          const parsed = JSON.parse(String(tr.agents || '[]'));
          if (Array.isArray(parsed)) arr = parsed;
        } catch {
          arr = null;
        }
        if (!arr) continue;
        let changed = false;
        const nextArr = arr.map((a) => {
          if (!a || typeof a !== 'object') return a;
          const aBare = stripBarePrefix(a.assistant_id || a.assistantId || a.agent_id || '');
          if (aBare !== bareId) return a;
          const nextObj = { ...a };
          if (nextObj.name !== trimmedName) {
            nextObj.name = trimmedName;
            changed = true;
          }
          if (Object.prototype.hasOwnProperty.call(nextObj, 'assistant_name') && nextObj.assistant_name !== trimmedName) {
            nextObj.assistant_name = trimmedName;
            changed = true;
          }
          return nextObj;
        });
        if (changed) {
          if (hasTeamUpd) updTeam.run(JSON.stringify(nextArr), now, String(tr.id));
          else updTeam.run(JSON.stringify(nextArr), String(tr.id));
          teamsUpdated += 1;
        }
      }
    }

    let conversationsRenamed = 0;
    const convCols = buildTableColSet(db, 'conversations');
    if (oldName && oldName !== trimmedName && convCols.has('id') && convCols.has('name')) {
      const hasExtra = convCols.has('extra');
      const convRows = hasExtra
        ? db.prepare('SELECT id, extra FROM conversations WHERE name = ?').all(oldName)
        : db.prepare('SELECT id FROM conversations WHERE name = ?').all(oldName);
      const updConvName = db.prepare('UPDATE conversations SET name = ? WHERE id = ?');
      for (const cr of convRows) {
        if (!cr || !cr.id) continue;
        let extraAid = '';
        if (hasExtra && cr.extra) {
          try {
            const parsedExtra = JSON.parse(String(cr.extra));
            if (parsedExtra && typeof parsedExtra === 'object') {
              extraAid = stripBarePrefix(parsedExtra.assistant_id || parsedExtra.assistantId || '');
            }
          } catch { /* ignore */ }
        }
        if (extraAid && extraAid !== bareId) continue;
        updConvName.run(trimmedName, String(cr.id));
        conversationsRenamed += 1;
      }
    }

    db.exec('COMMIT;');
    inTx = false;
    invalidateSessionHealthCache();
    return {
      ok: true,
      agentId: bareId,
      assistantId: ensureBareId(bareId),
      oldName,
      newName: trimmedName,
      teamsUpdated,
      conversationsRenamed,
    };
  } catch (err) {
    if (db && inTx) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err) };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  resolveHomeDir,
  resolveAppDataDir,
  defaultAionUiDbPath,
  defaultAssistantRulesBase,
  stripBarePrefix,
  ensureBareId,
  deriveUserDirId,
  isAionUiAvailable,
  readAionUiSnapshot,
  syncAionUiConversationRuleSnapshots,
  syncAionUiAssistantRules,
  SESSION_HEALTH_DEFAULTS,
  readAionUiSessionHealth,
  readAionUiSessionHealthAsync,
  getCachedSessionHealth,
  invalidateSessionHealthCache,
  readConversationEfficiency,
  searchAionUiMessages,
  swapAionUiTeamLeaderInDb,
  renameAionUiAgentInDb,
};
