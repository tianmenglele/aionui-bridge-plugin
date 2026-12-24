'use strict';
/**
 * 云桥台内置「多端规则与守卫管理」公共弹窗组件（Obsidian Cobalt 统一主题）。
 * 暴露 window.ClaudeBridgeRulesModal = { open, fetchSummary }。
 * 零外部依赖、零预设偏见、绝不触发禁用词。
 */
(function (global) {
  if (typeof window === 'undefined' || global.ClaudeBridgeRulesModal) return;

  var RULES_UI = [
    { id: 'zh', label: '简体中文', desc: '回答、文档与说明默认使用简体中文' },
    { id: 'report', label: '每轮汇报', desc: '先说结论再给依据，区分实测与推断' },
    { id: 'step', label: '做一步说一步', desc: '关键节点同步进度，不沉默连调' },
    { id: 'mcp', label: 'MCP 优先自修', desc: '有工具先用并实测，故障先排查再切换' },
    { id: 'backup', label: '改前先备份', desc: '修改关键配置或既有文件前保留可回退备份' },
    { id: 'nogit', label: '拦 git 提交', desc: '未经明确要求，禁止自动执行 git commit' },
    { id: 'lock', label: '文件保护锁', desc: '禁止直接修改下方清单中列出的文件' },
    { id: 'fast_pace', label: '高效节拍', desc: '双池并行、轻单 3 项快车道、强制并发子代理（≥3 文件或 ≥2 路独立任务必须用子代理）与锁外临时分身，减少串行空等' },
  ];

  var openSeq = 0;

  var st = {
    loading: false,
    saving: false,
    rules: ['zh', 'report'],
    protectedFiles: [],
    inputPrefs: { followUpMode: 'queue', sendKey: 'enter' },
    directories: {},
    customPresets: [],
    snapshotTeams: [],
    summary: null,
    coldCwd: '',
    coldResult: null,
    maintainUrl: '',
    statusMsg: '',
    statusTone: 'info',
    onSaved: null,
  };

  function forEachNode(list, fn) {
    if (!list) return;
    for (var i = 0; i < list.length; i += 1) fn(list[i], i);
  }

  function isInt(n) {
    return typeof n === 'number' && isFinite(n) && Math.floor(n) === n;
  }

  function normalizeInputPrefs(raw) {
    var src = raw && typeof raw === 'object' ? raw : {};
    return {
      followUpMode: src.followUpMode === 'smart' ? 'smart' : (src.followUpMode === 'immediate' ? 'immediate' : 'queue'),
      sendKey: src.sendKey === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
    };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function ensureStyle() {
    if (document.getElementById('cbRulesModalStyle')) return;
    var s = document.createElement('style');
    s.id = 'cbRulesModalStyle';
    s.textContent = [
      '#cbRulesDlg{padding:0;border:1px solid #3c3c3c;border-radius:8px;background:#272727;color:#ececec;width:min(760px,calc(100vw - 28px));max-height:calc(100vh - 36px);box-shadow:0 10px 32px rgba(0,0,0,.55);overflow:hidden;margin:auto;font:13px/1.45 "Microsoft YaHei UI",system-ui,sans-serif}',
      '#cbRulesDlg[open]{display:flex;flex-direction:column}',
      '#cbRulesDlg::backdrop{background:rgba(0,0,0,.6);backdrop-filter:none}',
      '#cbRulesDlg .cbrm-hd{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid rgba(255,255,255,.07);background:#272727}',
      '#cbRulesDlg .cbrm-hd h2{margin:0;font-size:15px;font-weight:600;color:#ececec}',
      '#cbRulesDlg .cbrm-hd p{margin:2px 0 0;font-size:11.5px;color:#a3a3a3}',
      '#cbRulesDlg .cbrm-x{appearance:none;border:1px solid #404040;background:#333333;color:#a3a3a3;border-radius:4px;width:28px;height:28px;cursor:pointer;font-size:14px}',
      '#cbRulesDlg .cbrm-x:hover{color:#fff;background:#3b3b3b}',
      '#cbRulesDlg .cbrm-body{padding:14px 16px;overflow:auto;display:grid;gap:12px;flex:1;min-height:0;background:#1f1f1f}',
      '#cbRulesDlg .cbrm-sec{border:1px solid rgba(255,255,255,.07);border-radius:6px;padding:11px 13px;background:#272727;display:grid;gap:8px}',
      '#cbRulesDlg .cbrm-sec-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '#cbRulesDlg .cbrm-sec-title{font-size:12.5px;font-weight:600;color:#ececec}',
      '#cbRulesDlg .cbrm-acts{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '#cbRulesDlg .cbrm-btn{appearance:none;border:1px solid #404040;background:#333333;color:#ececec;border-radius:4px;padding:5px 10px;font:400 11.5px "Microsoft YaHei UI",system-ui,sans-serif;cursor:pointer}',
      '#cbRulesDlg .cbrm-btn:hover:not(:disabled){background:#3b3b3b;border-color:#4a4a4a}',
      '#cbRulesDlg .cbrm-btn.pri{background:#2b6fc2;border-color:#2b6fc2;color:#fff;font-weight:500;padding:6px 13px;font-size:12px}',
      '#cbRulesDlg .cbrm-btn.pri:hover:not(:disabled){background:#3479cf;border-color:#3479cf}',
      '#cbRulesDlg .cbrm-btn.on{background:rgba(74,158,255,.16);border-color:rgba(74,158,255,.5);color:#fff}',
      '#cbRulesDlg .cbrm-btn.sm{padding:3.5px 8px;font-size:11px}',
      '#cbRulesDlg .cbrm-btn:disabled{opacity:.5;cursor:not-allowed}',
      '#cbRulesDlg .cbrm-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}',
      '@media(max-width:640px){#cbRulesDlg .cbrm-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '#cbRulesDlg .cbrm-tile{display:flex;flex-direction:column;gap:2px;padding:7px 9px;border-radius:4px;border:1px solid rgba(255,255,255,.07);background:#222222;color:#a3a3a3;text-align:left;cursor:pointer;transition:border-color .14s,background .14s}',
      '#cbRulesDlg .cbrm-tile:hover{border-color:rgba(255,255,255,.18);background:#2b2b2b}',
      '#cbRulesDlg .cbrm-tile.on{background:rgba(74,158,255,.14);border-color:rgba(74,158,255,.5);color:#ececec}',
      '#cbRulesDlg .cbrm-tile b{font-size:12px;font-weight:600;color:#ececec}',
      '#cbRulesDlg .cbrm-tile span{font-size:10.5px;color:#7c7c7c;line-height:1.3}',
      '#cbRulesDlg .cbrm-tile.on span{color:#b8d4ff}',
      '#cbRulesDlg .cbrm-inp-row{display:flex;gap:7px;flex-wrap:wrap;align-items:center}',
      '#cbRulesDlg .cbrm-inp{flex:1;min-width:160px;padding:6px 9px;border-radius:4px;border:1px solid #353535;background:#1a1a1a;color:#ececec;font:12px ui-monospace,Consolas,monospace}',
      '#cbRulesDlg .cbrm-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '#cbRulesDlg .cbrm-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:4px;border:1px solid #3a3a3a;background:#222222;font-size:11.5px;color:#ececec}',
      '#cbRulesDlg .cbrm-chip button{border:none;background:transparent;color:#a3a3a3;cursor:pointer;padding:0 2px;font-size:12px}',
      '#cbRulesDlg .cbrm-chip button:hover{color:#e06c6c}',
      '#cbRulesDlg .cbrm-pills{display:flex;flex-wrap:wrap;gap:6px}',
      '#cbRulesDlg .cbrm-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:4px;border:1px solid rgba(255,255,255,.08);background:#222222;font-size:11px;color:#a3a3a3;text-decoration:none}',
      '#cbRulesDlg .cbrm-pill.ok{color:#6cc08b;border-color:rgba(108,192,139,.35);background:transparent}',
      '#cbRulesDlg .cbrm-pill.warn{color:#d9a441;border-color:rgba(217,164,65,.38);background:transparent}',
      '#cbRulesDlg .cbrm-pill.bad{color:#e06c6c;border-color:rgba(224,108,108,.38);background:transparent}',
      '#cbRulesDlg .cbrm-dir-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:4px;border:1px solid rgba(255,255,255,.07);background:#222222}',
      '#cbRulesDlg .cbrm-dir-path{font:11.5px ui-monospace,Consolas,monospace;color:#ececec;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '#cbRulesDlg .cbrm-mono{margin:0;padding:8px 10px;border-radius:4px;border:1px solid rgba(255,255,255,.07);background:#1b1b1b;font:11px/1.45 ui-monospace,Consolas,monospace;color:#d0d0d0;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow:auto}',
      '#cbRulesDlg .cbrm-team{padding:7px 9px;border-radius:4px;border:1px solid rgba(255,255,255,.07);background:#222222;display:grid;gap:4px}',
      '#cbRulesDlg .cbrm-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 16px;border-top:1px solid rgba(255,255,255,.07);background:#272727}',
      '#cbRulesDlg .cbrm-msg{font-size:11.5px;color:#a3a3a3}',
      '#cbRulesDlg .cbrm-msg.ok{color:#6cc08b}',
      '#cbRulesDlg .cbrm-msg.err{color:#e06c6c}',
    ].join('\n');
    document.head.appendChild(s);
  }

  function api(url, opts) {
    var src = opts && typeof opts === 'object' ? opts : {};
    var reqOpts = {};
    var k;
    for (k in src) {
      if (Object.prototype.hasOwnProperty.call(src, k)) reqOpts[k] = src[k];
    }
    var headers = { 'Content-Type': 'application/json' };
    if (src.headers && typeof src.headers === 'object') {
      for (k in src.headers) {
        if (Object.prototype.hasOwnProperty.call(src.headers, k)) headers[k] = src.headers[k];
      }
    }
    reqOpts.headers = headers;
    return fetch(url, reqOpts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || j.ok === false) throw new Error((j && j.error) || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  function ensureDialog() {
    ensureStyle();
    var dlg = document.getElementById('cbRulesDlg');
    if (dlg) return dlg;
    dlg = document.createElement('dialog');
    dlg.id = 'cbRulesDlg';
    dlg.setAttribute('aria-labelledby', 'cbRulesDlgTitle');
    document.body.appendChild(dlg);
    return dlg;
  }

  function toggleRule(id) {
    if (st.saving) return;
    var idx = st.rules.indexOf(id);
    if (idx >= 0) st.rules.splice(idx, 1);
    else st.rules.push(id);
    render();
  }

  function render(skipColdSync) {
    var dlg = ensureDialog();
    var prevLockInp = document.getElementById('cbrmLockInput');
    var prevDirInp = document.getElementById('cbrmDirInput');
    var prevColdInp = document.getElementById('cbrmColdInput');
    var prevBody = dlg.querySelector ? dlg.querySelector('.cbrm-body') : null;
    var prevLockVal = prevLockInp ? prevLockInp.value : '';
    var prevDirVal = prevDirInp ? prevDirInp.value : '';
    if (!skipColdSync && prevColdInp) st.coldCwd = prevColdInp.value;
    var prevScrollTop = prevBody ? prevBody.scrollTop : 0;
    var activeEl = document.activeElement;
    var prevFocusId = (activeEl && activeEl.id && dlg.contains && dlg.contains(activeEl)) ? activeEl.id : '';
    var sum = st.summary || {};
    var ruleTiles = RULES_UI.map(function (r) {
      var on = st.rules.indexOf(r.id) >= 0;
      return '<button type="button" class="cbrm-tile' + (on ? ' on' : '') + '" data-cbrm-rule="' + esc(r.id) + '">'
        + '<b>' + (on ? '✓ ' : '') + esc(r.label) + '</b>'
        + '<span>' + esc(r.desc) + '</span>'
        + '</button>';
    }).join('');

    var lockWarnHtml = !st.protectedFiles.length && st.rules.indexOf('lock') >= 0
      ? '<span class="cbrm-pill warn">已开启「文件保护锁」但暂未添加锁定路径（当前不会拦截任何文件）</span>'
      : '<span style="font-size:11.5px;color:#6d788d">暂未设置锁定路径（添加路径后自动勾选「文件保护锁」）</span>';
    var lockChips = st.protectedFiles.length
      ? st.protectedFiles.map(function (f, i) {
        return '<span class="cbrm-chip"><span>' + esc(f) + '</span><button type="button" data-cbrm-del-lock="' + i + '" aria-label="移除">✕</button></span>';
      }).join('')
      : lockWarnHtml;

    var dirKeys = Object.keys(st.directories || {});
    var dirHtml = dirKeys.length
      ? dirKeys.map(function (k) {
        var entry = st.directories[k] || {};
        var cnt = Array.isArray(entry.rules) ? entry.rules.length : 0;
        return '<div class="cbrm-dir-row">'
          + '<span class="cbrm-dir-path" title="' + esc(entry.path || k) + '">' + esc(entry.path || k) + '（已启 ' + cnt + '/' + RULES_UI.length + ' 条）</span>'
          + '<button type="button" class="cbrm-btn sm" data-cbrm-del-dir="' + esc(k) + '">移除覆盖</button>'
          + '</div>';
      }).join('')
      : '<span style="font-size:11.5px;color:#6d788d">暂无单目录覆盖，所有工作区均沿用上方全局默认规则。</span>';

    var teamHtml = st.snapshotTeams.length
      ? st.snapshotTeams.map(function (t) {
        var mText = (t.members || []).map(function (m) {
          return esc(m.name || m.assistantId) + '（' + esc(m.role || '正常') + '）';
        }).join(' · ') || '暂无成员';
        return '<div class="cbrm-team">'
          + '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">'
          + '<b style="font-size:12px;color:#eef2f8">' + esc(t.name || t.id) + '</b>'
          + '<span style="font-size:11px;color:#7e8ba3">' + esc(t.workspace || '未绑定工作区') + '</span>'
          + '</div>'
          + '<div style="font-size:11.5px;color:#9fb0c9">' + mText + '</div>'
          + '</div>';
      }).join('')
      : '<span style="font-size:11.5px;color:#6d788d">当前尚未检测到已绑定团队（可在 AionUi 团队顶栏为各成员细调分工角色与权限）。</span>';

    var sh = sum && sum.sessionHealth;
    var isStandalonePort = typeof location !== 'undefined' && location && String(location.port || '') === '3091';
    var maintainHref = st.maintainUrl ? st.maintainUrl : (!isStandalonePort ? '/maintain.html#aionSessionHealthPanel' : '');
    var healthPill = '';
    if (sh && sh.available) {
      var badTotal = (Number(sh.criticalCount) || 0) + (Number(sh.warnCount) || 0);
      if (badTotal > 0) {
        var hTone = Number(sh.criticalCount) > 0 ? 'bad' : 'warn';
        if (maintainHref) {
          healthPill = '<a class="cbrm-pill ' + hTone + '" href="' + esc(maintainHref) + '">会话体检：' + badTotal + ' 个偏大（最大 ' + esc(sh.topSizeMb) + ' MB）→ 去维护页</a>';
        } else {
          healthPill = '<span class="cbrm-pill ' + hTone + '">会话体检：' + badTotal + ' 个偏大（最大 ' + esc(sh.topSizeMb) + ' MB）</span>';
        }
      } else {
        if (maintainHref) {
          healthPill = '<a class="cbrm-pill ok" href="' + esc(maintainHref) + '">会话体检：正常（库 ' + esc(sh.dbFileMb) + ' MB）</a>';
        } else {
          healthPill = '<span class="cbrm-pill ok">会话体检：正常（库 ' + esc(sh.dbFileMb) + ' MB）</span>';
        }
      }
    }

    var guardPills = '<div class="cbrm-pills">'
      + '<span class="cbrm-pill' + (sum.guardExists ? ' ok' : '') + '">动态守卫：' + (sum.guardExists ? '已生成' : '待生成') + '</span>'
      + '<span class="cbrm-pill' + (sum.cursorHookReady ? ' ok' : '') + '">Cursor Hooks：' + (sum.cursorHookReady ? '已挂载' : '未挂载') + '</span>'
      + '<span class="cbrm-pill' + (sum.antigravityHookReady ? ' ok' : '') + '">Antigravity Hooks：' + (sum.antigravityHookReady ? '已挂载' : '未挂载') + '</span>'
      + '<span class="cbrm-pill' + (sum.aionUiConnected ? ' ok' : '') + '">AionUi 适配器：' + (sum.aionUiConnected ? '已连接' : '未检测到') + '</span>'
      + healthPill
      + '</div>';

    var coldBlock = '';
    if (st.coldResult) {
      var eff = st.coldResult.effective || {};
      var lines = [
        '生效范围：' + (eff.scopeLabel || eff.scope || '全局默认'),
        '启用规则：' + ((eff.rules || []).join(', ') || '无'),
        '锁定文件：' + ((eff.protectedFiles || []).join(', ') || '无'),
        '未配置目录写入：' + (st.coldResult.wouldTouchRepoFiles ? '是' : '否（零写入）'),
      ];
      if (st.coldResult.proxyReminderPreview) {
        lines.push('--- VPS 远端脱敏策略预览 ---', st.coldResult.proxyReminderPreview);
      }
      coldBlock = '<pre class="cbrm-mono">' + esc(lines.join('\n')) + '</pre>';
    }

    var ip = normalizeInputPrefs(st.inputPrefs);
    var inputPrefsBlock = ''
      + '<div class="cbrm-dir-row" style="flex-wrap:wrap">'
      + '  <span style="font-size:12px;color:#d6e2f5;font-weight:600">AionUi 输入框偏好</span>'
      + '  <div class="cbrm-acts">'
      + '    <span style="font-size:11px;color:#7e8ba3">后续消息：</span>'
      + '    <button type="button" class="cbrm-btn sm' + (ip.followUpMode === 'smart' ? ' on' : '') + '" data-cbrm-follow="smart">智能插话（推荐）</button>'
      + '    <button type="button" class="cbrm-btn sm' + (ip.followUpMode === 'queue' ? ' on' : '') + '" data-cbrm-follow="queue">排队发送</button>'
      + '    <button type="button" class="cbrm-btn sm' + (ip.followUpMode === 'immediate' ? ' on' : '') + '" data-cbrm-follow="immediate">立即发送</button>'
      + '    <span style="font-size:11px;color:#7e8ba3;margin-left:6px">发送按键：</span>'
      + '    <button type="button" class="cbrm-btn sm' + (ip.sendKey === 'enter' ? ' on' : '') + '" data-cbrm-sendkey="enter">Enter</button>'
      + '    <button type="button" class="cbrm-btn sm' + (ip.sendKey === 'ctrl_enter' ? ' on' : '') + '" data-cbrm-sendkey="ctrl_enter">Ctrl+Enter</button>'
      + '  </div>'
      + '</div>';

    dlg.innerHTML = ''
      + '<div class="cbrm-hd">'
      + '  <div>'
      + '    <h2 id="cbRulesDlgTitle">AI 规则同步与保护</h2>'
      + '    <p>给 Cursor、Antigravity、AionUi 和 VPS Claude 共用同一套规则和文件保护锁</p>'
      + '  </div>'
      + '  <button type="button" class="cbrm-x" id="cbrmCloseTop" aria-label="关闭">✕</button>'
      + '</div>'
      + '<div class="cbrm-body">'
      + '  <section class="cbrm-sec">'
      + '    <div class="cbrm-sec-hd">'
      + '      <span class="cbrm-sec-title">1. 全局默认规则（' + st.rules.length + '/' + RULES_UI.length + ' 已开）</span>'
      + '      <div class="cbrm-acts">'
      + '        <button type="button" class="cbrm-btn sm" data-cbrm-preset="all">全选</button>'
      + '        <button type="button" class="cbrm-btn sm" data-cbrm-preset="core">仅核心（中文+汇报）</button>'
      + '        <button type="button" class="cbrm-btn sm" data-cbrm-preset="none">清空</button>'
      + '      </div>'
      + '    </div>'
      + '    <div class="cbrm-grid">' + ruleTiles + '</div>'
      + '    <div class="cbrm-inp-row">'
      + '      <input type="text" class="cbrm-inp" id="cbrmLockInput" placeholder="添加受保护的文件或路径（例如 config.json），AI 不能随便改"/>'
      + '      <button type="button" class="cbrm-btn sm" id="cbrmLockAdd">添加锁定路径</button>'
      + '    </div>'
      + '    <div class="cbrm-chips">' + lockChips + '</div>'
      + inputPrefsBlock
      + '  </section>'
      + '  <section class="cbrm-sec">'
      + '    <div class="cbrm-sec-hd">'
      + '      <span class="cbrm-sec-title">2. 各端接入状态与目录单独设置</span>'
      + '    </div>'
      + guardPills
      + '    <div class="cbrm-inp-row">'
      + '      <input type="text" class="cbrm-inp" id="cbrmDirInput" placeholder="输入目录完整路径以覆盖全局默认（沿用当前上方勾选）"/>'
      + '      <button type="button" class="cbrm-btn sm" id="cbrmDirAdd">添加目录覆盖</button>'
      + '    </div>'
      + dirHtml
      + '    <div class="cbrm-inp-row">'
      + '      <input type="text" class="cbrm-inp" id="cbrmColdInput" value="' + esc(st.coldCwd) + '" placeholder="输入任意测试目录验证冷启动策略与 VPS 脱敏预览"/>'
      + '      <button type="button" class="cbrm-btn sm" id="cbrmColdTest">冷启动预览测试</button>'
      + '    </div>'
      + coldBlock
      + '  </section>'
      + '  <section class="cbrm-sec">'
      + '    <div class="cbrm-sec-hd">'
      + '      <span class="cbrm-sec-title">③ 已同步团队分工摘要</span>'
      + '      <span style="font-size:11px;color:#7e8ba3">单成员角色/权限可在 AionUi 团队顶栏细调</span>'
      + '    </div>'
      + teamHtml
      + '  </section>'
      + '</div>'
      + '<div class="cbrm-foot">'
      + '  <span class="cbrm-msg ' + esc(st.statusTone) + '">' + esc(st.statusMsg || '修改后点击右侧按钮保存并立即同步多端守卫。') + '</span>'
      + '  <div class="cbrm-acts">'
      + '    <button type="button" class="cbrm-btn" id="cbrmCancel">关闭</button>'
      + '    <button type="button" class="cbrm-btn pri" id="cbrmSave"' + (st.saving ? ' disabled' : '') + '>' + (st.saving ? '保存中…' : '保存并同步多端守卫') + '</button>'
      + '  </div>'
      + '</div>';

    var nextLockInp = document.getElementById('cbrmLockInput');
    var nextDirInp = document.getElementById('cbrmDirInput');
    var nextColdInp = document.getElementById('cbrmColdInput');
    var nextBody = dlg.querySelector ? dlg.querySelector('.cbrm-body') : null;
    if (nextLockInp) nextLockInp.value = prevLockVal;
    if (nextDirInp) nextDirInp.value = prevDirVal;
    if (nextColdInp) nextColdInp.value = st.coldCwd;
    if (nextBody) nextBody.scrollTop = prevScrollTop;

    bindEvents(dlg);

    if (prevFocusId) {
      var nextFocusEl = document.getElementById(prevFocusId);
      if (nextFocusEl && typeof nextFocusEl.focus === 'function') nextFocusEl.focus();
    }
  }

  function addLockPath() {
    if (st.saving) return;
    var inp = document.getElementById('cbrmLockInput');
    var v = inp ? String(inp.value || '').trim() : '';
    if (!v) return;
    if (st.protectedFiles.indexOf(v) < 0) st.protectedFiles.push(v);
    if (st.rules.indexOf('lock') < 0) st.rules.push('lock');
    if (inp) inp.value = '';
    render();
  }

  function addDirOverride() {
    if (st.saving) return;
    var inp = document.getElementById('cbrmDirInput');
    var p = inp ? String(inp.value || '').trim() : '';
    if (!p) return;
    var key = p.replace(/[\\/]+$/, '').toLowerCase();
    st.directories[key] = {
      path: p,
      rules: st.rules.slice(),
      protectedFiles: st.protectedFiles.slice(),
      updatedAt: new Date().toISOString(),
    };
    if (inp) inp.value = '';
    render();
  }

  function bindEvents(dlg) {
    var closeTop = document.getElementById('cbrmCloseTop');
    var cancelBtn = document.getElementById('cbrmCancel');
    if (closeTop) closeTop.onclick = function () { dlg.close(); };
    if (cancelBtn) cancelBtn.onclick = function () { dlg.close(); };

    forEachNode(dlg.querySelectorAll('[data-cbrm-rule]'), function (b) {
      b.onclick = function () { toggleRule(b.getAttribute('data-cbrm-rule')); };
    });
    forEachNode(dlg.querySelectorAll('[data-cbrm-preset]'), function (b) {
      b.onclick = function () {
        if (st.saving) return;
        var k = b.getAttribute('data-cbrm-preset');
        if (k === 'all') st.rules = RULES_UI.map(function (r) { return r.id; });
        else if (k === 'core') st.rules = ['zh', 'report'];
        else st.rules = [];
        render();
      };
    });
    forEachNode(dlg.querySelectorAll('[data-cbrm-del-lock]'), function (b) {
      b.onclick = function () {
        if (st.saving) return;
        var idx = Number(b.getAttribute('data-cbrm-del-lock'));
        if (isInt(idx) && idx >= 0) st.protectedFiles.splice(idx, 1);
        render();
      };
    });
    forEachNode(dlg.querySelectorAll('[data-cbrm-del-dir]'), function (b) {
      b.onclick = function () {
        if (st.saving) return;
        delete st.directories[b.getAttribute('data-cbrm-del-dir')];
        render();
      };
    });
    forEachNode(dlg.querySelectorAll('[data-cbrm-follow]'), function (b) {
      b.onclick = function () {
        st.inputPrefs = normalizeInputPrefs({
          followUpMode: b.getAttribute('data-cbrm-follow'),
          sendKey: st.inputPrefs && st.inputPrefs.sendKey,
        });
        render();
      };
    });
    forEachNode(dlg.querySelectorAll('[data-cbrm-sendkey]'), function (b) {
      b.onclick = function () {
        st.inputPrefs = normalizeInputPrefs({
          followUpMode: st.inputPrefs && st.inputPrefs.followUpMode,
          sendKey: b.getAttribute('data-cbrm-sendkey'),
        });
        render();
      };
    });
    var lockBtn = document.getElementById('cbrmLockAdd');
    if (lockBtn) lockBtn.onclick = addLockPath;
    var lockInp = document.getElementById('cbrmLockInput');
    if (lockInp) {
      lockInp.onkeydown = function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); addLockPath(); } };
    }
    var dirBtn = document.getElementById('cbrmDirAdd');
    if (dirBtn) dirBtn.onclick = addDirOverride;

    var coldInp = document.getElementById('cbrmColdInput');
    if (coldInp) {
      coldInp.oninput = function () { st.coldCwd = coldInp.value; };
    }
    var coldBtn = document.getElementById('cbrmColdTest');
    if (coldBtn) {
      coldBtn.onclick = function () {
        var cInp = document.getElementById('cbrmColdInput');
        st.coldCwd = cInp ? String(cInp.value || '').trim() : '';
        api('/api/team-roles/test-cold-start', {
          method: 'POST',
          body: JSON.stringify({ cwd: st.coldCwd }),
        }).then(function (res) {
          st.coldResult = res;
          st.statusMsg = '冷启动策略预览完成';
          st.statusTone = 'ok';
          render();
        }).catch(function (err) {
          st.statusMsg = '预览失败：' + String(err && err.message || err);
          st.statusTone = 'err';
          render();
        });
      };
    }

    var saveBtn = document.getElementById('cbrmSave');
    if (saveBtn) {
      saveBtn.onclick = function () {
        st.saving = true;
        st.statusMsg = '正在保存配置并同步 Cursor / Antigravity / AionUi…';
        st.statusTone = 'info';
        render();
        api('/api/team-roles/global', {
          method: 'POST',
          body: JSON.stringify({
            globalDefaults: {
              rules: st.rules,
              protectedFiles: st.protectedFiles,
              inputPrefs: normalizeInputPrefs(st.inputPrefs),
            },
            customPresets: st.customPresets,
            directories: st.directories,
          }),
        }).then(function () {
          return fetchSummary();
        }).then(function (sum) {
          st.summary = sum;
          st.saving = false;
          st.statusMsg = '已保存并完成多端守卫与 Hooks 同步';
          st.statusTone = 'ok';
          render();
          if (typeof st.onSaved === 'function') st.onSaved(sum);
        }).catch(function (err) {
          st.saving = false;
          st.statusMsg = '保存失败：' + String(err && err.message || err);
          st.statusTone = 'err';
          render();
        });
      };
    }
  }

  function fetchSummary() {
    return api('/api/team-roles/summary', { method: 'GET' });
  }

  function open(opts) {
    openSeq += 1;
    var mySeq = openSeq;
    st.onSaved = opts && typeof opts.onSaved === 'function' ? opts.onSaved : null;
    st.maintainUrl = (opts && typeof opts.maintainUrl === 'string' && opts.maintainUrl.trim()) ? opts.maintainUrl.trim() : '';
    st.coldResult = null;
    st.statusMsg = '正在读取当前规则配置…';
    st.statusTone = 'info';
    var dlg = ensureDialog();
    render();
    if (typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    else dlg.setAttribute('open', '');

    Promise.all([
      api('/api/team-roles/state', { method: 'GET' }),
      fetchSummary().catch(function () { return null; }),
    ]).then(function (pair) {
      if (mySeq !== openSeq) return;
      var stateRes = pair[0] || {};
      var cfgObj = stateRes.config || {};
      var gd = cfgObj.globalDefaults || {};
      st.rules = Array.isArray(gd.rules) ? gd.rules.slice() : ['zh', 'report'];
      st.protectedFiles = Array.isArray(gd.protectedFiles) ? gd.protectedFiles.slice() : [];
      st.inputPrefs = normalizeInputPrefs(gd.inputPrefs);
      st.directories = cfgObj.directories && typeof cfgObj.directories === 'object'
        ? JSON.parse(JSON.stringify(cfgObj.directories))
        : {};
      st.customPresets = Array.isArray(cfgObj.customPresets) ? cfgObj.customPresets.slice() : [];
      st.snapshotTeams = (stateRes.snapshot && Array.isArray(stateRes.snapshot.teams))
        ? stateRes.snapshot.teams
        : [];
      st.summary = pair[1];
      var coldElBefore = document.getElementById('cbrmColdInput');
      var useStateCold = false;
      if (!st.coldCwd && !(coldElBefore && coldElBefore.value) && st.snapshotTeams[0] && st.snapshotTeams[0].workspace) {
        st.coldCwd = st.snapshotTeams[0].workspace;
        useStateCold = true;
      }
      st.statusMsg = '配置已就绪，可勾选规则或添加文件保护锁';
      st.statusTone = 'info';
      render(useStateCold);
    }).catch(function (err) {
      if (mySeq !== openSeq) return;
      st.statusMsg = '读取失败：' + String(err && err.message || err);
      st.statusTone = 'err';
      render();
    });
  }

  global.ClaudeBridgeRulesModal = {
    open: open,
    fetchSummary: fetchSummary,
  };
})(typeof window !== 'undefined' ? window : this);
