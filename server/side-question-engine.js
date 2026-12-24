'use strict';
/**
 * 零打断旁路插话引擎（只读 sidecar）：
 * 1. 懒启动常驻 `agy.exe acp --stdio` 子进程，空闲自动回收；
 * 2. 严格只读：拦截全部 `session/request_permission` 请求并一律拒绝，绝不批准工具调用；
 * 3. 只读读取本地 AionUi SQLite（`readOnly: true`）与实时活动状态，拼接简洁上下文包；
 * 4. Antigravity 会话优先尝试 `session/fork`，失败或非 Antigravity 会话自动走 `session/new`；
 * 5. 按对话 key 复用旁路会话（TTL 5 分钟、LRU 8 个），支持异步流式轮询与取消。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const adapter = require('./team-roles-aionui-adapter');
const liveActivityReader = require('./live-activity-reader');
const { BG_WAIT_INTERRUPTED_RE, USER_CANCELLED_RE } = require('./live-activity/parsers');

function resolveAgyBin(explicitBin) {
  const explicit = String(explicitBin || '').trim();
  if (explicit) return explicit;
  const candidates = [
    process.env.CLAUDEBRIDGE_AGY_BIN,
    process.env.AGY_BIN,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : '',
    path.join(os.homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
  ];
  for (const cand of candidates) {
    const p = String(cand || '').trim();
    if (p && fs.existsSync(p)) return p;
  }
  return 'agy.exe';
}

function formatElapsedZh(secRaw) {
  const sec = Math.max(0, Math.floor(Number(secRaw) || 0));
  if (sec <= 0) return '';
  if (sec < 60) return `${sec}秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}分${s}秒` : `${m}分`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${h}小时${rm}分` : `${h}小时`;
}

const DEFAULT_IDLE_CLOSE_MS = 10 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_SIDE_SESSIONS = 8;
const DEFAULT_MAX_JOBS = 40;
const DEFAULT_JOB_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FORK_TIMEOUT_MS = 2800;
const DEFAULT_PROMPT_TIMEOUT_MS = 45000;
const DEFAULT_INIT_TIMEOUT_MS = 15000;
const DEFAULT_RPC_TIMEOUT_MS = 15000;
const DEFAULT_SET_MODEL_TIMEOUT_MS = 2000;
const DEFAULT_SET_CONFIG_TIMEOUT_MS = 2000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1500;
const DEFAULT_SHUTDOWN_GRACE_MS = 150;
const DEFAULT_MAX_QUESTION_LEN = 4000;
const DEFAULT_SIDE_MODEL_ID = 'gemini-helium-low';
const MAX_CONTEXT_CHARS = 6000;
const MAX_MSG_TEXT_CHARS = 700;
const MAX_THINKING_CHARS = 120;
const MAX_MAILBOX_SUMMARY_CHARS = 260;
const MAX_TOOL_CALLS = 4;
const MAX_MESSAGES = 12;
const MAX_MAILBOX_ITEMS = 6;
const MAX_TASKS = 6;
const MAX_TEAMMATES = 4;
const MAX_TEAMMATE_MESSAGES = 2;
const MAX_TEAMMATE_MSG_CHARS = 200;
const MAX_TEAMMATE_BLOCK_CHARS = 800;
const MAX_TEAMMATES_SECTION_CHARS = 2400;
const ANTIGRAVITY_AGENT_ID = 'a9f3c21e';

const READ_ONLY_SYSTEM_PROMPT = '你是只读零打断旁路助手，主对话可能正在后台执行任务。请严格基于上方实时现场、团队其他成员实时进展与近期对话记录，用简洁简体中文直接回答用户插话；若用户在问进度，优先汇总『团队其他成员实时进展』与『实时现场』里正在运行的成员步骤与最新工具状态；如果队友未交正式回执，明确注明是运行中实时状态。禁止调用任何修改或执行工具；看不到的细节如实说明，不要编造。';

function safeJsonParse(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  const s = String(raw).trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function stripDataUrls(raw) {
  return String(raw == null ? '' : raw)
    .replace(/data:image\/[^;\s]+;base64,[A-Za-z0-9+/=_-]+/gi, '[已省略图片数据]')
    .replace(/data:[^;,\s]{1,40};base64,[A-Za-z0-9+/=_-]{64,}/gi, '[已省略二进制数据]');
}

function sanitizeText(raw, maxLen) {
  const cleaned = stripDataUrls(raw)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  if (maxLen > 0 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return cleaned;
}

function sanitizeInline(raw, maxLen) {
  const cleaned = stripDataUrls(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (maxLen > 0 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return cleaned;
}

function extractMessageText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && item.text != null) return String(item.text);
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content === 'object') {
    if (content.content != null) return extractMessageText(content.content);
    if (content.text != null) return String(content.text);
    if (content.thinking != null) return String(content.thinking);
    if (content.thought != null) return String(content.thought);
  }
  return '';
}

function extractToolSummary(parsed, fallbackType) {
  if (!parsed || typeof parsed !== 'object') {
    return { title: String(fallbackType || 'tool'), status: 'unknown' };
  }
  const update = parsed.update && typeof parsed.update === 'object' ? parsed.update : parsed;
  const title = sanitizeInline(
    update.title || update.name || update.toolName || parsed.title || parsed.name || fallbackType || 'tool',
    80,
  );
  const status = sanitizeInline(update.status || parsed.status || 'done', 24) || 'done';
  return { title, status };
}

function stripBarePrefix(raw) {
  return String(raw || '').trim().replace(/^bare:/i, '').trim();
}

function isProcessDeathError(err) {
  if (!err) return false;
  const msg = String(err.message || err || '');
  return /ACP_PROCESS_EXITED|ACP_PROCESS_NOT_RUNNING|ACP_STDIN_WRITE_FAILED/i.test(msg);
}

function isRetriableSidecarError(err) {
  return isSessionMissingError(err) || isProcessDeathError(err);
}

function resolveConvKey(job) {
  if (!job) return '__global__';
  return job.conversationId || (job.teamId ? `team:${job.teamId}` : '__global__');
}

function isSessionMissingError(err) {
  if (!err) return false;
  const code = Number(err.code);
  if (code === -32002) return true;
  const msg = String(err.message || err || '');
  return /session.*(?:not\s+found|unknown|missing|closed|expired|invalid)/i.test(msg);
}

function buildPermissionRejection(params) {
  const options = params && Array.isArray(params.options) ? params.options : [];
  let chosen = options.find((opt) => opt && opt.kind === 'reject_once');
  if (!chosen) {
    chosen = options.find((opt) => opt && opt.kind === 'reject_always');
  }
  const optId = chosen ? (chosen.optionId != null ? chosen.optionId : chosen.id) : undefined;
  if (optId !== undefined && optId !== null && String(optId) !== '') {
    return { outcome: { outcome: 'selected', optionId: optId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function extractChunkText(update) {
  if (!update || typeof update !== 'object') return '';
  const content = update.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && item.text != null) return String(item.text);
        return '';
      })
      .join('');
  }
  if (content && typeof content === 'object' && content.text != null) {
    return String(content.text);
  }
  if (typeof update.text === 'string') return update.text;
  return '';
}

function formatLiveSummary(live) {
  if (!live || !live.ok || live.available === false) return '';
  const lines = [];
  let elapsedText = '';
  if (live.running) {
    const rawElapsedSec = Number(live.elapsedSec) > 0
      ? Number(live.elapsedSec)
      : (Number(live.startedAt) > 0 ? Math.max(0, (Date.now() - Number(live.startedAt)) / 1000) : 0);
    elapsedText = formatElapsedZh(rawElapsedSec);
  }
  const stateLabel = live.running
    ? `运行中（${live.phaseLabel || '执行中'}${elapsedText ? ` · 已运行 ${elapsedText}` : ''}）`
    : `空闲/已完成（${live.phaseLabel || '待命中'}）`;
  lines.push(`当前状态：${stateLabel}`);
  const focus = sanitizeInline(live.explicitFocus || live.currentFocus || live.focus || '', 160);
  if (focus) lines.push(`当前焦点：${focus}`);
  const detail = sanitizeInline(live.phaseDetail || live.detail || '', 140);
  if (detail && detail !== focus) lines.push(`当前细节：${detail}`);
  const st = live.stepsSummary;
  if (st && Number(st.total) > 0) {
    const cur = sanitizeInline(st.currentStep || '', 100);
    lines.push(`步骤进度：${Number(st.done || 0)}/${Number(st.total)}${cur ? `，进行中：${cur}` : ''}`);
  }
  const runningActions = Array.isArray(live.actions)
    ? live.actions.filter((a) => a && a.status === 'running').slice(0, 4)
    : [];
  if (runningActions.length) {
    lines.push(
      `运行中工具：${runningActions
        .map((a) => sanitizeInline(`${a.verb || '工具'}${a.summary ? ` ${a.summary}` : ''}`, 80))
        .filter(Boolean)
        .join('；')}`,
    );
  }
  const doneActions = Array.isArray(live.actions)
    ? live.actions.filter((a) => a && (a.status === 'completed' || a.status === 'done')).slice(0, 3)
    : [];
  if (doneActions.length) {
    lines.push(
      `刚完成步骤：${doneActions
        .map((a) => sanitizeInline(`${a.verb || '工具'}${a.summary ? ` ${a.summary}` : ''}`, 70))
        .filter(Boolean)
        .join('；')}`,
    );
  }
  const runningWorkers = Array.isArray(live.workers)
    ? live.workers.filter((w) => w && w.status === 'running').slice(0, 4)
    : [];
  if (runningWorkers.length) {
    lines.push(
      `运行中子代理/任务：${runningWorkers
        .map((w) => sanitizeInline(`${w.role || w.kindLabel || '任务'}${w.task ? `（${w.task}）` : ''}`, 80))
        .filter(Boolean)
        .join('；')}`,
    );
  }
  const lastErrRaw = sanitizeInline(
    typeof live.lastError === 'string'
      ? live.lastError
      : (live.lastError && (live.lastError.message || live.lastError.detail || live.lastError.content)) || '',
    160,
  );
  if (lastErrRaw) {
    lines.push(
      BG_WAIT_INTERRUPTED_RE.test(lastErrRaw)
        ? '最近提示/异常：上一轮后台等待被打断（非上游故障）'
        : (USER_CANCELLED_RE.test(lastErrRaw) ? '最近提示/异常：已手动停止本轮' : `最近提示/异常：${lastErrRaw}`),
    );
  }
  return sanitizeText(lines.join('\n'), 950);
}

/**
 * 只读采集目标会话现场上下文包（SQLite 只读 + 实时活动汇总）。
 */
function buildLiveContextPacket({ conversationId = '', teamId = '', dbPath, liveActivityFn } = {}) {
  const cid = String(conversationId || '').trim();
  let effectiveTeamId = String(teamId || '').trim();
  const effectiveDbPath = dbPath === undefined ? adapter.defaultAionUiDbPath() : dbPath;

  let convName = '';
  let type = '';
  let agentId = '';
  let sessionId = '';
  let workspace = '';
  let model = '';
  const msgEntries = [];
  const toolEntries = [];
  const mailboxEntries = [];
  const taskEntries = [];
  const taskStats = { total: 0, done: 0, inProgress: 0, pending: 0 };
  const userGoals = [];
  const assistantConclusions = [];
  const tipsEntries = [];
  const teamMates = [];
  const agentLabelMap = new Map();
  const registerAgentLabel = (rawId, label) => {
    const cleanId = String(rawId || '').trim();
    const cleanLabel = sanitizeInline(label || '', 60);
    if (!cleanId || !cleanLabel) return;
    agentLabelMap.set(cleanId.toLowerCase(), cleanLabel);
    const bare = stripBarePrefix(cleanId).toLowerCase();
    if (bare) agentLabelMap.set(bare, cleanLabel);
  };
  const resolveAgentLabel = (rawId) => {
    const cleanId = String(rawId || '').trim();
    if (!cleanId) return '未知';
    const low = cleanId.toLowerCase();
    const bare = stripBarePrefix(cleanId).toLowerCase();
    return agentLabelMap.get(low) || agentLabelMap.get(bare) || sanitizeInline(cleanId, 32);
  };

  if (effectiveDbPath && fs.existsSync(effectiveDbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(effectiveDbPath, { readOnly: true });
      if (cid) {
        let conv = null;
        try {
          conv = db.prepare('SELECT id, name, type, extra, model, status, updated_at FROM conversations WHERE id = ?').get(cid) || null;
        } catch {
          try {
            conv = db.prepare('SELECT id, name, type, extra, updated_at FROM conversations WHERE id = ?').get(cid) || null;
          } catch { /* 表或列缺失时保持为空 */ }
        }
        if (conv) {
          convName = sanitizeInline(conv.name || '', 120);
          if (convName) registerAgentLabel(cid, convName);
          type = String(conv.type || '').trim();
          const extra = safeJsonParse(conv.extra) || {};
          workspace = String(extra.workspace || extra.cwd || extra.workingDir || '').trim();
          model = String(extra.current_model_id || conv.model || '').trim();
          if (!effectiveTeamId && extra.teamId) {
            effectiveTeamId = String(extra.teamId).trim();
          }
        }

        let acpRow = null;
        try {
          acpRow = db.prepare('SELECT agent_id, session_id, session_status, session_config FROM acp_session WHERE conversation_id = ?').get(cid) || null;
        } catch { /* 旧库可能无 acp_session */ }
        if (acpRow) {
          agentId = String(acpRow.agent_id || '').trim();
          sessionId = String(acpRow.session_id || '').trim();
          const sessCfg = safeJsonParse(acpRow.session_config) || {};
          const runtime = sessCfg.runtime || {};
          const cfgSel = runtime.config_selections || {};
          const acpModel = String(cfgSel.model || runtime.current_model_id || '').trim();
          if (acpModel) model = acpModel;
          if (!workspace) {
            workspace = String(sessCfg.cwd || sessCfg.workspace || '').trim();
          }
        }

        let rowsDesc = [];
        try {
          rowsDesc = db.prepare(
            'SELECT type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? AND COALESCE(hidden, 0) != 1 ORDER BY created_at DESC LIMIT ?',
          ).all(cid, MAX_MESSAGES);
        } catch {
          try {
            rowsDesc = db.prepare(
              'SELECT type, position, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?',
            ).all(cid, MAX_MESSAGES);
          } catch { /* 无 messages 表或查询异常 */ }
        }

        const rows = rowsDesc.slice().reverse();
        const rawTools = [];
        for (const r of rows) {
          if (!r) continue;
          const rType = String(r.type || '').trim();
          const parsed = safeJsonParse(r.content);
          if (rType === 'text') {
            const rawText = parsed ? extractMessageText(parsed) : String(r.content || '');
            const text = sanitizeText(rawText, MAX_MSG_TEXT_CHARS);
            if (!text) continue;
            const isTeamMsg = Boolean(parsed && (parsed.teammate_message || parsed.teammateMessage));
            const speaker = isTeamMsg ? '团队消息' : (r.position === 'right' ? '用户' : '助手');
            msgEntries.push(`[${speaker}] ${text}`);
            if (!isTeamMsg && r.position === 'right') {
              const goalLine = sanitizeInline(rawText, 160);
              if (goalLine && !goalLine.startsWith('/')) userGoals.push(goalLine);
            } else if (!isTeamMsg && r.position === 'left') {
              const concLine = sanitizeInline(rawText, 200);
              if (concLine) assistantConclusions.push(concLine);
            }
          } else if (rType === 'thinking') {
            const rawThink = parsed ? extractMessageText(parsed) : String(r.content || '');
            const think = sanitizeInline(rawThink, MAX_THINKING_CHARS);
            if (think) msgEntries.push(`[思考] ${think}`);
          } else if (rType === 'tips') {
            const typeLow = String((parsed && parsed.type) || '').trim().toLowerCase();
            const isTipErr = typeLow === 'error' || Boolean(parsed && parsed.error);
            if (isTipErr) {
              const rawTip = String(
                (parsed && (parsed.content || (parsed.error && parsed.error.message) || parsed.message))
                || r.content
                || '',
              ).trim();
              if (rawTip) {
                if (BG_WAIT_INTERRUPTED_RE.test(rawTip)) {
                  msgEntries.push('[状态提示] 上一轮后台等待被打断（非模型故障）');
                  tipsEntries.push('上一轮后台等待被打断（非模型故障）');
                } else if (USER_CANCELLED_RE.test(rawTip)) {
                  msgEntries.push('[状态提示] 已手动停止本轮');
                  tipsEntries.push('已手动停止本轮');
                } else {
                  const cleanTip = sanitizeInline(rawTip, 220);
                  msgEntries.push(`[异常提示] ${cleanTip}`);
                  tipsEntries.push(cleanTip);
                }
              }
            }
          } else if (rType === 'tool_call' || rType === 'acp_tool_call') {
            rawTools.push(extractToolSummary(parsed, rType));
          }
        }
        for (const t of rawTools.slice(-MAX_TOOL_CALLS)) {
          toolEntries.push(`- ${t.title}（${t.status}）`);
        }
      }

      if (effectiveTeamId) {
        const teamAgentsMeta = [];
        try {
          // 先读取团队成员及对应对话名称，构建可读名称映射供邮件/任务板/队友进展复用
          const teamRow = db.prepare('SELECT agents FROM teams WHERE id = ?').get(effectiveTeamId) || null;
          const agents = safeJsonParse(teamRow && teamRow.agents);
          if (Array.isArray(agents) && agents.length > 0) {
            let mateConvStmt = null;
            try {
              mateConvStmt = db.prepare('SELECT name FROM conversations WHERE id = ?');
            } catch { /* 无 conversations 表时忽略 */ }
            for (const ag of agents) {
              if (!ag || typeof ag !== 'object') continue;
              const slotId = String(ag.slot_id || ag.slotId || '').trim();
              const agCid = String(ag.conversation_id || ag.conversationId || '').trim();
              const assistId = String(ag.assistant_id || ag.assistantId || '').trim();
              const agId = String(ag.agent_id || ag.agentId || '').trim();
              let agConvName = '';
              if (mateConvStmt && agCid) {
                try {
                  const mc = mateConvStmt.get(agCid) || null;
                  if (mc && mc.name) agConvName = sanitizeInline(mc.name, 80);
                } catch { /* 查询异常时回退 agent 字段 */ }
              }
              const readableName = sanitizeInline(
                ag.agentName || ag.name || agConvName || ag.slot_name || ag.role || slotId || agCid,
                60,
              ) || agCid || slotId;
              registerAgentLabel(slotId, readableName);
              registerAgentLabel(agCid, readableName);
              registerAgentLabel(assistId, readableName);
              registerAgentLabel(agId, readableName);
              teamAgentsMeta.push({
                ag,
                slotId,
                cid: agCid,
                aid: assistId || agId,
                name: readableName,
                role: sanitizeInline(ag.role || ag.agentType || '', 40),
              });
            }
          }
        } catch { /* 无 teams 表或 JSON 异常时忽略 */ }

        try {
          const mailRowsDesc = db.prepare(
            'SELECT from_agent_id, to_agent_id, type, summary, content, created_at FROM mailbox WHERE team_id = ? ORDER BY created_at DESC LIMIT ?',
          ).all(effectiveTeamId, MAX_MAILBOX_ITEMS);
          for (const m of mailRowsDesc.slice().reverse()) {
            const rawSummary = m.summary || m.content || '';
            const summary = sanitizeInline(rawSummary, MAX_MAILBOX_SUMMARY_CHARS);
            if (!summary) continue;
            const fromTag = resolveAgentLabel(m.from_agent_id);
            const toTag = resolveAgentLabel(m.to_agent_id);
            mailboxEntries.push(`- ${fromTag} -> ${toTag}：${summary}`);
          }
        } catch { /* 无 mailbox 表时忽略 */ }

        try {
          const colRows = db.prepare('PRAGMA table_info(team_tasks)').all() || [];
          const colSet = new Set(colRows.map((c) => String((c && c.name) || '').toLowerCase()));
          const ownerCol = colSet.has('owner') ? 'owner' : (colSet.has('assignee') ? 'assignee' : (colSet.has('agent_name') ? 'agent_name' : ''));
          const hasUpdatedCol = colSet.has('updated_at');
          const taskCols = ['subject', 'status', ownerCol || null, hasUpdatedCol ? 'updated_at' : null].filter(Boolean).join(', ');
          const orderSql = hasUpdatedCol ? ' ORDER BY updated_at DESC' : '';
          const allTaskRows = db.prepare(`SELECT ${taskCols} FROM team_tasks WHERE team_id = ?${orderSql} LIMIT 200`).all(effectiveTeamId) || [];
          const activeList = [];
          const pendingList = [];
          for (const t of allTaskRows) {
            if (!t) continue;
            const stLow = String(t.status || '').trim().toLowerCase();
            if (stLow === 'cancelled' || stLow === 'canceled' || stLow === 'deleted') continue;
            const title = sanitizeInline(t.subject || '', 120);
            const rawOwner = ownerCol ? String(t[ownerCol] || '').trim() : '';
            const ownerLabel = rawOwner ? resolveAgentLabel(rawOwner) : '';
            if (stLow === 'completed' || stLow === 'done') {
              taskStats.done += 1;
              taskStats.total += 1;
            } else if (stLow === 'in_progress' || stLow === 'running' || stLow === 'active') {
              taskStats.inProgress += 1;
              taskStats.total += 1;
              if (title) activeList.push({ title, ownerLabel, label: '进行中' });
            } else {
              taskStats.pending += 1;
              taskStats.total += 1;
              if (title) pendingList.push({ title, ownerLabel, label: '待办' });
            }
          }
          for (const item of activeList.concat(pendingList).slice(0, MAX_TASKS)) {
            taskEntries.push(`- [${item.label}] ${item.title}${item.ownerLabel ? `（${item.ownerLabel}）` : ''}`);
          }
        } catch { /* 无 team_tasks 表时忽略 */ }

        if (teamAgentsMeta.length > 0) {
          try {
            // 额外采集同队其他成员（最多 4 名）最近 2 条可见文本、工具或异常/状态提示记录
            let mateMsgStmtWithHidden = null;
            let mateMsgStmtNoHidden = null;
            try {
              mateMsgStmtWithHidden = db.prepare(
                "SELECT type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? AND COALESCE(hidden, 0) != 1 AND type IN ('text', 'tool_call', 'acp_tool_call', 'tips') ORDER BY created_at DESC LIMIT ?",
              );
            } catch { /* 旧库可能无 hidden 列 */ }
            if (!mateMsgStmtWithHidden) {
              try {
                mateMsgStmtNoHidden = db.prepare(
                  "SELECT type, position, content, created_at FROM messages WHERE conversation_id = ? AND type IN ('text', 'tool_call', 'acp_tool_call', 'tips') ORDER BY created_at DESC LIMIT ?",
                );
              } catch { /* 无 messages 表时忽略 */ }
            }

            const disabledSet = (() => {
              try {
                const liveMod = require('./live-activity-reader');
                return typeof liveMod.loadDisabledMemberMap === 'function'
                  ? (liveMod.loadDisabledMemberMap().get(String(effectiveTeamId)) || null)
                  : null;
              } catch { return null; }
            })();
            const seenMateCids = new Set();
            for (const tm of teamAgentsMeta) {
              if (teamMates.length >= MAX_TEAMMATES) break;
              const mateSlotId = tm.slotId;
              const mateCid = tm.cid;
              const mateAid = tm.aid;
              if (!mateCid || mateCid === cid || seenMateCids.has(mateCid)) continue;
              if (disabledSet && (
                (mateSlotId && disabledSet.has(mateSlotId))
                || disabledSet.has(mateCid)
                || (mateAid && (disabledSet.has(mateAid) || disabledSet.has(stripBarePrefix(mateAid))))
              )) continue;
              seenMateCids.add(mateCid);

              let mateRowsDesc = [];
              if (mateMsgStmtWithHidden) {
                try {
                  mateRowsDesc = mateMsgStmtWithHidden.all(mateCid, MAX_TEAMMATE_MESSAGES);
                } catch {
                  try {
                    mateRowsDesc = db.prepare(
                      "SELECT type, position, content, created_at FROM messages WHERE conversation_id = ? AND type IN ('text', 'tool_call', 'acp_tool_call', 'tips') ORDER BY created_at DESC LIMIT ?",
                    ).all(mateCid, MAX_TEAMMATE_MESSAGES);
                  } catch { /* 查询异常时忽略 */ }
                }
              } else if (mateMsgStmtNoHidden) {
                try {
                  mateRowsDesc = mateMsgStmtNoHidden.all(mateCid, MAX_TEAMMATE_MESSAGES);
                } catch { /* 查询异常时忽略 */ }
              }

              const recentMsgs = [];
              for (const r of mateRowsDesc.slice().reverse()) {
                if (!r) continue;
                const rType = String(r.type || '').trim();
                const parsed = safeJsonParse(r.content);
                if (rType === 'text') {
                  const rawText = parsed ? extractMessageText(parsed) : String(r.content || '');
                  const body = sanitizeInline(rawText, MAX_TEAMMATE_MSG_CHARS);
                  if (!body) continue;
                  const isTeamMsg = Boolean(parsed && (parsed.teammate_message || parsed.teammateMessage));
                  const speaker = isTeamMsg ? '团队消息' : (r.position === 'right' ? '用户' : '助手');
                  recentMsgs.push(sanitizeInline(`[${speaker}] ${body}`, MAX_TEAMMATE_MSG_CHARS));
                } else if (rType === 'tips') {
                  const typeLow = String((parsed && parsed.type) || '').trim().toLowerCase();
                  const isTipErr = typeLow === 'error' || Boolean(parsed && parsed.error);
                  if (isTipErr) {
                    const rawTip = String(
                      (parsed && (parsed.content || (parsed.error && parsed.error.message) || parsed.message))
                      || r.content
                      || '',
                    ).trim();
                    if (rawTip) {
                      if (BG_WAIT_INTERRUPTED_RE.test(rawTip)) {
                        recentMsgs.push(sanitizeInline('[状态提示] 上一轮后台等待被打断（非模型故障）', MAX_TEAMMATE_MSG_CHARS));
                      } else if (USER_CANCELLED_RE.test(rawTip)) {
                        recentMsgs.push(sanitizeInline('[状态提示] 已手动停止本轮', MAX_TEAMMATE_MSG_CHARS));
                      } else {
                        recentMsgs.push(sanitizeInline(`[异常提示] ${sanitizeInline(rawTip, 160)}`, MAX_TEAMMATE_MSG_CHARS));
                      }
                    }
                  }
                } else if (rType === 'tool_call' || rType === 'acp_tool_call') {
                  const t = extractToolSummary(parsed, rType);
                  recentMsgs.push(sanitizeInline(`[工具] ${t.title}（${t.status}）`, MAX_TEAMMATE_MSG_CHARS));
                }
              }

              teamMates.push({
                cid: mateCid,
                name: tm.name,
                role: tm.role,
                recentMsgs,
              });
            }
          } catch { /* 查询队友消息异常时忽略 */ }
        }
      }
    } catch {
      /* 严格容错，DB 读取失败不阻塞旁路 */
    } finally {
      if (db) {
        try { db.close(); } catch { /* ignore */ }
      }
    }
  }

  let live = null;
  const effectiveLiveFn = liveActivityFn === undefined
    ? (effectiveDbPath ? liveActivityReader.readConversationLiveActivity : null)
    : liveActivityFn;
  if (typeof effectiveLiveFn === 'function' && (cid || effectiveTeamId)) {
    try {
      live = effectiveLiveFn({
        conversationId: cid,
        teamId: effectiveTeamId,
        ...(effectiveDbPath ? { aionUiDbPath: effectiveDbPath } : {}),
      });
    } catch {
      live = null;
    }
  }

  let anyMateRunning = false;
  const teammateBlocks = [];
  if (teamMates.length > 0) {
    for (const mate of teamMates) {
      let mateLive = null;
      if (typeof effectiveLiveFn === 'function') {
        try {
          mateLive = effectiveLiveFn({
            conversationId: mate.cid,
            teamId: effectiveTeamId,
            ...(effectiveDbPath ? { aionUiDbPath: effectiveDbPath } : {}),
          });
        } catch {
          mateLive = null;
        }
      }
      if (mateLive && mateLive.running === true) {
        anyMateRunning = true;
      }
      const mateLiveText = formatLiveSummary(mateLive);
      const mateLines = [];
      if (mateLiveText) mateLines.push(mateLiveText);
      if (mate.recentMsgs.length > 0) {
        mateLines.push('最新记录：');
        for (const msgLine of mate.recentMsgs) {
          mateLines.push(`- ${msgLine}`);
        }
      }
      if (!mateLines.length) continue;
      const mateHeader = mate.role && mate.role !== mate.name
        ? `### ${mate.name}（${mate.role}）`
        : `### ${mate.name}`;
      teammateBlocks.push(sanitizeText(`${mateHeader}\n${mateLines.join('\n')}`, MAX_TEAMMATE_BLOCK_CHARS));
    }
  }

  const liveSummary = formatLiveSummary(live);
  const teamLiveSummary = teammateBlocks.length
    ? sanitizeText(teammateBlocks.join('\n\n'), MAX_TEAMMATES_SECTION_CHARS)
    : '';
  const sections = [];
  const meta = [];
  if (convName) meta.push(`会话：${convName}`);
  if (type) meta.push(`类型：${type}`);
  if (model) meta.push(`模型：${sanitizeInline(model, 80)}`);
  if (workspace) meta.push(`工作区：${sanitizeInline(workspace, 160)}`);
  if (meta.length) sections.push(`## 会话信息\n${meta.join(' | ')}`);
  if (liveSummary) sections.push(`## 实时现场\n${liveSummary}`);
  if (teamLiveSummary) sections.push(`## 团队其他成员实时进展\n${teamLiveSummary}`);
  if (taskStats.total > 0 || taskEntries.length) {
    const taskHeader = `## 团队任务（已完成 ${taskStats.done} / 进行中 ${taskStats.inProgress} / 待办 ${taskStats.pending}）`;
    sections.push(taskEntries.length ? `${taskHeader}\n${taskEntries.join('\n')}` : taskHeader);
  }
  if (mailboxEntries.length) sections.push(`## 最近团队邮件\n${mailboxEntries.join('\n')}`);
  if (toolEntries.length) sections.push(`## 最近工具调用\n${toolEntries.join('\n')}`);
  if (msgEntries.length) sections.push(`## 近期对话记录\n${msgEntries.join('\n')}`);

  const contextText = sanitizeText(sections.join('\n\n'), MAX_CONTEXT_CHARS);
  const selfRunning = Boolean(live && live.running);

  return {
    conversationId: cid,
    teamId: effectiveTeamId,
    convName,
    type,
    agentId,
    sessionId,
    workspace,
    model,
    running: selfRunning,
    teamAnyRunning: selfRunning || anyMateRunning,
    liveSummary,
    teamLiveSummary,
    taskStats,
    taskEntries,
    mailboxEntries,
    userGoals: userGoals.slice(-3),
    assistantConclusions: assistantConclusions.slice(-2),
    tipsEntries: tipsEntries.slice(-4),
    liveRaw: live,
    recentMessagesTail: msgEntries.slice(-3),
    recentToolsTail: toolEntries.slice(-3),
    contextText,
  };
}

/**
 * 旁路模型不可用时的本地实时现场速报兜底回答。
 */
function buildLocalLiveFallbackAnswer(ctx, question, err) {
  if (!ctx || typeof ctx !== 'object') return '';
  const hasLive = Boolean(ctx.liveSummary);
  const hasTeam = Boolean(ctx.teamLiveSummary);
  const hasTasks = Boolean(ctx.taskStats && ctx.taskStats.total > 0);
  const hasTools = Array.isArray(ctx.recentToolsTail) && ctx.recentToolsTail.length > 0;
  const hasMsgs = Array.isArray(ctx.recentMessagesTail) && ctx.recentMessagesTail.length > 0;
  const hasTips = Array.isArray(ctx.tipsEntries) && ctx.tipsEntries.length > 0;
  if (!hasLive && !hasTeam && !hasTasks && !hasTools && !hasMsgs && !hasTips) return '';

  const rawErr = sanitizeInline((err && (err.message || err)) || '', 90);
  let reasonNote = '旁路模型暂不可用';
  if (/ENOENT|not\s+found|SPAWN/i.test(rawErr)) {
    reasonNote = '旁路模型暂不可用（本地 agy.exe 不可用）';
  } else if (/TIMEOUT/i.test(rawErr)) {
    reasonNote = '旁路模型响应超时，暂不可用';
  } else if (rawErr) {
    reasonNote = `旁路模型暂不可用（${rawErr}）`;
  }

  const lines = [`${reasonNote}，以下为本地实时现场速报：`];
  if (ctx.convName) lines.push(`- 目标会话：${ctx.convName}`);
  if (hasLive) {
    lines.push(`\n【实时现场】\n${ctx.liveSummary}`);
  }
  if (hasTeam) {
    lines.push(`\n【团队成员进展】\n${sanitizeText(ctx.teamLiveSummary, 700)}`);
  }
  if (hasTasks) {
    const ts = ctx.taskStats;
    const taskHead = `已完成 ${ts.done} / 进行中 ${ts.inProgress} / 待办 ${ts.pending}`;
    const taskLines = Array.isArray(ctx.taskEntries) && ctx.taskEntries.length
      ? ctx.taskEntries.slice(0, 4).join('\n')
      : '';
    lines.push(`\n【团队任务】${taskHead}${taskLines ? `\n${taskLines}` : ''}`);
  }
  if (hasTools) {
    lines.push(`\n【最近工具调用】\n${ctx.recentToolsTail.slice(-3).join('\n')}`);
  }
  if (!hasLive && hasMsgs) {
    lines.push(`\n【近期消息】\n${ctx.recentMessagesTail.slice(-2).join('\n')}`);
  }
  if (hasTips) {
    lines.push(`\n【最近提示】\n${ctx.tipsEntries.slice(-2).map((t) => `- ${t}`).join('\n')}`);
  }
  if (question) {
    lines.push(`\n（关于你的插话「${sanitizeInline(question, 60)}」，待旁路恢复后可再追问细节。）`);
  }
  return sanitizeText(lines.join('\n'), 2200);
}

/**
 * 纯只读快速生成 /compact 保留提示与非 /compact 重开对话接力交接卡。
 */
function buildCompactHandoffSummary({ conversationId = '', teamId = '', dbPath, liveActivityFn } = {}) {
  const ctx = buildLiveContextPacket({ conversationId, teamId, dbPath, liveActivityFn });
  const live = ctx.liveRaw && typeof ctx.liveRaw === 'object' ? ctx.liveRaw : null;
  const taskStats = ctx.taskStats || { total: 0, done: 0, inProgress: 0, pending: 0 };

  const goals = Array.isArray(ctx.userGoals) && ctx.userGoals.length
    ? ctx.userGoals.slice(-3)
    : (live && live.turnPrompt ? [sanitizeInline(live.turnPrompt, 140)] : []);

  const doneToolItems = [];
  if (live && Array.isArray(live.actions) && live.actions.length) {
    for (const a of live.actions.slice(0, 6)) {
      if (!a) continue;
      doneToolItems.push(`- ${sanitizeInline(`${a.verb || '工具'}${a.summary ? ` ${a.summary}` : ''}`, 80)}（${a.status || 'done'}）`);
    }
  } else if (Array.isArray(ctx.recentToolsTail) && ctx.recentToolsTail.length) {
    for (const t of ctx.recentToolsTail) doneToolItems.push(t);
  }

  const changedFiles = (live && Array.isArray(live.changedFiles))
    ? live.changedFiles.slice(0, 8).map((f) => `${f.action || '改'} ${sanitizeInline(f.name || f.path || '', 60)}`).filter(Boolean)
    : [];

  const conclusions = [];
  if (live && (live.explicitFocus || live.currentFocus)) {
    conclusions.push(`当前焦点：${sanitizeInline(live.explicitFocus || live.currentFocus, 140)}`);
  }
  if (Array.isArray(ctx.assistantConclusions) && ctx.assistantConclusions.length) {
    for (const c of ctx.assistantConclusions.slice(-2)) {
      conclusions.push(sanitizeInline(c, 180));
    }
  }

  const hints = [];
  if (Array.isArray(ctx.tipsEntries) && ctx.tipsEntries.length) {
    for (const tip of ctx.tipsEntries.slice(-3)) hints.push(sanitizeInline(tip, 140));
  }
  if (live && live.lastError) {
    const errRaw = sanitizeInline(String(live.lastError), 140);
    if (errRaw) {
      hints.push(
        BG_WAIT_INTERRUPTED_RE.test(errRaw)
          ? '上一轮后台等待被打断（非上游故障）'
          : (USER_CANCELLED_RE.test(errRaw) ? '上一轮已手动停止' : `异常提示：${errRaw}`),
      );
    }
  }

  const nextSteps = [];
  if (live && Array.isArray(live.steps)) {
    for (const st of live.steps) {
      if (!st || (st.status !== 'in_progress' && st.status !== 'pending')) continue;
      nextSteps.push(`- [${st.status === 'in_progress' ? '进行中' : '待办'}] ${sanitizeInline(st.title, 100)}`);
      if (nextSteps.length >= 4) break;
    }
  }
  if (Array.isArray(ctx.taskEntries) && ctx.taskEntries.length) {
    for (const te of ctx.taskEntries.slice(0, 4)) {
      if (nextSteps.length >= 6) break;
      nextSteps.push(te);
    }
  }

  const mdLines = ['<context_handoff>'];
  mdLines.push(`## 接力交接卡${ctx.convName ? ` · ${ctx.convName}` : ''}`);
  const meta = [];
  if (ctx.model) meta.push(`模型：${sanitizeInline(ctx.model, 60)}`);
  if (ctx.workspace) meta.push(`工作区：${sanitizeInline(ctx.workspace, 140)}`);
  if (meta.length) mdLines.push(meta.join(' | '));

  mdLines.push('\n### 核心目标');
  mdLines.push(goals.length ? goals.map((g) => `- ${g}`).join('\n') : '- （暂未提取到明确用户目标，请核对当前任务）');

  mdLines.push('\n### 已完成与近期工具轨迹');
  if (changedFiles.length) mdLines.push(`已改文件：${changedFiles.join('、')}`);
  mdLines.push(doneToolItems.length ? doneToolItems.join('\n') : '- 暂无近期工具记录');

  mdLines.push('\n### 团队任务统计与进展');
  if (taskStats.total > 0) {
    mdLines.push(`统计：已完成 ${taskStats.done} / 进行中 ${taskStats.inProgress} / 待办 ${taskStats.pending}`);
    if (Array.isArray(ctx.taskEntries) && ctx.taskEntries.length) {
      mdLines.push(ctx.taskEntries.slice(0, 6).join('\n'));
    }
  } else {
    mdLines.push('- 无团队任务板记录');
  }
  if (ctx.teamLiveSummary) {
    mdLines.push(sanitizeText(ctx.teamLiveSummary, 500));
  }

  mdLines.push('\n### 最近关键结论与状态');
  mdLines.push(conclusions.length ? conclusions.map((c) => `- ${c}`).join('\n') : `- ${ctx.running ? '运行中' : '待命中'}`);

  mdLines.push('\n### 已知提示与约束');
  mdLines.push(hints.length ? hints.map((h) => `- ${h}`).join('\n') : '- 保留已确认决策、文件改动路径与验证结论，避免丢弃关键报错与约束');

  mdLines.push('\n### 下一步待办');
  mdLines.push(nextSteps.length ? nextSteps.join('\n') : '- 继续核对当前目标并完成剩余验证');
  mdLines.push('</context_handoff>');

  const retentionBits = [];
  if (goals.length) retentionBits.push(`目标「${sanitizeInline(goals[goals.length - 1], 40)}」`);
  if (changedFiles.length) retentionBits.push(`已改 ${changedFiles.slice(0, 3).join('、')}`);
  if (taskStats.total > 0) retentionBits.push(`任务 已完成${taskStats.done}/进行中${taskStats.inProgress}/待办${taskStats.pending}`);
  if (nextSteps.length) retentionBits.push(`下一步「${sanitizeInline(nextSteps[0].replace(/^-\s*(\[[^\]]+\]\s*)?/, ''), 36)}」`);
  if (hints.length) retentionBits.push(`保留提示「${sanitizeInline(hints[0], 30)}」`);
  const retentionHint = sanitizeInline(
    retentionBits.length
      ? `保留：${retentionBits.join('；')}及关键实测证据与约束`
      : '保留当前核心目标、已改文件路径、验证结论与待办约束',
    180,
  );

  return {
    ok: true,
    conversationId: ctx.conversationId,
    teamId: ctx.teamId,
    convName: ctx.convName,
    model: ctx.model,
    workspace: ctx.workspace,
    taskStats,
    retentionHint,
    handoffMarkdown: sanitizeText(mdLines.join('\n'), 3200),
  };
}

function createSideQuestionEngine(opts = {}) {
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
  const agyBin = resolveAgyBin(opts.agyBin);
  const dbPathOpt = opts.dbPath;
  const liveActivityOpt = opts.liveActivityFn;
  const idleCloseMs = Number(opts.idleCloseMs) > 0 ? Number(opts.idleCloseMs) : DEFAULT_IDLE_CLOSE_MS;
  const sessionTtlMs = Number(opts.sessionTtlMs) > 0 ? Number(opts.sessionTtlMs) : DEFAULT_SESSION_TTL_MS;
  const maxSideSessions = Number(opts.maxSideSessions) > 0 ? Math.floor(Number(opts.maxSideSessions)) : DEFAULT_MAX_SIDE_SESSIONS;
  const maxJobs = Number(opts.maxJobs) > 0 ? Math.floor(Number(opts.maxJobs)) : DEFAULT_MAX_JOBS;
  const jobTtlMs = Number(opts.jobTtlMs) > 0 ? Number(opts.jobTtlMs) : DEFAULT_JOB_TTL_MS;
  const forkTimeoutMs = Number(opts.forkTimeoutMs) > 0 ? Number(opts.forkTimeoutMs) : DEFAULT_FORK_TIMEOUT_MS;
  const promptTimeoutMs = Number(opts.promptTimeoutMs) > 0 ? Number(opts.promptTimeoutMs) : DEFAULT_PROMPT_TIMEOUT_MS;
  const initTimeoutMs = Number(opts.initTimeoutMs) > 0 ? Number(opts.initTimeoutMs) : DEFAULT_INIT_TIMEOUT_MS;
  const rpcTimeoutMs = Number(opts.rpcTimeoutMs) > 0 ? Number(opts.rpcTimeoutMs) : DEFAULT_RPC_TIMEOUT_MS;
  const setModelTimeoutMs = Number(opts.setModelTimeoutMs) > 0 ? Number(opts.setModelTimeoutMs) : DEFAULT_SET_MODEL_TIMEOUT_MS;
  const setConfigTimeoutMs = Number(opts.setConfigTimeoutMs) > 0 ? Number(opts.setConfigTimeoutMs) : DEFAULT_SET_CONFIG_TIMEOUT_MS;
  const shutdownGraceMs = Number(opts.shutdownGraceMs) >= 0 ? Number(opts.shutdownGraceMs) : DEFAULT_SHUTDOWN_GRACE_MS;
  const maxQuestionLen = Number(opts.maxQuestionLen) > 0 ? Math.floor(Number(opts.maxQuestionLen)) : DEFAULT_MAX_QUESTION_LEN;
  const sideModelId = String(opts.sideModelId || DEFAULT_SIDE_MODEL_ID);
  const defaultCwd = String(opts.defaultCwd || process.cwd());

  let child = null;
  let initPromise = null;
  let nextRpcId = 1;
  let stdoutBuf = '';
  let idleTimer = null;
  let activeJobCount = 0;

  const pending = new Map();
  const cancelledSessionCreateRpcIds = new Map();
  const sideSessions = new Map();
  const activeJobBySession = new Map();
  const jobs = new Map();
  const convQueues = new Map();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleClose() {
    clearIdleTimer();
    if (!child || activeJobCount > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (activeJobCount === 0 && child) {
        void shutdown();
      }
    }, idleCloseMs);
    if (idleTimer && typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  function writeJsonLine(payload) {
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      return true;
    } catch {
      return false;
    }
  }

  function rejectAllPending(err) {
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch { /* ignore */ }
    }
  }

  function handleIncomingMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 严格只读硬拦截：服务端请求任何权限一律拒绝
    if (msg.id !== undefined && msg.id !== null && msg.method === 'session/request_permission') {
      const result = buildPermissionRejection(msg.params);
      writeJsonLine({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }

    // 其它服务端反向请求统一回不支持错误，防止对端挂起
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      writeJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'READ_ONLY_SIDECAR_METHOD_NOT_ALLOWED' },
      });
      return;
    }

    // 流式输出通知处理
    if (msg.method === 'session/update') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const sid = String(params.sessionId || '');
      const upd = params.update && typeof params.update === 'object' ? params.update : params;
      const kind = String(upd.sessionUpdate || upd.type || '');
      if (kind === 'agent_message_chunk') {
        const job = sid ? activeJobBySession.get(sid) : null;
        if (job && job.status === 'running') {
          const chunk = extractChunkText(upd);
          if (chunk) job.text += chunk;
        }
      }
      return;
    }

    // 已取消的建会话请求若晚到响应，立即回收孤儿 sessionId
    if (msg.id !== undefined && msg.id !== null && cancelledSessionCreateRpcIds.has(msg.id)) {
      cancelledSessionCreateRpcIds.delete(msg.id);
      const lateSid = msg.result && msg.result.sessionId ? String(msg.result.sessionId).trim() : '';
      if (lateSid) sendCloseSessionBestEffort(lateSid);
      return;
    }

    // RPC 响应匹配
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const errMsg = (msg.error && msg.error.message) ? String(msg.error.message) : 'ACP_RPC_ERROR';
        const err = new Error(errMsg);
        if (msg.error && msg.error.code !== undefined) err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  function handleStdoutChunk(chunk) {
    stdoutBuf += String(chunk || '');
    while (true) {
      const nl = stdoutBuf.indexOf('\n');
      if (nl < 0) break;
      const rawLine = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!rawLine || rawLine[0] !== '{') continue;
      let parsed = null;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        continue;
      }
      handleIncomingMessage(parsed);
    }
  }

  function resetProcessState(proc, reasonErr) {
    if (child !== proc && proc !== null) return;
    clearIdleTimer();
    child = null;
    initPromise = null;
    stdoutBuf = '';
    sideSessions.clear();
    activeJobBySession.clear();
    cancelledSessionCreateRpcIds.clear();
    rejectAllPending(reasonErr || new Error('ACP_PROCESS_EXITED'));
  }

  function ensureProcess() {
    if (child && !child.killed) {
      return child;
    }
    const proc = spawnImpl(agyBin, ['acp', '--stdio'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child = proc;
    stdoutBuf = '';

    if (proc.stdout) {
      proc.stdout.setEncoding?.('utf8');
      proc.stdout.on('data', (chunk) => {
        if (child === proc) handleStdoutChunk(chunk);
      });
    }
    if (proc.stderr) {
      proc.stderr.on('data', () => {
        /* 丢弃 stderr 防止管道缓冲写满阻塞子进程 */
      });
    }
    if (proc.stdin) {
      proc.stdin.on('error', () => { /* 子进程提前退出时忽略 EPIPE */ });
    }
    proc.on('error', (err) => {
      resetProcessState(proc, err || new Error('ACP_SPAWN_ERROR'));
    });
    proc.on('exit', (code, signal) => {
      resetProcessState(proc, new Error(`ACP_PROCESS_EXITED(${code == null ? signal : code})`));
    });
    return proc;
  }

  function sendRpc(method, params, timeoutMs = rpcTimeoutMs, meta = null) {
    return new Promise((resolve, reject) => {
      if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
        reject(new Error('ACP_PROCESS_NOT_RUNNING'));
        return;
      }
      const id = nextRpcId;
      nextRpcId += 1;
      if (meta && typeof meta === 'object') {
        meta.rpcId = id;
        if (meta.job && typeof meta.job === 'object') {
          meta.job.activeRpcId = id;
        }
      }
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`ACP_RPC_TIMEOUT:${method}`));
      }, timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(id, { resolve, reject, timer, method });
      const ok = writeJsonLine({
        jsonrpc: '2.0',
        id,
        method,
        params: params || {},
      });
      if (!ok) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error('ACP_STDIN_WRITE_FAILED'));
      }
    });
  }

  function sendCloseSessionBestEffort(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid || !child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
    const id = nextRpcId;
    nextRpcId += 1;
    // 用短超时登记并在关闭或响应后静默释放，避免挂起
    const timer = setTimeout(() => {
      pending.delete(id);
    }, DEFAULT_CLOSE_TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    pending.set(id, {
      resolve: () => {},
      reject: () => {},
      timer,
      method: 'session/close',
    });
    writeJsonLine({
      jsonrpc: '2.0',
      id,
      method: 'session/close',
      params: { sessionId: sid },
    });
  }

  function sendCancelNotification(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    writeJsonLine({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: sid },
    });
  }

  async function ensureInitialized(job = null) {
    ensureProcess();
    if (!initPromise) {
      const rpcMeta = job ? { job } : {};
      initPromise = sendRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'cb-sidecar', version: '0.1' },
      }, initTimeoutMs, rpcMeta).finally(() => {
        if (job && rpcMeta.rpcId && job.activeRpcId === rpcMeta.rpcId) {
          job.activeRpcId = null;
        }
      }).catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  function pruneSideSessions(now = Date.now()) {
    for (const [key, entry] of sideSessions.entries()) {
      if (!entry || (now - entry.lastUsedAt) > sessionTtlMs) {
        sideSessions.delete(key);
        if (entry && entry.sessionId) sendCloseSessionBestEffort(entry.sessionId);
      }
    }
  }

  function setSideSession(key, entry) {
    if (sideSessions.has(key)) {
      const old = sideSessions.get(key);
      sideSessions.delete(key);
      if (old && old.sessionId && old.sessionId !== entry.sessionId) {
        sendCloseSessionBestEffort(old.sessionId);
      }
    }
    sideSessions.set(key, entry);
    while (sideSessions.size > maxSideSessions) {
      const oldestKey = sideSessions.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = sideSessions.get(oldestKey);
      sideSessions.delete(oldestKey);
      if (evicted && evicted.sessionId) sendCloseSessionBestEffort(evicted.sessionId);
    }
  }

  function pruneJobs(now = Date.now()) {
    for (const [id, job] of jobs.entries()) {
      if (!job || (now - job.createdAt) > jobTtlMs) {
        if (job && job.status === 'running') {
          try { cancelInterject(id); } catch { /* ignore */ }
        }
        jobs.delete(id);
      }
    }
    while (jobs.size >= maxJobs) {
      let victimKey = null;
      for (const [id, job] of jobs.entries()) {
        if (job && job.status !== 'running') {
          victimKey = id;
          break;
        }
      }
      if (victimKey === null) {
        victimKey = jobs.keys().next().value;
      }
      if (victimKey === undefined || victimKey === null) break;
      const victimJob = jobs.get(victimKey);
      if (victimJob && victimJob.status === 'running') {
        try { cancelInterject(victimKey); } catch { /* ignore */ }
      }
      jobs.delete(victimKey);
    }
  }

  async function trySetSideModel(sessionId) {
    if (!sideModelId || !sessionId) return;
    try {
      await sendRpc('session/set_model', { sessionId, modelId: sideModelId }, setModelTimeoutMs);
    } catch { /* 目标后端不支持切换模型时静默忽略 */ }
  }

  async function trySetSideConfigOption(sessionId, configId, value) {
    if (!sessionId || !configId) return;
    try {
      await sendRpc('session/set_config_option', { sessionId, configId, value }, setConfigTimeoutMs);
    } catch { /* 目标后端不支持对应配置项时静默忽略 */ }
  }

  async function tryConfigureSideSession(sessionId) {
    if (!sessionId) return;
    // 并发下发模型、低思考档与只读计划模式约束，缩短首字延迟
    await Promise.allSettled([
      trySetSideModel(sessionId),
      trySetSideConfigOption(sessionId, 'thought_level', 'low'),
      trySetSideConfigOption(sessionId, 'mode', 'plan'),
    ]);
  }

  async function createFreshSideSession(ctx, job = null) {
    const cwd = ctx.workspace || defaultCwd;
    const isAntigravity = (ctx.type === 'antigravity' || ctx.agentId === ANTIGRAVITY_AGENT_ID) && Boolean(ctx.sessionId);
    // 主会话正在运行中时跳过 session/fork，避免抢占锁与超时，直接走实时现场快照
    if (isAntigravity && !ctx.running) {
      const forkMeta = job ? { job } : {};
      try {
        const forkRes = await sendRpc('session/fork', {
          sessionId: ctx.sessionId,
          cwd,
          mcpServers: [],
        }, forkTimeoutMs, forkMeta);
        const forkSid = forkRes && forkRes.sessionId ? String(forkRes.sessionId).trim() : '';
        if (job && job.status === 'cancelled') {
          if (forkSid) sendCloseSessionBestEffort(forkSid);
          return null;
        }
        if (forkSid) {
          await tryConfigureSideSession(forkSid);
          if (job && job.status === 'cancelled') {
            sendCloseSessionBestEffort(forkSid);
            return null;
          }
          return {
            sessionId: forkSid,
            engine: 'agy_fork',
            engineLabel: '原生记忆分叉',
            cwd,
            createdAt: Date.now(),
            lastUsedAt: Date.now(),
          };
        }
      } catch {
        if (job && job.status === 'cancelled') return null;
        /* 分叉失败或超时自动降级至实时现场旁路 */
      } finally {
        if (job && forkMeta.rpcId && job.activeRpcId === forkMeta.rpcId) {
          job.activeRpcId = null;
        }
      }
    }

    if (job && job.status === 'cancelled') return null;
    const newMeta = job ? { job } : {};
    let newRes;
    try {
      newRes = await sendRpc('session/new', {
        cwd,
        mcpServers: [],
      }, rpcTimeoutMs, newMeta);
    } finally {
      if (job && newMeta.rpcId && job.activeRpcId === newMeta.rpcId) {
        job.activeRpcId = null;
      }
    }
    const newSid = newRes && newRes.sessionId ? String(newRes.sessionId).trim() : '';
    if (job && job.status === 'cancelled') {
      if (newSid) sendCloseSessionBestEffort(newSid);
      return null;
    }
    if (!newSid) {
      throw new Error('ACP_SESSION_NEW_FAILED');
    }
    await tryConfigureSideSession(newSid);
    if (job && job.status === 'cancelled') {
      sendCloseSessionBestEffort(newSid);
      return null;
    }
    return {
      sessionId: newSid,
      engine: 'live_snapshot',
      engineLabel: '实时现场旁路',
      cwd,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    };
  }

  function composePromptText({ engine, reused, ctx, question }) {
    if (reused) {
      const parts = [];
      if (ctx.liveSummary) parts.push(`【最新实时现场】\n${ctx.liveSummary}`);
      if (ctx.teamLiveSummary) parts.push(`【团队其他成员实时进展】\n${ctx.teamLiveSummary}`);
      const deltaLines = [];
      if (Array.isArray(ctx.recentToolsTail) && ctx.recentToolsTail.length) {
        deltaLines.push(`最近工具：\n${ctx.recentToolsTail.join('\n')}`);
      }
      if (Array.isArray(ctx.recentMessagesTail) && ctx.recentMessagesTail.length) {
        deltaLines.push(`最新消息：\n${ctx.recentMessagesTail.join('\n')}`);
      }
      if (deltaLines.length) {
        parts.push(`【最新动态增量】\n${sanitizeText(deltaLines.join('\n'), 1000)}`);
      }
      parts.push(`用户追问：${question}`);
      return parts.join('\n\n');
    }
    if (engine === 'agy_fork') {
      const parts = [];
      if (ctx.liveSummary) parts.push(`【最新实时现场】\n${ctx.liveSummary}`);
      if (ctx.teamLiveSummary) parts.push(`【团队其他成员实时进展】\n${ctx.teamLiveSummary}`);
      parts.push(READ_ONLY_SYSTEM_PROMPT);
      parts.push(`用户插话：${question}`);
      return parts.join('\n\n');
    }
    const parts = [];
    if (ctx.contextText) parts.push(ctx.contextText);
    parts.push(READ_ONLY_SYSTEM_PROMPT);
    parts.push(`用户插话：${question}`);
    return parts.join('\n\n');
  }

  async function executePromptAttempt(job, sessionEntry, ctx, reused) {
    job.sessionId = sessionEntry.sessionId;
    job.engine = sessionEntry.engine;
    job.engineLabel = sessionEntry.engineLabel;
    job.reused = reused;
    activeJobBySession.set(sessionEntry.sessionId, job);

    const promptText = composePromptText({
      engine: sessionEntry.engine,
      reused,
      ctx,
      question: job.question,
    });
    const rpcMeta = { job };
    job.promptRpcId = null;
    const rpcPromise = sendRpc('session/prompt', {
      sessionId: sessionEntry.sessionId,
      prompt: [{ type: 'text', text: promptText }],
    }, promptTimeoutMs, rpcMeta);
    job.promptRpcId = rpcMeta.rpcId || null;
    let res;
    try {
      res = await rpcPromise;
    } finally {
      job.promptRpcId = null;
      if (rpcMeta.rpcId && job.activeRpcId === rpcMeta.rpcId) {
        job.activeRpcId = null;
      }
    }

    if (job.status === 'running' && !job.text && res) {
      const fallbackText = extractMessageText(res.content || res.message || res.text || '');
      if (fallbackText) job.text += fallbackText;
    }
  }

  async function runJobInternal(job) {
    const convKey = resolveConvKey(job);
    clearIdleTimer();
    activeJobCount += 1;
    let ctx = null;
    try {
      if (job.status === 'cancelled') return;

      ctx = buildLiveContextPacket({
        conversationId: job.conversationId,
        teamId: job.teamId,
        dbPath: dbPathOpt,
        liveActivityFn: liveActivityOpt,
      });

      await ensureInitialized(job);
      if (job.status === 'cancelled') return;

      pruneSideSessions(Date.now());

      if (job.forceFresh && sideSessions.has(convKey)) {
        const old = sideSessions.get(convKey);
        sideSessions.delete(convKey);
        if (old && old.sessionId) sendCloseSessionBestEffort(old.sessionId);
      }

      let sessionEntry = (!job.forceFresh && sideSessions.has(convKey)) ? sideSessions.get(convKey) : null;
      let reused = false;

      if (sessionEntry && sessionEntry.sessionId) {
        sessionEntry.lastUsedAt = Date.now();
        sideSessions.delete(convKey);
        sideSessions.set(convKey, sessionEntry);
        reused = true;
      } else {
        sessionEntry = await createFreshSideSession(ctx, job);
        if (!sessionEntry || job.status === 'cancelled') {
          if (sessionEntry && sessionEntry.sessionId) sendCloseSessionBestEffort(sessionEntry.sessionId);
          return;
        }
        setSideSession(convKey, sessionEntry);
        reused = false;
      }

      let retried = false;
      while (true) {
        try {
          await executePromptAttempt(job, sessionEntry, ctx, reused);
          break;
        } catch (err) {
          if (job.status === 'cancelled') return;
          if (!retried && isRetriableSidecarError(err)) {
            retried = true;
            if (activeJobBySession.get(sessionEntry.sessionId) === job) {
              activeJobBySession.delete(sessionEntry.sessionId);
            }
            sideSessions.delete(convKey);
            job.text = '';
            if (isProcessDeathError(err)) {
              sideSessions.clear();
              await ensureInitialized(job);
              if (job.status === 'cancelled') return;
            }
            const freshEntry = await createFreshSideSession(ctx, job);
            if (!freshEntry || job.status === 'cancelled') {
              if (freshEntry && freshEntry.sessionId) sendCloseSessionBestEffort(freshEntry.sessionId);
              return;
            }
            setSideSession(convKey, freshEntry);
            sessionEntry = freshEntry;
            reused = false;
            continue;
          }
          throw err;
        }
      }

      if (job.status === 'running') {
        job.status = 'done';
        job.finishedAt = Date.now();
      }
    } catch (err) {
      if (job.status === 'running') {
        const fallback = buildLocalLiveFallbackAnswer(ctx, job.question, err);
        if (fallback) {
          job.text = fallback;
          job.engine = 'local_fallback';
          job.engineLabel = '本地现场速报';
          job.error = '';
          job.status = 'done';
          job.finishedAt = Date.now();
        } else {
          job.status = 'error';
          job.error = err && err.message ? String(err.message) : String(err);
          job.finishedAt = Date.now();
        }
      }
    } finally {
      if (job.sessionId && activeJobBySession.get(job.sessionId) === job) {
        activeJobBySession.delete(job.sessionId);
      }
      job.activeRpcId = null;
      activeJobCount = Math.max(0, activeJobCount - 1);
      scheduleIdleClose();
    }
  }

  function enqueueForConversation(job) {
    const convKey = resolveConvKey(job);
    const prev = convQueues.get(convKey) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => runJobInternal(job));
    convQueues.set(convKey, next);
    next.finally(() => {
      if (convQueues.get(convKey) === next) {
        convQueues.delete(convKey);
      }
    });
  }

  function startInterject({ conversationId = '', teamId = '', question = '', forceFresh = false } = {}) {
    const q = typeof question === 'string' ? question.trim() : '';
    if (!q || q.length > maxQuestionLen) {
      return {
        ok: false,
        error: 'INVALID_QUESTION',
        message: !q ? '插话内容不能为空' : `插话内容超过上限（${maxQuestionLen} 字）`,
      };
    }
    const now = Date.now();
    pruneJobs(now);
    const jobId = `ij_${crypto.randomBytes(8).toString('hex')}`;
    const job = {
      jobId,
      conversationId: String(conversationId || '').trim(),
      teamId: String(teamId || '').trim(),
      question: q,
      forceFresh: Boolean(forceFresh),
      status: 'running',
      engine: 'pending',
      engineLabel: '连接旁路中',
      sessionId: '',
      activeRpcId: null,
      promptRpcId: null,
      text: '',
      error: '',
      reused: false,
      createdAt: now,
      finishedAt: 0,
    };
    jobs.set(jobId, job);
    enqueueForConversation(job);
    return {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      engine: job.engine,
      engineLabel: job.engineLabel,
      createdAt: job.createdAt,
    };
  }

  function getInterjectStatus(jobId) {
    const id = String(jobId || '').trim();
    const job = id ? jobs.get(id) : null;
    if (!job) {
      return { ok: false, error: 'JOB_NOT_FOUND' };
    }
    const elapsedMs = Math.max(0, (job.finishedAt || Date.now()) - job.createdAt);
    return {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      engine: job.engine,
      engineLabel: job.engineLabel,
      text: job.text,
      error: job.error,
      elapsedMs,
      conversationId: job.conversationId,
      question: job.question,
      reused: job.reused,
    };
  }

  function cancelInterject(jobId) {
    const id = String(jobId || '').trim();
    const job = id ? jobs.get(id) : null;
    if (!job) {
      return { ok: false, error: 'JOB_NOT_FOUND' };
    }
    if (job.status === 'running') {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      if (job.sessionId) {
        if (activeJobBySession.get(job.sessionId) === job) {
          activeJobBySession.delete(job.sessionId);
        }
        sendCancelNotification(job.sessionId);
      }
      const activeId = job.activeRpcId || job.promptRpcId;
      if (activeId && pending.has(activeId)) {
        const entry = pending.get(activeId);
        pending.delete(activeId);
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.method === 'session/fork' || entry.method === 'session/new') {
          const now = Date.now();
          if (cancelledSessionCreateRpcIds.size > 32) {
            for (const [k, ts] of cancelledSessionCreateRpcIds.entries()) {
              if ((now - ts) > 60000) cancelledSessionCreateRpcIds.delete(k);
            }
          }
          cancelledSessionCreateRpcIds.set(activeId, now);
        }
        job.activeRpcId = null;
        job.promptRpcId = null;
        try {
          entry.reject(new Error('INTERJECT_CANCELLED'));
        } catch { /* ignore */ }
      }
    }
    return { ok: true, jobId: job.jobId, status: job.status };
  }

  function shutdown() {
    clearIdleTimer();
    const proc = child;
    if (!proc) {
      sideSessions.clear();
      activeJobBySession.clear();
      rejectAllPending(new Error('ACP_SHUTDOWN'));
      return Promise.resolve();
    }

    for (const entry of sideSessions.values()) {
      if (entry && entry.sessionId) {
        sendCloseSessionBestEffort(entry.sessionId);
      }
    }
    sideSessions.clear();
    activeJobBySession.clear();
    cancelledSessionCreateRpcIds.clear();

    // 若已全部发出关闭请求，仍保留当前进程引用直到结束以便退出事件清理
    const stopErr = new Error('ACP_SHUTDOWN');
    child = null;
    initPromise = null;
    stdoutBuf = '';
    rejectAllPending(stopErr);

    try {
      if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end();
    } catch { /* ignore */ }

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      if (proc.exitCode !== null || proc.signalCode !== null) {
        done();
        return;
      }
      proc.once('exit', done);
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill();
        } catch { /* ignore */ }
        done();
      }, shutdownGraceMs);
      if (killTimer && typeof killTimer.unref === 'function') {
        killTimer.unref();
      }
    });
  }

  function boundBuildLiveContextPacket(params = {}) {
    return buildLiveContextPacket({
      ...params,
      dbPath: params.dbPath !== undefined ? params.dbPath : dbPathOpt,
      liveActivityFn: params.liveActivityFn !== undefined ? params.liveActivityFn : liveActivityOpt,
    });
  }

  function boundBuildCompactHandoffSummary(params = {}) {
    return buildCompactHandoffSummary({
      ...params,
      dbPath: params.dbPath !== undefined ? params.dbPath : dbPathOpt,
      liveActivityFn: params.liveActivityFn !== undefined ? params.liveActivityFn : liveActivityOpt,
    });
  }

  return {
    startInterject,
    getInterjectStatus,
    cancelInterject,
    shutdown,
    buildLiveContextPacket: boundBuildLiveContextPacket,
    buildCompactHandoffSummary: boundBuildCompactHandoffSummary,
    buildLocalLiveFallbackAnswer,
  };
}

const defaultEngine = createSideQuestionEngine();

module.exports = {
  createSideQuestionEngine,
  buildLiveContextPacket,
  buildLocalLiveFallbackAnswer,
  buildCompactHandoffSummary,
  resolveAgyBin,
  startInterject: defaultEngine.startInterject,
  getInterjectStatus: defaultEngine.getInterjectStatus,
  cancelInterject: defaultEngine.cancelInterject,
  shutdown: defaultEngine.shutdown,
};
