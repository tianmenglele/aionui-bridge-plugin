'use strict';
/**
 * 实时工作透视只读聚合器：
 * 从本地 AionUi SQLite（只读）与本地会话日志（仅尾读最后 256 KB）聚合全 AI 的
 * 运行阶段、此刻焦点、步骤进度、执行计划、思考过程与白话动作流。
 * 严格只读，绝不写入数据库或外部目录，绝不向远程发送本机隐私内容。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const adapter = require('./team-roles-aionui-adapter');
const {
  SAFE_SESSION_ID_RE,
  CACHE_MAX_ENTRIES,
  BG_TASK_START_RE,
  BG_TASK_FINISH_RE,
  BG_TASK_DESC_RE,
  BG_TASK_TIMER_RE,
  BG_TASK_SENDER_RE,
  BG_STILL_RUNNING_RE,
  BG_EXIT_CODE_RE,
  STALE_ERROR_DISPLAY_MS,
  PENDING_TRIGGER_MAX_AGE_MS,
  setLruCache,
  safeJsonParse,
  stripJsonStringTwice,
  unwrapPlanMarkdown,
  shortBaseName,
  compactText,
  extractPlanTitle,
  summarizeCommandText,
  parseCommandOutcome,
  normalizeStepsList,
  computeStepsSummary,
  formatLiveModelLabel,
  normalizeActionStatus,
  inspectSubagentOrWorkflowMeta,
  summarizeToolAction,
  resolveTranscriptPath,
  readAntigravityTranscriptTail,
  isRunningStatus,
  isErrorStatus,
  parseStateMarker,
  stripReplyFormatting,
  formatStaleErrorDetail,
  extractDoneSummary,
  extractCleanFirstLine,
  isLeadRole,
  formatLeadWaitDetail,
  detectWaitingReplyLabel,
  extractWaitingDetail,
  parseQuotaResetTs,
  detectRateLimitOrFatalErrorText,
  extractTipsErrorMessage,
  classifyErrorSeverity,
  normalizeBackendKey,
  createEmptyTeamRosterSummary,
} = require('./live-activity/parsers');
const {
  clearSidebarStatusCache,
  createReadAllTeamsSidebarStatuses,
} = require('./live-activity/sidebar-status');

const BUSY_CACHE_TTL_MS = 2500;
const IDLE_CACHE_TTL_MS = 8000;
const activityCache = new Map();
const toolCallCountCache = new Map();
const TOOL_CALL_COUNT_CACHE_MAX = 256;

function resolveTargetConversation(db, conversationId, teamId) {
  let cid = String(conversationId || '').trim();
  const tid = String(teamId || '').trim();
  let conv = null;

  if (cid) {
    conv = db.prepare('SELECT id, name, type, status, extra, updated_at FROM conversations WHERE id = ?').get(cid) || null;
  }
  if (!conv && tid) {
    const teamRow = db.prepare('SELECT id, name, lead_agent_id, agents FROM teams WHERE id = ?').get(tid);
    if (teamRow && teamRow.agents) {
      const agents = safeJsonParse(teamRow.agents) || [];
      const lead = agents.find((a) => a && (a.slot_id === teamRow.lead_agent_id || a.role === 'lead' || a.role === 'leader')) || agents[0];
      if (lead && lead.conversation_id) {
        cid = String(lead.conversation_id).trim();
        conv = db.prepare('SELECT id, name, type, status, extra, updated_at FROM conversations WHERE id = ?').get(cid) || null;
      }
    }
  }
  return { conv, cid, tid };
}

function extractThinkingItemFromMessage(msg, fallbackModel) {
  const c = safeJsonParse(msg.content);
  if (!c || typeof c !== 'object') return null;
  const text = String(c.content || c.text || c.thinking || '').trim();
  if (!text) return null;
  return {
    id: String(msg.id || msg.msg_id || msg.created_at || ''),
    at: Number(msg.created_at || 0),
    model: fallbackModel || '',
    modelLabel: formatLiveModelLabel(fallbackModel || ''),
    text: text.length > 1600 ? `${text.slice(0, 1599)}…` : text,
    tools: [],
  };
}

function extractStepAndPlanFromTool(msg, state) {
  const at = Number(msg.created_at || 0);
  if (msg.type === 'plan') {
    const c = safeJsonParse(msg.content) || {};
    const md = unwrapPlanMarkdown(c.content || c.plan || c.markdown || (typeof msg.content === 'string' ? msg.content : ''));
    if (md) {
      state.plan = { title: extractPlanTitle(md), markdown: md.slice(0, 16000), at, fromPrevTurn: state.inPrevTurn };
    }
    return null;
  }

  if (msg.type === 'tool_call') {
    const c = safeJsonParse(msg.content);
    if (!c || typeof c !== 'object') return null;
    const name = String(c.name || '').trim();
    const lowName = name.toLowerCase();
    const rawArgs = stripJsonStringTwice(c.args || c.input);
    const args = (Array.isArray(rawArgs) ? rawArgs[0] : rawArgs) || {};
    if (!state.sessionIdFallback && c.call_id) {
      const m = String(c.call_id).match(/^([A-Za-z0-9_-]{8,80})-step-\d+$/);
      if (m && SAFE_SESSION_ID_RE.test(m[1])) state.sessionIdFallback = m[1];
    }
    if (name === 'update_steps' && args.steps != null) {
      const list = normalizeStepsList(args.steps);
      if (list.length) {
        state.steps = list;
        state.stepsAt = at;
        state.stepsFromPrevTurn = state.inPrevTurn;
      }
    } else if (name === 'update_focus' && args.focus) {
      if (!state.inPrevTurn) {
        state.focus = { text: String(args.focus).trim(), at };
      }
    } else if (name === 'exit_plan_mode' && args.plan) {
      const md = unwrapPlanMarkdown(args.plan);
      if (md) {
        state.plan = { title: extractPlanTitle(md), markdown: md.slice(0, 16000), at, fromPrevTurn: state.inPrevTurn };
      }
      if (!state.inPrevTurn) {
        state.lastExitPlanAt = Math.max(state.lastExitPlanAt, at);
      }
    } else if (name === 'enter_plan_mode') {
      if (!state.inPrevTurn) {
        state.lastEnterPlanAt = Math.max(state.lastEnterPlanAt, at);
      }
    }
    const sum = summarizeToolAction(name, rawArgs || args, c.status, c.output, null);
    const outcome = parseCommandOutcome(c.output);
    let stepIdx = 0;
    if (c.call_id) {
      const mStep = String(c.call_id).match(/-step-(\d+)$/);
      if (mStep && mStep[1]) stepIdx = Number(mStep[1]);
    }
    const sumEntry = {
      id: String(c.call_id || msg.id || at),
      msgId: String(msg.msg_id || msg.id || ''),
      toolName: lowName,
      stepIndex: stepIdx,
      verb: sum.verb,
      summary: sum.summary,
      detail: sum.detail,
      status: sum.status,
      outputPreview: sum.outputPreview,
      durationText: outcome.durationText,
      exitCode: outcome.exitCode,
      at,
    };
    if (state.toolSummariesList) {
      state.toolSummariesList.push(sumEntry);
      if (state.toolSummariesList.length > 80) state.toolSummariesList.shift();
    }
    if (lowName.startsWith('subagent:') || lowName === 'invoke_subagent' || lowName === 'run_workflow' || lowName === 'swarm' || lowName === 'agent' || lowName === 'task') {
      const swMeta = inspectSubagentOrWorkflowMeta(lowName, name, rawArgs || args);
      const rawOutTxt = extractRawOutputText(c.output);
      const isAsyncBgLaunch = isAsyncBackgroundSubagent(rawArgs || args, rawOutTxt);
      if (!swMeta.isSwarmMgmt && (!state.inPrevTurn || sum.status === 'running' || isAsyncBgLaunch)) {
        const wid = String(c.call_id || msg.id || at);
        const roleRaw = name.replace(/^subagent:\s*/i, '').trim();
        const roleText = swMeta.roleText
          || (roleRaw && !/^(invoke_subagent|run_workflow|swarm)$/i.test(roleRaw) ? roleRaw : '')
          || args.role || args.Role || args.Description || args.name || args.TypeName || '子代理';
        const subTypeText = swMeta.subType || String(args.type || args.TypeName || args.subagent_type || '').trim();
        const taskText = swMeta.detailText || String(args.prompt || args.Prompt || args.Description || args.brief || sum.detail || '').trim();
        const effStatus = (isAsyncBgLaunch && sum.status === 'completed') ? 'running' : sum.status;
        const effPreview = (isAsyncBgLaunch && sum.status === 'completed') ? '后台异步运行中' : sum.outputPreview;
        state.workersMap.set(`subagent:${wid}`, {
          id: wid,
          kind: 'subagent',
          kindLabel: swMeta.kindLabel,
          role: compactText(roleText, 48),
          subType: compactText(subTypeText, 28),
          isolation: swMeta.isolation,
          task: compactText(taskText, 160),
          status: effStatus,
          asyncBackground: isAsyncBgLaunch,
          startedAt: at,
          updatedAt: at,
          outputPreview: effPreview,
        });
      }
    }
    applyLocalJobWorker(state, name, rawArgs || args, c.output, sum, String(c.call_id || msg.id || at), at);
    if (c.output != null) {
      applyBgTaskOutput(state, c.output, sum, at);
    }
    if (state.inPrevTurn) return null;
    return {
      id: String(c.call_id || msg.id || at),
      ...sum,
      durationText: outcome.durationText,
      exitCode: outcome.exitCode,
      at,
    };
  }

  if (msg.type === 'acp_tool_call') {
    const c = safeJsonParse(msg.content);
    const upd = c && c.update;
    if (!upd || typeof upd !== 'object') return null;
    const rawIn = stripJsonStringTwice(upd.raw_input != null ? upd.raw_input : upd.rawInput) || {};
    const title = String(upd.title || '').trim();
    const lowTitle = title.toLowerCase();
    if (lowTitle === 'todowrite' || Array.isArray(rawIn.todos)) {
      const list = normalizeStepsList(rawIn.todos);
      if (list.length) {
        state.steps = list;
        state.stepsAt = at;
        state.stepsFromPrevTurn = state.inPrevTurn;
      }
    } else if ((lowTitle === 'exitplanmode' || lowTitle === 'exit_plan_mode') && (rawIn.plan || upd.raw_output)) {
      const md = unwrapPlanMarkdown(rawIn.plan || '');
      if (md) {
        state.plan = { title: extractPlanTitle(md), markdown: md.slice(0, 16000), at, fromPrevTurn: state.inPrevTurn };
        if (!state.inPrevTurn) {
          state.lastExitPlanAt = Math.max(state.lastExitPlanAt, at);
        }
      }
    } else if (lowTitle === 'enterplanmode' || lowTitle === 'enter_plan_mode') {
      if (!state.inPrevTurn) {
        state.lastEnterPlanAt = Math.max(state.lastEnterPlanAt, at);
      }
    }
    const sum = summarizeToolAction(title, rawIn, upd.status, upd.raw_output, upd);
    const acpOutcome = parseCommandOutcome(upd.raw_output);
    const acpSumEntry = {
      id: String(upd.tool_call_id || msg.id || at),
      msgId: String(msg.msg_id || msg.id || ''),
      toolName: lowTitle,
      stepIndex: 0,
      verb: sum.verb,
      summary: sum.summary,
      detail: sum.detail,
      status: sum.status,
      outputPreview: sum.outputPreview,
      durationText: acpOutcome.durationText,
      exitCode: acpOutcome.exitCode,
      at,
    };
    if (state.toolSummariesList) {
      state.toolSummariesList.push(acpSumEntry);
      if (state.toolSummariesList.length > 80) state.toolSummariesList.shift();
    }
    const acpRawOut = upd.raw_output != null ? upd.raw_output : upd.rawOutput;
    const acpWid = String(upd.tool_call_id || msg.id || at);
    const ccTool = String((upd._meta && upd._meta.claudeCode && upd._meta.claudeCode.toolName) || '').trim();
    if (
      rawIn.subagent_type
      || /^(?:agent(?:$|\s*[:(])|task(?:$|\s*[:(])|subagent:|invoke_subagent$|run_workflow$|swarm$)/i.test(title)
      || /^(?:Agent|Task)$/i.test(ccTool)
    ) {
      const swMeta = inspectSubagentOrWorkflowMeta(lowTitle, title, rawIn);
      const acpOutTxt = extractRawOutputText(acpRawOut);
      const isAsyncBgLaunch = isAsyncBackgroundSubagent(rawIn, acpOutTxt);
      if (!swMeta.isSwarmMgmt && (!state.inPrevTurn || sum.status === 'running' || isAsyncBgLaunch)) {
        let acpRole = swMeta.roleText || title;
        if (!swMeta.roleText) {
          if (/^subagent:/i.test(title)) acpRole = title.replace(/^subagent:\s*/i, '').trim() || title;
          else if (/^(?:agent|task)$/i.test(title)) acpRole = rawIn.description || rawIn.subagent_type || title;
        }
        const effStatus = (isAsyncBgLaunch && sum.status === 'completed') ? 'running' : sum.status;
        const effPreview = (isAsyncBgLaunch && sum.status === 'completed') ? '后台异步运行中' : sum.outputPreview;
        state.workersMap.set(`subagent:${acpWid}`, {
          id: acpWid,
          kind: 'subagent',
          kindLabel: swMeta.kindLabel,
          role: compactText(acpRole, 48),
          subType: compactText(swMeta.subType || rawIn.subagent_type || '', 28),
          isolation: swMeta.isolation,
          task: compactText(swMeta.detailText || rawIn.description || rawIn.prompt || sum.detail || '', 160),
          status: effStatus,
          asyncBackground: isAsyncBgLaunch,
          startedAt: at,
          updatedAt: at,
          outputPreview: effPreview,
        });
      }
    }
    applyLocalJobWorker(state, title, rawIn, acpRawOut, sum, acpWid, at);
    if (acpRawOut != null) {
      applyBgTaskOutput(state, acpRawOut, sum, at);
    }
    if (state.inPrevTurn) return null;
    return {
      id: String(upd.tool_call_id || msg.id || at),
      ...sum,
      durationText: acpOutcome.durationText,
      exitCode: acpOutcome.exitCode,
      at,
    };
  }

  return null;
}

function extractRawOutputText(rawOut) {
  if (rawOut == null) return '';
  if (typeof rawOut === 'string') return rawOut;
  if (Array.isArray(rawOut)) {
    const parts = [];
    for (const item of rawOut) {
      if (item == null) continue;
      if (typeof item === 'string') parts.push(item);
      else if (typeof item === 'object' && typeof item.text === 'string') parts.push(item.text);
      else {
        try { parts.push(JSON.stringify(item)); } catch { /* ignore */ }
      }
    }
    return parts.join('\n');
  }
  try { return JSON.stringify(rawOut); } catch { return String(rawOut); }
}

function isAsyncBackgroundSubagent(rawIn, rawOutTxt) {
  if (rawIn && typeof rawIn === 'object' && (rawIn.run_in_background === true || rawIn.runInBackground === true)) {
    return true;
  }
  return /Async agent launched successfully|working in the background/i.test(String(rawOutTxt || ''));
}

function parseLocalJobOutputJson(rawOut) {
  if (rawOut && typeof rawOut === 'object' && !Array.isArray(rawOut) && (rawOut.job_id || rawOut.state)) {
    return rawOut;
  }
  const txt = extractRawOutputText(rawOut).trim();
  if (!txt) return null;
  const direct = safeJsonParse(txt);
  if (direct && typeof direct === 'object' && (direct.job_id || direct.state)) return direct;
  const start = txt.indexOf('{');
  const end = txt.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = safeJsonParse(txt.slice(start, end + 1));
    if (sliced && typeof sliced === 'object' && (sliced.job_id || sliced.state)) return sliced;
  }
  return null;
}

function extractLocalJobLabel(rawIn, jobObj) {
  const kindRaw = String((jobObj && jobObj.kind) || (rawIn && rawIn.kind) || '').trim();
  const baseKind = kindRaw
    .replace(/_(?:python|cli|runner|worker|job|task)$/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  const kindLabel = baseKind
    ? baseKind.replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
    : '本地任务';
  const args = (rawIn && Array.isArray(rawIn.args)) ? rawIn.args : [];
  let scriptPart = '';
  for (const a of args) {
    const s = String(a || '').replace(/^res:\/\//i, '').replace(/\\/g, '/').trim();
    if (/\.(?:py|gd|ps1|sh|js|mjs)$/i.test(s)) {
      const segs = s.split('/').filter(Boolean);
      scriptPart = segs.length >= 2 ? segs.slice(-2).join('/') : (segs[0] || s);
      break;
    }
  }
  const role = scriptPart ? `${kindLabel} · ${scriptPart}` : kindLabel;
  const task = scriptPart || (jobObj && jobObj.exclusive_tag ? `互斥锁 ${jobObj.exclusive_tag}` : '本地后台作业');
  return { role: compactText(role, 48), task: compactText(task, 120), subType: kindRaw || 'local_job' };
}

function applyLocalJobWorker(state, title, rawIn, rawOut, sum, wid, at) {
  const cleanTitle = String(title || '').trim();
  if (!/(?:^|__)local_job_(?:start|status|stop)$/i.test(cleanTitle)) return;
  const jobObj = parseLocalJobOutputJson(rawOut);
  const jobId = String((jobObj && jobObj.job_id) || (rawIn && rawIn.job_id) || '').trim();
  const key = jobId ? `background:${jobId}` : `background:local_call:${wid}`;
  const prev = state.workersMap.get(key) || null;
  if (state.inPrevTurn && !prev) return;
  const isStart = /local_job_start$/i.test(cleanTitle);
  const meta = extractLocalJobLabel(rawIn, jobObj);
  const stLow = String((jobObj && jobObj.state) || '').trim().toLowerCase();
  let status = 'completed';
  if (stLow === 'running' || stLow === 'queued' || stLow === 'starting' || (!jobObj && sum && sum.status === 'running')) {
    status = 'running';
  } else if (stLow === 'failed' || stLow === 'error' || stLow === 'timed_out' || (jobObj && jobObj.exitCode != null && Number(jobObj.exitCode) !== 0)) {
    status = 'error';
  }
  const elapsedSec = (jobObj && jobObj.elapsedSec != null && Number.isFinite(Number(jobObj.elapsedSec)))
    ? Math.max(0, Math.round(Number(jobObj.elapsedSec)))
    : null;
  let preview = '';
  if (status === 'running') {
    preview = elapsedSec != null ? `运行中 · ${elapsedSec}s` : '本地后台运行中';
  } else if (status === 'error') {
    const codeTxt = (jobObj && jobObj.exitCode != null) ? ` (code ${jobObj.exitCode})` : '';
    preview = `失败${codeTxt}`;
  } else {
    preview = elapsedSec != null ? `完成 · ${elapsedSec}s` : '已完成';
  }
  const startedFromObj = (jobObj && jobObj.startedAt) ? Date.parse(String(jobObj.startedAt)) : 0;
  const startedAt = (prev && prev.startedAt)
    || (Number.isFinite(startedFromObj) && startedFromObj > 0 ? startedFromObj : at);
  state.workersMap.set(key, {
    id: jobId || `local_call:${wid}`,
    kind: 'background',
    kindLabel: '后台任务',
    isLocalJob: true,
    role: (prev && prev.role && (!isStart || prev.role.includes('·'))) ? prev.role : (meta.role || (prev && prev.role) || '本地任务'),
    subType: (prev && prev.subType && prev.subType !== 'local_job') ? prev.subType : meta.subType,
    task: (prev && prev.task && prev.task !== '本地后台作业' && !isStart) ? prev.task : meta.task,
    status,
    startedAt,
    updatedAt: at,
    outputPreview: preview,
  });
}

function hasTurnTriggerRow(rows) {
  if (!Array.isArray(rows) || !rows.length) return false;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r && r.type === 'text') {
      const c = safeJsonParse(r.content);
      const isTeamTrigger = Boolean(c && (c.teammate_message || c.teammateMessage));
      if (r.position === 'right' || isTeamTrigger) {
        const txt = String((c && (c.content || c.text)) || r.content || '').trim();
        if (txt) return true;
      }
    }
  }
  return false;
}

function applyBgTaskOutput(state, rawOutput, sum, at) {
  const outTxt = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput);
  const mBg = outTxt.match(BG_TASK_START_RE);
  if (mBg && mBg[1] && !state.inPrevTurn) {
    const tid = mBg[1].trim();
    state.workersMap.set(`background:${tid}`, {
      id: tid,
      kind: 'background',
      kindLabel: '后台任务',
      role: shortBaseName(tid) || tid,
      subType: 'shell',
      task: compactText(sum.summary || sum.detail || '后台命令执行', 80),
      status: 'running',
      startedAt: at,
      updatedAt: at,
      outputPreview: '',
    });
  }
  // 补全纯 SQLite 分支中后台任务的完成状态识别。
  const mBgFin = outTxt.match(BG_TASK_FINISH_RE);
  if (mBgFin && mBgFin[1]) {
    const tid = mBgFin[1].trim();
    const prev = state.workersMap.get(`background:${tid}`);
    if (!state.inPrevTurn || prev) {
      const mExit = outTxt.match(BG_EXIT_CODE_RE);
      const exitCode = mExit ? mExit[1] : '';
      const cleaned = outTxt.replace(BG_TASK_FINISH_RE, '').trim();
      state.workersMap.set(`background:${tid}`, {
        id: tid,
        kind: 'background',
        kindLabel: (prev && prev.kindLabel) || '后台任务',
        role: shortBaseName(tid) || tid,
        subType: (prev && prev.subType) || 'shell',
        task: (prev && prev.task) || compactText(sum.summary || sum.detail || '后台命令执行', 80),
        status: (exitCode && exitCode !== '0') ? 'error' : 'completed',
        startedAt: (prev && prev.startedAt) || at,
        updatedAt: at,
        outputPreview: compactText(cleaned, 160),
      });
    }
  }
}

function normalizeChangedFileAction(row, inPrevTurn) {
  if (!row || typeof row !== 'object') return [];
  const at = Number(row.created_at || 0);
  const out = [];
  if (row.type === 'tool_call') {
    const c = safeJsonParse(row.content);
    if (!c || typeof c !== 'object') return out;
    const nm = String(c.name || '').trim().toLowerCase();
    const args = stripJsonStringTwice(c.args || c.input);
    const a0 = (Array.isArray(args) ? args[0] : args) || {};
    if (nm === 'write_file' || nm === 'write') {
      const p = String(a0.Path || a0.path || a0.file_path || '').trim();
      if (p) out.push({ path: p, action: '写', at, fromPrevTurn: Boolean(inPrevTurn) });
    } else if (nm === 'edit_file' || nm === 'edit') {
      const p = String(a0.Path || a0.path || a0.file_path || '').trim();
      if (p) out.push({ path: p, action: '改', at, fromPrevTurn: Boolean(inPrevTurn) });
    } else if (nm === 'mcp_agy-dart_fast_apply_edits' && Array.isArray(a0.edits)) {
      for (const ed of a0.edits) {
        const ep = String((ed && (ed.path || ed.Path)) || '').trim();
        if (ep) out.push({ path: ep, action: '改', at, fromPrevTurn: Boolean(inPrevTurn) });
      }
    }
  } else if (row.type === 'acp_tool_call') {
    const c = safeJsonParse(row.content);
    const upd = c && c.update;
    if (!upd || typeof upd !== 'object') return out;
    const kind = String(upd.kind || '').trim().toLowerCase();
    const title = String(upd.title || '').trim();
    const ri = stripJsonStringTwice(upd.raw_input) || {};
    if (kind === 'edit' || /^(?:edit|write|create)\b/i.test(title)) {
      const p = String(ri.file_path || ri.path || title.replace(/^(?:Edit|Write|Create)\s+/i, '') || '').trim();
      if (p && p.length < 240) {
        const act = /^write|create/i.test(title) ? '写' : '改';
        out.push({ path: p, action: act, at, fromPrevTurn: Boolean(inPrevTurn) });
      }
    }
  }
  return out;
}

function summarizeSiblingToolMsg(row) {
  if (!row) return '';
  if (row.type === 'tool_call') {
    const c = safeJsonParse(row.content);
    if (c && typeof c === 'object') {
      const s = summarizeToolAction(c.name, stripJsonStringTwice(c.args || c.input), c.status, c.output, null);
      return compactText(`${s.verb}${s.summary ? `：${s.summary}` : ''}`, 80);
    }
  } else if (row.type === 'acp_tool_call') {
    const c = safeJsonParse(row.content);
    const upd = c && c.update;
    if (upd && typeof upd === 'object') {
      const s = summarizeToolAction(upd.title, stripJsonStringTwice(upd.raw_input), upd.status, upd.raw_output, upd);
      return compactText(`${s.verb}${s.summary ? `：${s.summary}` : ''}`, 80);
    }
  } else if (row.type === 'text') {
    const c = safeJsonParse(row.content);
    const txt = String((c && (c.content || c.text)) || row.content || '').trim();
    if (txt) return compactText(txt, 80);
  }
  return '';
}

const _disabledCache = new Map();
const _archivedCache = new Map();

function isMemberDisabledInSet(disabledSet, slotId, conversationId, assistantId) {
  if (!disabledSet || disabledSet.size === 0) return false;
  if (slotId && disabledSet.has(String(slotId).trim())) return true;
  if (conversationId && disabledSet.has(String(conversationId).trim())) return true;
  if (assistantId) {
    const rawAid = String(assistantId).trim();
    if (rawAid && disabledSet.has(rawAid)) return true;
    const bare = rawAid.replace(/^bare:/i, '').trim();
    if (bare && disabledSet.has(bare)) return true;
  }
  return false;
}

function loadDisabledMemberMap(opts = {}) {
  if (opts && opts.disabledMembersByTeam instanceof Map) return opts.disabledMembersByTeam;
  if (opts && opts.disabledMembersByTeam && typeof opts.disabledMembersByTeam === 'object') {
    const m = new Map();
    for (const [tid, list] of Object.entries(opts.disabledMembersByTeam)) {
      m.set(String(tid), new Set(Array.isArray(list) ? list.map((x) => String(x || '').trim()).filter(Boolean) : []));
    }
    return m;
  }
  if (opts && opts.skipTeamRolesConfig) return new Map();
  const cacheKey = String((opts && opts.teamRolesStorePath) || '__default__');
  const nowTs = Date.now();
  const cached = _disabledCache.get(cacheKey);
  if (cached && (nowTs - cached.at) < 2000) return cached.map;
  const out = new Map();
  try {
    const teamRoles = require('./team-roles-engine');
    const cfg = teamRoles.loadConfig(opts && opts.teamRolesStorePath ? { storePath: opts.teamRolesStorePath } : undefined);
    const teamsCfg = (cfg && cfg.teams && typeof cfg.teams === 'object') ? cfg.teams : {};
    for (const [tid, tCfg] of Object.entries(teamsCfg)) {
      const mems = Array.isArray(tCfg && tCfg.members) ? tCfg.members : [];
      const set = new Set();
      for (const mem of mems) {
        if (!mem || String(mem.status || '').toLowerCase() !== 'disabled') continue;
        if (mem.slotId) set.add(String(mem.slotId).trim());
        if (mem.conversationId) set.add(String(mem.conversationId).trim());
        if (mem.assistantId) {
          const aid = String(mem.assistantId).trim();
          set.add(aid);
          const bare = aid.replace(/^bare:/i, '').trim();
          if (bare) set.add(bare);
        }
      }
      if (set.size > 0) out.set(String(tid), set);
    }
  } catch { /* ignore if team-roles config unavailable */ }
  _disabledCache.set(cacheKey, { at: nowTs, map: out });
  return out;
}

function loadArchivedTeamIds(opts = {}) {
  if (opts && opts.archivedTeamIds instanceof Set) return opts.archivedTeamIds;
  if (opts && Array.isArray(opts.archivedTeamIds)) {
    return new Set(opts.archivedTeamIds.map((x) => String(x || '').trim()).filter(Boolean));
  }
  if (opts && opts.skipTeamRolesConfig) return new Set();
  const cacheKey = String((opts && opts.teamRolesStorePath) || '__default__');
  const nowTs = Date.now();
  const cached = _archivedCache.get(cacheKey);
  if (cached && (nowTs - cached.at) < 2000) return cached.set;
  const set = new Set();
  try {
    const teamRoles = require('./team-roles-engine');
    const cfg = teamRoles.loadConfig(opts && opts.teamRolesStorePath ? { storePath: opts.teamRolesStorePath } : undefined);
    if (cfg && Array.isArray(cfg.archivedTeamIds)) {
      for (const id of cfg.archivedTeamIds) {
        const s = String(id || '').trim();
        if (s) set.add(s);
      }
    }
    const projs = (cfg && cfg.projects && typeof cfg.projects === 'object') ? Object.values(cfg.projects) : [];
    for (const p of projs) {
      if (p && Array.isArray(p.archivedTeamIds)) {
        for (const id of p.archivedTeamIds) {
          const s = String(id || '').trim();
          if (s) set.add(s);
        }
      }
    }
  } catch { /* ignore */ }
  _archivedCache.set(cacheKey, { at: nowTs, set });
  return set;
}

function invalidateTeamRolesCaches() {
  _disabledCache.clear();
  _archivedCache.clear();
  activityCache.clear();
  toolCallCountCache.clear();
  clearSidebarStatusCache();
}

function readTeamParallelWorkers(db, teamId, selfCid, turnStartedAt, opts = {}) {
  if (!db || !teamId) return [];
  let teamRow = null;
  try {
    teamRow = db.prepare('SELECT agents FROM teams WHERE id = ?').get(teamId) || null;
  } catch {
    return [];
  }
  const agents = safeJsonParse(teamRow && teamRow.agents);
  if (!Array.isArray(agents) || !agents.length) return [];

  const disabledSet = loadDisabledMemberMap(opts).get(String(teamId)) || null;
  const convStmt = db.prepare('SELECT id, name, type, status, extra, updated_at FROM conversations WHERE id = ?');
  let acpStmt = null;
  try {
    acpStmt = db.prepare('SELECT session_status, session_config FROM acp_session WHERE conversation_id = ?');
  } catch { /* acp_session might be absent */ }
  const msgStmt = db.prepare("SELECT type, content, created_at FROM messages WHERE conversation_id = ? AND position = 'left' AND type IN ('tool_call', 'acp_tool_call', 'text') ORDER BY created_at DESC, rowid DESC LIMIT 1");

  const out = [];
  for (const ag of agents) {
    if (!ag || typeof ag !== 'object') continue;
    const sibSlotId = String(ag.slot_id || ag.slotId || '').trim();
    const sibCid = String(ag.conversation_id || ag.conversationId || '').trim();
    const sibAid = String(ag.assistant_id || ag.assistantId || ag.agent_id || '').trim();
    if (!sibCid || sibCid === selfCid) continue;
    if (isMemberDisabledInSet(disabledSet, sibSlotId, sibCid, sibAid)) continue;
    const sibConv = convStmt.get(sibCid) || null;
    if (!sibConv) continue;
    const sibAcp = acpStmt ? (acpStmt.get(sibCid) || null) : null;
    const sibExtra = safeJsonParse(sibConv.extra) || {};
    const sibSessCfg = safeJsonParse(sibAcp && sibAcp.session_config) || {};
    const sibRt = sibSessCfg.runtime || {};
    const sibSel = sibRt.config_selections || {};
    const sibUpdatedAt = Number(sibConv.updated_at || 0);
    const sibStLow = String(sibConv.status || '').toLowerCase();
    const acpStLow = String((sibAcp && sibAcp.session_status) || '').toLowerCase();
    const sibRunning = isRunningStatus(sibStLow) || isRunningStatus(acpStLow);
    const sibErrored = isErrorStatus(sibStLow) || isErrorStatus(acpStLow);

    if (!sibRunning && !sibErrored && !(turnStartedAt > 0 && sibUpdatedAt >= turnStartedAt)) continue;
    if (sibErrored && !(turnStartedAt > 0 && sibUpdatedAt >= turnStartedAt)) continue;

    let taskText = '';
    try {
      const lastMsg = msgStmt.get(sibCid) || null;
      taskText = summarizeSiblingToolMsg(lastMsg);
    } catch { /* ignore */ }
    if (!taskText) taskText = sibRunning ? '正在并行协作…' : (sibErrored ? '本轮协作异常' : '本轮已完成协作');

    const sibModel = String(sibSel.model || sibRt.current_model_id || sibExtra.current_model_id || '').trim();
    const sibEffort = String(sibSel.effort || sibSel.reasoning_effort || '').trim();
    const sibName = String(ag.name || ag.assistant_name || ag.agentName || sibConv.name || sibCid).trim();
    const modelLbl = formatLiveModelLabel(sibModel, sibEffort) || String(ag.agentType || '').trim();

    out.push({
      id: sibCid,
      kind: 'teammate',
      kindLabel: '团队并发',
      role: compactText(sibName, 36),
      subType: compactText(modelLbl, 28),
      task: taskText,
      status: sibRunning ? 'running' : (sibErrored ? 'error' : 'completed'),
      startedAt: sibUpdatedAt,
      updatedAt: sibUpdatedAt,
      outputPreview: '',
    });
    if (out.length >= 8) break;
  }
  return out;
}

function scopeCurrentTeamTasks(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows.filter((t) => t && typeof t === 'object') : [];
  if (!list.length) return [];
  const turnStartedAt = Number(opts.turnStartedAt || 0);
  const normStatus = (st) => {
    const s = String(st || '').trim().toLowerCase();
    if (s === 'in_progress' || s === 'running' || s === 'active') return 'in_progress';
    if (s === 'pending' || s === 'todo' || s === 'queued') return 'pending';
    if (s === 'completed' || s === 'done') return 'completed';
    return s;
  };
  const active = [];
  const completed = [];
  for (const t of list) {
    const ns = normStatus(t.status);
    if (ns === 'in_progress' || ns === 'pending') active.push(t);
    else if (ns === 'completed') completed.push(t);
  }
  const hasCreatedAt = list.some((t) => Number(t.createdAt || 0) > 0);
  const BATCH_CREATED_WINDOW_MS = 10 * 60 * 1000;
  const ACTIVE_STALE_WINDOW_MS = 4 * 3600 * 1000;
  const COMPLETED_WITH_ACTIVE_WINDOW_MS = 2 * 3600 * 1000;
  const COMPLETED_ONLY_WINDOW_MS = 30 * 60 * 1000;
  const NO_CREATED_WINDOW_MS = 10 * 60 * 1000;

  if (active.length > 0) {
    let latestActiveAt = 0;
    for (const t of active) {
      const ts = Math.max(Number(t.updatedAt || 0), Number(t.createdAt || 0));
      if (ts > latestActiveAt) latestActiveAt = ts;
    }
    let curActive = latestActiveAt > 0
      ? active.filter((t) => {
        const ts = Math.max(Number(t.updatedAt || 0), Number(t.createdAt || 0));
        return ts > 0 && (latestActiveAt - ts) <= ACTIVE_STALE_WINDOW_MS;
      })
      : active.slice();
    if (!curActive.length) curActive = [active[0]];
    curActive.sort((a, b) => {
      const ra = normStatus(a.status) === 'in_progress' ? 0 : 1;
      const rb = normStatus(b.status) === 'in_progress' ? 0 : 1;
      if (ra !== rb) return ra - rb;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    });

    let earliestActiveCreated = 0;
    for (const t of curActive) {
      const baseTs = hasCreatedAt ? Number(t.createdAt || 0) : Number(t.updatedAt || 0);
      if (baseTs > 0 && (!earliestActiveCreated || baseTs < earliestActiveCreated)) {
        earliestActiveCreated = baseTs;
      }
    }

    const sameBatchCompleted = completed.filter((t) => {
      const cAt = Number(t.createdAt || 0);
      const uAt = Number(t.updatedAt || 0);
      if (hasCreatedAt) {
        if (earliestActiveCreated > 0 && cAt > 0 && cAt < earliestActiveCreated - BATCH_CREATED_WINDOW_MS) {
          return false;
        }
        if (latestActiveAt > 0 && uAt > 0 && (latestActiveAt - uAt) > COMPLETED_WITH_ACTIVE_WINDOW_MS) {
          return false;
        }
        if (turnStartedAt > 0 && latestActiveAt >= turnStartedAt - BATCH_CREATED_WINDOW_MS && uAt > 0 && uAt < turnStartedAt - BATCH_CREATED_WINDOW_MS) {
          return false;
        }
        return true;
      }
      return uAt > 0 && latestActiveAt > 0 && (latestActiveAt - uAt) <= NO_CREATED_WINDOW_MS;
    });
    sameBatchCompleted.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    return curActive.concat(sameBatchCompleted).slice(0, 8);
  }

  if (completed.length > 0) {
    completed.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    const newest = completed[0];
    const newestUpd = Number(newest.updatedAt || 0);
    const newestCreated = Number(newest.createdAt || 0);
    return completed.filter((t) => {
      const cAt = Number(t.createdAt || 0);
      const uAt = Number(t.updatedAt || 0);
      if (hasCreatedAt && newestCreated > 0 && cAt > 0) {
        return Math.abs(newestCreated - cAt) <= BATCH_CREATED_WINDOW_MS
          && (!newestUpd || !uAt || (newestUpd - uAt) <= COMPLETED_ONLY_WINDOW_MS);
      }
      return uAt > 0 && newestUpd > 0 && (newestUpd - uAt) <= NO_CREATED_WINDOW_MS;
    }).slice(0, 8);
  }

  return list.slice(0, 8);
}

function readTeamRosterStatuses(db, teamId, selfCid, selfInfo, opts = {}) {
  const emptySummary = createEmptyTeamRosterSummary();
  const basePhase = selfInfo ? selfInfo.phase : 'idle';
  const basePhaseLabel = selfInfo ? selfInfo.phaseLabel : '待命中';
  if (!db || !teamId) {
    return {
      roster: [],
      summary: emptySummary,
      watchedTranscripts: [],
      resolvedSelfPhase: basePhase,
      resolvedSelfPhaseLabel: basePhaseLabel,
      resolvedSelfWaitDetail: '',
    };
  }
  let teamRow = null;
  try {
    teamRow = db.prepare('SELECT agents FROM teams WHERE id = ?').get(teamId) || null;
  } catch {
    return {
      roster: [],
      summary: emptySummary,
      watchedTranscripts: [],
      resolvedSelfPhase: basePhase,
      resolvedSelfPhaseLabel: basePhaseLabel,
      resolvedSelfWaitDetail: '',
    };
  }
  const agents = safeJsonParse(teamRow && teamRow.agents);
  if (!Array.isArray(agents) || !agents.length) {
    return {
      roster: [],
      summary: emptySummary,
      watchedTranscripts: [],
      resolvedSelfPhase: basePhase,
      resolvedSelfPhaseLabel: basePhaseLabel,
      resolvedSelfWaitDetail: '',
      selfIsDisabled: false,
    };
  }

  const now = Number(opts.now || Date.now());
  let genIds = null;
  let genMap = null;
  if (opts.generatingIds instanceof Map) genMap = opts.generatingIds;
  else if (opts.generatingIds instanceof Set) genIds = opts.generatingIds;
  else if (opts.useGeneratingLog === true || (!opts.aionUiDbPath && !opts.dbPath && opts.useGeneratingLog !== false)) {
    try { genMap = require('./aionui-generating-log').readGeneratingConversationMap(now); } catch { genMap = null; }
  }
  const disabledMap = loadDisabledMemberMap(opts);
  const disabledSet = disabledMap.get(String(teamId)) || null;
  const convStmt = db.prepare('SELECT id, name, type, status, extra, updated_at FROM conversations WHERE id = ?');
  let acpStmt = null;
  try {
    acpStmt = db.prepare('SELECT agent_id, session_id, session_status, session_config FROM acp_session WHERE conversation_id = ?');
  } catch { /* acp_session might be absent */ }
  const msgStmt = db.prepare('SELECT type, position, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 12');

  const watchedTranscripts = [];
  const entriesMeta = [];
  let hasOtherActiveMember = false;

  // 第一阶段：先扫描全部非 self 队友，汇总运行态与额外 transcript
  for (const ag of agents) {
    if (!ag || typeof ag !== 'object') continue;
    const slotId = String(ag.slot_id || ag.slotId || '').trim();
    const conversationId = String(ag.conversation_id || ag.conversationId || '').trim();
    const assistantId = String(ag.assistant_id || ag.assistantId || ag.agent_id || '').trim();
    const isSelf = Boolean(conversationId && conversationId === selfCid);
    const isDisabled = isMemberDisabledInSet(disabledSet, slotId, conversationId, assistantId);
    if (isDisabled && !isSelf) continue;
    const conv = (!isSelf && conversationId) ? (convStmt.get(conversationId) || null) : null;
    const name = String(ag.name || ag.assistant_name || ag.agentName || (conv && conv.name) || (isSelf && selfInfo && selfInfo.agentName) || conversationId || slotId).trim();
    const role = String(ag.role || 'teammate').trim();
    const backend = String(ag.backend || ag.agentType || (conv && conv.type) || (isSelf && selfInfo && selfInfo.backend) || '').trim();

    if (isSelf) {
      entriesMeta.push({
        isSelf: true,
        isDisabled,
        slotId,
        conversationId,
        name,
        role,
        backend,
        latestLeftTextAt: Number((selfInfo && selfInfo.latestAssistantAt) || 0),
      });
      continue;
    }

    const acpRow = (acpStmt && conversationId) ? (acpStmt.get(conversationId) || null) : null;
    const convStLow = String((conv && conv.status) || '').trim().toLowerCase();
    const acpStLow = String((acpRow && acpRow.session_status) || '').trim().toLowerCase();
    const convExtra = safeJsonParse(conv && conv.extra) || {};
    const isAgy = backend.toLowerCase() === 'antigravity'
      || String((conv && conv.type) || '').toLowerCase() === 'antigravity'
      || String(convExtra.backend || '').toLowerCase() === 'antigravity';

    let recentMsgs = [];
    if (conversationId) {
      try {
        recentMsgs = msgStmt.all(conversationId) || [];
      } catch { /* ignore */ }
    }

    let hasActiveTool = false;
    let activeToolDetail = '';
    let latestMsgAt = Number((conv && conv.updated_at) || 0);
    let hasAnyLeftWork = false;
    let latestEffectiveKind = '';
    let latestLeftIsThinking = false;
    let latestPendingPrompt = '';
    let latestPendingAt = 0;
    let latestToolAt = 0;
    let latestToolRawLabel = '';
    let latestToolStatus = '';
    let latestToolIsCompletedCompact = false;
    let latestLeftRawText = '';
    let latestLeftTextAt = 0;
    let sawNonCompactTriggerBeforeLeftText = false;
    let latestLeftErrorText = '';
    let latestLeftErrorKind = '';
    let lastErrAt = 0;
    let latestLeftToolSummary = '';
    let latestStartedAt = 0;
    let activeSubagentCount = 0;
    let pastCurrentTurnStart = false;
    let mateTurnAt = 0;
    let mateSteps = [];
    let mateStepsAt = 0;

    for (const mr of recentMsgs) {
      if (!mr) continue;
      const mAt = Number(mr.created_at || 0);
      if (mAt > latestMsgAt) latestMsgAt = mAt;
      if (mr.type === 'tips') {
        const errTxt = extractTipsErrorMessage(mr.content);
        if (errTxt) {
          const errKind = classifyErrorSeverity(`${errTxt} ${String(mr.content || '')}`);
          hasAnyLeftWork = true;
          if (!latestEffectiveKind) {
            latestEffectiveKind = 'left_error';
            latestLeftErrorText = errTxt;
            latestLeftErrorKind = errKind;
          }
          if (!lastErrAt && mAt > 0) lastErrAt = mAt;
        }
      } else if (mr.type === 'tool_call' || mr.type === 'acp_tool_call') {
        hasAnyLeftWork = true;
        const mc = safeJsonParse(mr.content);
        let rawStatus = '';
        let summaryStr = '';
        let isSubOrWf = false;
        let isLongTool = false;
        if (mr.type === 'tool_call' && mc && typeof mc === 'object') {
          rawStatus = mc.status;
          const tArgs = stripJsonStringTwice(mc.args || mc.input);
          const lowToolName = String(mc.name || '').trim().toLowerCase();
          if ((lowToolName === 'update_steps' || lowToolName === 'todowrite') && tArgs && (tArgs.steps != null || tArgs.todos != null)) {
            const parsedMateSteps = normalizeStepsList(tArgs.steps != null ? tArgs.steps : tArgs.todos);
            if (parsedMateSteps.length && mAt >= mateStepsAt) {
              mateSteps = parsedMateSteps;
              mateStepsAt = mAt;
            }
          }
          const s = summarizeToolAction(mc.name, tArgs, mc.status, mc.output, null);
          summaryStr = compactText(`${s.verb}${s.summary ? `：${s.summary}` : ''}`, 48);
          isSubOrWf = s.verb === '派子代理' || s.verb === '跑工作流' || s.verb === '派蜂巢';
          isLongTool = ['跑命令', '后台执行', '派子代理', '跑工作流', '派蜂巢'].includes(s.verb)
            || /run_command|local_job|bash|shell|exec|workflow|subagent/i.test(lowToolName);
        } else if (mr.type === 'acp_tool_call' && mc && mc.update && typeof mc.update === 'object') {
          const upd = mc.update;
          rawStatus = upd.status;
          const updInput = stripJsonStringTwice(upd.raw_input != null ? upd.raw_input : upd.rawInput);
          const updTitleLow = String(upd.title || '').trim().toLowerCase();
          if ((updTitleLow === 'todowrite' || updTitleLow === 'update_steps') && updInput && (updInput.todos != null || updInput.steps != null)) {
            const parsedAcpSteps = normalizeStepsList(updInput.steps != null ? updInput.steps : updInput.todos);
            if (parsedAcpSteps.length && mAt >= mateStepsAt) {
              mateSteps = parsedAcpSteps;
              mateStepsAt = mAt;
            }
          }
          const s = summarizeToolAction(
            upd.title,
            updInput,
            upd.status,
            upd.raw_output != null ? upd.raw_output : upd.rawOutput,
            upd,
          );
          summaryStr = compactText(`${s.verb}${s.summary ? `：${s.summary}` : ''}`, 48);
          isSubOrWf = s.verb === '派子代理' || s.verb === '跑工作流' || s.verb === '派蜂巢';
          isLongTool = true;
        }
        if (!latestLeftToolSummary && summaryStr) latestLeftToolSummary = summaryStr;
        const alreadySettled = latestEffectiveKind === 'left_text' || latestEffectiveKind === 'left_error';
        if (!latestEffectiveKind) latestEffectiveKind = 'left_tool';
        const actSt = normalizeActionStatus(rawStatus);
        if (!alreadySettled && !latestToolAt && mAt > 0) {
          latestToolAt = mAt;
          latestToolStatus = actSt;
          latestToolRawLabel = String(
            mr.type === 'tool_call'
              ? ((mc && (mc.title || mc.name)) || '')
              : ((mc && mc.update && mc.update.title) || ''),
          );
          if (actSt === 'completed' && /compact[\s_-]+conversation/i.test(latestToolRawLabel)) {
            latestToolIsCompletedCompact = true;
          }
        }
        const activeToolMaxAgeMs = (isSubOrWf || isLongTool) ? 600000 : 120000;
        if (!alreadySettled && actSt === 'running' && mAt > 0 && (now - mAt) <= activeToolMaxAgeMs) {
          hasActiveTool = true;
          if (!activeToolDetail && summaryStr) activeToolDetail = summaryStr;
          if (!latestStartedAt) latestStartedAt = mAt;
        }
        if (!alreadySettled && !pastCurrentTurnStart && isSubOrWf && actSt === 'running' && mAt > 0 && (now - mAt) <= 600000) {
          activeSubagentCount += 1;
        }
      } else if (mr.type === 'thinking') {
        if (!latestEffectiveKind) latestLeftIsThinking = true;
      } else if (mr.type === 'text') {
        const mc = safeJsonParse(mr.content);
        const isTeamTrigger = Boolean(mc && (mc.teammate_message || mc.teammateMessage));
        const txt = String((mc && (mc.content || mc.text)) || (mc ? '' : (mr.content || ''))).trim();
        if (!txt) continue;
        if (mr.position === 'right' || isTeamTrigger) {
          pastCurrentTurnStart = true;
          if (!mateTurnAt && mAt > 0) mateTurnAt = mAt;
          if (!latestStartedAt) latestStartedAt = mAt;
          if (!latestLeftRawText && (isTeamTrigger || !/^\/compact\b/i.test(txt))) {
            sawNonCompactTriggerBeforeLeftText = true;
          }
          if (latestEffectiveKind === 'left_tool' && latestToolStatus === 'completed' && !isTeamTrigger && /^\/compact\b/i.test(txt)) {
            latestToolIsCompletedCompact = true;
          }
          if (!latestEffectiveKind) {
            latestEffectiveKind = 'pending_trigger';
            latestPendingAt = mAt;
            latestPendingPrompt = isTeamTrigger ? '团队消息待回复' : compactText(stripReplyFormatting(txt), 48);
          }
        } else if (mr.position === 'left') {
          hasAnyLeftWork = true;
          if (!latestLeftRawText) {
            latestLeftRawText = txt;
            latestLeftTextAt = mAt;
          }
          if (!latestEffectiveKind) latestEffectiveKind = 'left_text';
        }
      }
    }

    const hasRecentMidTurnTool = Boolean(
      latestEffectiveKind === 'left_tool'
      && latestToolStatus !== 'cancelled'
      && latestToolStatus !== 'error'
      && !latestToolIsCompletedCompact
      && latestToolAt > 0
      && (now - latestToolAt) <= 45000,
    );
    let hasGenRunning = false;
    if (conversationId) {
      if (genIds && genIds.has(conversationId)) {
        hasGenRunning = true;
      } else if (genMap && genMap.has(conversationId)) {
        const genAt = Number(genMap.get(conversationId) || 0);
        if (genAt > 0) {
          const isSoftMateErr = latestLeftErrorKind === 'interrupted_wait' || latestLeftErrorKind === 'user_cancelled';
          const errBlocksGen = ((latestEffectiveKind === 'left_error' && !isSoftMateErr) || isErrorStatus(convStLow) || isErrorStatus(acpStLow)) && (
            lastErrAt >= genAt
            || ((isErrorStatus(convStLow) || isErrorStatus(acpStLow)) && !isRunningStatus(convStLow) && !isRunningStatus(acpStLow))
          );
          const replyBlocksGen = !isRunningStatus(convStLow)
            && !isRunningStatus(acpStLow)
            && latestEffectiveKind === 'left_text'
            && latestLeftTextAt > genAt + 1000
            && (now - genAt) > 12000;
          if (!errBlocksGen && !replyBlocksGen) {
            hasGenRunning = true;
          }
        }
      }
    }
    const baseRunning = isRunningStatus(convStLow) || isRunningStatus(acpStLow) || hasActiveTool || hasRecentMidTurnTool || hasGenRunning;

    let teammateTr = null;
    const trSid = String((acpRow && acpRow.session_id) || '').trim();
    const trWindowMs = latestEffectiveKind === 'left_tool' ? 900000 : 300000;
    if (isAgy && trSid && (baseRunning || (latestMsgAt > 0 && (now - latestMsgAt) <= trWindowMs))) {
      teammateTr = readAntigravityTranscriptTail(trSid, opts);
      if (teammateTr && teammateTr.filePath) {
        watchedTranscripts.push({
          filePath: teammateTr.filePath,
          mtimeMs: teammateTr.mtimeMs,
          size: teammateTr.size,
        });
      }
    }

    let hasActiveBgTask = false;
    if (teammateTr && Array.isArray(teammateTr.bgTasks) && teammateTr.bgTasks.length && latestEffectiveKind !== 'left_error') {
      for (const bt of teammateTr.bgTasks) {
        if (!bt || bt.status !== 'running') continue;
        const btAt = Number(bt.updatedAt || bt.startedAt || 0);
        if (latestLeftTextAt > 0 && btAt > 0 && latestLeftTextAt > btAt + 1000) continue;
        if (bt.subType === 'timer') {
          const timerMaxMs = (Number(bt.timerSec || 60) * 1000) + 20000;
          if (btAt > 0 && (now - btAt) > timerMaxMs) continue;
        } else if (btAt <= 0 || (now - btAt) > 900000) {
          continue;
        }
        hasActiveBgTask = true;
        hasActiveTool = true;
        if (!activeToolDetail) {
          const btLabel = String(bt.task || bt.role || '后台任务').trim();
          activeToolDetail = compactText(`后台执行：${btLabel}`, 48);
        }
        if (!latestStartedAt && btAt > 0) latestStartedAt = btAt;
        break;
      }
    }

    const isRunning = baseRunning || hasActiveBgTask;
    if (isRunning) hasOtherActiveMember = true;

    if (teammateTr && teammateTr.latestSteps && Array.isArray(teammateTr.latestSteps.steps) && teammateTr.latestSteps.steps.length && Number(teammateTr.latestSteps.at || 0) >= mateStepsAt) {
      mateSteps = teammateTr.latestSteps.steps;
      mateStepsAt = Number(teammateTr.latestSteps.at || 0);
    }
    const mateStepsFresh = Boolean(mateSteps.length > 0 && (!mateTurnAt || mateStepsAt >= mateTurnAt - 1000));
    const hasFreshPendingTrigger = Boolean(
      latestEffectiveKind === 'pending_trigger'
      && latestPendingAt > 0
      && (now - latestPendingAt) <= PENDING_TRIGGER_MAX_AGE_MS,
    );
    const canInheritPreCompactWaitText = Boolean(
      latestEffectiveKind === 'left_tool'
      && latestToolIsCompletedCompact
      && latestLeftRawText
      && !sawNonCompactTriggerBeforeLeftText,
    );
    const updatedAt = Math.max(latestMsgAt, (teammateTr && teammateTr.latestAt) || 0, Number((conv && conv.updated_at) || 0));
    entriesMeta.push({
      isSelf: false,
      isDisabled,
      slotId,
      conversationId,
      name,
      role,
      backend,
      convStLow,
      acpStLow,
      isRunning,
      hasActiveTool,
      activeToolDetail,
      hasAnyLeftWork,
      latestEffectiveKind,
      hasFreshPendingTrigger,
      latestLeftIsThinking,
      latestPendingPrompt,
      latestLeftRawText,
      latestLeftTextAt,
      canInheritPreCompactWaitText,
      latestLeftErrorText,
      latestLeftErrorKind,
      latestLeftToolSummary,
      activeSubagentCount,
      teammateTr,
      mateSteps: mateStepsFresh ? mateSteps : [],
      mateStepsAt: mateStepsFresh ? mateStepsAt : 0,
      startedAt: latestStartedAt || updatedAt || 0,
      updatedAt,
    });
  }

  // 第二阶段：基于其他成员运行态决定 self 的等待语义，再按原顺序组装全员 roster
  const selfEntry = entriesMeta.find((m) => m.isSelf) || null;
  const leadLatestLeftTextAt = entriesMeta.reduce((maxTs, m) => (
    !m.isDisabled && isLeadRole(m.role) && Number(m.latestLeftTextAt || 0) > maxTs
      ? Number(m.latestLeftTextAt)
      : maxTs
  ), 0);
  const activeMateNamesForSelfLead = entriesMeta
    .filter((o) => !o.isSelf && !isLeadRole(o.role) && (o.isRunning || o.hasFreshPendingTrigger))
    .map((o) => o.name)
    .filter(Boolean);
  let resolvedSelfPhase = basePhase;
  let resolvedSelfPhaseLabel = basePhaseLabel;
  let resolvedSelfWaitDetail = '';
  const selfIsDisabled = Boolean(selfEntry && selfEntry.isDisabled);
  const selfIsError = !(selfInfo && selfInfo.staleError) && (basePhase === 'error' || Boolean(selfInfo && (isErrorStatus(selfInfo.convStLow) || isErrorStatus(selfInfo.acpStLow))));
  if (selfIsDisabled) {
    resolvedSelfPhase = 'idle';
    resolvedSelfPhaseLabel = '已停用';
    resolvedSelfWaitDetail = '';
  } else if (selfInfo && !selfInfo.running && !selfIsError) {
    const selfIsTeammate = Boolean(selfEntry && !isLeadRole(selfEntry.role));
    const selfLatestAt = Number((selfInfo && selfInfo.latestAssistantAt) || 0);
    const selfLeadProgressedAfter = Boolean(
      selfIsTeammate
      && leadLatestLeftTextAt > 0
      && selfLatestAt > 0
      && leadLatestLeftTextAt > selfLatestAt,
    );
    const selfWaitLabel = (selfInfo.hasCurrentTurnWork && selfInfo.latestAssistantRawText)
      ? detectWaitingReplyLabel(selfInfo.latestAssistantRawText, hasOtherActiveMember, {
        isTeammate: selfIsTeammate,
        leadProgressedAfter: selfLeadProgressedAfter,
      })
      : '';
    if (selfWaitLabel) {
      resolvedSelfPhase = 'waiting';
      resolvedSelfPhaseLabel = selfWaitLabel;
      resolvedSelfWaitDetail = extractWaitingDetail(selfInfo.latestAssistantRawText, 48);
    } else if (basePhase !== 'waiting' && selfEntry && isLeadRole(selfEntry.role) && activeMateNamesForSelfLead.length > 0) {
      resolvedSelfPhase = 'waiting';
      resolvedSelfPhaseLabel = '等待队员反馈';
      resolvedSelfWaitDetail = formatLeadWaitDetail(activeMateNamesForSelfLead);
    }
  }

  const selfActive = Boolean(selfInfo && selfInfo.running);
  const roster = [];
  const summary = createEmptyTeamRosterSummary();

  for (const meta of entriesMeta) {
    let state = 'idle';
    let stateLabel = '待命';
    let detail = '空闲待命';
    let startedAt = meta.startedAt || 0;
    let updatedAt = meta.updatedAt || 0;

    if (meta.isSelf) {
      startedAt = (selfInfo && selfInfo.startedAt) || 0;
      updatedAt = (selfInfo && selfInfo.updatedAt) || 0;
      if (meta.isDisabled) {
        state = 'idle';
        stateLabel = '已停用';
        detail = '已停用';
      } else {
        if (selfInfo && selfInfo.running) {
          if (resolvedSelfPhase === 'thinking' || resolvedSelfPhase === 'planning') {
            state = 'thinking';
            stateLabel = '思考中';
          } else {
            state = 'working';
            stateLabel = '工作中';
          }
        } else if (!(selfInfo && selfInfo.staleError) && (resolvedSelfPhase === 'error' || (selfInfo && (isErrorStatus(selfInfo.convStLow) || isErrorStatus(selfInfo.acpStLow))))) {
          state = 'error';
          stateLabel = resolvedSelfPhaseLabel || '异常';
        } else if (resolvedSelfPhase === 'waiting') {
          state = 'waiting';
          stateLabel = resolvedSelfPhaseLabel || '等待中';
        } else if (resolvedSelfPhase === 'done') {
          state = 'done';
          stateLabel = '已完成';
        } else {
          state = 'idle';
          stateLabel = '待命';
        }
        const selfRawDet = (state === 'error' && selfInfo && selfInfo.lastError)
          ? selfInfo.lastError
          : ((state === 'waiting' && resolvedSelfWaitDetail)
            ? resolvedSelfWaitDetail
            : ((selfInfo && selfInfo.currentFocus) || ''));
        detail = compactText(stripReplyFormatting(selfRawDet), 48)
          || (state === 'error' ? '会话异常' : (state === 'waiting' ? stateLabel : (state === 'idle' ? '空闲待命' : '')));
      }
    } else if (meta.isRunning) {
      const tr = meta.teammateTr;
      const inPlan = Boolean(tr && tr.inPlanMode);
      const hasTrFocus = Boolean(tr && tr.latestFocus && tr.latestFocus.text);
      const hasRecentThinking = Boolean(
        (tr && Array.isArray(tr.thinkingList) && tr.thinkingList[0]
          && (!tr.thinkingList[0].at || (now - tr.thinkingList[0].at) <= 120000))
        || meta.latestLeftIsThinking,
      );
      if (inPlan || (hasRecentThinking && !meta.hasActiveTool)) {
        state = 'thinking';
        stateLabel = '思考中';
      } else {
        state = 'working';
        stateLabel = '工作中';
      }
      const baseDet = (hasTrFocus ? tr.latestFocus.text : '')
        || meta.activeToolDetail
        || meta.latestLeftToolSummary
        || (state === 'thinking' ? '正在分析推理…' : '正在处理任务…');
      const subPref = (meta.activeSubagentCount >= 2 && !String(baseDet).includes('并发'))
        ? `并发 ${meta.activeSubagentCount} 路 · `
        : '';
      detail = compactText(`${subPref}${baseDet}`, 48);
    } else if (meta.latestEffectiveKind === 'left_error' && (meta.latestLeftErrorKind === 'interrupted_wait' || meta.latestLeftErrorKind === 'user_cancelled') && !isErrorStatus(meta.convStLow) && !isErrorStatus(meta.acpStLow)) {
      state = 'idle';
      stateLabel = meta.latestLeftErrorKind === 'user_cancelled' ? '已停止' : '待命';
      detail = compactText(meta.latestLeftErrorText || (meta.latestLeftErrorKind === 'user_cancelled' ? '已手动停止本轮' : '后台等待被打断'), 48);
    } else if (meta.latestEffectiveKind === 'left_error') {
      state = 'error';
      stateLabel = (meta.latestLeftErrorText && meta.latestLeftErrorText.includes('限流')) ? '限流异常' : '异常';
      detail = compactText(meta.latestLeftErrorText || '会话异常', 48);
    } else if (isErrorStatus(meta.convStLow) || isErrorStatus(meta.acpStLow)) {
      state = 'error';
      stateLabel = '异常';
      detail = '会话异常';
    } else if (meta.latestEffectiveKind === 'pending_trigger' && meta.hasFreshPendingTrigger) {
      state = 'waiting';
      stateLabel = '等待回复';
      detail = meta.latestPendingPrompt || '等待助手响应';
    } else {
      const mateErrInfo = (meta.latestEffectiveKind === 'left_text' && meta.latestLeftRawText)
        ? detectRateLimitOrFatalErrorText(meta.latestLeftRawText)
        : null;
      if (mateErrInfo) {
        state = 'error';
        stateLabel = mateErrInfo.label || '异常';
        detail = compactText(mateErrInfo.detail, 48);
      } else {
        const otherActiveForMate = selfActive || entriesMeta.some((o) => !o.isSelf && o !== meta && o.isRunning);
        const hasWaitCandidateText = Boolean((meta.latestEffectiveKind === 'left_text' || meta.canInheritPreCompactWaitText) && meta.latestLeftRawText);
        const mateIsTeammate = !isLeadRole(meta.role);
        const mateLeadProgressedAfter = Boolean(
          mateIsTeammate
          && leadLatestLeftTextAt > 0
          && meta.latestLeftTextAt > 0
          && leadLatestLeftTextAt > meta.latestLeftTextAt,
        );
        const waitLabel = hasWaitCandidateText
          ? detectWaitingReplyLabel(meta.latestLeftRawText, otherActiveForMate, {
            isTeammate: mateIsTeammate,
            leadProgressedAfter: mateLeadProgressedAfter,
          })
          : '';
        if (waitLabel) {
          state = 'waiting';
          stateLabel = waitLabel;
          detail = extractWaitingDetail(meta.latestLeftRawText, 48);
        } else {
          const leadActiveMateNames = [];
          if (isLeadRole(meta.role)) {
            const selfHasFreshPending = Boolean(
              selfInfo
              && !selfInfo.hasCurrentTurnWork
              && Number(selfInfo.turnStartedAt || 0) > 0
              && (now - Number(selfInfo.turnStartedAt)) <= PENDING_TRIGGER_MAX_AGE_MS,
            );
            if ((selfActive || selfHasFreshPending) && selfEntry && !selfEntry.isDisabled && !isLeadRole(selfEntry.role) && selfEntry.name) {
              leadActiveMateNames.push(selfEntry.name);
            }
            for (const o of entriesMeta) {
              if (!o.isSelf && o !== meta && !isLeadRole(o.role) && (o.isRunning || o.hasFreshPendingTrigger) && o.name) {
                leadActiveMateNames.push(o.name);
              }
            }
          }
          if (leadActiveMateNames.length > 0) {
            state = 'waiting';
            stateLabel = '等待队员反馈';
            detail = formatLeadWaitDetail(leadActiveMateNames);
          } else if (meta.hasAnyLeftWork) {
            state = 'done';
            stateLabel = '已完成';
            detail = meta.latestLeftRawText
              ? (extractDoneSummary(meta.latestLeftRawText, 48) || '已完成')
              : (meta.latestLeftToolSummary || '已完成');
          } else {
            state = 'idle';
            stateLabel = '待命';
            detail = '空闲待命';
          }
        }
      }
    }

    if (!meta.isSelf && state === 'error' && !meta.isRunning && updatedAt > 0 && (now - updatedAt) > STALE_ERROR_DISPLAY_MS) {
      const lbl = (/限流/.test(`${stateLabel}${detail}`)) ? '限流' : '异常';
      state = 'idle';
      stateLabel = '待命';
      detail = formatStaleErrorDetail(lbl, now - updatedAt);
    }

    if (!meta.isDisabled) {
      summary.total += 1;
      if (state === 'working') summary.working += 1;
      else if (state === 'thinking') summary.thinking += 1;
      else if (state === 'waiting') summary.waiting += 1;
      else if (state === 'done') summary.done += 1;
      else if (state === 'error') summary.error += 1;
      else summary.idle += 1;
    }

    roster.push({
      slotId: meta.slotId,
      conversationId: meta.conversationId,
      name: compactText(meta.name, 40),
      role: meta.role,
      backend: meta.backend,
      isSelf: meta.isSelf,
      isDisabled: Boolean(meta.isDisabled),
      state,
      stateLabel,
      detail,
      activeSubagents: Number(meta.activeSubagentCount || 0),
      startedAt,
      updatedAt,
    });
  }
  summary.activeCount = summary.working + summary.thinking;

  let activeTeammateSteps = null;
  const selfTurnStart = Number((selfInfo && selfInfo.turnStartedAt) || 0);
  const runningStepMates = entriesMeta
    .filter((m) => !m.isSelf && !m.isDisabled && m.isRunning && Array.isArray(m.mateSteps) && m.mateSteps.length > 0)
    .sort((a, b) => Number(b.mateStepsAt || 0) - Number(a.mateStepsAt || 0));
  let chosenStepMate = runningStepMates[0] || null;
  if (!chosenStepMate && !selfActive) {
    const recentStepMates = entriesMeta
      .filter((m) => {
        if (m.isSelf || m.isDisabled || !Array.isArray(m.mateSteps) || !m.mateSteps.length) return false;
        const at = Number(m.mateStepsAt || 0);
        if (selfTurnStart > 0) return at >= selfTurnStart - 60000;
        return at > 0 && (now - at) <= 30 * 60 * 1000;
      })
      .sort((a, b) => Number(b.mateStepsAt || 0) - Number(a.mateStepsAt || 0));
    chosenStepMate = recentStepMates[0] || null;
  }
  if (chosenStepMate) {
    activeTeammateSteps = {
      ownerName: compactText(chosenStepMate.name, 24),
      ownerSlotId: chosenStepMate.slotId,
      ownerCid: chosenStepMate.conversationId,
      running: Boolean(chosenStepMate.isRunning),
      steps: chosenStepMate.mateSteps,
      stepsSummary: computeStepsSummary(chosenStepMate.mateSteps),
      at: Number(chosenStepMate.mateStepsAt || 0),
    };
  }

  return {
    roster,
    summary,
    watchedTranscripts,
    resolvedSelfPhase,
    resolvedSelfPhaseLabel,
    resolvedSelfWaitDetail,
    selfIsDisabled,
    activeTeammateSteps,
  };
}

function readConversationLiveActivity({ conversationId = '', teamId = '', uiBusy = null, ...opts } = {}) {
  const uiBusyVal = uiBusy === true ? true : (uiBusy === false ? false : null);
  const dbPath = adapter.defaultAionUiDbPath(opts);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { ok: true, available: false, error: 'DB_NOT_FOUND' };
  }

  let dbStat;
  try {
    dbStat = fs.statSync(dbPath);
  } catch {
    return { ok: true, available: false, error: 'DB_STAT_FAILED' };
  }

  let walStat = { mtimeMs: 0, size: 0 };
  try {
    const ws = fs.statSync(`${dbPath}-wal`);
    walStat = { mtimeMs: ws.mtimeMs, size: ws.size };
  } catch { /* wal absent */ }

  const cacheKey = `${dbPath}|${conversationId || ''}|${teamId || ''}|${uiBusyVal === null ? 'n' : (uiBusyVal ? '1' : '0')}`;
  const now = Date.now();
  const cached = activityCache.get(cacheKey);
  const cachedTtl = (cached && cached.payload && cached.payload.running) ? BUSY_CACHE_TTL_MS : IDLE_CACHE_TTL_MS;
  if (cached
    && (now - cached.cachedAt) < cachedTtl
    && cached.dbMtimeMs === dbStat.mtimeMs
    && cached.dbSize === dbStat.size
    && cached.walMtimeMs === walStat.mtimeMs
    && cached.walSize === walStat.size) {
    let trFresh = true;
    if (cached.transcriptPath) {
      try {
        const ts = fs.statSync(cached.transcriptPath);
        trFresh = ts.mtimeMs === cached.trMtimeMs && ts.size === cached.trSize;
      } catch {
        trFresh = false;
      }
    }
    if (trFresh && Array.isArray(cached.extraTranscripts)) {
      for (const xt of cached.extraTranscripts) {
        if (!xt || !xt.filePath) continue;
        try {
          const xts = fs.statSync(xt.filePath);
          if (xts.mtimeMs !== xt.mtimeMs || xts.size !== xt.size) {
            trFresh = false;
            break;
          }
        } catch {
          trFresh = false;
          break;
        }
      }
    }
    if (trFresh) return cached.payload;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const resolved = resolveTargetConversation(db, conversationId, teamId);
    const conv = resolved.conv;
    const cid = resolved.cid;
    if (!conv || !cid) {
      return { ok: true, available: false, conversationId: cid || '', teamId: resolved.tid || '' };
    }

    const extra = safeJsonParse(conv.extra) || {};
    const effectiveTeamId = resolved.tid || String(extra.teamId || '').trim();
    const backend = String(extra.backend || conv.type || '').trim();

    let acpRow = null;
    try {
      acpRow = db.prepare('SELECT agent_id, session_id, session_status, session_config FROM acp_session WHERE conversation_id = ?').get(cid) || null;
    } catch { /* table might be absent in old db */ }
    const sessCfg = safeJsonParse(acpRow && acpRow.session_config) || {};
    const runtime = sessCfg.runtime || {};
    const cfgSel = runtime.config_selections || {};

    let liveModel = String(cfgSel.model || runtime.current_model_id || extra.current_model_id || '').trim();
    let liveEffort = String(cfgSel.effort || cfgSel.reasoning_effort || '').trim();

    let rowsDesc = db.prepare('SELECT id, msg_id, type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 120').all(cid);
    if (rowsDesc.length >= 120 && !hasTurnTriggerRow(rowsDesc)) {
      let anchorRow = null;
      try {
        anchorRow = db.prepare(`
          SELECT created_at FROM messages
          WHERE conversation_id = ?
            AND type = 'text'
            AND (position = 'right' OR content LIKE '%teammate_message%' OR content LIKE '%teammateMessage%')
          ORDER BY created_at DESC, rowid DESC
          LIMIT 1
        `).get(cid);
      } catch { anchorRow = null; }
      const anchorAt = Number((anchorRow && anchorRow.created_at) || 0);
      if (anchorAt > 0) {
        const curTurnDesc = db.prepare('SELECT id, msg_id, type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 800').all(cid, anchorAt);
        const prevTailDesc = db.prepare('SELECT id, msg_id, type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT 20').all(cid, anchorAt);
        const mergedById = new Map();
        for (const mr of curTurnDesc.concat(prevTailDesc)) {
          if (mr && mr.id != null && !mergedById.has(mr.id)) mergedById.set(mr.id, mr);
        }
        rowsDesc = Array.from(mergedById.values()).sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
      } else {
        rowsDesc = db.prepare('SELECT id, msg_id, type, position, hidden, content, created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 400').all(cid);
      }
    }
    const rows = rowsDesc.reverse();

    let turnStartIdx = -1;
    let turnStartedAt = 0;
    let turnPrompt = '';
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (r && r.type === 'text') {
        const c = safeJsonParse(r.content);
        const isTeamTrigger = Boolean(c && (c.teammate_message || c.teammateMessage));
        if (r.position === 'right' || isTeamTrigger) {
          const txt = String((c && (c.content || c.text)) || r.content || '').trim();
          if (txt) {
            turnStartIdx = i;
            turnStartedAt = Number(r.created_at || 0);
            turnPrompt = isTeamTrigger ? '团队消息回执处理中' : compactText(txt, 140);
            break;
          }
        }
      }
    }

    const state = {
      inPrevTurn: true,
      sessionIdFallback: '',
      steps: [],
      stepsAt: 0,
      stepsFromPrevTurn: false,
      plan: null,
      focus: null,
      lastEnterPlanAt: 0,
      lastExitPlanAt: 0,
      workersMap: new Map(),
      toolSummariesList: [],
    };

    const actions = [];
    const sqliteThinking = [];
    const changedFilesMap = new Map();
    let latestNarration = '';
    let hasCurrentTurnAssistantReply = false;
    let latestAssistantRawText = '';
    let preCompactAssistantRawText = '';
    let preCompactAssistantAt = 0;
    let latestTipsError = '';
    let lastTipsErrorAt = 0;
    let latestSoftCancelAt = 0;
    let latestSoftInterruptAt = 0;
    let firstRespAt = 0;
    let lastToolAt = 0;
    let lastAssistantTextAt = 0;
    let lastTurnEventAt = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      state.inPrevTurn = turnStartIdx >= 0 ? (i <= turnStartIdx) : false;
      const rAt = Number(r.created_at || 0);
      if (!state.inPrevTurn && rAt > lastTurnEventAt) {
        lastTurnEventAt = rAt;
      }

      if (r.type === 'text') {
        const cAll = safeJsonParse(r.content);
        const isTeamTrigAll = Boolean(cAll && (cAll.teammate_message || cAll.teammateMessage));
        const txtAll = String((cAll && (cAll.content || cAll.text)) || (cAll ? '' : (r.content || ''))).trim();
        if (txtAll) {
          if (r.position === 'right' || isTeamTrigAll) {
            if (isTeamTrigAll || !/^\/compact\b/i.test(txtAll)) {
              preCompactAssistantRawText = '';
              preCompactAssistantAt = 0;
            }
          } else if (r.position === 'left' && !isTeamTrigAll) {
            preCompactAssistantRawText = txtAll;
            preCompactAssistantAt = rAt;
          }
        }
      }
      if (r.type === 'thinking' && !state.inPrevTurn) {
        if (!firstRespAt && rAt > 0) firstRespAt = rAt;
        const th = extractThinkingItemFromMessage(r, liveModel);
        if (th) sqliteThinking.push(th);
        continue;
      }
      if (r.type === 'tips' && !state.inPrevTurn) {
        const tErr = extractTipsErrorMessage(r.content);
        if (tErr) {
          const tErrKind = classifyErrorSeverity(`${tErr} ${String(r.content || '')}`);
          if (tErrKind === 'user_cancelled') {
            latestTipsError = '';
            latestSoftCancelAt = Math.max(latestSoftCancelAt, rAt);
          } else if (tErrKind === 'interrupted_wait') {
            latestTipsError = '';
            latestSoftInterruptAt = Math.max(latestSoftInterruptAt, rAt);
          } else {
            latestTipsError = tErr;
          }
          if (rAt > lastTipsErrorAt) lastTipsErrorAt = rAt;
          if (!firstRespAt && rAt > 0) firstRespAt = rAt;
        }
        continue;
      }
      if (r.type === 'text' && r.position === 'left' && !state.inPrevTurn) {
        const c = safeJsonParse(r.content);
        const txt = String((c && (c.content || c.text)) || (c ? '' : (r.content || ''))).trim();
        if (txt && (!c || (!c.teammate_message && !c.teammateMessage))) {
          if (!firstRespAt && rAt > 0) firstRespAt = rAt;
          if (rAt > lastAssistantTextAt) lastAssistantTextAt = rAt;
          hasCurrentTurnAssistantReply = true;
          latestAssistantRawText = txt;
          latestTipsError = '';
          const firstLine = txt.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('<!--') && !l.startsWith('### $\\color') && !/^\[\/\/\]:\s*#\s*\(cb-state:/i.test(l));
          if (firstLine) {
            latestNarration = compactText(stripReplyFormatting(firstLine), 160);
          } else {
            const cleanLine = extractCleanFirstLine(txt, 160);
            if (cleanLine) latestNarration = cleanLine;
          }
        }
        continue;
      }
      if (r.type === 'tool_call' || r.type === 'acp_tool_call' || r.type === 'plan') {
        if (!state.inPrevTurn && rAt > 0) {
          if (!firstRespAt) firstRespAt = rAt;
          if (r.type !== 'plan' && rAt > lastToolAt) lastToolAt = rAt;
          if (r.type !== 'plan') latestTipsError = '';
        }
        const fileEdits = normalizeChangedFileAction(r, state.inPrevTurn);
        for (const fe of fileEdits) {
          const prevF = changedFilesMap.get(fe.path);
          if (!prevF || fe.at >= prevF.at) {
            changedFilesMap.set(fe.path, {
              name: shortBaseName(fe.path) || fe.path,
              path: fe.path,
              action: fe.action,
              at: fe.at,
              fromPrevTurn: fe.fromPrevTurn,
            });
          }
        }
        const act = extractStepAndPlanFromTool(r, state);
        if (act) actions.push(act);
      }
    }

    const sessionId = String((acpRow && acpRow.session_id) || state.sessionIdFallback || '').trim();
    const isAntigravity = backend === 'antigravity' || conv.type === 'antigravity';
    const transcriptData = (isAntigravity && sessionId)
      ? readAntigravityTranscriptTail(sessionId, opts)
      : null;

    let timelinePlans = [];
    if (transcriptData) {
      if (transcriptData.latestUserInputAt > (turnStartedAt + 1000)) {
        turnStartedAt = transcriptData.latestUserInputAt;
        if (state.focus && state.focus.at > 0 && state.focus.at < turnStartedAt - 1000) {
          state.focus = null;
        }
        if (state.steps.length) {
          state.stepsFromPrevTurn = Boolean(state.stepsAt > 0 && state.stepsAt < turnStartedAt);
        }
        if (state.plan) {
          state.plan.fromPrevTurn = Boolean(state.plan.at > 0 && state.plan.at < turnStartedAt);
        }
      }
      if (transcriptData.latestModel) liveModel = transcriptData.latestModel;
      if (transcriptData.latestFocus
        && (!turnStartedAt || transcriptData.latestFocus.at >= turnStartedAt - 1000)
        && (!state.focus || transcriptData.latestFocus.at >= state.focus.at)) {
        state.focus = transcriptData.latestFocus;
      }
      if (transcriptData.latestSteps && transcriptData.latestSteps.steps.length && (!state.steps.length || transcriptData.latestSteps.at >= state.stepsAt)) {
        state.steps = transcriptData.latestSteps.steps;
        state.stepsAt = transcriptData.latestSteps.at;
        state.stepsFromPrevTurn = turnStartedAt > 0 && transcriptData.latestSteps.at < turnStartedAt;
      }
      if (transcriptData.latestPlan) {
        const dbPlanMd = state.plan ? unwrapPlanMarkdown(state.plan.markdown || '') : '';
        const trPlanMd = unwrapPlanMarkdown(transcriptData.latestPlan.markdown || '');
        const dbLooksTruncated = dbPlanMd && (/(?:…|\.\.\.)\s*$/.test(dbPlanMd) || dbPlanMd.length < 650) && trPlanMd.length > dbPlanMd.length;
        const newerTurn = state.plan && transcriptData.latestPlan.at > (state.plan.at + 1000);
        const sameTurnFuller = state.plan && transcriptData.latestPlan.at >= state.plan.at && trPlanMd.length >= dbPlanMd.length;
        if (trPlanMd && (!state.plan || newerTurn || sameTurnFuller || dbLooksTruncated)) {
          state.plan = {
            ...transcriptData.latestPlan,
            title: extractPlanTitle(trPlanMd),
            markdown: trPlanMd.slice(0, 16000),
            fromPrevTurn: turnStartedAt > 0 && transcriptData.latestPlan.at < turnStartedAt,
          };
        }
      }
      if (Array.isArray(transcriptData.timelinePlans)) {
        timelinePlans = transcriptData.timelinePlans.slice(-6);
      }
      if (transcriptData.toolSummariesByStep && state.toolSummariesList.length) {
        const byStep = transcriptData.toolSummariesByStep;
        for (const item of state.toolSummariesList) {
          if (!item || !item.stepIndex) continue;
          const trItem = byStep[`${item.stepIndex}:${item.toolName}`];
          if (trItem && (trItem.toolSummary || (!item.summary && trItem.summary))) {
            item.summary = trItem.toolSummary || trItem.summary;
          }
        }
        for (const act of actions) {
          if (!act || !act.id) continue;
          const mSt = String(act.id).match(/-step-(\d+)$/);
          if (mSt && mSt[1]) {
            const trAct = byStep[`${Number(mSt[1])}:run_command`];
            if (trAct && trAct.toolSummary && act.verb === '跑命令') {
              act.summary = trAct.toolSummary;
            }
          }
        }
      }
      if (Array.isArray(transcriptData.bgTasks)) {
        for (const bt of transcriptData.bgTasks) {
          if (!bt || !bt.id) continue;
          const keep = bt.status === 'running' || !turnStartedAt || (bt.updatedAt && bt.updatedAt >= turnStartedAt - 2000);
          if (!keep) continue;
          const k = `background:${bt.id}`;
          const prev = state.workersMap.get(k);
          state.workersMap.set(k, {
            ...bt,
            task: (prev && prev.task && prev.task !== '后台命令执行') ? prev.task : bt.task,
            startedAt: (prev && prev.startedAt) || bt.startedAt || 0,
          });
        }
      }
    }

    let thinking = [];
    let thinkingFromPrevTurn = false;
    let timelineThinking = [];
    if (sqliteThinking.length) {
      thinking = sqliteThinking.slice(-6).reverse();
    } else if (transcriptData && transcriptData.thinkingList.length) {
      const curTurnThinking = transcriptData.thinkingList.filter((item) => !turnStartedAt || (item.at && item.at >= turnStartedAt - 1000));
      if (curTurnThinking.length) {
        thinking = curTurnThinking;
      } else {
        thinking = transcriptData.thinkingList;
        thinkingFromPrevTurn = true;
      }
      if (Array.isArray(transcriptData.timelineThinking)) {
        timelineThinking = transcriptData.timelineThinking.filter((item) => item && item.text).slice(-16);
      }
    }

    const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{0,12}…?)?$/i;
    let teamTasks = [];
    if (effectiveTeamId) {
      try {
        const colRows = db.prepare('PRAGMA table_info(team_tasks)').all() || [];
        const colSet = new Set(colRows.map((r) => String((r && r.name) || '').toLowerCase()));
        const ownerCol = colSet.has('owner') ? 'owner' : (colSet.has('assignee') ? 'assignee' : (colSet.has('agent_name') ? 'agent_name' : ''));
        const hasCreatedCol = colSet.has('created_at');
        const extraSel = (ownerCol ? `, ${ownerCol} AS task_owner` : '') + (hasCreatedCol ? ', created_at' : '');
        const tRows = db.prepare(`
          SELECT id, subject, status, updated_at${extraSel} FROM team_tasks
          WHERE team_id = ?
          ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, updated_at DESC
          LIMIT 20
        `).all(effectiveTeamId);
        teamTasks = scopeCurrentTeamTasks(tRows.map((t) => ({
          id: String(t.id),
          subject: compactText(t.subject, 84),
          status: String(t.status || 'pending'),
          rawOwner: t.task_owner ? String(t.task_owner).trim() : '',
          owner: t.task_owner ? compactText(String(t.task_owner), 24) : '',
          createdAt: hasCreatedCol ? Number(t.created_at || 0) : 0,
          updatedAt: Number(t.updated_at || 0),
        })), { turnStartedAt });
      } catch { /* team_tasks may not exist in isolated db */ }
    }

    // Context tokens estimation (current window size, avoiding Antigravity cumulative billing counter
    // and deflating legacy Claude/ACP DB rows polluted by PromptResponse multi-step billing rollups)
    const contextWindow = Number(runtime.context_usage && runtime.context_usage.size) || (isAntigravity ? 1000000 : 200000);
    let contextTokens = 0;
    if (transcriptData && transcriptData.latestCacheTokens > 0) {
      contextTokens = transcriptData.latestCacheTokens;
    } else if (!isAntigravity && runtime.context_usage && Number(runtime.context_usage.used) > 0) {
      const rawUsed = Number(runtime.context_usage.used);
      const cuMeta = runtime.context_usage._meta || runtime.context_usage.meta || null;
      if (cuMeta && Number(cuMeta.cached_read_tokens) > 0) {
        let toolWaves = 0;
        let lastToolWaveAt = 0;
        let prevWasTool = false;
        const startIdx = Math.max(0, turnStartIdx + 1);
        for (let i = startIdx; i < rows.length; i += 1) {
          const r = rows[i];
          if (!r) continue;
          if (r.type === 'tool_call' || r.type === 'acp_tool_call') {
            const rAt = Number(r.created_at || 0);
            if (!prevWasTool || Math.abs(rAt - lastToolWaveAt) > 1200) {
              toolWaves += 1;
            }
            lastToolWaveAt = rAt;
            prevWasTool = true;
          } else {
            prevWasTool = false;
          }
        }
        const llmWaves = toolWaves + (hasCurrentTurnAssistantReply ? 1 : 0);
        let deflated = llmWaves > 1 ? Math.round(rawUsed / llmWaves) : rawUsed;
        if (deflated > contextWindow && contextWindow > 0) {
          const halfWin = Math.max(1, Math.round(contextWindow * 0.5));
          deflated = Math.round(deflated / Math.max(1, Math.ceil(deflated / halfWin)));
        }
        contextTokens = Math.max(1, deflated);
      } else {
        contextTokens = rawUsed;
      }
    }
    const contextPct = (contextWindow > 0 && contextTokens > 0)
      ? Math.min(100, Math.round((contextTokens / contextWindow) * 100))
      : 0;
    const contextLevel = contextWindow >= 400000
      ? (contextPct >= 80 ? 'critical' : (contextPct >= 60 ? 'warn' : 'ok'))
      : ((contextTokens >= 300000 || contextPct >= 80)
        ? 'critical'
        : ((contextTokens >= 150000 || contextPct >= 60) ? 'warn' : 'ok'));

    const convStLow = String(conv.status || '').trim().toLowerCase();
    const convRunning = isRunningStatus(convStLow);
    const acpStLow = String((acpRow && acpRow.session_status) || '').trim().toLowerCase();
    const acpRunning = isRunningStatus(acpStLow);
    const latestObservedAt = Math.max(Number(conv.updated_at || 0), (transcriptData && transcriptData.latestAt) || 0, lastToolAt, lastAssistantTextAt);

    const convOrAcpErr = isErrorStatus(convStLow) || isErrorStatus(acpStLow);
    const turnSettledIdle = !convRunning && !acpRunning && uiBusyVal !== true;
    const turnSoftCancelled = latestSoftCancelAt > 0 && latestSoftCancelAt >= lastAssistantTextAt && latestSoftCancelAt >= lastToolAt;
    const turnSoftInterrupted = latestSoftInterruptAt > 0 && latestSoftInterruptAt >= lastAssistantTextAt && latestSoftInterruptAt >= lastToolAt;
    const lastBgAllStoppedAt = Number((transcriptData && transcriptData.lastBgAllStoppedAt) || 0);
    const hasActiveBgOrJob = Array.from(state.workersMap.values()).some((w) => {
      if (!w || w.status !== 'running') return false;
      const wStartCheck = Number(w.startedAt || w.updatedAt || 0);
      if (w.kind === 'subagent' && w.asyncBackground) {
        if (lastBgAllStoppedAt > 0 && wStartCheck > 0 && wStartCheck <= lastBgAllStoppedAt + 2000) return false;
        const wAt = Number(w.updatedAt || w.startedAt || 0);
        return wAt > 0 && (now - Math.max(wAt, latestObservedAt || 0)) <= 90000;
      }
      if (w.kind === 'background' && w.subType === 'timer') {
        const wStart = Number(w.startedAt || w.updatedAt || 0);
        const timerExceeded = latestObservedAt > 0 && wStart > 0 && (latestObservedAt - wStart) > ((Number(w.timerSec || 60) * 1000) + 20000);
        return !timerExceeded;
      }
      if (w.kind === 'background' && w.subType === 'shell') {
        if (lastBgAllStoppedAt > 0 && wStartCheck > 0 && wStartCheck <= lastBgAllStoppedAt + 2000) return false;
        const wAt = Number(w.updatedAt || w.startedAt || 0);
        return wAt > 0 && (now - wAt) <= 900000 && !(lastAssistantTextAt > wAt + 1000);
      }
      if (w.isLocalJob) {
        const wAt = Number(w.updatedAt || w.startedAt || 0);
        return wAt > 0 && (now - wAt) <= 300000;
      }
      return false;
    });
    const orphanIds = new Map();
    for (let ai = 0; ai < actions.length; ai += 1) {
      const a = actions[ai];
      if (!a || a.status !== 'running') continue;
      const aAt = Number(a.at || 0);
      const cancelledBySoftTip = (latestSoftCancelAt > 0 && aAt > 0 && aAt <= latestSoftCancelAt)
        || (latestSoftInterruptAt > 0 && aAt > 0 && aAt <= latestSoftInterruptAt);
      const abortedByTips = Boolean(latestTipsError) && lastTipsErrorAt > 0 && aAt > 0 && aAt <= lastTipsErrorAt;
      const supersededByReply = turnSettledIdle && hasCurrentTurnAssistantReply && lastAssistantTextAt > aAt;
      const stoppedByError = turnSettledIdle && (Boolean(latestTipsError) || convOrAcpErr);
      const staleNullUiIdle = turnSettledIdle && uiBusyVal === null && !hasActiveBgOrJob && (now - Math.max(aAt || 0, latestObservedAt || 0)) > 90000;
      if (cancelledBySoftTip || (turnSettledIdle && (turnSoftCancelled || turnSoftInterrupted))) {
        a.status = 'cancelled';
        if (a.id) orphanIds.set(a.id, 'cancelled');
      } else if (abortedByTips || stoppedByError) {
        a.status = 'error';
        if (a.id) orphanIds.set(a.id, 'error');
      } else if (supersededByReply) {
        a.status = 'completed';
        if (a.id) orphanIds.set(a.id, 'completed');
      } else if ((!convRunning && !acpRunning && uiBusyVal === false) || staleNullUiIdle) {
        const settledStatus = convOrAcpErr ? 'error' : 'completed';
        a.status = settledStatus;
        if (a.id) orphanIds.set(a.id, settledStatus);
      }
    }
    if (orphanIds.size > 0) {
      for (const tsItem of state.toolSummariesList) {
        if (tsItem && tsItem.id && orphanIds.has(tsItem.id) && tsItem.status === 'running') {
          tsItem.status = orphanIds.get(tsItem.id);
        }
      }
    }

    const hasRunningToolCall = actions.some((a) => a && a.status === 'running');
    const recentBgToolActivity = Boolean(
      !turnSoftCancelled
      && !turnSoftInterrupted
      && lastToolAt > 0
      && (now - lastToolAt) < 90000
      && (hasRunningToolCall || (lastToolAt >= lastAssistantTextAt && !latestTipsError)),
    );
    const teamParallelWorkers = readTeamParallelWorkers(db, effectiveTeamId, cid, turnStartedAt, opts);
    const timerRefAt = Math.max(latestObservedAt, turnStartedAt, 0);
    const workersAll = Array.from(state.workersMap.values()).concat(teamParallelWorkers).map((w) => {
      if (w && (w.kind === 'background' || w.kind === 'subagent') && w.status === 'running' && !w.isLocalJob) {
        const wStartStopped = Number(w.startedAt || w.updatedAt || 0);
        if (lastBgAllStoppedAt > 0 && wStartStopped > 0 && wStartStopped <= lastBgAllStoppedAt + 2000) {
          return {
            ...w,
            status: 'cancelled',
            outputPreview: w.outputPreview || '服务重启，后台任务已停止',
          };
        }
      }
      if (w && w.kind === 'background' && w.status === 'running' && w.subType === 'timer') {
        const wStart = Number(w.startedAt || w.updatedAt || 0);
        const timerExceeded = timerRefAt > 0 && wStart > 0 && (timerRefAt - wStart) > ((Number(w.timerSec || 60) * 1000) + 20000);
        const crossedTurn = turnStartedAt > 0 && wStart > 0 && turnStartedAt > (wStart + 5000);
        if (timerExceeded || crossedTurn) {
          return {
            ...w,
            status: 'completed',
            outputPreview: w.outputPreview || '定时等待已结束',
          };
        }
      }
      if (w && w.kind === 'background' && w.status === 'running' && w.subType !== 'timer' && !w.isLocalJob) {
        const wStart = Number(w.startedAt || w.updatedAt || 0);
        const wAt = Number(w.updatedAt || w.startedAt || 0);
        const crossedTurn = turnStartedAt > 0 && wStart > 0 && turnStartedAt > (wStart + 5000);
        if (latestSoftCancelAt > 0 && wStart > 0 && latestSoftCancelAt > wStart) {
          return {
            ...w,
            status: 'cancelled',
            outputPreview: w.outputPreview || '已随手动停止取消',
          };
        }
        if (lastTipsErrorAt > 0 && wStart > 0 && lastTipsErrorAt > wStart && (turnStartedAt > lastTipsErrorAt || lastToolAt > lastTipsErrorAt)) {
          return {
            ...w,
            status: 'error',
            outputPreview: w.outputPreview || '任务因连接异常中断',
          };
        }
        if (crossedTurn && wAt > 0 && (now - wAt) > 900000) {
          return {
            ...w,
            status: 'completed',
            outputPreview: w.outputPreview || '上轮后台任务已结束',
          };
        }
      }
      if (w && w.kind === 'background' && w.status === 'running' && turnSettledIdle) {
        if (turnSoftCancelled || turnSoftInterrupted) {
          return {
            ...w,
            status: 'cancelled',
            outputPreview: w.outputPreview || (turnSoftCancelled ? '已随本轮手动停止' : '已随后台等待打断结束'),
          };
        }
        if (latestTipsError) {
          return {
            ...w,
            status: 'error',
            outputPreview: w.outputPreview || '任务因连接异常中断',
          };
        }
        if (w.isLocalJob && (hasRunningToolCall || recentBgToolActivity)) {
          return w;
        }
        const wAt = Number(w.updatedAt || w.startedAt || 0);
        const textRepliedAfterBg = lastAssistantTextAt > 0 && lastAssistantTextAt > (Number(w.startedAt || w.updatedAt || 0) + 1000) && (!w.isLocalJob || lastToolAt <= lastAssistantTextAt);
        const crashedThenReplied = lastTipsErrorAt > 0 && wAt > 0 && wAt <= lastTipsErrorAt && lastAssistantTextAt > lastTipsErrorAt;
        const staleOrphan = (now - latestObservedAt) > 90000 && wAt > 0 && (now - wAt) > 900000;
        if (textRepliedAfterBg || crashedThenReplied || staleOrphan) {
          return {
            ...w,
            status: 'completed',
            outputPreview: w.outputPreview || '任务已随会话结束',
          };
        }
      }
      if (w && w.kind === 'subagent' && w.status === 'running') {
        const wStart = Number(w.startedAt || w.updatedAt || 0);
        const crossedTurn = turnStartedAt > 0 && wStart > 0 && turnStartedAt > (wStart + 5000);
        if (crossedTurn) {
          return {
            ...w,
            status: 'completed',
            outputPreview: (!w.outputPreview || w.outputPreview === '后台异步运行中') ? '子代理已随上轮结束' : w.outputPreview,
          };
        }
        if (turnSettledIdle && (turnSoftCancelled || turnSoftInterrupted)) {
          return {
            ...w,
            status: 'cancelled',
            outputPreview: w.outputPreview || (turnSoftCancelled ? '子代理已随本轮手动停止' : '子代理已随后台等待打断结束'),
          };
        }
        if (turnSettledIdle && latestTipsError) {
          return {
            ...w,
            status: 'error',
            outputPreview: w.outputPreview || '子代理因连接异常中断',
          };
        }
        if (w.asyncBackground) {
          if (!turnSettledIdle || hasRunningToolCall || recentBgToolActivity) {
            return w;
          }
          const textRepliedAfter = lastAssistantTextAt > 0 && lastAssistantTextAt > (wStart + 1000) && lastToolAt <= lastAssistantTextAt;
          const crashedThenReplied = lastTipsErrorAt > 0 && wStart > 0 && wStart <= lastTipsErrorAt && lastAssistantTextAt > lastTipsErrorAt;
          const staleOrphan = latestObservedAt > 0 && (now - latestObservedAt) > 90000;
          if (textRepliedAfter || crashedThenReplied || staleOrphan) {
            return {
              ...w,
              status: 'completed',
              outputPreview: '后台子代理已随本轮结束',
            };
          }
          return w;
        }
        if (turnSettledIdle) {
          const textRepliedAfter = lastAssistantTextAt > 0 && lastAssistantTextAt > (wStart + 1000);
          const crashedThenReplied = lastTipsErrorAt > 0 && wStart > 0 && wStart <= lastTipsErrorAt && lastAssistantTextAt > lastTipsErrorAt;
          const staleOrphan = latestObservedAt > 0 && (now - latestObservedAt) > 90000;
          if (textRepliedAfter || crashedThenReplied || staleOrphan) {
            return {
              ...w,
              status: 'completed',
              outputPreview: w.outputPreview || '子代理已随会话结束',
            };
          }
        }
      }
      return w;
    });
    const sortWorkers = (a, b) => {
      const ar = a.status === 'running' ? 0 : 1;
      const br = b.status === 'running' ? 0 : 1;
      if (ar !== br) return ar - br;
      return Number(b.updatedAt || b.startedAt || 0) - Number(a.updatedAt || a.startedAt || 0);
    };
    workersAll.sort(sortWorkers);
    const subBucket = workersAll.filter((w) => w && w.kind === 'subagent').slice(0, 12);
    const bgBucket = workersAll.filter((w) => w && w.kind === 'background').slice(0, 12);
    const mateAndOtherBucket = workersAll.filter((w) => w && w.kind !== 'subagent' && w.kind !== 'background');
    const workers = subBucket.concat(mateAndOtherBucket, bgBucket).sort(sortWorkers);
    const workersSummary = {
      total: workers.length,
      running: 0,
      done: 0,
      error: 0,
      subagents: 0,
      backgroundTasks: 0,
      teammates: 0,
    };
    for (const w of workers) {
      if (w.status === 'running') workersSummary.running += 1;
      else if (w.status === 'error') workersSummary.error += 1;
      else workersSummary.done += 1;
      if (w.kind === 'subagent') workersSummary.subagents += 1;
      else if (w.kind === 'background') workersSummary.backgroundTasks += 1;
      else if (w.kind === 'teammate') workersSummary.teammates += 1;
    }
    const ownRunningWorkers = workers.filter((w) => w.status === 'running' && w.kind !== 'teammate');
    const curTurnRunningWorkers = ownRunningWorkers.filter((w) => !turnStartedAt || !w.startedAt || w.startedAt >= turnStartedAt - 5000);
    const effectiveRunningWorkers = curTurnRunningWorkers.length
      ? curTurnRunningWorkers
      : (turnStartedAt > 0 ? [] : ownRunningWorkers);

    const turnToolCallsCount = actions.length;
    let dbToolCallsTotal = turnToolCallsCount;
    if (turnToolCallsCount === 0) {
      try {
        const tcKey = `${dbPath}::${cid}`;
        const probe = db.prepare('SELECT COUNT(*) AS totalMsgs, COALESCE(MAX(rowid), 0) AS maxRowId FROM messages WHERE conversation_id = ?').get(cid);
        const totalMsgs = Number((probe && probe.totalMsgs) || 0);
        const maxRowId = Number((probe && probe.maxRowId) || 0);
        let tcEntry = toolCallCountCache.get(tcKey);
        const needReset = !tcEntry
          || totalMsgs < tcEntry.totalMsgs
          || maxRowId < tcEntry.maxRowId
          || (maxRowId === tcEntry.maxRowId && totalMsgs !== tcEntry.totalMsgs);
        if (needReset) {
          const cntRow = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ? AND type IN ('tool_call', 'acp_tool_call')").get(cid);
          tcEntry = { totalMsgs, maxRowId, toolCalls: Number((cntRow && cntRow.c) || 0) };
          setLruCache(toolCallCountCache, tcKey, tcEntry, TOOL_CALL_COUNT_CACHE_MAX);
        } else if (maxRowId > tcEntry.maxRowId) {
          const deltaRow = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ? AND rowid > ? AND type IN ('tool_call', 'acp_tool_call')").get(cid, tcEntry.maxRowId);
          tcEntry = {
            totalMsgs,
            maxRowId,
            toolCalls: tcEntry.toolCalls + Number((deltaRow && deltaRow.c) || 0),
          };
          setLruCache(toolCallCountCache, tcKey, tcEntry, TOOL_CALL_COUNT_CACHE_MAX);
        }
        if (tcEntry.toolCalls > dbToolCallsTotal) dbToolCallsTotal = tcEntry.toolCalls;
      } catch { /* ignore */ }
    }
    const toolCallsTotal = turnToolCallsCount > 0 ? turnToolCallsCount : dbToolCallsTotal;

    const allChanged = Array.from(changedFilesMap.values()).sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
    const curChanged = allChanged.filter((f) => !f.fromPrevTurn);
    const changedFiles = (curChanged.length ? curChanged : allChanged).slice(0, 16);

    const recentActions = actions.slice(-18).reverse();
    const activeAction = recentActions.find((a) => {
      if (!a || a.status !== 'running') return false;
      if (!convRunning && !acpRunning && uiBusyVal !== true) {
        if (latestTipsError) return false;
        if (hasCurrentTurnAssistantReply && lastAssistantTextAt > Number(a.at || 0)) return false;
      }
      return true;
    }) || null;
    const latestAct = recentActions[0] || null;
    const isCompletedCompactTurn = Boolean(
      !activeAction
      && !effectiveRunningWorkers.length
      && latestAct
      && latestAct.status === 'completed'
      && (
        /^\/compact\b/i.test(String(turnPrompt || '').trim())
        || /compact\s+conversation/i.test(String(latestAct.summary || latestAct.tool || ''))
      )
    );
    const effectiveAssistantWaitRawText = latestAssistantRawText || (isCompletedCompactTurn ? preCompactAssistantRawText : '');
    const effectiveAssistantWaitAt = latestAssistantRawText ? lastAssistantTextAt : (isCompletedCompactTurn ? preCompactAssistantAt : 0);
    const stepsSummary = computeStepsSummary(state.steps);
    const inPlanMode = Boolean(
      (state.lastEnterPlanAt > state.lastExitPlanAt)
      || (transcriptData && transcriptData.inPlanMode && (!turnStartedAt || transcriptData.latestAt >= turnStartedAt - 1000))
    );
    const hasCurrentInProgressStep = !state.stepsFromPrevTurn && state.steps.some((s) => s.status === 'in_progress');
    const lastEventAt = Math.max(Number(conv.updated_at || 0), (transcriptData && transcriptData.latestAt) || 0, lastToolAt);
    const latestActAborted = Boolean(latestAct && (latestAct.status === 'error' || latestAct.status === 'cancelled'));
    const recentTurnActivity = !turnSoftCancelled && !turnSoftInterrupted && !latestTipsError && !convOrAcpErr && !latestActAborted && (now - lastEventAt) < 90000
      && (hasCurrentInProgressStep || inPlanMode || (!isCompletedCompactTurn && lastToolAt > 0 && lastToolAt >= lastAssistantTextAt));
    let running;
    if (uiBusyVal === true) {
      running = true;
    } else if (uiBusyVal === false) {
      running = Boolean(convRunning || acpRunning || activeAction || effectiveRunningWorkers.length);
    } else {
      running = Boolean(convRunning || acpRunning || activeAction || effectiveRunningWorkers.length || recentTurnActivity);
    }

    const curStepsSummary = state.stepsFromPrevTurn
      ? { total: 0, done: 0, inProgress: 0, failed: 0, pct: 0, currentStep: '', nextPending: '' }
      : stepsSummary;
    const hasCurrentThinking = !thinkingFromPrevTurn && thinking.length > 0;
    const hasCurrentTurnWork = Boolean(
      recentActions.length > 0
      || latestNarration
      || hasCurrentTurnAssistantReply
      || curStepsSummary.total > 0
      || hasCurrentThinking
      || workers.some((w) => w.kind !== 'teammate')
    );

    const effectiveStartedAt = (turnStartedAt > 0 && firstRespAt > turnStartedAt + 120000)
      ? firstRespAt
      : (turnStartedAt || Number(conv.updated_at || 0));
    let elapsedMs = 0;
    if (running) {
      elapsedMs = effectiveStartedAt > 0 ? Math.max(0, now - effectiveStartedAt) : 0;
    } else {
      const endAt = Math.max(lastTurnEventAt, lastAssistantTextAt, lastToolAt);
      if (effectiveStartedAt > 0 && endAt >= effectiveStartedAt) {
        elapsedMs = Math.min(24 * 3600 * 1000, endAt - effectiveStartedAt);
      }
    }

    let phase = 'idle';
    let phaseLabel = '待命中';
    let currentFocus = '';
    let lastError = '';
    const replyErrInfoRaw = (!running && hasCurrentTurnAssistantReply && latestAssistantRawText)
      ? detectRateLimitOrFatalErrorText(latestAssistantRawText)
      : null;
    const replyErrKind = replyErrInfoRaw
      ? classifyErrorSeverity(`${replyErrInfoRaw.label || ''} ${replyErrInfoRaw.detail || ''} ${latestAssistantRawText}`)
      : '';
    const replyErrInfo = (replyErrInfoRaw && replyErrKind !== 'interrupted_wait' && replyErrKind !== 'user_cancelled')
      ? replyErrInfoRaw
      : null;

    const errRefAt = Math.max(lastTurnEventAt, lastAssistantTextAt, lastToolAt, Number(conv.updated_at || 0));
    const errIsStale = Boolean(!running && (convOrAcpErr || replyErrInfo || latestTipsError) && errRefAt > 0 && (now - errRefAt) > STALE_ERROR_DISPLAY_MS);

    if (running) {
      if (activeAction) {
        phase = 'executing';
        phaseLabel = '执行中';
        currentFocus = `正在${activeAction.verb}${activeAction.summary ? `：${activeAction.summary}` : ''}`;
      } else if (effectiveRunningWorkers.length > 0) {
        phase = 'executing';
        phaseLabel = '并发执行中';
        currentFocus = `正在等待 ${effectiveRunningWorkers.length} 个子线程返回：${effectiveRunningWorkers[0].role}`;
      } else if (inPlanMode) {
        phase = 'planning';
        phaseLabel = '规划中';
        currentFocus = (state.focus && state.focus.text) || '正在分析问题并制定执行计划…';
      } else if ((state.focus && state.focus.text) || hasCurrentThinking) {
        phase = 'thinking';
        phaseLabel = '思考中';
        currentFocus = (state.focus && state.focus.text) || '正在分析上下文与推理…';
      } else {
        phase = 'waiting';
        phaseLabel = '处理中';
        currentFocus = curStepsSummary.currentStep
          || latestNarration
          || (turnPrompt ? `正在分析指令：${compactText(turnPrompt, 72)}` : '正在理解指令并准备执行…');
      }
    } else if (convOrAcpErr || replyErrInfo || latestTipsError) {
      const rawErrLabel = (replyErrInfo && replyErrInfo.label) || (latestTipsError && latestTipsError.includes('限流') ? '限流异常' : '会话异常');
      if (errIsStale) {
        phase = 'idle';
        phaseLabel = '待命中';
        lastError = '';
        currentFocus = formatStaleErrorDetail(rawErrLabel.includes('限流') ? '限流' : '异常', now - errRefAt);
      } else {
        phase = 'error';
        phaseLabel = rawErrLabel;
        lastError = (replyErrInfo && replyErrInfo.detail) || latestTipsError || '本轮执行异常中止';
        currentFocus = lastError;
      }
    } else if (turnSoftCancelled || turnSoftInterrupted) {
      phase = 'idle';
      phaseLabel = turnSoftCancelled ? '已停止' : '待命中';
      lastError = '';
      currentFocus = turnSoftCancelled ? '已手动停止本轮' : '上一轮后台等待被打断（非上游故障）';
    } else if (hasCurrentTurnWork) {
      phase = 'done';
      phaseLabel = '本轮已完成';
      currentFocus = ((hasCurrentTurnAssistantReply && latestAssistantRawText) ? extractDoneSummary(latestAssistantRawText, 160) : '')
        || latestNarration
        || (recentActions[0] ? `最近：${recentActions[0].verb}${recentActions[0].summary ? ` · ${recentActions[0].summary}` : ''}` : '')
        || curStepsSummary.currentStep
        || (workers[0] ? `最近子线程：${workers[0].role}` : '本轮已结束，等待下一步指令');
    } else if (turnPrompt && !latestNarration && recentActions.length === 0) {
      if (turnStartedAt > 0 && (now - turnStartedAt) > PENDING_TRIGGER_MAX_AGE_MS) {
        phase = 'idle';
        phaseLabel = '待命中';
        currentFocus = '上一条指令已超时未响应';
      } else {
        phase = 'waiting';
        phaseLabel = '等待响应';
        currentFocus = `已发出指令，等待响应：${compactText(turnPrompt, 68)}`;
      }
    } else if (stepsSummary.total || thinking.length || workers.length || state.plan) {
      phase = 'done';
      phaseLabel = '上轮已完成';
      currentFocus = '上一轮已结束，等待新指令';
    }

    const toolSummaries = {};
    for (const item of state.toolSummariesList) {
      if (!item) continue;
      const val = {
        verb: item.verb,
        summary: item.summary,
        detail: item.detail,
        status: item.status,
        outputPreview: item.outputPreview,
        durationText: item.durationText,
        exitCode: item.exitCode,
        at: item.at || 0,
      };
      if (item.id) toolSummaries[item.id] = val;
      if (item.msgId && !toolSummaries[item.msgId]) toolSummaries[item.msgId] = val;
    }

    let totalThinkingSec = 0;
    if (!thinkingFromPrevTurn) {
      const thSrc = (Array.isArray(timelineThinking) && timelineThinking.length)
        ? timelineThinking.filter((t) => t && (!turnStartedAt || (t.at && t.at >= turnStartedAt - 1000)))
        : thinking;
      for (const th of thSrc) {
        if (th && Number(th.durationSec) > 0) totalThinkingSec += Number(th.durationSec);
      }
    }

    let phaseStartedAt = 0;
    if (activeAction && Number(activeAction.at) > 0) {
      phaseStartedAt = Number(activeAction.at);
    } else if (running && effectiveRunningWorkers.length > 0 && Number(effectiveRunningWorkers[0].startedAt) > 0) {
      phaseStartedAt = Number(effectiveRunningWorkers[0].startedAt);
    } else if (running && lastToolAt > 0 && (!turnStartedAt || lastToolAt >= turnStartedAt)) {
      phaseStartedAt = lastToolAt;
    } else if (running) {
      phaseStartedAt = effectiveStartedAt || turnStartedAt || 0;
    }

    const updatedAt = Math.max(Number(conv.updated_at || 0), (transcriptData && transcriptData.latestAt) || 0);
    let teamRoster = [];
    let teamRosterSummary = createEmptyTeamRosterSummary();
    let extraTranscripts = [];
    let delegatedSteps = null;
    if (effectiveTeamId) {
      const rosterRes = readTeamRosterStatuses(db, effectiveTeamId, cid, {
        agentName: String(conv.name || ''),
        backend: backend || String(conv.type || ''),
        running,
        phase,
        phaseLabel,
        currentFocus,
        lastError,
        staleError: errIsStale,
        convStLow,
        acpStLow,
        hasCurrentTurnWork,
        latestAssistantRawText: effectiveAssistantWaitRawText,
        latestAssistantAt: effectiveAssistantWaitAt,
        isCompletedCompactTurn,
        turnStartedAt,
        startedAt: effectiveStartedAt,
        updatedAt,
      }, { ...opts, now });
      teamRoster = rosterRes.roster;
      teamRosterSummary = rosterRes.summary;
      extraTranscripts = rosterRes.watchedTranscripts;
      delegatedSteps = rosterRes.activeTeammateSteps || null;
      phase = rosterRes.resolvedSelfPhase;
      phaseLabel = rosterRes.resolvedSelfPhaseLabel;
      if (rosterRes.selfIsDisabled) {
        running = false;
        phase = 'idle';
        phaseLabel = '已停用';
        lastError = '';
        currentFocus = '已停用';
      } else if (rosterRes.resolvedSelfWaitDetail && phase === 'waiting') {
        currentFocus = rosterRes.resolvedSelfWaitDetail;
      }

      if (teamTasks.length > 0) {
        const ownerNameMap = new Map();
        const addOwnerKey = (k, label) => {
          const kk = String(k || '').trim().toLowerCase();
          const ll = String(label || '').trim();
          if (kk && ll) ownerNameMap.set(kk, ll);
        };
        for (const r of teamRoster) {
          if (!r || !r.name) continue;
          addOwnerKey(r.slotId, r.name);
          addOwnerKey(r.conversationId, r.name);
        }
        try {
          const tRow = db.prepare('SELECT agents FROM teams WHERE id = ?').get(effectiveTeamId) || null;
          const ags = safeJsonParse(tRow && tRow.agents);
          if (Array.isArray(ags)) {
            for (const ag of ags) {
              if (!ag || typeof ag !== 'object') continue;
              const nm = String(ag.name || ag.assistant_name || ag.agentName || '').trim();
              if (!nm) continue;
              addOwnerKey(ag.slot_id || ag.slotId, nm);
              addOwnerKey(ag.conversation_id || ag.conversationId, nm);
              addOwnerKey(ag.assistant_id || ag.assistantId, nm);
            }
          }
        } catch { /* ignore */ }
        teamTasks = teamTasks.map((t) => {
          const raw = String(t.rawOwner || '').trim();
          let resolvedOwner = '';
          if (raw) {
            const mapped = ownerNameMap.get(raw.toLowerCase());
            if (mapped) {
              resolvedOwner = compactText(mapped, 24);
            } else if (!BARE_UUID_RE.test(raw)) {
              resolvedOwner = compactText(raw, 24);
            }
          }
          return {
            id: t.id,
            subject: t.subject,
            status: t.status,
            owner: resolvedOwner,
            updatedAt: t.updatedAt,
          };
        });
      }
    } else if (!running && phase !== 'error' && hasCurrentTurnWork && effectiveAssistantWaitRawText) {
      const selfWaitLabel = detectWaitingReplyLabel(effectiveAssistantWaitRawText, false);
      if (selfWaitLabel) {
        phase = 'waiting';
        phaseLabel = selfWaitLabel;
        currentFocus = extractWaitingDetail(effectiveAssistantWaitRawText, 48);
      }
    }

    const assistantId = String(extra.assistant_id || extra.assistantId || (acpRow && acpRow.agent_id) || '').trim();
    const slotId = String(extra.slot_id || extra.slotId || '').trim();
    let memberRole = String(extra.role || '').trim().toLowerCase();
    let memberName = '';
    if (Array.isArray(teamRoster) && teamRoster.length) {
      const rosterSelf = teamRoster.find((r) => r && (r.conversationId === cid || (slotId && r.slotId === slotId)));
      if (rosterSelf) {
        if (!memberName && rosterSelf.name) memberName = String(rosterSelf.name).trim();
        if (!memberRole && (rosterSelf.isLead || rosterSelf.role === 'lead')) memberRole = 'lead';
        else if (!memberRole && rosterSelf.role) memberRole = String(rosterSelf.role).trim().toLowerCase();
      }
    }

    const payload = {
      ok: true,
      available: true,
      conversationId: cid,
      teamId: effectiveTeamId,
      assistantId,
      slotId,
      memberRole,
      memberName: memberName || String(conv.name || ''),
      agentName: String(conv.name || ''),
      backend: backend || String(conv.type || ''),
      running,
      phase,
      phaseLabel,
      lastError,
      phaseStartedAt,
      totalThinkingSec,
      liveModel,
      liveModelLabel: formatLiveModelLabel(liveModel, liveEffort),
      startedAt: effectiveStartedAt,
      elapsedMs,
      updatedAt,
      turnPrompt,
      currentFocus: compactText(currentFocus, 110),
      explicitFocus: (state.focus && state.focus.text)
        ? compactText(state.focus.text, 80)
        : ((!effectiveTeamId && !running && phase === 'waiting' && currentFocus) ? compactText(currentFocus, 80) : ''),
      latestNarration,
      steps: state.steps,
      stepsFromPrevTurn: Boolean(state.stepsFromPrevTurn && state.steps.length),
      stepsSummary,
      plan: state.plan ? {
        title: state.plan.title,
        markdown: state.plan.markdown,
        at: state.plan.at,
        fromPrevTurn: Boolean(state.plan.fromPrevTurn),
      } : null,
      timelinePlans,
      toolSummaries,
      thinking,
      thinkingFromPrevTurn: Boolean(thinkingFromPrevTurn && thinking.length),
      timelineThinking,
      actions: recentActions,
      toolCallsTotal,
      allToolCallsTotal: dbToolCallsTotal,
      changedFiles,
      workers,
      workersSummary,
      teamRoster,
      teamRosterSummary,
      delegatedSteps,
      teamTasks,
      contextTokens,
      contextWindow,
      contextPct,
      contextLevel,
    };

    if (activityCache.size >= CACHE_MAX_ENTRIES) {
      const oldestKey = activityCache.keys().next().value;
      if (oldestKey !== undefined) activityCache.delete(oldestKey);
    }
    activityCache.set(cacheKey, {
      cachedAt: now,
      dbMtimeMs: dbStat.mtimeMs,
      dbSize: dbStat.size,
      walMtimeMs: walStat.mtimeMs,
      walSize: walStat.size,
      transcriptPath: transcriptData ? transcriptData.filePath : '',
      trMtimeMs: transcriptData ? transcriptData.mtimeMs : 0,
      trSize: transcriptData ? transcriptData.size : 0,
      extraTranscripts,
      payload,
    });

    return payload;
  } catch (err) {
    return {
      ok: false,
      available: false,
      error: err && err.message ? String(err.message) : String(err),
    };
  } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
}

function peekCachedTranscriptPath(opts = {}) {
  const dbPath = opts.dbPath || adapter.defaultAionUiDbPath();
  const teamId = String(opts.teamId || '').trim();
  const conversationId = String(opts.conversationId || '').trim();
  if (!dbPath || (!teamId && !conversationId)) return '';
  for (const [k, entry] of activityCache.entries()) {
    if (!entry || !entry.transcriptPath) continue;
    const prefix = `${dbPath}|${conversationId}|${teamId}|`;
    if (k.startsWith(prefix)) return entry.transcriptPath;
  }
  return '';
}

function peekTeamTranscriptPaths(opts = {}) {
  const dbPath = opts.dbPath || adapter.defaultAionUiDbPath(opts);
  const teamId = String(opts.teamId || '').trim();
  const conversationId = String(opts.conversationId || '').trim();
  if (!dbPath || (!teamId && !conversationId)) return [];
  const out = [];
  const seen = new Set();
  const pushPath = (p) => {
    const s = String(p || '').trim();
    if (!s || seen.has(s) || out.length >= 4) return;
    seen.add(s);
    out.push(s);
  };
  let matchedCache = false;
  for (const [k, entry] of activityCache.entries()) {
    if (!entry) continue;
    const prefix = `${dbPath}|${conversationId}|${teamId}|`;
    if (k.startsWith(prefix)) {
      matchedCache = true;
      if (entry.transcriptPath) pushPath(entry.transcriptPath);
      if (Array.isArray(entry.extraTranscripts)) {
        for (const xt of entry.extraTranscripts) {
          if (xt && xt.filePath) pushPath(xt.filePath);
        }
      }
      break;
    }
  }
  if (matchedCache || out.length >= 4 || !fs.existsSync(dbPath)) return out;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let resolvedTid = teamId;
    if (conversationId) {
      const conv = db.prepare('SELECT id, type, extra FROM conversations WHERE id = ?').get(conversationId) || null;
      if (conv) {
        const ex = safeJsonParse(conv.extra) || {};
        if (!resolvedTid && ex.teamId) resolvedTid = String(ex.teamId).trim();
        if (String(ex.backend || '').toLowerCase() === 'antigravity' || String(conv.type || '').toLowerCase() === 'antigravity') {
          try {
            const acp = db.prepare('SELECT session_id FROM acp_session WHERE conversation_id = ?').get(conversationId) || null;
            if (acp && acp.session_id) pushPath(resolveTranscriptPath(acp.session_id, opts));
          } catch { /* acp_session absent */ }
        }
      }
    }
    if (resolvedTid && out.length < 4) {
      const tRow = db.prepare('SELECT agents FROM teams WHERE id = ?').get(resolvedTid) || null;
      const agents = safeJsonParse(tRow && tRow.agents);
      if (Array.isArray(agents)) {
        const disabledSet = loadDisabledMemberMap(opts).get(String(resolvedTid)) || null;
        const convStmt = db.prepare('SELECT id, type, extra FROM conversations WHERE id = ?');
        let acpStmt = null;
        try { acpStmt = db.prepare('SELECT session_id FROM acp_session WHERE conversation_id = ?'); } catch { /* ignore */ }
        for (const ag of agents) {
          if (out.length >= 4) break;
          if (!ag || typeof ag !== 'object') continue;
          const slotId = String(ag.slot_id || ag.slotId || '').trim();
          const cid = String(ag.conversation_id || ag.conversationId || '').trim();
          const aid = String(ag.assistant_id || ag.assistantId || ag.agent_id || '').trim();
          if (!cid) continue;
          if (isMemberDisabledInSet(disabledSet, slotId, cid, aid)) continue;
          const conv = convStmt.get(cid) || null;
          const ex = safeJsonParse(conv && conv.extra) || {};
          const agBackend = String(ag.backend || ex.backend || (conv && conv.type) || '').toLowerCase();
          if (agBackend !== 'antigravity' && String((conv && conv.type) || '').toLowerCase() !== 'antigravity') continue;
          const acp = acpStmt ? (acpStmt.get(cid) || null) : null;
          if (acp && acp.session_id) pushPath(resolveTranscriptPath(acp.session_id, opts));
        }
      }
    }
  } catch { /* ignore */ } finally {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
    }
  }
  return out;
}

const readAllTeamsSidebarStatuses = createReadAllTeamsSidebarStatuses({
  loadDisabledMemberMap,
  loadArchivedTeamIds,
  isMemberDisabledInSet,
});

module.exports = {
  SAFE_SESSION_ID_RE,
  readConversationLiveActivity,
  readAllTeamsSidebarStatuses,
  detectWaitingReplyLabel,
  parseStateMarker,
  extractWaitingDetail,
  extractDoneSummary,
  peekCachedTranscriptPath,
  peekTeamTranscriptPaths,
  readAntigravityTranscriptTail,
  summarizeToolAction,
  summarizeCommandText,
  detectRateLimitOrFatalErrorText,
  parseQuotaResetTs,
  extractTipsErrorMessage,
  classifyErrorSeverity,
  formatLiveModelLabel,
  normalizeStepsList,
  scopeCurrentTeamTasks,
  unwrapPlanMarkdown,
  loadDisabledMemberMap,
  loadArchivedTeamIds,
  invalidateTeamRolesCaches,
  isMemberDisabledInSet,
};
