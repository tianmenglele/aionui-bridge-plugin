'use strict';
/**
 * Transcript/JSONL parsing, tool action summary, waiting/done extraction,
 * and error classification helpers for live-activity-reader.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const FULL_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const PLAN_TRUNCATED_RE = /<truncated\s+\d+\s+bytes>/i;
const CACHE_MAX_ENTRIES = 32;
const TRANSCRIPT_CACHE_MAX = 32;
const BG_TASK_START_RE = /background task with task id:\s*([A-Za-z0-9_/-]+)/i;
const BG_TASK_FINISH_RE = /Task id\s+"([A-Za-z0-9_/-]+)"\s+finished with result:/i;
const BG_TASK_DESC_RE = /Task Description:\s*([^\r\n]+)/i;
const BG_TASK_TIMER_RE = /^Timer:\s*(\d+)\s*s\b/i;
const BG_TASK_SENDER_RE = /\[Message\][^\r\n]*\bsender=([A-Za-z0-9_/-]+)\b/i;
const BG_STILL_RUNNING_RE = /\bis still running\b|still running/i;
const BG_ALL_STOPPED_RE = /All your subagents and background tasks have been stopped/i;
const BG_EXIT_CODE_RE = /exit\s*code[:\s]+(-?\d+)/i;
const transcriptParseCache = new Map();
const fullPlanHydrateCache = new Map();
const hydratedPlanByStepCache = new Map();
const fullPlanScanAttemptAt = new Map();
const cacheTokenMissByPath = new Map();
const FULL_PLAN_RESCAN_THROTTLE_MS = 4000;
const HYDRATED_PLAN_CACHE_MAX = 256;
const CACHE_TOKEN_MISS_GROWTH_BYTES = 65536;
const CACHE_TOKEN_MISS_MAX = 128;

function setLruCache(map, key, val, maxEntries) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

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

function stripJsonStringTwice(val) {
  if (typeof val !== 'string') return val;
  const parsed = safeJsonParse(val);
  if (parsed != null && typeof parsed === 'object') return parsed;
  return val;
}

function unwrapPlanMarkdown(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  for (let i = 0; i < 2; i += 1) {
    if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
      const parsed = safeJsonParse(s);
      if (typeof parsed === 'string') {
        s = parsed.trim();
        continue;
      }
    }
    break;
  }
  const hasEscapedNewline = !s.includes('\n') && s.includes('\\n');
  if (s.startsWith('"') || hasEscapedNewline) {
    if (s.startsWith('"')) {
      s = s.slice(1);
      if (s.endsWith('"') && !s.endsWith('\\"')) s = s.slice(0, -1);
    }
    s = s.replace(/\\(r\\n|[nr"\\/]|t|u[0-9a-fA-F]{4})/g, (m, g) => {
      if (g === '\\') return '\\';
      if (g === 'r\\n' || g === 'n') return '\n';
      if (g === 'r') return '';
      if (g === 't') return '  ';
      if (g === '"') return '"';
      if (g === '/') return '/';
      if (g && g[0] === 'u') return String.fromCharCode(parseInt(g.slice(1), 16));
      return m;
    });
  }
  return s.trim();
}

function shortBaseName(filePath) {
  const s = String(filePath || '').trim().replace(/[\\/]+$/, '');
  if (!s) return '';
  const parts = s.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : s;
}

function compactText(raw, maxLen = 100) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function extractPlanTitle(markdown) {
  const lines = unwrapPlanMarkdown(markdown).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line
      .replace(/^#+\s*/, '')
      .replace(/^[-*]\s*/, '')
      .replace(/^["“]+/, '')
      .replace(/`+/g, '')
      .replace(/\*\*+/g, '')
      .trim();
    if (trimmed && !trimmed.startsWith('<!--')) {
      return compactText(trimmed, 80);
    }
  }
  return '执行计划';
}

function summarizeCommandText(rawCmd, toolSummary) {
  const ts = String(toolSummary || '').replace(/\s+/g, ' ').trim();
  if (ts) return compactText(ts, 64);
  const cmd = String(rawCmd || '').replace(/\s+/g, ' ').trim();
  if (!cmd) return '';
  if (/read-messages|read_messages/i.test(cmd)) return '读取团队消息';
  if (/send-message|send_message/i.test(cmd)) return '发送团队消息';
  if (/team['"\s,]+task/i.test(cmd)) return '更新团队任务板';
  const mImport = cmd.match(/import\s*\(\s*['"]file:\/\/\/[^'"]*\/([^/'"]+\.(?:mjs|js))['"]/i);
  if (mImport && mImport[1]) return `浏览器脚本 ${mImport[1]}`;
  if (/ego-browser/i.test(cmd)) {
    const mJs = cmd.match(/([^\s"'\\/]+\.(?:mjs|js|ps1|py))/i);
    return mJs && mJs[1] ? `浏览器脚本 ${mJs[1]}` : '运行浏览器操作';
  }
  const mScript = cmd.match(/(?:python|py|node|pwsh|powershell|bash)\b[^|;\n]*?([^\s"'\\/]+\.(?:py|mjs|js|ps1|sh))/i);
  if (mScript && mScript[1]) return `运行 ${mScript[1]}`;
  if (/Move-Item|Copy-Item|Rename-Item/i.test(cmd)) return '整理/复制文件';
  if (/Get-Process|Stop-Process/i.test(cmd)) return '检查进程状态';
  const cleaned = cmd
    .replace(/^(?:\$\w+\s*=\s*[^;]+;\s*)+/g, '')
    .replace(/&?\s*\$\w+\s+/g, '')
    .trim();
  return compactText(cleaned || cmd, 56);
}

function parseCommandOutcome(rawOutput) {
  let text = '';
  if (typeof rawOutput === 'string') text = rawOutput;
  else if (Array.isArray(rawOutput)) text = rawOutput.map((x) => (x && x.text ? x.text : '')).filter(Boolean).join('\n');
  else if (rawOutput && typeof rawOutput === 'object') text = JSON.stringify(rawOutput);
  if (!text) return { durationText: '', exitCode: null };
  const mDur = text.match(/Duration:\s*([0-9]+(?:\.[0-9]+)?\s*(?:ms|s|m))/i);
  const mCode = text.match(/Command exited with code\s+(-?\d+)/i) || text.match(BG_EXIT_CODE_RE);
  return {
    durationText: mDur ? mDur[1].replace(/\s+/g, '') : '',
    exitCode: mCode ? Number(mCode[1]) : null,
  };
}

function normalizeStepsList(rawSteps) {
  const unwrapped = stripJsonStringTwice(rawSteps);
  if (!Array.isArray(unwrapped)) return [];
  const out = [];
  for (const item of unwrapped) {
    if (!item || typeof item !== 'object') continue;
    const title = String(item.title || item.content || item.activeForm || item.subject || '').trim();
    if (!title) continue;
    const stRaw = String(item.status || 'pending').trim().toLowerCase();
    let status = 'pending';
    if (stRaw === 'done' || stRaw === 'completed' || stRaw === 'finish' || stRaw === 'finished') status = 'done';
    else if (stRaw === 'in_progress' || stRaw === 'running' || stRaw === 'active' || stRaw === 'doing') status = 'in_progress';
    else if (stRaw === 'failed' || stRaw === 'error') status = 'failed';
    else if (stRaw === 'skipped' || stRaw === 'cancelled' || stRaw === 'canceled') status = 'skipped';
    out.push({ title, status });
  }
  return out;
}

function computeStepsSummary(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let currentStep = '';
  let nextPending = '';
  for (const st of list) {
    if (!st) continue;
    if (st.status === 'done' || st.status === 'skipped') done += 1;
    else if (st.status === 'in_progress') {
      inProgress += 1;
      if (!currentStep) currentStep = st.title;
    } else if (st.status === 'failed') {
      failed += 1;
    } else if (!nextPending) {
      nextPending = st.title;
    }
  }
  const total = list.length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return {
    total,
    done,
    inProgress,
    failed,
    pct,
    currentStep,
    nextPending,
  };
}

function formatEffortZh(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e || e === 'default') return '';
  if (e === 'low' || e === 'min' || e === 'minimal' || e === 'fast') return '低';
  if (e === 'medium' || e === 'med' || e === 'standard' || e === 'normal') return '中';
  if (e === 'high') return '高';
  if (e === 'xhigh' || e === 'very_high' || e === 'highest') return '超高';
  if (e === 'max') return '极高';
  return '';
}

function formatLiveModelLabel(rawModel, rawEffort) {
  const m = String(rawModel || '').trim();
  const effFromArg = formatEffortZh(rawEffort);
  if (!m) return '';
  const low = m.toLowerCase();
  let effFromModel = '';
  const effMatch = low.match(/(?:^|[-_])(xhigh|max|high|medium|med|low)$/);
  if (effMatch && effMatch[1]) {
    effFromModel = formatEffortZh(effMatch[1]);
  }
  const eff = effFromArg || effFromModel;

  let base = m;
  if (low.includes('orchestrator')) base = 'Orchestrator';
  else if (low.includes('neon')) base = 'Neon';
  else if (low.includes('carbon')) base = 'Carbon';
  else if (low.includes('hydrogen')) base = 'Hydrogen';
  else if (low.includes('helium')) base = 'Helium';
  else if (low.includes('argon')) base = 'Argon';
  else if (low.includes('fable')) base = 'Fable';
  else if (low.includes('opus')) base = 'Opus';
  else if (low.includes('sonnet')) base = 'Sonnet';
  else if (low.includes('haiku')) base = 'Haiku';
  else if (low.includes('grok')) base = 'Grok';
  else if (low.includes('codex') || low.includes('gpt-')) base = m.replace(/^gpt-/i, 'GPT-').slice(0, 18);
  else if (low.includes('gemini')) base = m.replace(/^gemini-/i, 'Gemini-').slice(0, 20);
  else base = m.slice(0, 20);

  return eff ? `${base} · ${eff}` : base;
}

function normalizeActionStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'running' || s === 'in_progress' || s === 'pending' || s === 'executing') return 'running';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'error' || s === 'failed' || s === 'denied') return 'error';
  return 'completed';
}

function formatLineRange(args) {
  const s = args && (args.StartLine != null ? args.StartLine : args.offset);
  const e = args && (args.EndLine != null ? args.EndLine : args.limit);
  if (s != null && e != null) return ` (L${s}-${e})`;
  if (s != null) return ` (L${s}+)`;
  return '';
}

function inspectSubagentOrWorkflowMeta(lowName, rawTitle, rawArgs) {
  const a0 = Array.isArray(rawArgs) ? (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
  const low = String(lowName || rawTitle || '').trim().toLowerCase();
  const wsRaw = String(a0.isolation || a0.Workspace || a0.workspace || '').trim().toLowerCase();
  const isolation = (wsRaw === 'worktree' || wsRaw === 'share' || wsRaw === 'branch') ? wsRaw : '';
  const isoBadge = isolation === 'worktree' ? ' [worktree]' : (isolation === 'share' ? ' [共享沙箱]' : (isolation === 'branch' ? ' [隔离分支]' : ''));

  if (low === 'run_workflow') {
    const scriptTxt = String(a0.Script || a0.script || '');
    const phases = [];
    const phRe = /\bphase\(\s*['"]([^'"]{1,32})['"]\s*\)/g;
    let m;
    while ((m = phRe.exec(scriptTxt)) !== null && phases.length < 4) {
      phases.push(m[1].trim());
    }
    const hasParallel = /\bparallel\s*\(/.test(scriptTxt);
    const hasPipeline = /\bpipeline\s*\(/.test(scriptTxt);
    const topoTag = phases.length >= 2
      ? `${phases.length}阶段${hasParallel ? '并行' : (hasPipeline ? '流水线' : '')}`
      : (hasParallel ? '并行扇出' : (hasPipeline ? '串行流水线' : ''));
    const baseDesc = String(a0.Description || a0.description || a0.ScriptPath || '动态编排工作流').trim();
    return {
      isWorkflow: true,
      isSwarm: false,
      isSwarmMgmt: false,
      isolation,
      isoBadge,
      verb: '跑工作流',
      kindLabel: '工作流',
      subType: 'workflow',
      roleText: compactText(baseDesc + (topoTag ? ` (${topoTag})` : ''), 48),
      summaryText: compactText(baseDesc + (topoTag ? ` · ${topoTag}` : '') + isoBadge, 56),
      detailText: compactText((phases.length ? `阶段：${phases.join(' → ')} · ` : '') + baseDesc, 140),
    };
  }

  if (low === 'swarm') {
    const act = String(a0.action || '').trim().toLowerCase();
    const isMgmt = Boolean(act && act !== 'add');
    const tasksArr = Array.isArray(a0.tasks) ? a0.tasks : [];
    const shardCnt = tasksArr.length > 1 ? tasksArr.length : (Number(a0.n) > 1 ? Math.round(Number(a0.n)) : 1);
    const workerName = String(a0.name || a0.title || act || '蜂巢节点').trim();
    const shardSuffix = (!isMgmt && shardCnt > 1) ? ` ×${shardCnt}` : '';
    return {
      isWorkflow: false,
      isSwarm: true,
      isSwarmMgmt: isMgmt,
      isolation,
      isoBadge,
      verb: isMgmt ? '管蜂巢' : '派蜂巢',
      kindLabel: '蜂巢',
      subType: 'swarm',
      roleText: compactText(`${workerName}${shardSuffix}`, 44),
      summaryText: compactText(`${workerName}${shardSuffix}${isoBadge}`, 56),
      detailText: compactText(String(a0.brief || (tasksArr.length ? tasksArr.join('；') : '') || act), 140),
    };
  }

  return {
    isWorkflow: false,
    isSwarm: false,
    isSwarmMgmt: false,
    isolation,
    isoBadge,
    verb: '派子代理',
    kindLabel: '子代理',
    subType: String(a0.type || a0.TypeName || a0.subagent_type || '').trim(),
    roleText: '',
    summaryText: '',
    detailText: '',
  };
}

function summarizeMcpName(rawTool) {
  let clean = String(rawTool || '').trim();
  if (clean.startsWith('mcp__')) {
    const segs = clean.split('__').filter(Boolean);
    clean = segs.slice(1).join('/');
  }
  const low = clean.toLowerCase();
  if (low.includes('team_read_messages')) return { verb: '查团队消息', target: '读取成员消息' };
  if (low.includes('team_send_message')) return { verb: '发团队消息', target: '给队友派单/回执' };
  if (low.includes('team_broadcast')) return { verb: '群发广播', target: '全员通知' };
  if (low.includes('team_task_create') || low.includes('team_task_update')) return { verb: '更新任务板', target: clean.split('/').pop() };
  if (low.includes('team_set_member_model')) return { verb: '切换成员模型', target: '按领域自动切档' };
  if (low.includes('team_report_task_outcome')) return { verb: '回传质量结果', target: '路由自调优校准' };
  if (low.includes('batch_search')) return { verb: '查代码', target: '批量搜索' };
  if (low.includes('read_slices')) return { verb: '查代码', target: '读取切片' };
  if (low.includes('apply_edits')) return { verb: '改文件', target: '批量应用改动' };
  if (low.includes('run_checks')) return { verb: '跑校验', target: '并发执行检查' };
  if (low.includes('search_docs') || low.includes('query-docs') || low.includes('resolve-library-id')) {
    return { verb: '查文档', target: clean.split('/').pop() };
  }
  if (low.includes('logs_read')) return { verb: '查日志', target: clean.split('/').pop() };
  if (low.includes('editor_state') || low.includes('scene_')) return { verb: '查工程状态', target: clean.split('/').pop() };
  return { verb: '调工具', target: compactText(clean.replace(/[_/]+/g, ' '), 40) };
}

function summarizeToolAction(rawName, rawArgs, rawStatus, rawOutput, acpUpdate) {
  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : (safeJsonParse(rawArgs) || {});
  const nameRaw = String(rawName || (acpUpdate && acpUpdate.title) || '').trim();
  const kind = String((acpUpdate && acpUpdate.kind) || '').trim().toLowerCase();
  const low = nameRaw.toLowerCase();
  const status = normalizeActionStatus(rawStatus || (acpUpdate && acpUpdate.status));

  let verb = '调工具';
  let summary = '';
  let detail = '';

  const toolSummary = String(args.toolSummary || args.description || '').trim();
  const targetPath = String(args.Path || args.path || args.file_path || args.target_file || '').trim();

  if (low === 'update_steps' || low === 'todowrite') {
    verb = '更新进度';
    const steps = normalizeStepsList(args.steps || args.todos);
    const stSum = computeStepsSummary(steps);
    summary = stSum.total
      ? `已完成 ${stSum.done}/${stSum.total}${stSum.currentStep ? ` · 正在做：${compactText(stSum.currentStep, 30)}` : ''}`
      : '更新步骤清单';
    detail = stSum.currentStep || stSum.nextPending || '';
  } else if (low === 'update_focus') {
    verb = '切换焦点';
    summary = compactText(args.focus || '', 64);
    detail = String(args.focus || '');
  } else if (low === 'exit_plan_mode' || low === 'exitplanmode') {
    verb = '提交计划';
    summary = extractPlanTitle(args.plan || '');
    detail = summary;
  } else if (low === 'enter_plan_mode' || low === 'enterplanmode') {
    verb = '进入规划';
    summary = compactText(args.reason || '转入方案规划与审阅', 60);
    detail = String(args.reason || '');
  } else if (
    low.startsWith('subagent:')
    || low === 'invoke_subagent'
    || low === 'run_workflow'
    || low === 'swarm'
    || /^(?:agent|task)(?:$|\s*[:(])/i.test(nameRaw)
    || Boolean(args.subagent_type)
    || /^(?:Agent|Task)$/i.test(String((acpUpdate && acpUpdate._meta && acpUpdate._meta.claudeCode && acpUpdate._meta.claudeCode.toolName) || '').trim())
  ) {
    const swMeta = inspectSubagentOrWorkflowMeta(low, nameRaw, args);
    verb = swMeta.verb;
    if (swMeta.isWorkflow || swMeta.isSwarm) {
      summary = swMeta.summaryText;
      detail = swMeta.detailText;
    } else {
      const a0 = Array.isArray(args) ? (args[0] && typeof args[0] === 'object' ? args[0] : {}) : args;
      const roleTitle = nameRaw.replace(/^subagent:\s*/i, '').trim();
      const baseSum = (roleTitle && !/^(invoke_subagent|agent|task|run_workflow|swarm)$/i.test(roleTitle) ? roleTitle : '')
        || a0.role || a0.Role || a0.subagent_type || a0.TypeName || a0.description || a0.name || '内部子任务';
      summary = compactText(String(baseSum) + swMeta.isoBadge, 56);
      detail = compactText(a0.prompt || a0.Prompt || a0.Description || a0.brief || '', 120);
    }
  } else if (low === 'manage_task') {
    verb = '管后台任务';
    summary = `${String(args.Action || 'list')} ${args.TaskId ? shortBaseName(args.TaskId) : ''}`.trim();
  } else if (low === 'schedule') {
    verb = '设提醒';
    summary = compactText(args.Prompt || (args.DurationSeconds ? `等待 ${args.DurationSeconds}s` : '定时触发'), 56);
  } else if (low === 'taskcreate' || low === 'taskupdate') {
    verb = '更新任务';
    summary = compactText(args.subject || args.status || nameRaw, 56);
  } else if (low === 'read_file' || low === 'read' || /^read\s+/i.test(nameRaw) || kind === 'read') {
    const p = targetPath || (nameRaw.replace(/^read\s+/i, '').trim())
      || (acpUpdate && Array.isArray(acpUpdate.locations) && acpUpdate.locations[0] && acpUpdate.locations[0].path) || '';
    verb = '读文件';
    summary = (shortBaseName(p) || compactText(nameRaw, 48)) + formatLineRange(args);
    detail = p || nameRaw;
  } else if (low === 'edit_file' || low === 'edit' || low === 'multiedit' || low === 'mcp_agy-dart_fast_apply_edits') {
    let p = targetPath;
    let extraCount = 0;
    if (!p && Array.isArray(args.edits) && args.edits.length) {
      p = String(args.edits[0].path || args.edits[0].Path || '').trim();
      extraCount = args.edits.length - 1;
    }
    verb = '改文件';
    summary = (shortBaseName(p) || toolSummary || '应用修改') + (extraCount > 0 ? ` 等${extraCount + 1}个` : '');
    detail = p || toolSummary;
  } else if (low === 'write_file' || low === 'write' || kind === 'edit') {
    const p = targetPath || (nameRaw.replace(/^(edit|write)\s+/i, '').trim())
      || (acpUpdate && Array.isArray(acpUpdate.locations) && acpUpdate.locations[0] && acpUpdate.locations[0].path) || '';
    verb = low.includes('write') ? '写文件' : '改文件';
    summary = shortBaseName(p) || toolSummary || compactText(nameRaw, 48);
    detail = p || toolSummary;
  } else if (low === 'run_command' || low === 'bash' || low === 'execute_command' || /^bash\b/i.test(nameRaw) || kind === 'execute') {
    if (nameRaw.startsWith('mcp__') || nameRaw.includes('/')) {
      const mcpMeta = summarizeMcpName(nameRaw);
      verb = mcpMeta.verb;
      const toInfo = args.to_name || args.to || (args.subject ? compactText(args.subject, 36) : '');
      summary = toolSummary || (toInfo ? `${mcpMeta.target} → ${compactText(toInfo, 32)}` : mcpMeta.target);
      detail = args.message ? compactText(args.message, 120) : (args.file_path || nameRaw);
    } else {
      verb = '跑命令';
      const cmd = String(args.CommandLine || args.command || args.cmd || '').trim();
      const smartCmd = summarizeCommandText(cmd, toolSummary);
      summary = smartCmd || compactText(nameRaw, 64);
      detail = cmd || toolSummary || nameRaw;
    }
  } else if (low === 'mcp_agy-dart_fast_batch_search' || low === 'grep' || low === 'glob' || kind === 'search') {
    verb = '查代码';
    let q = toolSummary || String(args.pattern || args.query || '').trim();
    if (!q && Array.isArray(args.queries) && args.queries[0]) {
      q = String(args.queries[0].pattern || '').trim();
    }
    summary = compactText(q || nameRaw, 60);
    detail = q || nameRaw;
  } else if (low === 'mcp_agy-dart_fast_read_slices') {
    verb = '查代码';
    const firstRange = Array.isArray(args.lineRanges) && args.lineRanges[0] ? String(args.lineRanges[0]) : '';
    summary = toolSummary || (firstRange ? shortBaseName(firstRange.split(':')[0]) : '批量读片');
    detail = firstRange || toolSummary;
  } else if (low === 'mcp_agy-dart_fast_run_checks') {
    verb = '跑校验';
    const cmdN = Array.isArray(args.commands) ? args.commands.length : 0;
    summary = toolSummary || (cmdN ? `并发跑 ${cmdN} 项检查` : '运行检查');
    detail = Array.isArray(args.commands) ? args.commands.map((c) => c && c.command).filter(Boolean).join('; ') : '';
  } else if (low === 'search_web' || low === 'websearch' || low === 'webfetch') {
    verb = '搜网页';
    summary = compactText(args.query || args.url || nameRaw, 60);
    detail = String(args.query || args.url || '');
  } else if (nameRaw.startsWith('mcp__') || nameRaw.includes('/')) {
    const mcpMeta = summarizeMcpName(nameRaw);
    verb = mcpMeta.verb;
    summary = toolSummary || mcpMeta.target;
    detail = args.Path || args.file_path || args.query || '';
  } else {
    verb = '调工具';
    summary = toolSummary || compactText(nameRaw, 56);
    detail = targetPath || '';
  }

  let outputPreview = '';
  if (rawOutput != null) {
    if (typeof rawOutput === 'string') {
      outputPreview = compactText(rawOutput, 160);
    } else if (Array.isArray(rawOutput)) {
      const texts = rawOutput.map((x) => (x && x.text ? x.text : '')).filter(Boolean).join(' ');
      outputPreview = compactText(texts, 160);
    } else if (typeof rawOutput === 'object') {
      outputPreview = compactText(JSON.stringify(rawOutput), 160);
    }
  }

  return {
    tool: nameRaw || 'tool',
    verb,
    summary: compactText(summary, 76),
    detail: compactText(detail, 160),
    status,
    outputPreview,
  };
}

function resolveTranscriptPath(sessionId, opts = {}) {
  const sid = String(sessionId || '').trim();
  if (!SAFE_SESSION_ID_RE.test(sid)) return '';
  const brainRoot = opts.antigravityBrainRoot
    ? path.resolve(opts.antigravityBrainRoot)
    : path.join(path.resolve(opts.homedir || os.homedir()), '.gemini', 'antigravity-cli', 'brain');
  const candidate = path.resolve(brainRoot, sid, '.system_generated', 'logs', 'transcript.jsonl');
  if (!candidate.startsWith(brainRoot + path.sep)) return '';
  return candidate;
}

function readTailText(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  const size = Number(stat.size || 0);
  if (size <= 0) return { text: '', mtimeMs: Number(stat.mtimeMs || 0), size: 0 };
  const readLen = Math.min(maxBytes, size);
  const offset = Math.max(0, size - readLen);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(readLen);
  try {
    fs.readSync(fd, buf, 0, readLen, offset);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.toString('utf8');
  if (offset > 0) {
    const firstNl = text.indexOf('\n');
    text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
  }
  return { text, mtimeMs: Number(stat.mtimeMs || 0), size };
}

function hydrateTruncatedPlansFromFullTranscript(transcriptPath, timelinePlans, latestPlan) {
  const needsLatest = Boolean(latestPlan && latestPlan.markdown && PLAN_TRUNCATED_RE.test(latestPlan.markdown));
  const hasTruncatedTimeline = Array.isArray(timelinePlans) && timelinePlans.some(
    (p) => p && p.markdown && PLAN_TRUNCATED_RE.test(p.markdown),
  );
  if (!needsLatest && !hasTruncatedTimeline) return;

  const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const applyCachedPlans = () => {
    if (Array.isArray(timelinePlans)) {
      for (const p of timelinePlans) {
        if (!p || !p.markdown || !PLAN_TRUNCATED_RE.test(p.markdown)) continue;
        const stepKey = `${fullPath}|${Number(p.stepIndex || 0)}`;
        const cached = hydratedPlanByStepCache.get(stepKey);
        if (cached && cached.markdown) {
          p.markdown = cached.markdown;
          p.title = cached.title;
        }
      }
    }
    if (needsLatest && latestPlan && latestPlan.markdown && PLAN_TRUNCATED_RE.test(latestPlan.markdown)) {
      const latestFromTimeline = Array.isArray(timelinePlans) && timelinePlans.length
        ? timelinePlans[timelinePlans.length - 1]
        : null;
      if (latestFromTimeline && latestFromTimeline.markdown && !PLAN_TRUNCATED_RE.test(latestFromTimeline.markdown)) {
        latestPlan.markdown = latestFromTimeline.markdown;
        latestPlan.title = latestFromTimeline.title || extractPlanTitle(latestFromTimeline.markdown);
      } else if (!latestFromTimeline || !latestFromTimeline.stepIndex) {
        const latestKey = `${fullPath}|latest`;
        const cachedLatest = hydratedPlanByStepCache.get(latestKey);
        if (cachedLatest && cachedLatest.markdown) {
          latestPlan.markdown = cachedLatest.markdown;
          latestPlan.title = cachedLatest.title;
        }
      }
    }
  };

  applyCachedPlans();
  const stillNeedsLatest = Boolean(latestPlan && latestPlan.markdown && PLAN_TRUNCATED_RE.test(latestPlan.markdown));
  const stillHasTruncatedTimeline = Array.isArray(timelinePlans) && timelinePlans.some(
    (p) => p && p.markdown && PLAN_TRUNCATED_RE.test(p.markdown),
  );
  if (!stillNeedsLatest && !stillHasTruncatedTimeline) return;

  let fullStat;
  try {
    fullStat = fs.statSync(fullPath);
    if (!fullStat || !fullStat.isFile()) return;
  } catch {
    return;
  }

  let fullByStep;
  let lastFullMd = '';
  const cachedFull = fullPlanHydrateCache.get(fullPath);
  if (cachedFull && cachedFull.mtimeMs === fullStat.mtimeMs && cachedFull.size === fullStat.size) {
    fullByStep = cachedFull.fullByStep;
    lastFullMd = cachedFull.lastFullMd;
  } else {
    const nowMs = Date.now();
    const lastAttemptAt = Number(fullPlanScanAttemptAt.get(fullPath) || 0);
    if (lastAttemptAt > 0 && (nowMs - lastAttemptAt) < FULL_PLAN_RESCAN_THROTTLE_MS) {
      return;
    }
    setLruCache(fullPlanScanAttemptAt, fullPath, nowMs, TRANSCRIPT_CACHE_MAX * 2);
    let fullTail;
    try {
      fullTail = readTailText(fullPath, FULL_TRANSCRIPT_TAIL_BYTES);
    } catch {
      return;
    }
    fullByStep = new Map();
    const fullLines = fullTail.text.split(/\r?\n/);
    for (const rawLine of fullLines) {
      const line = rawLine.trim();
      if (!line || line[0] !== '{' || !line.includes('exit_plan_mode')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || obj.type !== 'PLANNER_RESPONSE') continue;
      const tcalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const sIdx = Number(obj.step_index || 0);
      for (const tc of tcalls) {
        if (!tc || tc.name !== 'exit_plan_mode') continue;
        const args = stripJsonStringTwice(tc.arguments != null ? tc.arguments : tc.args) || {};
        if (!args || !args.plan) continue;
        const fullMd = unwrapPlanMarkdown(args.plan).slice(0, 32000);
        if (!fullMd || PLAN_TRUNCATED_RE.test(fullMd)) continue;
        if (sIdx > 0) {
          fullByStep.set(sIdx, fullMd);
          setLruCache(hydratedPlanByStepCache, `${fullPath}|${sIdx}`, {
            markdown: fullMd,
            title: extractPlanTitle(fullMd),
          }, HYDRATED_PLAN_CACHE_MAX);
        }
        lastFullMd = fullMd;
      }
    }
    if (lastFullMd) {
      setLruCache(hydratedPlanByStepCache, `${fullPath}|latest`, {
        markdown: lastFullMd,
        title: extractPlanTitle(lastFullMd),
      }, HYDRATED_PLAN_CACHE_MAX);
    }
    setLruCache(fullPlanHydrateCache, fullPath, {
      mtimeMs: fullStat.mtimeMs,
      size: fullStat.size,
      fullByStep,
      lastFullMd,
    }, TRANSCRIPT_CACHE_MAX);
  }

  if (Array.isArray(timelinePlans)) {
    for (const p of timelinePlans) {
      if (!p || !p.markdown || !PLAN_TRUNCATED_RE.test(p.markdown)) continue;
      const replacement = (p.stepIndex && fullByStep.get(Number(p.stepIndex))) || lastFullMd;
      if (replacement) {
        const title = extractPlanTitle(replacement);
        p.markdown = replacement;
        p.title = title;
        if (p.stepIndex) {
          setLruCache(hydratedPlanByStepCache, `${fullPath}|${Number(p.stepIndex)}`, {
            markdown: replacement,
            title,
          }, HYDRATED_PLAN_CACHE_MAX);
        }
      }
    }
  }
  if (stillNeedsLatest && latestPlan && latestPlan.markdown && PLAN_TRUNCATED_RE.test(latestPlan.markdown)) {
    const latestFromTimeline = Array.isArray(timelinePlans) && timelinePlans.length
      ? timelinePlans[timelinePlans.length - 1]
      : null;
    const replacement = (latestFromTimeline && latestFromTimeline.markdown && !PLAN_TRUNCATED_RE.test(latestFromTimeline.markdown))
      ? latestFromTimeline.markdown
      : lastFullMd;
    if (replacement) {
      const title = extractPlanTitle(replacement);
      latestPlan.markdown = replacement;
      latestPlan.title = title;
      setLruCache(hydratedPlanByStepCache, `${fullPath}|latest`, {
        markdown: replacement,
        title,
      }, HYDRATED_PLAN_CACHE_MAX);
    }
  }
}

function readAntigravityTranscriptTail(sessionId, opts = {}) {
  const filePath = resolveTranscriptPath(sessionId, opts);
  if (!filePath) return null;
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat || !stat.isFile()) return null;
  } catch {
    return null;
  }
  const maxBytes = opts.maxBytes || TRANSCRIPT_TAIL_BYTES;
  const cacheKey = `${filePath}|${maxBytes}`;
  const cachedTr = transcriptParseCache.get(cacheKey);
  if (cachedTr && cachedTr.mtimeMs === stat.mtimeMs && cachedTr.size === stat.size) {
    // Re-check full transcript only if it changed while base transcript stayed unchanged.
    const fullPath = path.join(path.dirname(filePath), 'transcript_full.jsonl');
    let fullSig = '0:0';
    try {
      const fst = fs.statSync(fullPath);
      fullSig = `${fst.mtimeMs}:${fst.size}`;
    } catch { /* absent */ }
    if (cachedTr.fullSig === fullSig) {
      return cachedTr.data;
    }
  }
  let tail;
  try {
    tail = readTailText(filePath, maxBytes);
  } catch {
    return null;
  }
  const lines = tail.text.split(/\r?\n/);
  const thinkingList = [];
  const timelinePlans = [];
  const toolSummariesByStep = {};
  const bgTasksMap = new Map();
  let lastRunCmdSummary = '';
  let lastBgAllStoppedAt = 0;
  let latestModel = '';
  let latestCacheTokens = 0;
  let latestFocus = null;
  let latestSteps = null;
  let latestPlan = null;
  let lastEnterPlanTs = 0;
  let lastExitPlanTs = 0;
  let latestUserInputAt = 0;
  let sawPlanProtocol = false;
  let curTurnHasPlannerActivity = false;
  let curTurnHadPlannerReply = false;
  let curTurnHadWriteTool = false;
  let latestAt = 0;
  let prevEventAt = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const at = obj.created_at ? Date.parse(obj.created_at) : 0;
    if (at && at > latestAt) latestAt = at;

    if (obj.type === 'USER_INPUT') {
      // Reset single-turn transient focus & plan mode flags on each new user prompt boundary
      if (at > 0 && at > latestUserInputAt) latestUserInputAt = at;
      latestFocus = null;
      lastEnterPlanTs = 0;
      lastExitPlanTs = 0;
      curTurnHasPlannerActivity = false;
      curTurnHadPlannerReply = false;
      curTurnHadWriteTool = false;
      for (const [btId, btEntry] of bgTasksMap.entries()) {
        if (btEntry && btEntry.status === 'running' && btEntry.subType === 'timer'
          && at > 0 && btEntry.startedAt > 0
          && (at - btEntry.startedAt) > ((Number(btEntry.timerSec || 60) * 1000) + 15000)) {
          bgTasksMap.set(btId, {
            ...btEntry,
            status: 'completed',
            updatedAt: at,
            outputPreview: btEntry.outputPreview || '定时等待已结束',
          });
        }
      }
      if (at > 0) prevEventAt = at;
      continue;
    }
    if (obj.type === 'GENERIC' || obj.type === 'TOOL_RESULT' || obj.type === 'SYSTEM_MESSAGE') {
      const txt = String(obj.content || obj.text || obj.message || '');
      const mStart = txt.match(BG_TASK_START_RE);
      if (mStart && mStart[1]) {
        const tid = mStart[1].trim();
        const prev = bgTasksMap.get(tid);
        const mDesc = txt.match(BG_TASK_DESC_RE);
        const descStr = mDesc ? mDesc[1].trim() : '';
        const mTimer = descStr.match(BG_TASK_TIMER_RE);
        const isTimer = Boolean(mTimer);
        const timerSec = mTimer ? Number(mTimer[1] || 0) : (prev && Number(prev.timerSec || 0)) || 0;
        const timerDesc = descStr.replace(/^Timer:\s*\d+\s*s,?\s*(?:Prompt:\s*)?/i, '').trim();
        const descSummary = descStr ? summarizeCommandText(descStr) : '';
        const taskLabel = isTimer
          ? compactText(timerDesc || descStr, 80)
          : ((prev && prev.task && prev.task !== '后台命令执行')
            ? prev.task
            : (descSummary || lastRunCmdSummary || compactText(descStr, 80) || '后台命令执行'));
        bgTasksMap.set(tid, {
          id: tid,
          kind: 'background',
          kindLabel: isTimer ? '定时等待' : ((prev && prev.kindLabel) || '后台任务'),
          role: shortBaseName(tid) || tid,
          subType: isTimer ? 'timer' : ((prev && prev.subType) || 'shell'),
          timerSec,
          task: taskLabel,
          status: (prev && prev.status && prev.status !== 'running') ? prev.status : 'running',
          startedAt: (prev && prev.startedAt) || at || 0,
          updatedAt: at || (prev && prev.updatedAt) || 0,
          outputPreview: (prev && prev.outputPreview) || '',
        });
      }
      const mFin = txt.match(BG_TASK_FINISH_RE);
      if (mFin && mFin[1]) {
        const tid = mFin[1].trim();
        const prev = bgTasksMap.get(tid);
        const mExit = txt.match(BG_EXIT_CODE_RE);
        const exitCode = mExit ? mExit[1] : '';
        const cleaned = txt.replace(BG_TASK_FINISH_RE, '').trim();
        bgTasksMap.set(tid, {
          id: tid,
          kind: 'background',
          kindLabel: (prev && prev.kindLabel) || '后台任务',
          role: shortBaseName(tid) || tid,
          subType: (prev && prev.subType) || 'shell',
          timerSec: (prev && prev.timerSec) || 0,
          task: (prev && prev.task) || lastRunCmdSummary || '后台命令执行',
          status: (exitCode && exitCode !== '0') ? 'error' : 'completed',
          startedAt: (prev && prev.startedAt) || at || 0,
          updatedAt: at || (prev && prev.updatedAt) || 0,
          outputPreview: compactText(cleaned, 160),
        });
      } else if (obj.type === 'SYSTEM_MESSAGE') {
        if (txt.includes('Plan mode is on') || txt.includes('[plan review]')) {
          sawPlanProtocol = true;
        }
        if (BG_ALL_STOPPED_RE.test(txt)) {
          if (at > lastBgAllStoppedAt) lastBgAllStoppedAt = at;
          for (const [btId, btEntry] of bgTasksMap.entries()) {
            if (btEntry && btEntry.status === 'running' && (!at || !btEntry.startedAt || btEntry.startedAt <= at + 2000)) {
              bgTasksMap.set(btId, {
                ...btEntry,
                status: 'cancelled',
                updatedAt: at || btEntry.updatedAt || 0,
                outputPreview: btEntry.outputPreview || '服务重启，后台任务已停止',
              });
            }
          }
        }
        const mSender = txt.match(BG_TASK_SENDER_RE);
        if (mSender && mSender[1] && !BG_STILL_RUNNING_RE.test(txt)) {
          const tid = mSender[1].trim();
          const prev = bgTasksMap.get(tid);
          if (prev && prev.status === 'running') {
            bgTasksMap.set(tid, {
              ...prev,
              status: 'completed',
              updatedAt: at || prev.updatedAt || 0,
              outputPreview: prev.outputPreview || (prev.subType === 'timer' ? '定时提醒已触发' : '后台任务通知已返回'),
            });
          }
        }
      }
      if (at > 0) prevEventAt = at;
      continue;
    }
    if (obj.type !== 'PLANNER_RESPONSE') {
      if (at > 0) prevEventAt = at;
      continue;
    }

    if (obj.model) latestModel = String(obj.model);
    const cacheSum = Number(obj.cache_read_tokens || 0)
      + Number(obj.cache_creation_tokens || obj.cache_creation_input_tokens || 0)
      + Number(obj.input_tokens || 0);
    if (cacheSum > 0) latestCacheTokens = cacheSum;

    const toolNames = [];
    const tcalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    const stepIdxNum = Number(obj.step_index || 0);
    if (tcalls.length > 0 || String(obj.thinking || obj.thought || '').trim()) {
      curTurnHasPlannerActivity = true;
    }
    for (const tc of tcalls) {
      if (!tc || !tc.name) continue;
      const tname = String(tc.name);
      toolNames.push(tname);
      const args = stripJsonStringTwice(tc.arguments != null ? tc.arguments : tc.args) || {};
      const tcSum = summarizeToolAction(tname, args, 'completed', '', null);
      if (stepIdxNum > 0 && tcSum.summary) {
        const sKey = `${stepIdxNum}:${tname.toLowerCase()}`;
        if (!toolSummariesByStep[sKey]) {
          toolSummariesByStep[sKey] = {
            verb: tcSum.verb,
            summary: tcSum.summary,
            toolSummary: String((args && args.toolSummary) || '').trim(),
          };
        }
      }
      if (tname === 'run_command' && args && typeof args === 'object') {
        const cmdTxt = summarizeCommandText(args.CommandLine || args.command || '', args.toolSummary || '');
        if (cmdTxt) lastRunCmdSummary = cmdTxt;
      } else if (tname === 'manage_task' && args && String(args.Action || '').toLowerCase() === 'kill' && args.TaskId) {
        const tid = String(args.TaskId).trim();
        const prev = bgTasksMap.get(tid);
        if (prev) {
          bgTasksMap.set(tid, {
            ...prev,
            status: 'completed',
            updatedAt: at || prev.updatedAt || 0,
            outputPreview: prev.outputPreview || '已终止',
          });
        }
      } else if (tname === 'update_focus' && args && args.focus) {
        latestFocus = { text: String(args.focus).trim(), at: at || Date.now() };
      } else if (tname === 'update_steps' && args && args.steps != null) {
        const parsedSteps = normalizeStepsList(args.steps);
        if (parsedSteps.length) latestSteps = { steps: parsedSteps, at: at || Date.now() };
      } else if (tname === 'exit_plan_mode' && args && args.plan) {
        sawPlanProtocol = true;
        const mdPlan = unwrapPlanMarkdown(args.plan).slice(0, 16000);
        const planRec = {
          stepIndex: stepIdxNum,
          title: extractPlanTitle(mdPlan),
          markdown: mdPlan,
          at: at || Date.now(),
        };
        latestPlan = {
          title: planRec.title,
          markdown: planRec.markdown,
          at: planRec.at,
        };
        timelinePlans.push(planRec);
        if (timelinePlans.length > 8) timelinePlans.shift();
        lastExitPlanTs = at || (lastExitPlanTs + 1);
      } else if (tname === 'enter_plan_mode') {
        sawPlanProtocol = true;
        lastEnterPlanTs = at || (lastEnterPlanTs + 1);
      } else if (tname === 'edit_file' || tname === 'write_file' || tname === 'apply_edits' || tname === 'mcp_agy-dart_fast_apply_edits') {
        curTurnHadWriteTool = true;
      }
    }
    if (tcalls.length === 0 && String(obj.content || obj.text || '').trim()) {
      curTurnHadPlannerReply = true;
    }

    const th = String(obj.thinking || obj.thought || '').trim();
    if (th) {
      const durSec = (at > 0 && prevEventAt > 0 && at >= prevEventAt)
        ? Math.min(300, Math.max(1, Math.round((at - prevEventAt) / 1000)))
        : 0;
      thinkingList.push({
        id: `tr_${obj.step_index || thinkingList.length}`,
        stepIndex: Number(obj.step_index || 0),
        at: at || 0,
        durationSec: durSec,
        toolCount: toolNames.length,
        model: String(obj.model || latestModel || ''),
        modelLabel: formatLiveModelLabel(obj.model || latestModel || ''),
        text: th.length > 1600 ? `${th.slice(0, 1599)}…` : th,
        tools: toolNames.slice(0, 5),
      });
    }
    if (at > 0) prevEventAt = at;
  }

  if (latestCacheTokens === 0 && stat.size > maxBytes && maxBytes < 1024 * 1024) {
    const prevMissSize = cacheTokenMissByPath.get(filePath);
    if (prevMissSize == null || stat.size >= prevMissSize + CACHE_TOKEN_MISS_GROWTH_BYTES) {
      try {
        const wideTail = readTailText(filePath, 1024 * 1024);
        const wideLines = wideTail.text.split(/\r?\n/);
        for (let i = wideLines.length - 1; i >= 0; i -= 1) {
          const wl = wideLines[i].trim();
          if (!wl || wl[0] !== '{' || !wl.includes('PLANNER_RESPONSE')) continue;
          let wobj;
          try { wobj = JSON.parse(wl); } catch { continue; }
          if (!wobj || wobj.type !== 'PLANNER_RESPONSE') continue;
          const wSum = Number(wobj.cache_read_tokens || 0)
            + Number(wobj.cache_creation_tokens || wobj.cache_creation_input_tokens || 0)
            + Number(wobj.input_tokens || 0);
          if (wSum > 0) {
            latestCacheTokens = wSum;
            break;
          }
        }
        if (latestCacheTokens > 0) {
          cacheTokenMissByPath.delete(filePath);
        } else {
          setLruCache(cacheTokenMissByPath, filePath, stat.size, CACHE_TOKEN_MISS_MAX);
        }
      } catch { /* ignore retry read errors */ }
    }
  } else if (latestCacheTokens > 0) {
    cacheTokenMissByPath.delete(filePath);
  }

  hydrateTruncatedPlansFromFullTranscript(filePath, timelinePlans, latestPlan);

  const explicitInPlan = lastEnterPlanTs > 0 && lastEnterPlanTs > lastExitPlanTs;
  const implicitPlanTurn = sawPlanProtocol && latestUserInputAt > 0 && curTurnHasPlannerActivity && lastExitPlanTs === 0 && !curTurnHadPlannerReply && !curTurnHadWriteTool;

  const resultData = {
    filePath,
    mtimeMs: tail.mtimeMs,
    size: tail.size,
    latestAt,
    latestUserInputAt,
    latestModel,
    latestCacheTokens,
    latestFocus,
    latestSteps,
    latestPlan,
    timelinePlans,
    toolSummariesByStep,
    inPlanMode: Boolean(explicitInPlan || implicitPlanTurn),
    thinkingList: thinkingList.slice(-8).reverse(),
    timelineThinking: thinkingList.slice(-16),
    bgTasks: Array.from(bgTasksMap.values()),
    lastBgAllStoppedAt,
  };
  let fullSig = '0:0';
  try {
    const fst = fs.statSync(path.join(path.dirname(filePath), 'transcript_full.jsonl'));
    fullSig = `${fst.mtimeMs}:${fst.size}`;
  } catch { /* absent */ }
  setLruCache(transcriptParseCache, cacheKey, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    fullSig,
    data: resultData,
  }, TRANSCRIPT_CACHE_MAX);
  return resultData;
}

function isRunningStatus(st) {
  const s = String(st || '').trim().toLowerCase();
  return s === 'running' || s === 'busy' || s === 'streaming';
}

function isErrorStatus(st) {
  const s = String(st || '').trim().toLowerCase();
  return s === 'error' || s === 'failed';
}

const STATE_MARKER_RE = /\[\/\/\]:\s*#\s*\(cb-state:([a-z_]+)\)/gi;
const VALID_STATE_MARKERS = new Set(['waiting_user', 'waiting_member', 'working', 'done', 'blocked']);

function parseStateMarker(raw) {
  const txt = String(raw == null ? '' : raw);
  if (!txt) return '';
  const re = new RegExp(STATE_MARKER_RE.source, 'gi');
  let m;
  let last = '';
  while ((m = re.exec(txt)) !== null) {
    last = String(m[1] || '').toLowerCase();
  }
  return VALID_STATE_MARKERS.has(last) ? last : '';
}

function stripReplyFormatting(raw) {
  return String(raw == null ? '' : raw)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(new RegExp(STATE_MARKER_RE.source, 'gi'), ' ')
    .replace(/\$\s*\\color\{[^}]+\}\{\s*\\textbf\{([^}]*)\}\s*\}\s*\$/g, '$1')
    .replace(/\$\s*\\color\{[^}]+\}\{([^}]*)\}\s*\$/g, '$1')
    .replace(/<\/?(?:font|span)[^>]*>/gi, '')
    .replace(/\\%/g, '%')
    .trim();
}

function stripWaitingNoise(raw) {
  return stripReplyFormatting(raw)
    .replace(/<details\b[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]+`/g, ' ')
    .replace(/^\s*>.*$/gm, '')
    .trim();
}

const STALE_ERROR_DISPLAY_MS = 6 * 3600 * 1000;

function formatStaleErrorDetail(kindLabel, ageMs) {
  const hrs = Math.max(1, Math.round(Math.max(0, Number(ageMs) || 0) / 3600000));
  return `上次${kindLabel}在 ${hrs} 小时前，可重新派单重试`;
}

function extractDoneSummary(rawText, maxLen = 48) {
  const cleaned = stripReplyFormatting(rawText);
  if (!cleaned) return '';
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/\*\*+/g, '').replace(/^[-*]\s*/, '').replace(/`+/g, '').trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = lines[i].match(/^当前状态\s*[:：]?\s*(.+)$/);
    if (m && m[1] && m[1].trim()) return compactText(m[1].trim(), maxLen);
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = lines[i].match(/^(?:先说结论|结论|结果)\s*[:：]\s*(.+)$/);
    if (m && m[1] && m[1].trim()) return compactText(m[1].trim(), maxLen);
  }
  for (const l of lines) {
    if (l.startsWith('|')) continue;
    if (/^(?:正在|开始|准备|我先|接下来|马上)/.test(l)) continue;
    return compactText(l, maxLen);
  }
  return extractCleanFirstLine(cleaned, maxLen);
}

function extractCleanFirstLine(raw, maxLen = 160) {
  const cleaned = stripReplyFormatting(raw);
  if (!cleaned) return '';
  const lines = cleaned.split(/\r?\n/);
  for (const l of lines) {
    const t = l
      .replace(/^#+\s*/, '')
      .replace(/\*\*+/g, '')
      .replace(/^[-*]\s*/, '')
      .trim();
    if (t) return compactText(t, maxLen);
  }
  return compactText(cleaned, maxLen);
}

const WAIT_RECEIPT_RE = /等待[^，。；！？\r\n]{0,20}(?:回执|反馈|回复|结果|复审|验收|完成|返回|汇报)|(?:^|[，。；！？\s])等(?!谁)[^，。；！？\r\n]{0,14}(?:回执|反馈)|正在等(?!谁)[^，。；！？\r\n]{0,18}(?:交付|结果|回执|反馈)|已派单[^。！？\r\n]{0,20}(?:待|等)|已发给[^，。；！？\r\n]{0,18}正在做/;
const WAIT_EMPTY_BODY_RE = /^(?:无|暂无|没有|无待定|不需要|无需|无须|已确认|已定)(?:[。；;，,\s]|$)/;
const WAIT_LABEL_PREFIX_RE = /^(?:需要你(?:决定|确认|拍板|选择)|(?:等|待)(?:你|用户)(?:定|选|拍板|确认|决定|回复)|待(?:确认|拍板|决定|选择))\s*[:：]\s*(.+)$/;
const WAIT_CONFIRM_RE = /需要你(?:决定|确认|拍板|选择)(?!\s*[:：]\s*(?:无|暂无|没有|无待定|不需要|无需|无须|已确认|已定|0\s*项?)(?:[。；;，,\s]|$))|等你(?:选|定|拍板|确认|回复)|(?:等|待)用户(?:定|选|拍板|确认|决定)(?!\s*[:：]\s*(?:无|暂无|没有|无待定|不需要|无需|无须|已确认|已定)(?:[。；;，,\s]|$))|待(?:确认|拍板|决定)\s*[:：]\s*(?!(?:无|暂无|没有|无待定|不需要|无需|无须|已确认|已定)(?:[。；;，,\s]|$))\S|请(?:确认|拍板|选择|决定)(?:后再|后继续|方案)/;
const HANDOFF_TO_LEAD_RE = /(?:完整回执|回执|结果|产物|报告).{0,18}(?:已发给|已交给|已交付|已发往|发给).{0,12}(?:队长|主脑|leader|lead)|(?:已交付|已完成交付|已交锁).{0,24}(?:等|等待|正在等).{0,12}(?:队长|主脑|leader|lead)|(?:等|等待|正在等)[^，。；！？\r\n]{0,8}(?:队长|主脑|leader|lead)[^，。；！？\r\n]{0,12}(?:审|复核|复审|验收|反馈|拍板|安排|接手|放行|回复|回执)/i;
const PENDING_TRIGGER_MAX_AGE_MS = 30 * 60 * 1000;

function isLeadRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'leader' || r === 'lead';
}

function formatLeadWaitDetail(names) {
  const uniq = [];
  for (const raw of (Array.isArray(names) ? names : [])) {
    const nm = compactText(String(raw || '').trim(), 20);
    if (nm && !uniq.includes(nm)) uniq.push(nm);
  }
  if (!uniq.length) return '等待队员反馈';
  if (uniq.length <= 2) return `等待 ${uniq.join('、')} 反馈`;
  return `等待 ${uniq.slice(0, 2).join('、')} 等 ${uniq.length} 人反馈`;
}

function detectWaitingReplyLabel(rawText, hasOtherActiveMember, opts = {}) {
  const isTeammate = Boolean(opts && opts.isTeammate);
  const leadProgressedAfter = Boolean(opts && opts.leadProgressedAfter);
  const allowConfirm = !(isTeammate && leadProgressedAfter);
  const mk = parseStateMarker(rawText);
  if (mk) {
    if (mk === 'waiting_user') return allowConfirm ? '等待确认' : '';
    if (mk === 'waiting_member') return !isTeammate ? '等待回执' : '';
    return '';
  }
  const cleaned = stripWaitingNoise(rawText);
  if (!cleaned) return '';
  const tail = cleaned.length > 900 ? cleaned.slice(-900) : cleaned;
  const allowReceipt = !isTeammate && !HANDOFF_TO_LEAD_RE.test(tail);
  if (allowConfirm && WAIT_CONFIRM_RE.test(tail) && !hasOtherActiveMember) return '等待确认';
  if (allowReceipt && WAIT_RECEIPT_RE.test(tail)) return '等待回执';
  if (allowConfirm && WAIT_CONFIRM_RE.test(tail)) return '等待确认';
  return '';
}

function findWaitingDetailInCleaned(cleaned, maxLen) {
  if (!cleaned) return '';
  const tail = cleaned.length > 900 ? cleaned.slice(-900) : cleaned;
  const rawLines = tail.split(/\r?\n/);
  const lines = [];
  for (const rawLine of rawLines) {
    const cleanForMatch = rawLine.replace(/`[^`\r\n]+`/g, ' ').replace(/^#+\s*/, '').replace(/\*\*+/g, '').replace(/^[-*]\s*/, '').trim();
    const displayLine = rawLine.replace(/^#+\s*/, '').replace(/\*\*+/g, '').replace(/^[-*]\s*/, '').replace(/`+/g, '').trim();
    if (displayLine) lines.push({ match: cleanForMatch, text: displayLine });
  }
  const WAIT_LINE_RE = (s) => WAIT_RECEIPT_RE.test(s) || WAIT_CONFIRM_RE.test(s);
  const BOILER_PREFIX_RE = /^(?:先说结论|这一轮我没|本轮没|我没改|队友空闲|收件箱|目前)/;
  const NO_SUBJ_PREFIX_RE = /^(?:都要|仍|还|请|等你|需要你)/;
  const GENERIC_TOPIC_RE = /^(?:先说结论|结论|摘要|现状|核对)$/;
  const maxClause = Math.min(maxLen, 36);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const item = lines[i];
    const mLbl = item.text.match(WAIT_LABEL_PREFIX_RE);
    if (mLbl && mLbl[1]) {
      const body = mLbl[1].trim();
      if (body && !WAIT_EMPTY_BODY_RE.test(body)) {
        return compactText(body, maxLen);
      }
      continue;
    }
    if (WAIT_LINE_RE(item.match)) {
      if (/^需要你(?:决定|确认|拍板|选择)[:：]?$/.test(item.text) && lines[i + 1]) {
        return compactText(lines[i + 1].text, maxLen);
      }
      const sents = item.text.split(/[；;。！？!?]+/).map((s) => s.trim()).filter(Boolean);
      let picked = item.text;
      for (let si = sents.length - 1; si >= 0; si -= 1) {
        if (WAIT_LINE_RE(sents[si])) {
          picked = sents[si];
          break;
        }
      }
      const colonIdx = picked.search(/[：:]/);
      if (colonIdx > 0 && colonIdx < picked.length - 1) {
        const topic = picked.slice(0, colonIdx).trim();
        const afterColon = picked.slice(colonIdx + 1).trim();
        if (WAIT_LINE_RE(afterColon)) {
          if (topic.length <= 12 && !GENERIC_TOPIC_RE.test(topic) && (topic.length + afterColon.length + 1) <= maxClause) {
            picked = `${topic}：${afterColon}`;
          } else {
            picked = afterColon;
          }
        }
      }
      const clauses = picked.split(/[，,]+/).map((c) => c.trim()).filter(Boolean);
      if (clauses.length > 1) {
        for (let ci = clauses.length - 1; ci >= 0; ci -= 1) {
          const cur = clauses[ci];
          if (!WAIT_LINE_RE(cur)) continue;
          const prev = ci > 0 ? clauses[ci - 1] : '';
          const shouldJoinPrev = Boolean(
            prev
            && !BOILER_PREFIX_RE.test(prev)
            && (NO_SUBJ_PREFIX_RE.test(cur) || cur.length <= 10)
            && (prev.length + cur.length + 1) <= maxClause,
          );
          return compactText(shouldJoinPrev ? `${prev}，${cur}` : cur, maxLen);
        }
      }
      return compactText(picked, maxLen);
    }
  }
  return '';
}

function extractWaitingDetail(rawText, maxLen = 48) {
  const baseCleaned = stripReplyFormatting(rawText);
  if (!baseCleaned) return '等待回执';
  const outsideNoise = baseCleaned
    .replace(/<details\b[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*>.*$/gm, '')
    .trim();
  const pickedOutside = findWaitingDetailInCleaned(outsideNoise, maxLen);
  if (pickedOutside) return pickedOutside;
  const pickedAny = findWaitingDetailInCleaned(baseCleaned, maxLen);
  if (pickedAny) return pickedAny;
  return extractCleanFirstLine(outsideNoise || baseCleaned, maxLen) || '等待回执';
}

const RATE_LIMIT_ERROR_PATTERNS = [
  /you['’]ve\s+(?:hit|reached)\s+your\s+(?:5[- ]?hour|weekly|daily|usage|session|message|rate)\s+limit/i,
  /^(?:usage|rate|5[- ]?hour|weekly|daily)\s+limit\s+(?:reached|exceeded)/i,
  /^(?:error|api\s+error|fatal)?[:\s-]*(?:rate[_ ]?limit[_ ]?error|overloaded_error|credit\s+balance\s+is\s+too\s+low|insufficient_quota|quota[_ ]?exceeded|http\s*429|429\s+too\s+many\s+requests)\b/i,
];
const FATAL_SHORT_ERROR_RE = /^(?:(?:api\s+error|fatal\s+error|upstream\s+error|authentication\s+failed|invalid\s+api\s+key)\s*[:：]|(?:error|fatal)[:\s-]+(?:USER_AGENT_AUTH_REQUIRED|USER_AGENT_RESOURCE_NOT_FOUND|UNKNOWN_UPSTREAM_ERROR)\b|(?:USER_AGENT_AUTH_REQUIRED|USER_AGENT_RESOURCE_NOT_FOUND|UNKNOWN_UPSTREAM_ERROR)\b|Agent\s+killed:\s*\S+)/i;

function parseQuotaResetTs(text, refTs) {
  try {
    const s = String(text || '');
    const m = s.match(/resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([A-Za-z_\/+-]+)\)/i);
    if (!m) return 0;
    const hRaw = Number(m[1]);
    const mi = m[2] ? Number(m[2]) : 0;
    if (!Number.isFinite(hRaw) || !Number.isFinite(mi) || hRaw < 1 || hRaw > 12 || mi < 0 || mi > 59) return 0;
    const h = (hRaw % 12) + (String(m[3] || '').toLowerCase() === 'pm' ? 12 : 0);
    const tz = String(m[4] || '').trim();
    const baseRef = Number.isFinite(Number(refTs)) && Number(refTs) > 0 ? Number(refTs) : Date.now();
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = dtf.formatToParts(new Date(baseRef));
    const map = {};
    for (const p of parts) {
      map[p.type] = Number(p.value);
    }
    if (!map.year || !map.month || !map.day) return 0;
    const asUtc = Date.UTC(map.year, map.month - 1, map.day, Number(map.hour || 0) % 24, Number(map.minute || 0), Number(map.second || 0));
    const offsetMin = Math.round((asUtc - baseRef) / 60000);
    let cand = Date.UTC(map.year, map.month - 1, map.day, h, mi, 0) - offsetMin * 60000;
    if (cand <= baseRef) cand += 24 * 3600 * 1000;
    if ((cand - baseRef) > 6 * 3600 * 1000) return 0;
    return cand;
  } catch {
    return 0;
  }
}

function detectRateLimitOrFatalErrorText(rawText) {
  const cleaned = stripReplyFormatting(rawText).trim();
  if (!cleaned) return null;
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const lastLine = lines[lines.length - 1];
  const firstLine = lines[0];
  if (cleaned.length <= 320) {
    for (const re of RATE_LIMIT_ERROR_PATTERNS) {
      if (re.test(lastLine) || re.test(firstLine) || re.test(cleaned)) {
        return {
          label: '额度上限',
          detail: `已触发额度上限：${compactText(lastLine, 68)}`,
        };
      }
    }
  }
  const isShortFatal = cleaned.length <= 360 && (FATAL_SHORT_ERROR_RE.test(firstLine) || FATAL_SHORT_ERROR_RE.test(lastLine));
  const startsWithFatalCode = /^(?:USER_AGENT_AUTH_REQUIRED|USER_AGENT_RESOURCE_NOT_FOUND|UNKNOWN_UPSTREAM_ERROR)\b|^Agent\s+killed:\s*\S+/i.test(firstLine);
  if (isShortFatal || startsWithFatalCode) {
    return {
      label: '异常',
      detail: compactText(startsWithFatalCode ? firstLine : lastLine, 68),
    };
  }
  return null;
}

const BG_WAIT_INTERRUPTED_RE = /root agent idle;?\s*waiting\s+up\s+to\s+[^\r\n]*?\bbackground\s+task|后台等待被打断/i;
const USER_CANCELLED_RE = /Stream cancel(?:led|ed)|Request cancel(?:led|ed)|\bAbortError\b|cancel(?:led|ed) by user|已手动停止/i;

function extractTipsErrorMessage(rawContent) {
  const c = safeJsonParse(rawContent);
  if (!c || typeof c !== 'object') return '';
  const typeLow = String(c.type || '').trim().toLowerCase();
  const hasErr = typeLow === 'error' || Boolean(c.error);
  if (!hasErr) return '';
  const rawMsg = String(c.content || (c.error && c.error.message) || c.message || '').trim();
  if (!rawMsg) return '会话异常';
  if (BG_WAIT_INTERRUPTED_RE.test(rawMsg)) {
    return '后台等待被打断（非上游故障）';
  }
  if (USER_CANCELLED_RE.test(rawMsg)) {
    return '已手动停止本轮';
  }
  if (/rate[\s_-]?limit|quota|too many requests|429/i.test(rawMsg)) {
    return `模型接口限流：${compactText(rawMsg, 54)}`;
  }
  return compactText(rawMsg, 68);
}

function classifyErrorSeverity(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return 'upstream_error';
  if (USER_CANCELLED_RE.test(s)) return 'user_cancelled';
  if (/rate[_ ]?limit|quota|429|5[- ]?hour|weekly limit|RESOURCE_EXHAUSTED|限流|额度/i.test(s)) return 'quota_limit';
  if (/auth|unauthorized|\b401\b|\blogin\b|登录|凭据/i.test(s)) return 'auth_required';
  if (BG_WAIT_INTERRUPTED_RE.test(s)) return 'interrupted_wait';
  return 'upstream_error';
}

function normalizeBackendKey(rawBackend, rawName) {
  const b = String(rawBackend || '').trim().toLowerCase();
  const n = String(rawName || '').trim().toLowerCase();
  const blob = `${b} ${n}`;
  if (b === 'antigravity' || /\bantigravity\b|\bagy\b/.test(blob)) return 'antigravity';
  if (b === 'claude' || /\bclaude\b/.test(blob)) return 'claude';
  if (b === 'codex' || /\bcodex\b/.test(blob)) return 'codex';
  if (b === 'cursor' || /\bcursor\b/.test(blob)) return 'cursor';
  if (b === 'gemini' || /\bgemini\b/.test(blob)) return 'gemini';
  if (b === 'grok' || /\bgrok\b/.test(blob)) return 'grok';
  return b || '';
}

function createEmptyTeamRosterSummary() {
  return {
    total: 0,
    working: 0,
    thinking: 0,
    waiting: 0,
    done: 0,
    idle: 0,
    error: 0,
    activeCount: 0,
  };
}

module.exports = {
  SAFE_SESSION_ID_RE,
  TRANSCRIPT_TAIL_BYTES,
  FULL_TRANSCRIPT_TAIL_BYTES,
  PLAN_TRUNCATED_RE,
  CACHE_MAX_ENTRIES,
  TRANSCRIPT_CACHE_MAX,
  BG_TASK_START_RE,
  BG_TASK_FINISH_RE,
  BG_TASK_DESC_RE,
  BG_TASK_TIMER_RE,
  BG_TASK_SENDER_RE,
  BG_STILL_RUNNING_RE,
  BG_ALL_STOPPED_RE,
  BG_EXIT_CODE_RE,
  STATE_MARKER_RE,
  VALID_STATE_MARKERS,
  STALE_ERROR_DISPLAY_MS,
  WAIT_RECEIPT_RE,
  WAIT_EMPTY_BODY_RE,
  WAIT_LABEL_PREFIX_RE,
  WAIT_CONFIRM_RE,
  HANDOFF_TO_LEAD_RE,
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
  formatEffortZh,
  formatLiveModelLabel,
  normalizeActionStatus,
  formatLineRange,
  inspectSubagentOrWorkflowMeta,
  summarizeMcpName,
  summarizeToolAction,
  resolveTranscriptPath,
  readTailText,
  hydrateTruncatedPlansFromFullTranscript,
  readAntigravityTranscriptTail,
  isRunningStatus,
  isErrorStatus,
  parseStateMarker,
  stripReplyFormatting,
  stripWaitingNoise,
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
  BG_WAIT_INTERRUPTED_RE,
  USER_CANCELLED_RE,
  classifyErrorSeverity,
  normalizeBackendKey,
  createEmptyTeamRosterSummary,
};
