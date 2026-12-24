'use strict';
/**
 * Main entrypoint for aionui-bridge-plugin.
 * Exposes createPlugin(hostCtx) for host integration (e.g. ClaudeBridge)
 * while also working completely standalone via bin/plugin-server.js.
 */
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('./manifest.json');
const hostBridge = require('./server/host-bridge');

function defaultReadJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) { resolve({ __tooLarge: true }); return; }
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function defaultSendJson(res, status, obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function createPlugin(initialHostCtx = {}) {
  hostBridge.setHostContext(initialHostCtx);

  const timers = new Set();

  function ctx() {
    return hostBridge.getHostContext();
  }

  function readJsonBody(req, maxBytes) {
    const c = ctx();
    return typeof c.readJsonBody === 'function' ? c.readJsonBody(req, maxBytes) : defaultReadJsonBody(req, maxBytes);
  }

  function sendJson(res, status, obj) {
    const c = ctx();
    return typeof c.sendJson === 'function' ? c.sendJson(res, status, obj) : defaultSendJson(res, status, obj);
  }

  function updateHostContext(nextCtx) {
    hostBridge.setHostContext(nextCtx);
  }

  function getMediaPatch() {
    return require('./server/aionui-media-patch');
  }

  function getRemoteAccess() {
    return require('./server/aionui-remote-access');
  }

  function getTeamRolesEngine() {
    return require('./server/team-roles-engine');
  }

  function getTeamRolesAdapter() {
    return require('./server/team-roles-aionui-adapter');
  }

  function getTeamRolesFacade() {
    return require('./server/aionui-team-roles');
  }

  function getLiveActivityReader() {
    return require('./server/live-activity-reader');
  }

  function getLiveEventsHub() {
    return require('./server/live-events-hub').getDefaultHub();
  }

  function getModelRouting() {
    return require('./server/model-routing-engine');
  }

  function getDbSlim() {
    return require('./server/aionui-db-slim');
  }

  function getSideQuestion() {
    return require('./server/side-question-engine');
  }

  function notifyTeamRolesChanged() {
    try { getLiveEventsHub().notifyTeamRolesChanged(); } catch { /* ignore */ }
  }

  function notifyModelsUpdated(info) {
    try { getLiveEventsHub().broadcastEvent('models-updated', info); } catch { /* ignore */ }
  }

  function getPublicAssetPath(fileName) {
    const safe = path.basename(String(fileName || ''));
    if (!safe) return '';
    const full = path.join(__dirname, 'public', safe);
    return fs.existsSync(full) ? full : '';
  }

  function getAcpStatusExtra() {
    let aionuiPatch = null;
    try {
      const patch = getMediaPatch();
      aionuiPatch = {
        ...patch.getPatchStatus(),
        guard: patch.getPatchGuardState(),
        logonTask: patch.getLogonGuardTaskStatus({ nonBlocking: true }),
      };
    } catch { /* ignore */ }
    let aionuiRemote = null;
    try {
      aionuiRemote = getRemoteAccess().getStatus(hostBridge.getVpsContext(), { nonBlocking: true });
    } catch { /* ignore */ }
    return { aionuiPatch, aionuiRemote };
  }

  function getProxyHooks() {
    return {
      teamRoles: getTeamRolesFacade(),
      teamRolesEngine: getTeamRolesEngine(),
      modelRouting: getModelRouting(),
      checkTeamMessageTargetBlocked: (args) => getTeamRolesEngine().checkTeamMessageTargetBlocked(args),
    };
  }

  async function handleTeamRolesApi(req, res, subPath, { setCors } = {}) {
    const applyCors = typeof setCors === 'function' ? setCors : () => {};
    try {
      const teamRoles = getTeamRolesEngine();
      const c = ctx();
      if (req.method === 'GET' && subPath === '/state') {
        applyCors();
        sendJson(res, 200, teamRoles.getState());
        return true;
      }
      if (req.method === 'GET' && subPath === '/summary') {
        applyCors();
        sendJson(res, 200, teamRoles.getSummary());
        return true;
      }
      if (req.method === 'GET' && subPath === '/session-health') {
        applyCors();
        sendJson(res, 200, await teamRoles.readAionUiSessionHealthAsync());
        return true;
      }
      if (req.method === 'GET' && subPath === '/efficiency') {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const teamId = String(reqUrl.searchParams.get('teamId') || '').trim();
        const conversationId = String(reqUrl.searchParams.get('conversationId') || '').trim();
        applyCors();
        sendJson(res, 200, teamRoles.readConversationEfficiency({ teamId, conversationId }));
        return true;
      }
      if (req.method === 'GET' && subPath === '/activity') {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const teamId = String(reqUrl.searchParams.get('teamId') || '').trim();
        const conversationId = String(reqUrl.searchParams.get('conversationId') || '').trim();
        const uiBusyRaw = String(reqUrl.searchParams.get('uiBusy') || '').trim().toLowerCase();
        const uiBusy = (uiBusyRaw === '1' || uiBusyRaw === 'true')
          ? true
          : ((uiBusyRaw === '0' || uiBusyRaw === 'false') ? false : null);
        applyCors();
        sendJson(res, 200, getLiveActivityReader().readConversationLiveActivity({ teamId, conversationId, uiBusy, useGeneratingLog: true }));
        return true;
      }
      if (req.method === 'GET' && subPath === '/events') {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const teamId = String(reqUrl.searchParams.get('teamId') || '').trim();
        const conversationId = String(reqUrl.searchParams.get('conversationId') || '').trim();
        const uiBusyRaw = String(reqUrl.searchParams.get('uiBusy') || '').trim().toLowerCase();
        const uiBusy = (uiBusyRaw === '1' || uiBusyRaw === 'true')
          ? true
          : ((uiBusyRaw === '0' || uiBusyRaw === 'false') ? false : null);
        getLiveEventsHub().subscribe(req, res, { teamId, conversationId, uiBusy, applyCors });
        return true;
      }
      if (req.method === 'POST' && subPath === '/events/busy') {
        const body = await readJsonBody(req, 16 * 1024);
        if (body && body.__tooLarge) {
          applyCors();
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return true;
        }
        let out = { ok: true, updated: 0 };
        try {
          const hub = getLiveEventsHub();
          if (hub && typeof hub.updateClientBusy === 'function') {
            out = hub.updateClientBusy(body && typeof body === 'object' ? body : {});
          }
        } catch {
          out = { ok: true, updated: 0 };
        }
        applyCors();
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'GET' && subPath === '/db-slim/preview') {
        applyCors();
        sendJson(res, 200, await getDbSlim().inspectAionUiDbSlimAsync());
        return true;
      }
      if (req.method === 'POST' && subPath === '/db-slim/run') {
        const body = await readJsonBody(req, 64 * 1024);
        const out = await getDbSlim().runAionUiDbSlimAsync({
          allowRestart: Boolean(body && body.allowRestart),
          force: Boolean(body && body.force),
          keepRecentPerConv: body && body.keepRecentPerConv !== undefined ? Number(body.keepRecentPerConv) : undefined,
        });
        if (out && out.ok && typeof teamRoles.invalidateSessionHealthCache === 'function') {
          teamRoles.invalidateSessionHealthCache();
        }
        applyCors();
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/team') {
        const body = await readJsonBody(req, 512 * 1024);
        const out = teamRoles.saveTeamConfig(body, { syncLocalHooks: true });
        if (out && out.ok !== false) notifyTeamRolesChanged();
        applyCors();
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/conversation') {
        const body = await readJsonBody(req, 512 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.saveConversationConfig(body, { syncLocalHooks: true }));
        return true;
      }
      if (req.method === 'POST' && subPath === '/global') {
        const body = await readJsonBody(req, 512 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.saveGlobalConfig(body, { syncLocalHooks: true }));
        return true;
      }
      if (req.method === 'POST' && subPath === '/bind-draft') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.bindPendingDraft(body, { syncLocalHooks: true }));
        return true;
      }
      if (req.method === 'POST' && subPath === '/test-cold-start') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.testColdStart(body));
        return true;
      }
      if (req.method === 'POST' && subPath === '/project') {
        const body = await readJsonBody(req, 512 * 1024);
        const out = teamRoles.saveProjectConfig(body, { syncLocalHooks: true });
        if (out && out.ok !== false) notifyTeamRolesChanged();
        applyCors();
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/project/delete') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.deleteProjectConfig(body));
        return true;
      }
      if (req.method === 'POST' && subPath === '/project/auto-group') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.bootstrapProjectsFromSnapshot(body));
        return true;
      }
      if (req.method === 'POST' && subPath === '/project/handover') {
        const body = await readJsonBody(req, 512 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.recordTeamHandover(body, { syncLocalHooks: true }));
        return true;
      }
      if (req.method === 'POST' && subPath === '/team/swap-leader') {
        const body = await readJsonBody(req, 128 * 1024);
        const out = teamRoles.swapTeamLeaderInPlace(body, { syncLocalHooks: true });
        if (out && out.ok) notifyTeamRolesChanged();
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/agent/rename') {
        const body = await readJsonBody(req, 64 * 1024);
        const out = teamRoles.renameAgentInPlace(body, { syncLocalHooks: true });
        if (out && out.ok) notifyTeamRolesChanged();
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/division-preset/save') {
        const body = await readJsonBody(req, 256 * 1024);
        const out = teamRoles.saveDivisionPreset(body, { syncLocalHooks: true });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/division-preset/delete') {
        const body = await readJsonBody(req, 64 * 1024);
        const out = teamRoles.deleteDivisionPreset(body, { syncLocalHooks: true });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/division-preset/default') {
        const body = await readJsonBody(req, 64 * 1024);
        const out = teamRoles.setDefaultDivisionPreset(body, { syncLocalHooks: true });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'GET' && subPath === '/routing/state') {
        const routing = getModelRouting();
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const wantRefresh = reqUrl.searchParams.get('refresh') === '1' || reqUrl.searchParams.get('force') === '1';
        if (wantRefresh && c.aiToolLimits && typeof c.aiToolLimits.fetchAllToolLimits === 'function') {
          try {
            await c.aiToolLimits.fetchAllToolLimits(
              {
                claudeUsage: c.claudeUsage,
                vpsWizard: c.vpsWizard,
                getChatsRoot: () => (c.claudeChatsMount && typeof c.claudeChatsMount.getChatsRoot === 'function' ? c.claudeChatsMount.getChatsRoot() : ''),
              },
              { force: true },
            );
          } catch { /* keep returning best available quota */ }
        }
        const state = teamRoles.getState();
        const quota = routing.extractFourPoolQuota();
        const tel = routing.loadTelemetry();
        applyCors();
        sendJson(res, 200, {
          ok: true,
          modelRouting: routing.normalizeModelRoutingConfig(state.config && state.config.modelRouting),
          quota,
          stats: tel.stats,
          adjustments: tel.adjustments,
          suggestions: tel.suggestions,
          pendingSwitches: routing.listPendingSwitches(),
        });
        return true;
      }
      if (req.method === 'GET' && subPath === '/models/sync-state') {
        if (typeof c.getVpsAutoSync !== 'function') {
          applyCors();
          sendJson(res, 200, { ok: true, supported: false, reason: 'vps_host_required' });
          return true;
        }
        const autoSync = c.getVpsAutoSync();
        applyCors();
        sendJson(res, 200, autoSync.getStatus());
        return true;
      }
      if (req.method === 'POST' && subPath === '/models/sync') {
        if (typeof c.getVpsAutoSync !== 'function') {
          applyCors();
          sendJson(res, 503, { ok: false, error: 'vps_host_required' });
          return true;
        }
        const body = await readJsonBody(req, 64 * 1024);
        const autoSync = c.getVpsAutoSync({ onModelsUpdated: notifyModelsUpdated });
        const out = await autoSync.checkAndSyncNow({
          force: !(body && body.force === false),
          allowUpgrade: !(body && body.allowUpgrade === false),
        });
        applyCors();
        sendJson(res, out && out.ok !== false ? 200 : 500, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/config') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 256 * 1024);
        const cfgObj = teamRoles.loadConfig();
        const incoming = body && (body.modelRouting || body);
        cfgObj.modelRouting = routing.mergeModelRoutingConfig(cfgObj.modelRouting, incoming);
        const savedCfg = teamRoles.saveConfig(cfgObj);
        const sync = teamRoles.syncRulesToTargets(savedCfg, { syncLocalHooks: true });
        applyCors();
        sendJson(res, 200, { ok: true, modelRouting: savedCfg.modelRouting, config: savedCfg, sync });
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/switch') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const b = body && typeof body === 'object' ? body : {};
        const state = teamRoles.getState();
        const mr = routing.normalizeModelRoutingConfig(state.config && state.config.modelRouting);
        const snapTeams = (state.snapshot && Array.isArray(state.snapshot.teams)) ? state.snapshot.teams : [];
        const snapConvs = (state.snapshot && Array.isArray(state.snapshot.conversations)) ? state.snapshot.conversations : [];
        const resolvedTarget = routing.resolveRoutingSwitchTarget({ snapTeams, snapConvs, body: b });
        if (!resolvedTarget.ok) {
          applyCors();
          sendJson(res, resolvedTarget.status || 400, resolvedTarget);
          return true;
        }
        const { teamObj, targetMem, targetConv, assistRaw, agentKind, matchedTarget } = resolvedTarget;
        const quota = routing.extractFourPoolQuota();
        const solved = routing.resolveTaskRoute({
          routingConfig: mr,
          targetAgentKind: agentKind,
          text: String(b.text || ''),
          domainId: String(b.domain || b.domainId || ''),
          tier: String(b.tier || ''),
          explicitModel: String(b.model || ''),
          explicitEffort: String(b.effort || ''),
          quota,
          isTempWorker: Boolean(b.isTempWorker),
        });
        const sw = routing.enqueueMemberSwitch({
          teamId: teamObj ? teamObj.id : String(b.teamId || b.team_id || ''),
          slotId: targetMem ? targetMem.slotId : String(b.slotId || b.slot_id || ''),
          conversationId: (targetMem && targetMem.conversationId) || (targetConv && targetConv.id) || String(b.conversationId || b.conversation_id || ''),
          assistantId: assistRaw,
          agentKind: solved.agentKind,
          domainId: solved.domainId,
          tier: solved.tier,
          model: solved.model,
          effort: solved.effort,
          reason: String(b.reason || solved.reason || ''),
        });
        try { getLiveEventsHub().notifyPendingSwitches(); } catch { /* ignore */ }
        applyCors();
        sendJson(res, 200, { ok: true, resolved: solved, matchedTarget, switchEntry: sw, quota });
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/feedback') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const out = routing.recordTaskOutcome(body, {
          onSaveRoutingConfig: (nextRouting) => {
            const cfgObj = teamRoles.loadConfig();
            cfgObj.modelRouting = nextRouting;
            teamRoles.saveConfig(cfgObj);
          },
        });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/suggestion/apply') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const out = routing.applySuggestion(body && body.id, {
          onSaveRoutingConfig: (nextRouting) => {
            const cfgObj = teamRoles.loadConfig();
            cfgObj.modelRouting = nextRouting;
            teamRoles.saveConfig(cfgObj);
          },
        });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/suggestion/dismiss') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const out = routing.dismissSuggestion(body && body.id);
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/adjustment/revert') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const out = routing.revertAdjustment(body && body.id, {
          onSaveRoutingConfig: (nextRouting) => {
            const cfgObj = teamRoles.loadConfig();
            cfgObj.modelRouting = nextRouting;
            teamRoles.saveConfig(cfgObj);
          },
        });
        applyCors();
        sendJson(res, out && out.ok ? 200 : 400, out);
        return true;
      }
      if (req.method === 'GET' && subPath === '/routing/pending-switches') {
        const routing = getModelRouting();
        applyCors();
        sendJson(res, 200, { ok: true, items: routing.listPendingSwitches() });
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/pending-switches/ack') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 64 * 1024);
        const ids = (body && Array.isArray(body.ids)) ? body.ids : (body && body.id ? [body.id] : []);
        const ackRes = routing.ackPendingSwitches(ids);
        try { getLiveEventsHub().notifyPendingSwitches(); } catch { /* ignore */ }
        applyCors();
        sendJson(res, 200, ackRes);
        return true;
      }
      if (req.method === 'POST' && subPath === '/routing/team-action') {
        const routing = getModelRouting();
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, { ok: true, action: routing.enqueueTeamAction(body) });
        return true;
      }
      if (req.method === 'POST' && subPath === '/item/archive') {
        const body = await readJsonBody(req, 128 * 1024);
        const out = teamRoles.setItemArchiveState(body);
        if (out && out.ok !== false) notifyTeamRolesChanged();
        applyCors();
        sendJson(res, 200, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/item/pin') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.setItemPinState(body));
        return true;
      }
      if (req.method === 'POST' && subPath === '/item/move') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.moveItemToProject(body));
        return true;
      }
      if (req.method === 'POST' && subPath === '/item/cleanup') {
        const body = await readJsonBody(req, 128 * 1024);
        applyCors();
        sendJson(res, 200, teamRoles.cleanupDeletedItem(body));
        return true;
      }
      if (req.method === 'GET' && subPath === '/search') {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const q = String(reqUrl.searchParams.get('q') || '').trim();
        const scope = String(reqUrl.searchParams.get('scope') || 'all').trim();
        const projectId = String(reqUrl.searchParams.get('projectId') || '').trim();
        const limit = Number(reqUrl.searchParams.get('limit') || 30);
        applyCors();
        sendJson(res, 200, teamRoles.searchDialogs({ q, scope, projectId, limit }));
        return true;
      }
      if (req.method === 'POST' && subPath === '/interject') {
        const body = await readJsonBody(req, 64 * 1024);
        if (body && body.__tooLarge) {
          applyCors();
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return true;
        }
        const out = getSideQuestion().startInterject(body);
        applyCors();
        sendJson(res, out && out.ok ? 200 : (out && out.error === 'INVALID_QUESTION' ? 400 : 500), out);
        return true;
      }
      if (req.method === 'GET' && subPath === '/interject/status') {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const jobId = String(reqUrl.searchParams.get('jobId') || '').trim();
        const out = getSideQuestion().getInterjectStatus(jobId);
        applyCors();
        sendJson(res, out && out.ok ? 200 : 404, out);
        return true;
      }
      if (req.method === 'POST' && subPath === '/interject/cancel') {
        const body = await readJsonBody(req, 64 * 1024);
        if (body && body.__tooLarge) {
          applyCors();
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return true;
        }
        applyCors();
        sendJson(res, 200, getSideQuestion().cancelInterject(body && body.jobId));
        return true;
      }
      if (req.method === 'POST' && subPath === '/compact-handoff') {
        const body = await readJsonBody(req, 64 * 1024);
        if (body && body.__tooLarge) {
          applyCors();
          sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
          return true;
        }
        const out = getSideQuestion().buildCompactHandoffSummary(body && typeof body === 'object' ? body : {});
        applyCors();
        sendJson(res, out && out.ok !== false ? 200 : 400, out);
        return true;
      }
      applyCors();
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
      return true;
    } catch (e) {
      applyCors();
      sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      return true;
    }
  }

  async function handleMediaPatchApi(req, res, pathname, u) {
    try {
      const patch = getMediaPatch();
      const c = ctx();
      const logFn = typeof c.log === 'function' ? c.log : () => {};
      if (req.method === 'GET' && pathname === '/api/acp/aionui-media-patch/status') {
        const waitLogon = Boolean(u && u.searchParams && u.searchParams.get('waitLogon') === '1');
        const logonP = patch.refreshLogonGuardTaskStatusAsync().catch(() => {});
        await Promise.all([
          patch.refreshAionUiProcessRunningAsync().catch(() => {}),
          waitLogon ? logonP : Promise.race([logonP, new Promise((r) => setTimeout(r, 120))]),
        ]);
        sendJson(res, 200, {
          ...patch.getPatchStatus(),
          guard: patch.getPatchGuardState(),
          logonTask: patch.getLogonGuardTaskStatus({ nonBlocking: true }),
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-media-patch/check') {
        const guard = patch.startAionUiPatchGuard({ log: logFn });
        sendJson(res, 200, await guard.checkNow('api'));
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-media-patch/features') {
        const body = await readJsonBody(req);
        const rawFeat = body && body.features && typeof body.features === 'object' ? body.features : {};
        hostBridge.saveUiPrefs({ aionuiPatchFeatures: rawFeat });
        const logonP = patch.refreshLogonGuardTaskStatusAsync().catch(() => {});
        await Promise.all([
          patch.refreshAionUiProcessRunningAsync().catch(() => {}),
          Promise.race([logonP, new Promise((r) => setTimeout(r, 120))]),
        ]);
        sendJson(res, 200, {
          ...patch.getPatchStatus(),
          guard: patch.getPatchGuardState(),
          logonTask: patch.getLogonGuardTaskStatus({ nonBlocking: true }),
        });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-media-patch/install') {
        const body = await readJsonBody(req);
        const allowRestart = !!(body && body.allowRestart);
        const hasFeatures = !!(body && body.features && typeof body.features === 'object');
        if (hasFeatures) {
          hostBridge.saveUiPrefs({ aionuiPatchFeatures: body.features });
        }
        const rawDelay = Number(body && body.delayMs);
        const delayMs = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.min(30000, Math.floor(rawDelay)) : 0;
        if (delayMs > 0) {
          const logFile = path.join(hostBridge.resolveDataHome(), 'aionui-quota-patch-apply.log');
          const t = setTimeout(() => {
            timers.delete(t);
            patch.installPatch({ allowRestart, ...(hasFeatures ? { features: body.features } : {}) }).then((r) => {
              try {
                fs.mkdirSync(path.dirname(logFile), { recursive: true });
                fs.writeFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...r }, null, 2), 'utf8');
              } catch { /* ignore */ }
            }).catch((err) => {
              try {
                fs.mkdirSync(path.dirname(logFile), { recursive: true });
                fs.writeFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ok: false, error: err && err.message ? err.message : String(err) }, null, 2), 'utf8');
              } catch { /* ignore */ }
            });
          }, delayMs);
          timers.add(t);
          if (typeof t.unref === 'function') t.unref();
          sendJson(res, 202, { ok: true, scheduled: true, delayMs, allowRestart });
          return true;
        }
        const out = await patch.installPatch({ allowRestart, ...(hasFeatures ? { features: body.features } : {}) });
        sendJson(res, 200, { ...out, status: patch.getPatchStatus() });
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-media-patch/register-guard') {
        sendJson(res, 200, patch.registerLogonGuardTask());
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-media-patch/uninstall') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await patch.uninstallPatch({ allowRestart: !!(body && body.allowRestart) }));
        return true;
      }
      return false;
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      return true;
    }
  }

  async function handleRemoteAccessApi(req, res, pathname, u) {
    try {
      const remote = getRemoteAccess();
      const rCtx = hostBridge.getVpsContext();
      if (req.method === 'GET' && pathname === '/api/acp/aionui-remote/status') {
        const refreshTask = typeof remote.refreshExternalTaskStatusAsync === 'function'
          ? remote.refreshExternalTaskStatusAsync().catch(() => {})
          : Promise.resolve();
        if (u && u.searchParams.get('probe') === '1') {
          await Promise.all([remote.probeRemoteStatus(rCtx), refreshTask]);
          sendJson(res, 200, remote.getStatus(rCtx));
        } else {
          await Promise.race([refreshTask, new Promise((r) => setTimeout(r, 120))]);
          sendJson(res, 200, remote.getStatus(rCtx, { nonBlocking: true }));
        }
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-remote/setup') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await remote.setupRemote(rCtx, body || {}));
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-remote/toggle') {
        const body = await readJsonBody(req);
        sendJson(res, 200, await remote.setEnabled(rCtx, body || {}));
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-remote/rotate-cert') {
        sendJson(res, 200, await remote.rotateClientCert(rCtx));
        return true;
      }
      if (req.method === 'GET' && pathname === '/api/acp/aionui-remote/download') {
        const variant = String((u && u.searchParams.get('variant')) || 'modern').trim().toLowerCase();
        const info = remote.getP12FilePath(rCtx, variant);
        if (!info.ok || !info.exists) {
          sendJson(res, 404, { ok: false, error: '尚未生成客户端 .p12 证书，请先执行一次一键部署或轮换证书' });
          return true;
        }
        const buf = fs.readFileSync(info.filePath);
        res.writeHead(200, {
          'Content-Type': 'application/x-pkcs12',
          'Content-Length': buf.length,
          'Content-Disposition': `attachment; filename="${info.filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return true;
      }
      if (req.method === 'POST' && pathname === '/api/acp/aionui-remote/audit') {
        sendJson(res, 200, await remote.runLeakAudit(rCtx));
        return true;
      }
      return false;
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      return true;
    }
  }

  function startBootHooks({ skipBootTunnels = false, disablePatchGuard = false, log = () => {} } = {}) {
    const tFastWarm = setTimeout(() => {
      timers.delete(tFastWarm);
      try {
        const patch = getMediaPatch();
        if (typeof patch.refreshAionUiProcessRunningAsync === 'function') {
          patch.refreshAionUiProcessRunningAsync().catch(() => {});
        }
        if (typeof patch.refreshLogonGuardTaskStatusAsync === 'function') {
          patch.refreshLogonGuardTaskStatusAsync().catch(() => {});
        }
      } catch { /* ignore */ }
      try {
        const remote = getRemoteAccess();
        if (typeof remote.refreshExternalTaskStatusAsync === 'function') {
          remote.refreshExternalTaskStatusAsync().catch(() => {});
        }
      } catch { /* ignore */ }
    }, 50);
    timers.add(tFastWarm);
    if (typeof tFastWarm.unref === 'function') tFastWarm.unref();

    const tWarm = setTimeout(() => {
      timers.delete(tWarm);
      try {
        const adapter = getTeamRolesAdapter();
        if (typeof adapter.getCachedSessionHealth === 'function') {
          adapter.getCachedSessionHealth({ limit: 3 });
        }
      } catch { /* ignore */ }
      if (!skipBootTunnels && !disablePatchGuard) {
        try {
          const tr = getTeamRolesEngine();
          tr.syncRulesToTargets(tr.loadConfig(), { syncLocalHooks: true });
        } catch { /* ignore */ }
      }
    }, 3000);
    timers.add(tWarm);
    if (typeof tWarm.unref === 'function') tWarm.unref();

    if (!skipBootTunnels && !disablePatchGuard) {
      const tGuard = setTimeout(() => {
        timers.delete(tGuard);
        try { getMediaPatch().startAionUiPatchGuard({ log }); } catch { /* ignore */ }
      }, 6000);
      timers.add(tGuard);
      if (typeof tGuard.unref === 'function') tGuard.unref();
    }

    if (!skipBootTunnels) {
      const tRemote = setTimeout(() => {
        timers.delete(tRemote);
        try {
          const rCtx = hostBridge.getVpsContext();
          if (rCtx.vpsWizard && rCtx.sshExec) {
            getRemoteAccess().resumeIfEnabled(rCtx).catch(() => {});
          }
        } catch { /* ignore */ }
      }, 8500);
      timers.add(tRemote);
      if (typeof tRemote.unref === 'function') tRemote.unref();
    }
  }

  function stopShutdownHooks() {
    for (const t of timers) {
      try { clearTimeout(t); } catch { /* ignore */ }
    }
    timers.clear();
    try {
      const mediaPatch = getMediaPatch();
      if (mediaPatch && typeof mediaPatch.stopAionUiPatchGuard === 'function') {
        mediaPatch.stopAionUiPatchGuard();
      }
    } catch { /* ignore */ }
    try {
      const hub = getLiveEventsHub();
      if (hub && typeof hub.closeAll === 'function') hub.closeAll();
    } catch { /* ignore */ }
    try {
      const sq = getSideQuestion();
      if (sq && typeof sq.shutdown === 'function') sq.shutdown();
    } catch { /* ignore */ }
  }

  return {
    id: manifest.id,
    version: manifest.version,
    manifest,
    updateHostContext,
    handleTeamRolesApi,
    handleMediaPatchApi,
    handleRemoteAccessApi,
    getAcpStatusExtra,
    getProxyHooks,
    notifyTeamRolesChanged,
    notifyModelsUpdated,
    getPublicAssetPath,
    getPatchStatus: () => getMediaPatch().getPatchStatus(),
    installPatch: (opts) => getMediaPatch().installPatch(opts),
    uninstallPatch: (opts) => getMediaPatch().uninstallPatch(opts),
    startBootHooks,
    stopShutdownHooks,
    get modules() {
      return {
        mediaPatch: getMediaPatch(),
        remoteAccess: getRemoteAccess(),
        teamRolesFacade: getTeamRolesFacade(),
        teamRolesEngine: getTeamRolesEngine(),
        teamRolesAdapter: getTeamRolesAdapter(),
        liveActivityReader: getLiveActivityReader(),
        liveEventsHub: getLiveEventsHub(),
        dbSlim: getDbSlim(),
        generatingLog: require('./server/aionui-generating-log'),
        sideQuestion: getSideQuestion(),
        modelRouting: getModelRouting(),
      };
    },
  };
}

module.exports = {
  manifest,
  createPlugin,
};
