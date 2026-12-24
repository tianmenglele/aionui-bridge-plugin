'use strict';
/**
 * Sidebar status aggregation across teams and standalone conversations.
 * Read-only SQLite access; zero external side effects.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const adapter = require('../team-roles-aionui-adapter');
const {
  STALE_ERROR_DISPLAY_MS,
  WAIT_CONFIRM_RE,
  PENDING_TRIGGER_MAX_AGE_MS,
  setLruCache,
  safeJsonParse,
  compactText,
  normalizeActionStatus,
  isRunningStatus,
  isErrorStatus,
  parseStateMarker,
  stripReplyFormatting,
  stripWaitingNoise,
  isLeadRole,
  formatLeadWaitDetail,
  detectWaitingReplyLabel,
  extractWaitingDetail,
  parseQuotaResetTs,
  detectRateLimitOrFatalErrorText,
  extractTipsErrorMessage,
  classifyErrorSeverity,
  normalizeBackendKey,
} = require('./parsers');

const SIDEBAR_CACHE_TTL_MS = 8000;
const SIDEBAR_ERROR_CACHE_TTL_MS = 4000;
const MAX_SIDEBAR_CACHE = 8;
const sidebarStatusCache = new Map();
const teamTasksSchemaCache = new Map();
const mailboxCache = new Map();
const AUX_CACHE_MAX = 16;

function clearSidebarStatusCache() {
  sidebarStatusCache.clear();
  teamTasksSchemaCache.clear();
  mailboxCache.clear();
}

function createReadAllTeamsSidebarStatuses(deps) {
  const {
    loadDisabledMemberMap,
    loadArchivedTeamIds,
    isMemberDisabledInSet,
  } = deps;

function readAllTeamsSidebarStatuses(opts = {}) {
  const dbPath = opts.dbPath || adapter.defaultAionUiDbPath(opts);
  const now = Number(opts.now || Date.now());
  const empty = { ok: true, teams: {}, convs: {}, memberEvents: [], at: now };
  if (!dbPath || !fs.existsSync(dbPath)) return empty;
  let genMap = null;
  let genIds = null;
  if (opts.generatingIds instanceof Map) genMap = opts.generatingIds;
  else if (opts.generatingIds instanceof Set) genIds = opts.generatingIds;
  else if (opts.useGeneratingLog === true || (!opts.dbPath && opts.useGeneratingLog !== false)) {
    try { genMap = require('../aionui-generating-log').readGeneratingConversationMap(now); } catch { genMap = null; }
  }
  const genSig = genMap
    ? Array.from(genMap.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',')
    : (genIds ? Array.from(genIds).sort().join(',') : '');
  let dbStat = { mtimeMs: 0, size: 0, ino: 0 };
  let walStat = { mtimeMs: 0, size: 0 };
  try {
    const ds = fs.statSync(dbPath);
    dbStat = { mtimeMs: ds.mtimeMs, size: ds.size, ino: Number(ds.ino || 0) };
  } catch { /* ignore */ }
  try {
    const ws = fs.statSync(`${dbPath}-wal`);
    walStat = { mtimeMs: ws.mtimeMs, size: ws.size };
  } catch { /* wal absent */ }
  const useSidebarCache = opts.noCache !== true && opts.dbPath === undefined;
  let sidebarCacheKey = '';
  if (useSidebarCache) {
    sidebarCacheKey = `${dbPath}|${genSig}|${String(opts.rolesPath || '')}`;
    const sc = sidebarStatusCache.get(sidebarCacheKey);
    const scTtl = (sc && sc.hasError) ? SIDEBAR_ERROR_CACHE_TTL_MS : SIDEBAR_CACHE_TTL_MS;
    if (sc
      && sc.dbMtimeMs === dbStat.mtimeMs
      && sc.dbSize === dbStat.size
      && sc.walMtimeMs === walStat.mtimeMs
      && sc.walSize === walStat.size
      && Math.abs(now - sc.at) < scTtl) {
      return sc.payload;
    }
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const resolvedDbPath = path.resolve(dbPath);
    const disabledMap = loadDisabledMemberMap(opts);
    const archivedTeamIds = loadArchivedTeamIds(opts);
    const convMap = new Map();
    const acpMap = new Map();
    try {
      const cRows = db.prepare('SELECT id, status, extra, updated_at FROM conversations').all() || [];
      for (const cr of cRows) {
        if (cr && cr.id) convMap.set(String(cr.id), cr);
      }
    } catch { /* ignore */ }
    try {
      const aRows = db.prepare('SELECT conversation_id, session_status FROM acp_session').all() || [];
      for (const ar of aRows) {
        if (ar && ar.conversation_id) acpMap.set(String(ar.conversation_id), String(ar.session_status || '').trim().toLowerCase());
      }
    } catch { /* ignore */ }
    let msgStmt = null;
    try {
      msgStmt = db.prepare('SELECT type, position, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10');
    } catch { /* ignore */ }

    let formalMailboxByTeam = new Map();
    try {
      const mbProbe = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS mr, COUNT(*) AS cnt FROM mailbox').get() || { mr: 0, cnt: 0 };
      const mbMr = Number(mbProbe.mr || 0);
      const mbCnt = Number(mbProbe.cnt || 0);
      const bucketMinute = Math.floor(now / 60000);
      const cachedMb = mailboxCache.get(resolvedDbPath);
      if (cachedMb
        && cachedMb.dbIno === dbStat.ino
        && cachedMb.mr === mbMr
        && cachedMb.cnt === mbCnt
        && cachedMb.bucketMinute === bucketMinute) {
        formalMailboxByTeam = cachedMb.byTeam;
      } else {
        const mbSince = now - (14 * 24 * 3600 * 1000);
        const mbRows = db.prepare("SELECT team_id, from_agent_id, to_agent_id, created_at FROM mailbox WHERE type = 'message' AND created_at >= ? ORDER BY created_at DESC LIMIT 400").all(mbSince) || [];
        for (const mb of mbRows) {
          if (!mb || !mb.team_id) continue;
          const tidKey = String(mb.team_id);
          if (!formalMailboxByTeam.has(tidKey)) formalMailboxByTeam.set(tidKey, []);
          formalMailboxByTeam.get(tidKey).push({
            from: String(mb.from_agent_id || '').trim(),
            to: String(mb.to_agent_id || '').trim(),
            at: Number(mb.created_at || 0),
          });
        }
        setLruCache(mailboxCache, resolvedDbPath, {
          dbIno: dbStat.ino,
          mr: mbMr,
          cnt: mbCnt,
          bucketMinute,
          byTeam: formalMailboxByTeam,
        }, AUX_CACHE_MAX);
      }
    } catch { /* mailbox table may be absent in unit tests */ }

    const openTasksByTeam = new Map();
    const dispatchableTasksByTeam = new Map();
    const boardUsedTeams = new Set();
    try {
      let ttSchema = teamTasksSchemaCache.get(resolvedDbPath);
      if (!ttSchema || ttSchema.dbIno !== dbStat.ino) {
        const ttCols = db.prepare('PRAGMA table_info(team_tasks)').all() || [];
        const colSet = new Set(ttCols.map((c) => String((c && c.name) || '').toLowerCase()));
        ttSchema = {
          dbIno: dbStat.ino,
          hasIdCol: colSet.has('id'),
          hasBlockedByCol: colSet.has('blocked_by'),
          hasUpdatedCol: colSet.has('updated_at'),
          hasTable: colSet.size > 0,
        };
        setLruCache(teamTasksSchemaCache, resolvedDbPath, ttSchema, AUX_CACHE_MAX);
      }
      if (ttSchema.hasTable) {
        const selCols = [
          ttSchema.hasIdCol ? 'id' : 'rowid AS id',
          'team_id',
          'status',
          ttSchema.hasBlockedByCol ? 'blocked_by' : null,
        ].filter(Boolean).join(', ');
        const orderSql = ttSchema.hasUpdatedCol ? ' ORDER BY updated_at DESC' : '';
        const ttRows = db.prepare(`SELECT ${selCols} FROM team_tasks${orderSql} LIMIT 3000`).all() || [];
        const closedTaskIds = new Set();
        for (const tr of ttRows) {
          if (!tr) continue;
          const stLow = String(tr.status || '').trim().toLowerCase();
          if (stLow === 'completed' || stLow === 'done' || stLow === 'cancelled' || stLow === 'deleted') {
            if (tr.id !== undefined && tr.id !== null) closedTaskIds.add(String(tr.id));
          }
        }
        for (const tr of ttRows) {
          if (!tr || !tr.team_id) continue;
          const tidKey = String(tr.team_id);
          boardUsedTeams.add(tidKey);
          const stLow = String(tr.status || '').trim().toLowerCase();
          if (stLow !== 'pending' && stLow !== 'in_progress') continue;
          openTasksByTeam.set(tidKey, (openTasksByTeam.get(tidKey) || 0) + 1);
          let isBlocked = false;
          if (ttSchema.hasBlockedByCol && tr.blocked_by !== undefined && tr.blocked_by !== null) {
            const parsedBlock = typeof tr.blocked_by === 'string' ? safeJsonParse(tr.blocked_by) : tr.blocked_by;
            if (Array.isArray(parsedBlock) && parsedBlock.length > 0) {
              isBlocked = parsedBlock.some((bid) => bid !== undefined && bid !== null && String(bid).trim() && !closedTaskIds.has(String(bid).trim()));
            }
          }
          if (!isBlocked) {
            dispatchableTasksByTeam.set(tidKey, (dispatchableTasksByTeam.get(tidKey) || 0) + 1);
          }
        }
      }
    } catch {
      teamTasksSchemaCache.delete(resolvedDbPath);
      /* team_tasks table may be absent in unit tests */
    }

    const hasFormalMailAfter = (tidKey, fromId, toId, afterTs) => {
      if (!tidKey || !fromId || !toId) return false;
      const list = formalMailboxByTeam.get(tidKey);
      if (!list || !list.length) return false;
      for (const entry of list) {
        if (entry.at > afterTs && entry.from === fromId && entry.to === toId) return true;
      }
      return false;
    };

    const convRawCache = new Map();
    const loadConvRaw = (cid) => {
      if (cid && convRawCache.has(cid)) return convRawCache.get(cid);
      const conv = cid ? convMap.get(cid) : null;
      const convSt = String((conv && conv.status) || '').trim().toLowerCase();
      const acpSt = cid ? (acpMap.get(cid) || '') : '';
      let hasActiveTool = false;
      let hasAnyLeft = false;
      let latestKind = '';
      let latestLeftText = '';
      let latestLeftTextAt = 0;
      let sawNonCompactTriggerBeforeLeftText = false;
      let latestErr = '';
      let latestErrKind = '';
      let lastErrAt = 0;
      let lastErrKind = '';
      let lastErrText = '';
      let lastErrRawText = '';
      let lastOkAt = 0;
      let lastUserTriggerAt = 0;
      let latestPendingAt = 0;
      let latestToolAt = 0;
      let latestToolStatus = '';
      let latestToolIsCompletedCompact = false;
      let latestActivityAt = Number((conv && conv.updated_at) || 0);
      let msgs = [];
      if (msgStmt && cid) {
        try { msgs = msgStmt.all(cid) || []; } catch { msgs = []; }
        for (const mr of msgs) {
          if (!mr) continue;
          const mAt = Number(mr.created_at || 0);
          if (mAt > latestActivityAt) latestActivityAt = mAt;
          if (mr.type === 'tips') {
            const errTxt = extractTipsErrorMessage(mr.content);
            if (errTxt) {
              const errKind = classifyErrorSeverity(`${errTxt} ${String(mr.content || '')}`);
              hasAnyLeft = true;
              if (!latestKind) { latestKind = 'left_error'; latestErr = errTxt; latestErrKind = errKind; }
              if (!lastErrAt) {
                lastErrAt = mAt;
                lastErrText = errTxt;
                lastErrRawText = String(`${errTxt} ${String(mr.content || '')}`).slice(0, 400);
                lastErrKind = errKind;
              }
            }
          } else if (mr.type === 'tool_call' || mr.type === 'acp_tool_call') {
            hasAnyLeft = true;
            const settled = latestKind === 'left_text' || latestKind === 'left_error';
            if (!latestKind) latestKind = 'left_tool';
            const mc = safeJsonParse(mr.content);
            const rawSt = mr.type === 'tool_call'
              ? (mc && mc.status)
              : (mc && mc.update && mc.update.status);
            const normSt = normalizeActionStatus(rawSt);
            const toolLabel = String((mc && (mc.title || mc.name || (mc.update && mc.update.title))) || '');
            if (!settled && !latestToolAt && mAt > 0) {
              latestToolAt = mAt;
              latestToolStatus = normSt;
              if (normSt === 'completed' && /compact[\s_-]+conversation/i.test(toolLabel)) {
                latestToolIsCompletedCompact = true;
              }
            }
            const isLongTool = mr.type === 'acp_tool_call'
              || /run_command|local_job|bash|shell|exec|workflow|subagent|invoke_subagent|run_workflow/i.test(toolLabel);
            const maxRunMs = isLongTool ? 600000 : 120000;
            if (!settled && mAt > 0 && (now - mAt) <= maxRunMs && normSt === 'running') {
              hasActiveTool = true;
            }
            if (normSt === 'completed' && mAt > lastOkAt) {
              lastOkAt = mAt;
            }
          } else if (mr.type === 'text') {
            const mc = safeJsonParse(mr.content);
            const isTeamTrig = Boolean(mc && (mc.teammate_message || mc.teammateMessage));
            const txt = String((mc && (mc.content || mc.text)) || (mc ? '' : (mr.content || ''))).trim();
            if (!txt) continue;
            if (mr.position === 'right' || isTeamTrig) {
              if (!latestLeftText && (isTeamTrig || !/^\/compact\b/i.test(txt))) {
                sawNonCompactTriggerBeforeLeftText = true;
              }
              if (latestKind === 'left_tool' && !isTeamTrig && /^\/compact\b/i.test(txt)) {
                latestToolIsCompletedCompact = true;
              }
              if (!latestKind) { latestKind = 'pending_trigger'; latestPendingAt = mAt; }
              if (mr.position === 'right' && !isTeamTrig && !/^\/[a-z]/i.test(txt) && !lastUserTriggerAt && mAt > 0) {
                lastUserTriggerAt = mAt;
              }
            } else if (mr.position === 'left') {
              hasAnyLeft = true;
              if (!latestLeftText) {
                latestLeftText = txt;
                latestLeftTextAt = mAt;
              }
              if (!latestKind) latestKind = 'left_text';
              const fatalInfo = detectRateLimitOrFatalErrorText(txt);
              if (fatalInfo) {
                if (!lastErrAt) {
                  lastErrAt = mAt;
                  lastErrText = fatalInfo.detail || txt;
                  lastErrRawText = String(txt).slice(0, 400);
                  lastErrKind = classifyErrorSeverity(`${fatalInfo.label || ''} ${fatalInfo.detail || ''} ${txt}`);
                }
              } else if (mAt > lastOkAt) {
                lastOkAt = mAt;
              }
            }
          }
        }
      }
      let prevActivityGapMs = 0;
      if (lastUserTriggerAt > 0 && msgs.length) {
        let prevMsgAt = 0;
        for (const mr of msgs) {
          if (!mr) continue;
          const mAt = Number(mr.created_at || 0);
          if (mAt > 0 && mAt < lastUserTriggerAt) {
            prevMsgAt = mAt;
            break;
          }
        }
        if (prevMsgAt > 0) prevActivityGapMs = lastUserTriggerAt - prevMsgAt;
      }
      if ((isErrorStatus(convSt) || isErrorStatus(acpSt)) && !lastErrAt) {
        lastErrAt = Number((conv && conv.updated_at) || 0);
        lastErrKind = 'upstream_error';
        if (!lastErrText) lastErrText = '会话异常';
      }
      const hasFreshPendingTrigger = Boolean(latestKind === 'pending_trigger' && latestPendingAt > 0 && (now - latestPendingAt) <= PENDING_TRIGGER_MAX_AGE_MS);
      const canInheritPreCompactWaitText = Boolean(
        latestKind === 'left_tool'
        && latestToolIsCompletedCompact
        && latestLeftText
        && !sawNonCompactTriggerBeforeLeftText,
      );
      const hasWaitCandidateText = Boolean((latestKind === 'left_text' || canInheritPreCompactWaitText) && latestLeftText);
      const cleanedLeftText = hasWaitCandidateText ? stripWaitingNoise(latestLeftText) : '';
      const leftTail = cleanedLeftText.length > 900 ? cleanedLeftText.slice(-900) : cleanedLeftText;
      const mkLeft = hasWaitCandidateText ? parseStateMarker(latestLeftText) : '';
      const waitingUserConfirm = mkLeft
        ? (mkLeft === 'waiting_user')
        : Boolean(leftTail && WAIT_CONFIRM_RE.test(leftTail));
      const hasRecentMidTurnTool = Boolean(latestKind === 'left_tool' && latestToolStatus !== 'cancelled' && latestToolStatus !== 'error' && !latestToolIsCompletedCompact && latestToolAt > 0 && (now - latestToolAt) <= 45000);
      const explicitStoppedError = Boolean(
        (isErrorStatus(convSt) || isErrorStatus(acpSt))
        && !isRunningStatus(convSt)
        && !isRunningStatus(acpSt)
        && (latestKind === 'left_error' || lastErrAt >= latestToolAt),
      );
      const hasFatalLeftText = Boolean(latestKind === 'left_text' && latestLeftText && detectRateLimitOrFatalErrorText(latestLeftText));
      const raw = {
        convSt,
        acpSt,
        hasActiveTool,
        hasAnyLeft,
        latestKind,
        latestLeftText,
        latestLeftTextAt,
        latestErr,
        latestErrKind,
        lastErrAt,
        lastErrKind,
        lastErrText,
        lastErrRawText,
        lastOkAt,
        lastUserTriggerAt,
        prevActivityGapMs,
        latestActivityAt,
        hasFreshPendingTrigger,
        hasWaitCandidateText,
        waitingUserConfirm,
        hasRecentMidTurnTool,
        explicitStoppedError,
        hasFatalLeftText,
      };
      if (cid) convRawCache.set(cid, raw);
      return raw;
    };

    const inspectSingleConv = (cid, otherActive = false, inspectOpts = {}) => {
      const {
        convSt,
        acpSt,
        hasActiveTool,
        hasAnyLeft,
        latestKind,
        latestLeftText,
        latestLeftTextAt,
        latestErr,
        latestErrKind,
        lastErrAt,
        lastErrKind,
        lastErrText,
        lastErrRawText,
        lastOkAt,
        lastUserTriggerAt,
        prevActivityGapMs,
        latestActivityAt,
        hasFreshPendingTrigger,
        hasWaitCandidateText,
        waitingUserConfirm,
        hasRecentMidTurnTool,
        explicitStoppedError,
        hasFatalLeftText,
      } = loadConvRaw(cid);
      const isSoftErrKind = (k) => k === 'interrupted_wait' || k === 'user_cancelled';
      let state = 'idle';
      let waitLabel = '';
      let waitDetail = '';
      if (explicitStoppedError) state = 'error';
      else if (isRunningStatus(convSt) || isRunningStatus(acpSt) || hasActiveTool || hasRecentMidTurnTool) state = 'working';
      else if (latestKind === 'left_error' && isSoftErrKind(latestErrKind || lastErrKind) && !isErrorStatus(convSt) && !isErrorStatus(acpSt)) state = 'idle';
      else if (latestKind === 'left_error' || isErrorStatus(convSt) || isErrorStatus(acpSt)) state = 'error';
      else if (hasFatalLeftText) state = 'error';
      else if (hasFreshPendingTrigger) {
        state = 'waiting';
        waitLabel = '等待回复';
        waitDetail = '有新消息待回复';
      } else if (hasWaitCandidateText) {
        const wLbl = detectWaitingReplyLabel(latestLeftText, otherActive, {
          isTeammate: Boolean(inspectOpts && inspectOpts.isTeammate),
          leadProgressedAfter: Boolean(inspectOpts && inspectOpts.leadProgressedAfter),
        });
        if (wLbl) {
          state = 'waiting';
          waitLabel = wLbl;
          waitDetail = extractWaitingDetail(latestLeftText, 40);
        } else if (hasAnyLeft && latestErr && !isSoftErrKind(latestErrKind || lastErrKind)) {
          state = 'error';
        } else if (hasAnyLeft) {
          state = 'done';
        }
      } else if (hasAnyLeft && latestErr && !isSoftErrKind(latestErrKind || lastErrKind)) state = 'error';
      else if (hasAnyLeft) state = 'done';
      if (state !== 'working' && cid) {
        if (genIds && genIds.has(cid)) {
          state = 'working';
          waitLabel = '';
          waitDetail = '';
        } else if (genMap && genMap.has(cid)) {
          const genAt = Number(genMap.get(cid) || 0);
          if (genAt > 0) {
            const errBlocksGen = state === 'error' && (
              lastErrAt >= genAt
              || ((isErrorStatus(convSt) || isErrorStatus(acpSt)) && !isRunningStatus(convSt) && !isRunningStatus(acpSt))
            );
            const replyBlocksGen = !isRunningStatus(convSt)
              && !isRunningStatus(acpSt)
              && latestKind === 'left_text'
              && latestLeftTextAt > genAt + 1000
              && (now - genAt) > 12000;
            if (!errBlocksGen && !replyBlocksGen) {
              state = 'working';
              waitLabel = '';
              waitDetail = '';
            }
          }
        }
      }
      const staleError = Boolean(state === 'error' && latestActivityAt > 0 && (now - latestActivityAt) > STALE_ERROR_DISPLAY_MS);
      if (staleError) {
        state = 'idle';
        waitLabel = '';
        waitDetail = '';
      }
      return {
        state,
        waitLabel,
        waitDetail,
        staleError,
        hasFreshPendingTrigger,
        waitingUserConfirm,
        latestLeftTextAt,
        lastErrAt,
        lastErrKind,
        lastErrText,
        lastErrRawText,
        lastOkAt,
        lastUserTriggerAt,
        prevActivityGapMs,
        latestActivityAt,
      };
    };

    const teams = {};
    const teamConvIds = new Set();
    const teamDetails = [];
    const memberEvents = [];
    const recoveredQuotaBackends = new Map();
    const FRESH_WINDOW_MS = 15 * 60 * 1000;
    const MAX_ERR_AGE_MS = 14 * 24 * 3600 * 1000;
    const DORMANT_GAP_MS = 30 * 60 * 1000;

    let tRows = [];
    try {
      tRows = db.prepare('SELECT id, name, agents, updated_at, archived_at FROM teams ORDER BY updated_at DESC LIMIT 40').all() || [];
    } catch {
      try {
        tRows = db.prepare('SELECT id, name, agents, updated_at FROM teams ORDER BY updated_at DESC LIMIT 40').all() || [];
      } catch {
        try {
          tRows = db.prepare('SELECT id, agents FROM teams ORDER BY updated_at DESC LIMIT 40').all() || [];
        } catch { tRows = []; }
      }
    }
    for (const tr of tRows) {
      const tid = String((tr && tr.id) || '').trim();
      if (!tid) continue;
      const ags = safeJsonParse(tr.agents);
      if (!Array.isArray(ags) || !ags.length) continue;
      const teamName = String((tr && tr.name) || '').trim();
      const teamUpdatedAt = Number((tr && tr.updated_at) || 0);
      const isArchived = Boolean((tr && tr.archived_at) || archivedTeamIds.has(tid));
      const disabledSet = disabledMap.get(tid) || null;
      const members = [];
      for (const ag of ags) {
        if (!ag || typeof ag !== 'object') continue;
        const cid = String(ag.conversation_id || ag.conversationId || '').trim();
        if (!cid) continue;
        teamConvIds.add(cid);
        const conv = convMap.get(cid) || null;
        const convExtra = safeJsonParse(conv && conv.extra) || {};
        const slotId = String(ag.slot_id || ag.slotId || cid).trim();
        const aid = String(ag.assistant_id || ag.assistantId || ag.agent_id || '').trim();
        if (isMemberDisabledInSet(disabledSet, slotId, cid, aid)) continue;
        const name = compactText(String(ag.name || ag.assistant_name || ag.agentName || (conv && conv.name) || slotId).trim(), 40);
        const backendKey = normalizeBackendKey(ag.backend || ag.agentType || convExtra.backend || (conv && conv.type) || '', name);
        members.push({
          cid,
          slotId,
          name,
          backendKey,
          isLead: isLeadRole(ag.role),
        });
      }
      if (!members.length) continue;
      const memberInfos = members.map((m) => inspectSingleConv(m.cid, false, { isTeammate: !m.isLead }));
      const states = memberInfos.map((info) => info.state);
      const anyWork = states.includes('working');
      if (anyWork) {
        for (let i = 0; i < members.length; i += 1) {
          if (states[i] === 'done') {
            const refreshed = inspectSingleConv(members[i].cid, true, { isTeammate: !members[i].isLead });
            memberInfos[i] = refreshed;
            states[i] = refreshed.state;
          }
        }
      }
      const leadLatestLeftTextAt = members.reduce((maxTs, m, idx) => (
        m.isLead && Number((memberInfos[idx] && memberInfos[idx].latestLeftTextAt) || 0) > maxTs
          ? Number(memberInfos[idx].latestLeftTextAt)
          : maxTs
      ), 0);
      if (leadLatestLeftTextAt > 0) {
        for (let i = 0; i < members.length; i += 1) {
          if (!members[i].isLead && states[i] === 'waiting' && !(memberInfos[i] && memberInfos[i].hasFreshPendingTrigger)) {
            const mateTextAt = Number((memberInfos[i] && memberInfos[i].latestLeftTextAt) || 0);
            if (mateTextAt > 0 && leadLatestLeftTextAt > mateTextAt) {
              const refreshed = inspectSingleConv(members[i].cid, anyWork, { isTeammate: true, leadProgressedAfter: true });
              memberInfos[i] = refreshed;
              states[i] = refreshed.state;
            }
          }
        }
      }
      const waitMeta = memberInfos.map((info) => ({
        label: String((info && info.waitLabel) || ''),
        detail: String((info && info.waitDetail) || ''),
      }));
      const activeNonLeadNames = [];
      for (let i = 0; i < members.length; i += 1) {
        if (!members[i].isLead && (states[i] === 'working' || (memberInfos[i] && memberInfos[i].hasFreshPendingTrigger))) {
          if (members[i].name) activeNonLeadNames.push(members[i].name);
        }
      }
      const anyNonLeadActive = members.some((m, idx) => !m.isLead && (states[idx] === 'working' || (memberInfos[idx] && memberInfos[idx].hasFreshPendingTrigger)));
      if (anyNonLeadActive) {
        for (let i = 0; i < members.length; i += 1) {
          if (members[i].isLead && (states[i] === 'done' || states[i] === 'idle')) {
            states[i] = 'waiting';
            waitMeta[i] = {
              label: '等待队员反馈',
              detail: formatLeadWaitDetail(activeNonLeadNames),
            };
          }
        }
      }
      let working = 0;
      let waiting = 0;
      let error = 0;
      let done = 0;
      for (const s of states) {
        if (s === 'working') working += 1;
        else if (s === 'waiting') waiting += 1;
        else if (s === 'error') error += 1;
        else if (s === 'done') done += 1;
      }
      const state = working > 0 ? 'working' : (waiting > 0 ? 'waiting' : (error > 0 ? 'error' : (done > 0 ? 'done' : 'idle')));
      const leadIdx = members.findIndex((m) => m.isLead);
      let teamLatestAt = teamUpdatedAt;
      for (const mInfo of memberInfos) {
        if (mInfo && Number(mInfo.latestActivityAt || 0) > teamLatestAt) {
          teamLatestAt = Number(mInfo.latestActivityAt);
        }
      }
      const memberStates = {};
      for (let i = 0; i < members.length; i += 1) {
        const m = members[i];
        if (m && m.slotId) memberStates[m.slotId] = states[i];
      }
      let teamWaitLabel = '';
      let teamWaitDetail = '';
      let teamWaitName = '';
      const pickWaitIdx = (leadIdx >= 0 && states[leadIdx] === 'waiting')
        ? leadIdx
        : states.findIndex((s) => s === 'waiting');
      if (pickWaitIdx >= 0) {
        teamWaitName = String((members[pickWaitIdx] && members[pickWaitIdx].name) || '');
        teamWaitLabel = String((waitMeta[pickWaitIdx] && waitMeta[pickWaitIdx].label) || '');
        teamWaitDetail = String((waitMeta[pickWaitIdx] && waitMeta[pickWaitIdx].detail) || '');
      }
      teams[tid] = {
        state,
        leadState: leadIdx >= 0 ? states[leadIdx] : state,
        memberStates,
        waitLabel: teamWaitLabel,
        waitDetail: teamWaitDetail,
        waitName: teamWaitName,
        working,
        waiting,
        error,
        done,
        total: members.length,
        updatedAt: teamLatestAt,
      };

      if (!isArchived) {
        const leadIdxQ = members.findIndex((m) => m.isLead);
        const leadQ = leadIdxQ >= 0 ? members[leadIdxQ] : members[0];
        for (let i = 0; i < members.length; i += 1) {
          const info = memberInfos[i] || {};
          const st = states[i];
          if (info.lastErrKind !== 'quota_limit' || !(info.lastErrAt > 0)) continue;
          if (st !== 'error' && !info.staleError) continue;
          if ((now - info.lastErrAt) > 8 * 3600 * 1000) continue;
          if (Number(info.lastUserTriggerAt || 0) > info.lastErrAt) continue;
          const resetAt = parseQuotaResetTs(info.lastErrRawText || info.lastErrText || '', info.lastErrAt);
          if (!resetAt || now < resetAt + 90 * 1000 || (now - resetAt) > 6 * 3600 * 1000) continue;
          memberEvents.push({
            kind: 'quota_window_reset',
            teamId: tid,
            teamName,
            leadSlotId: leadQ.slotId,
            leadName: leadQ.name,
            leadState: leadIdxQ >= 0 ? states[leadIdxQ] : st,
            mateSlotId: members[i].slotId,
            mateName: members[i].name,
            mateBackend: members[i].backendKey,
            mateCid: members[i].cid,
            isLead: Boolean(members[i].isLead),
            resetAt,
            stamp: info.lastErrAt,
            at: resetAt,
          });
        }
      }

      if (!isArchived && members.length >= 2) {
        const leadIdx = members.findIndex((m) => m.isLead);
        if (leadIdx >= 0) {
          const lead = members[leadIdx];
          const leadState = states[leadIdx];
          const leadInfo = memberInfos[leadIdx];
          const openTasks = openTasksByTeam.get(tid) || 0;
          const dispatchableTasks = dispatchableTasksByTeam.get(tid) || 0;
          const boardUsed = boardUsedTeams.has(tid);
          const enrichedMembers = members.map((m, idx) => ({ ...m, state: states[idx], info: memberInfos[idx] }));
          teamDetails.push({ tid, teamName, teamUpdatedAt, lead, leadState, leadInfo, openTasks, dispatchableTasks, boardUsed, members: enrichedMembers });

          for (const m of enrichedMembers) {
            if (m.isLead) continue;
            const info = m.info;
            const isRecentRecoveredFromErr = (
              m.state === 'done'
              && info.lastErrAt > 0
              && info.lastOkAt > info.lastErrAt
              && (now - info.lastOkAt) <= FRESH_WINDOW_MS
              && (now - info.lastErrAt) <= MAX_ERR_AGE_MS
            );
            if (isRecentRecoveredFromErr) {
              if (!hasFormalMailAfter(tid, m.slotId, lead.slotId, info.lastErrAt)
                && !hasFormalMailAfter(tid, lead.slotId, m.slotId, info.lastOkAt)) {
                memberEvents.push({
                  kind: 'recovered_after_error',
                  teamId: tid,
                  teamName,
                  leadSlotId: lead.slotId,
                  leadName: lead.name,
                  leadState,
                  mateSlotId: m.slotId,
                  mateName: m.name,
                  mateBackend: m.backendKey,
                  mateCid: m.cid,
                  prevErrKind: info.lastErrKind,
                  prevErrText: compactText(info.lastErrText, 80),
                  stamp: info.lastErrAt,
                  at: info.lastOkAt,
                });
              }
              if (info.lastErrKind === 'quota_limit' && m.backendKey) {
                const prevRec = recoveredQuotaBackends.get(m.backendKey);
                if (!prevRec || info.lastOkAt > prevRec.at) {
                  recoveredQuotaBackends.set(m.backendKey, { fromTeamId: tid, at: info.lastOkAt });
                }
              }
              continue;
            }

            if (m.state === 'done'
              && info.lastUserTriggerAt > 0
              && info.lastOkAt >= info.lastUserTriggerAt
              && (now - info.lastOkAt) <= FRESH_WINDOW_MS
              && info.prevActivityGapMs >= DORMANT_GAP_MS
              && leadState !== 'working'
              && !(leadState === 'waiting' && leadInfo.waitingUserConfirm)
              && (dispatchableTasks > 0 || (!boardUsed && leadInfo.latestActivityAt > 0 && (now - leadInfo.latestActivityAt) <= 6 * 3600 * 1000))
              && !hasFormalMailAfter(tid, m.slotId, lead.slotId, info.lastUserTriggerAt)
              && !hasFormalMailAfter(tid, lead.slotId, m.slotId, info.lastUserTriggerAt)) {
              memberEvents.push({
                kind: 'recovered_from_idle',
                teamId: tid,
                teamName,
                leadSlotId: lead.slotId,
                leadName: lead.name,
                leadState,
                mateSlotId: m.slotId,
                mateName: m.name,
                mateBackend: m.backendKey,
                mateCid: m.cid,
                stamp: info.lastOkAt,
                at: info.lastOkAt,
              });
              continue;
            }

            if (m.state === 'error'
              && (info.lastErrKind === 'quota_limit' || info.lastErrKind === 'auth_required')
              && info.lastErrAt > 0
              && (now - info.lastErrAt) <= FRESH_WINDOW_MS
              && leadState === 'waiting'
              && !hasFormalMailAfter(tid, m.slotId, lead.slotId, info.lastErrAt)
              && !hasFormalMailAfter(tid, lead.slotId, m.slotId, info.lastErrAt)) {
              memberEvents.push({
                kind: 'member_outage_blocking_lead',
                teamId: tid,
                teamName,
                leadSlotId: lead.slotId,
                leadName: lead.name,
                leadState,
                mateSlotId: m.slotId,
                mateName: m.name,
                mateBackend: m.backendKey,
                mateCid: m.cid,
                errKind: info.lastErrKind,
                errText: compactText(info.lastErrText, 80),
                stamp: info.lastErrAt,
                at: info.lastErrAt,
              });
            }
          }
        }
      }
    }

    if (recoveredQuotaBackends.size > 0) {
      for (const td of teamDetails) {
        if (td.leadState === 'error') continue;
        const isTeamRecent = td.openTasks > 0 || (td.teamUpdatedAt > 0 && (now - td.teamUpdatedAt) <= 24 * 3600 * 1000);
        if (!isTeamRecent) continue;
        for (const m of td.members) {
          if (m.isLead || (m.state !== 'error' && !(m.info && m.info.staleError)) || m.info.lastErrKind !== 'quota_limit') continue;
          const rec = m.backendKey ? recoveredQuotaBackends.get(m.backendKey) : null;
          if (!rec || rec.fromTeamId === td.tid) continue;
          if (m.info.lastErrAt > 0 && (now - m.info.lastErrAt) > 48 * 3600 * 1000) continue;
          memberEvents.push({
            kind: 'peer_backend_recovered',
            teamId: td.tid,
            teamName: td.teamName,
            leadSlotId: td.lead.slotId,
            leadName: td.lead.name,
            leadState: td.leadState,
            mateSlotId: m.slotId,
            mateName: m.name,
            mateBackend: m.backendKey,
            mateCid: m.cid,
            stamp: m.info.lastErrAt || rec.at,
            at: rec.at,
          });
        }
      }
    }

    const convs = {};
    let soloRows = [];
    try {
      soloRows = db.prepare('SELECT id, extra FROM conversations ORDER BY updated_at DESC LIMIT 40').all() || [];
    } catch { soloRows = []; }
    let soloCount = 0;
    for (const sr of soloRows) {
      if (soloCount >= 30) break;
      const cid = String((sr && sr.id) || '').trim();
      if (!cid || teamConvIds.has(cid)) continue;
      const ex = safeJsonParse(sr.extra) || {};
      if (ex && ex.teamId) continue;
      soloCount += 1;
      const soloInfo = inspectSingleConv(cid, false);
      convs[cid] = {
        state: soloInfo.state,
        waitLabel: String(soloInfo.waitLabel || ''),
        waitDetail: String(soloInfo.waitDetail || ''),
        updatedAt: soloInfo.latestActivityAt || 0,
      };
    }
    const out = { ok: true, teams, convs, memberEvents, at: now };
    if (useSidebarCache && sidebarCacheKey) {
      let hasErr = false;
      for (const tk of Object.keys(teams)) {
        if (teams[tk] && teams[tk].state === 'error') { hasErr = true; break; }
      }
      if (!hasErr) {
        for (const ck of Object.keys(convs)) {
          if (convs[ck] && convs[ck].state === 'error') { hasErr = true; break; }
        }
      }
      setLruCache(sidebarStatusCache, sidebarCacheKey, {
        at: now,
        dbMtimeMs: dbStat.mtimeMs,
        dbSize: dbStat.size,
        walMtimeMs: walStat.mtimeMs,
        walSize: walStat.size,
        hasError: hasErr,
        payload: out,
      }, MAX_SIDEBAR_CACHE);
    }
    return out;
  } catch {
    return { ok: false, error: 'db_busy_or_unavailable', teams: {}, convs: {}, memberEvents: [], at: now };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

  return readAllTeamsSidebarStatuses;
}

module.exports = {
  SIDEBAR_CACHE_TTL_MS,
  SIDEBAR_ERROR_CACHE_TTL_MS,
  MAX_SIDEBAR_CACHE,
  clearSidebarStatusCache,
  createReadAllTeamsSidebarStatuses,
};
