/**
 * ClaudeBridge AionUi media enhance — offline, zero CDN.
 * Injected into AionUi renderer. Config: window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__
 * Anchors: CLAUDEBRIDGE-AIONUI-MEDIA
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__CB_AIONUI_MEDIA_ENHANCE__) return;
  window.__CB_AIONUI_MEDIA_ENHANCE__ = true;

  var CFG = window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__ || {};
  var FEAT = (CFG && CFG.features && typeof CFG.features === 'object') ? CFG.features : {};
  function featOn(k) { return FEAT[k] !== false; }
  var mediaBase = String(CFG.mediaBase || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  var mediaToken = String(CFG.mediaToken || '');

  var knownMetaPaths = new Map();
  function rememberMetaPath(rawPath) {
    var clean = normalizeWinDrivePath(rawPath);
    if (!clean) return;
    var base = clean.split(/[\\/]/).pop() || '';
    if (base) {
      knownMetaPaths.set(base, clean);
      if (knownMetaPaths.size > 400) {
        var firstKey = knownMetaPaths.keys().next().value;
        if (firstKey) knownMetaPaths.delete(firstKey);
      }
    }
  }

  function normalizeWinDrivePath(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return s;
    if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(s)) {
      s = s.slice(4);
    }
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, '');
    }
    if (/^\/+([A-Za-z]:[\\/])/.test(s)) {
      s = s.replace(/^\/+/, '');
    }
    return s;
  }

  var ATTACH_ONLY_CONTENT = '\u200B';

  function isImagePathForTitle(p) {
    var ext = extOf(p);
    return !!(NATIVE_IMG_EXTS[ext] || EXTRA_IMG_EXTS[ext]);
  }

  function buildAttachFallbackTitle(files) {
    var arr = Array.isArray(files) ? files : [];
    var allImgs = arr.length > 0;
    for (var i = 0; i < arr.length; i += 1) {
      var item = arr[i];
      var p = typeof item === 'string' ? item : (item && (item.path || item.name) ? (item.path || item.name) : '');
      if (!isImagePathForTitle(p)) {
        allImgs = false;
        break;
      }
    }
    if (allImgs) {
      return arr.length > 1 ? ('图片消息 (' + arr.length + '张)') : '图片消息';
    }
    return arr.length > 1 ? ('附件消息 (' + arr.length + '个)') : '附件消息';
  }

  var AUTO_PLUGIN_RULES = [
    { name: 'figma', labelZh: 'Figma', re: /\bfigma\b|figma\.com|figjam|code\s*connect|figma\s*(?:设计稿|原型|画布)|组件库同步/i },
    { name: 'cloudflare', labelZh: 'Cloudflare', re: /\bcloudflare\b|\bwrangler\b|\b(?:cf\s+deploy|r2\s+bucket|d1\s+database|durable\s+objects?|turnstile|workers\.dev|pages\.dev)\b/i },
    { name: 'invideo', labelZh: 'invideo', re: /\binvideo\b|剪辑成片|视频时间线|加字幕配乐|视频导出成片/i },
    { name: 'scriptivox', labelZh: 'Scriptivox', re: /\bscriptivox\b|会议录音(?:转录|转文字)|访谈转录|讲座(?:转录|笔记)|音视频转文字|字幕转录/i },
    { name: 'kling-ai', labelZh: '可灵 Kling AI', re: /\bkling(?:\s*ai)?\b|可灵(?![活巧动敏变通])|可灵\s*(?:ai|视频|图生|文生)|首尾帧视频|运动控制视频/i },
    { name: 'coderabbit', labelZh: 'CodeRabbit', re: /\bcoderabbit\b|\bcode\s*rabbit\b|coderabbit\s*(?:review|审查|评审)|深度安全扫描/i }
  ];

  function isSameOriginProxyMode() {
    try {
      if (typeof location === 'undefined' || !location || !location.protocol) return false;
      if (location.protocol !== 'http:' && location.protocol !== 'https:') return false;
      var host = String(location.hostname || '').toLowerCase();
      var port = String(location.port || '');
      if ((host === '127.0.0.1' || host === 'localhost') && port === '3080') return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function buildAutoPluginUrl() {
    if (isSameOriginProxyMode()) {
      return '/api/__cb/plugins/ensure-enabled';
    }
    return mediaBase + '/__takt/plugins/ensure-enabled?tok=' + encodeURIComponent(mediaToken);
  }

  function isExplicitNonAntigravityContext(targetUrl) {
    try {
      var agyRe = /antigravity|agy|反重力/;
      var otherRe = /(?:^|[^a-z])(claude|codex|cursor|grok|gemini\s*cli|opencode|qwen)(?:$|[^a-z])/;
      var hasDoc = typeof document !== 'undefined' && document && document.querySelector;
      if (hasDoc) {
        var btn = document.querySelector('[data-testid="acp-agent-selector"], .sendbox-agent-btn');
        var txt = btn ? String(btn.textContent || '').trim().toLowerCase() : '';
        if (txt) {
          if (agyRe.test(txt)) return false;
          if (otherRe.test(txt)) return true;
        }
      }
      var urlStr = String(targetUrl || '');
      var teamMatch = /\/api\/teams\/[^/]+\/agents\/([^/?#]+)\/messages/i.exec(urlStr);
      if (teamMatch && teamMatch[1]) {
        var rawAgent = teamMatch[1];
        try { rawAgent = decodeURIComponent(rawAgent); } catch (eDec) { /* ignore */ }
        var agentId = String(rawAgent || '').trim().toLowerCase();
        if (agentId) {
          if (agyRe.test(agentId)) return false;
          if (otherRe.test(agentId)) return true;
        }
      }
      if (hasDoc) {
        var activeEl = document.querySelector('.team-member-active, [aria-selected="true"][data-agent-backend], [data-active-agent]');
        if (activeEl) {
          var attrBackend = activeEl.getAttribute ? String(activeEl.getAttribute('data-agent-backend') || '') : '';
          var attrActive = activeEl.getAttribute ? String(activeEl.getAttribute('data-active-agent') || '') : '';
          var activeTxt = (String(activeEl.textContent || '') + ' ' + attrBackend + ' ' + attrActive).trim().toLowerCase();
          if (activeTxt) {
            if (agyRe.test(activeTxt)) return false;
            if (otherRe.test(activeTxt)) return true;
          }
        }
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function matchAutoPluginKeywords(text) {
    var s = String(text == null ? '' : text);
    if (!s || !s.replace(/\s+/g, '')) return [];
    var out = [];
    for (var i = 0; i < AUTO_PLUGIN_RULES.length; i += 1) {
      if (AUTO_PLUGIN_RULES[i].re.test(s)) out.push(AUTO_PLUGIN_RULES[i].name);
    }
    return out;
  }

  function autoPluginLabelOf(name) {
    for (var i = 0; i < AUTO_PLUGIN_RULES.length; i += 1) {
      if (AUTO_PLUGIN_RULES[i].name === name) return AUTO_PLUGIN_RULES[i].labelZh;
    }
    return String(name || '');
  }

  function ensureAutoPluginsBeforeSend(origFetch, text, matched) {
    return new Promise(function (resolve) {
      var settled = false;
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        try { if (ctrl) ctrl.abort(); } catch (e) { /* ignore */ }
        resolve();
      }, 7000);
      function done() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      }
      try {
        var reqUrl = buildAutoPluginUrl();
        var useSameOrigin = isSameOriginProxyMode();
        var reqInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: String(text || ''), plugins: matched, source: 'aionui-pre-send' }),
          credentials: useSameOrigin ? 'include' : 'omit'
        };
        if (ctrl) reqInit.signal = ctrl.signal;
        var p = origFetch(reqUrl, reqInit);
        if (!p || typeof p.then !== 'function') { done(); return; }
        p.then(function (resp) {
          if (!resp || !resp.ok || typeof resp.json !== 'function') { done(); return; }
          return resp.json().then(function (data) {
            try {
              var enabledNow = (data && Array.isArray(data.enabledNow)) ? data.enabledNow : [];
              if (enabledNow.length > 0) {
                var labels = (data && Array.isArray(data.labels) && data.labels.length === enabledNow.length)
                  ? data.labels
                  : enabledNow.map(autoPluginLabelOf);
                toast('已按需自动开启插件：' + labels.join('、') + '（闲置 30 分钟后自动关闭）', 3200);
              }
            } catch (e) { /* ignore */ }
            done();
          }).catch(done);
        }).catch(done);
      } catch (e) {
        done();
      }
    });
  }

  function installImageFetchNormalizer() {
    var mediaCompatEnabled = featOn('mediaInlinePlayer') || featOn('pathCompat') || featOn('universalPaste') || featOn('galleryLightbox');
    if (typeof window.fetch !== 'function' || window.__CB_FETCH_IMG_NORM__) return;
    window.__CB_FETCH_IMG_NORM__ = true;
    var origFetch = window.fetch.bind(window);
    var teamSessionInflight = {};
    var teamSessionRecent = {};
    var teamSessionGen = {};
    var TEAM_SESSION_COOLDOWN_MS = 2000;
    var TEAM_SESSION_RECENT_CAP = 64;
    function pruneTeamSessionRecent(now) {
      var keys = Object.keys(teamSessionRecent);
      var i;
      for (i = 0; i < keys.length; i += 1) {
        var k = keys[i];
        var rec = teamSessionRecent[k];
        if (!rec || (now - rec.ts) >= TEAM_SESSION_COOLDOWN_MS) {
          delete teamSessionRecent[k];
        }
      }
      var rem = Object.keys(teamSessionRecent);
      if (rem.length > TEAM_SESSION_RECENT_CAP) {
        rem.sort(function (a, b) {
          return (teamSessionRecent[a].ts || 0) - (teamSessionRecent[b].ts || 0);
        });
        var over = rem.length - TEAM_SESSION_RECENT_CAP;
        for (i = 0; i < over; i += 1) {
          delete teamSessionRecent[rem[i]];
        }
      }
    }
    function makeTeamSessionResponse(rec, fallbackResp) {
      if (rec && rec.bodyText != null && typeof Response === 'function') {
        var hdrs = rec.contentType ? { 'content-type': rec.contentType } : undefined;
        return new Response(rec.bodyText, {
          status: rec.status || 200,
          statusText: rec.statusText || '',
          headers: hdrs,
        });
      }
      if (fallbackResp && typeof fallbackResp.clone === 'function') {
        try { return fallbackResp.clone(); } catch (e) { /* fall through */ }
      }
      return fallbackResp;
    }
    window.fetch = function (input, init) {
      var pendingGuidInit = null;
      var autoPluginText = '';
      var autoMatched = [];
      var canAutoPlugin = Boolean(mediaBase || isSameOriginProxyMode());
      try {
        var isReqObj = Boolean(input && typeof input === 'object' && typeof input.url === 'string');
        var urlStr = typeof input === 'string'
          ? input
          : (isReqObj ? input.url : '');
        var methodStr = init && init.method
          ? String(init.method).toUpperCase()
          : (isReqObj && input.method ? String(input.method).toUpperCase() : 'GET');
        var teamSessMatch = urlStr ? urlStr.match(/\/api\/teams\/([^/?#]+)\/session(?:[?#]|$)/i) : null;
        if (teamSessMatch && teamSessMatch[1]) {
          var teamSessKey = teamSessMatch[1];
          try { teamSessKey = decodeURIComponent(teamSessKey); } catch (eDec) { /* keep raw */ }
          if (methodStr === 'DELETE') {
            teamSessionGen[teamSessKey] = (teamSessionGen[teamSessKey] || 0) + 1;
            delete teamSessionInflight[teamSessKey];
            delete teamSessionRecent[teamSessKey];
          } else if (methodStr === 'POST') {
            var nowTs = Date.now();
            pruneTeamSessionRecent(nowTs);
            if (teamSessionInflight[teamSessKey]) {
              return teamSessionInflight[teamSessKey].promise.then(function (snap) {
                if (snap && snap.rec) return makeTeamSessionResponse(snap.rec, null);
                return origFetch(input, init);
              });
            }
            var recentTeamSess = teamSessionRecent[teamSessKey];
            if (recentTeamSess && (nowTs - recentTeamSess.ts) < TEAM_SESSION_COOLDOWN_MS) {
              return Promise.resolve(makeTeamSessionResponse(recentTeamSess, recentTeamSess.fallbackResp));
            }
            var myGen = teamSessionGen[teamSessKey] || 0;
            var sharedTeamSessPromise = Promise.resolve().then(function () {
              return origFetch(input, init);
            }).then(function (resp) {
              if (teamSessionInflight[teamSessKey] && teamSessionInflight[teamSessKey].gen === myGen) {
                delete teamSessionInflight[teamSessKey];
              }
              var canSnap = Boolean(
                resp && !resp.bodyUsed
                && typeof resp.clone === 'function'
                && typeof Response === 'function'
              );
              if (canSnap) {
                return resp.clone().text().then(function (txt) {
                  var cType = (resp.headers && typeof resp.headers.get === 'function') ? (resp.headers.get('content-type') || '') : '';
                  var rec = {
                    status: resp.status,
                    statusText: resp.statusText || '',
                    contentType: cType,
                    bodyText: txt,
                    ts: Date.now(),
                    fallbackResp: null,
                  };
                  if (resp.ok && (teamSessionGen[teamSessKey] || 0) === myGen) {
                    teamSessionRecent[teamSessKey] = rec;
                    pruneTeamSessionRecent(rec.ts);
                  }
                  return { resp: null, rec: rec };
                }).catch(function () {
                  return { resp: resp, rec: null };
                });
              }
              return { resp: resp, rec: null };
            }, function (err) {
              if (teamSessionInflight[teamSessKey] && teamSessionInflight[teamSessKey].gen === myGen) {
                delete teamSessionInflight[teamSessKey];
              }
              throw err;
            });
            teamSessionInflight[teamSessKey] = {
              gen: myGen,
              promise: sharedTeamSessPromise.then(function (snap) {
                if (snap.rec) return snap;
                return { resp: null, rec: null, retryOriginal: true };
              }),
              ts: nowTs,
            };
            return sharedTeamSessPromise.then(function (snap) {
              if (snap.rec) return makeTeamSessionResponse(snap.rec, null);
              return snap.resp;
            });
          }
        }
        var rawBodyStr = (init && typeof init.body === 'string') ? init.body : '';
        if (mediaCompatEnabled && /\/api\/fs\/metadata(?:[?#]|$)/i.test(urlStr) && rawBodyStr) {
          var metaParsed = JSON.parse(rawBodyStr);
          if (metaParsed && typeof metaParsed.path === 'string') {
            rememberMetaPath(metaParsed.path);
          }
        }
        if (mediaCompatEnabled && featOn('pathCompat') && /\/api\/fs\/image-base64(?:[?#]|$)/i.test(urlStr) && rawBodyStr) {
          var parsed = JSON.parse(rawBodyStr);
          if (parsed && typeof parsed.path === 'string') {
            var fixed = normalizeWinDrivePath(parsed.path);
            if (fixed !== parsed.path) {
              var nextBodyObj = Object.assign({}, parsed, { path: fixed });
              init = Object.assign({}, init, { body: JSON.stringify(nextBodyObj) });
              rawBodyStr = init.body;
            }
          }
        }
        if (rawBodyStr && (methodStr === 'POST' || methodStr === 'PATCH' || methodStr === 'PUT')) {
          if (/\/api\/(?:conversations|teams)\/[^/?#]+(?:\/agents\/[^/?#]+)?\/messages(?:[?#]|$)/i.test(urlStr)) {
            var msgBody = JSON.parse(rawBodyStr);
            if (canAutoPlugin && msgBody && typeof msgBody.content === 'string' && !isExplicitNonAntigravityContext(urlStr)) {
              autoPluginText = msgBody.content;
              autoMatched = matchAutoPluginKeywords(autoPluginText);
            }
            if (mediaCompatEnabled && msgBody && Array.isArray(msgBody.files) && msgBody.files.length > 0 && (msgBody.content == null || !String(msgBody.content).trim())) {
              init = Object.assign({}, init, {
                body: JSON.stringify(Object.assign({}, msgBody, { content: ATTACH_ONLY_CONTENT })),
              });
            }
          } else if (/\/api\/conversations\/[^/?#]+\/side-question(?:[?#]|$)/i.test(urlStr)) {
            var sideBody = JSON.parse(rawBodyStr);
            if (canAutoPlugin && sideBody && typeof sideBody.question === 'string' && !isExplicitNonAntigravityContext(urlStr)) {
              autoPluginText = sideBody.question;
              autoMatched = matchAutoPluginKeywords(autoPluginText);
            }
          } else if (/\/api\/teams\/[^/?#]+\/agents\/[^/?#]+\/interrupt(?:[?#]|$)/i.test(urlStr)) {
            var intBody = JSON.parse(rawBodyStr);
            if (canAutoPlugin && intBody && typeof intBody.message === 'string' && !isExplicitNonAntigravityContext(urlStr)) {
              autoPluginText = intBody.message;
              autoMatched = matchAutoPluginKeywords(autoPluginText);
            }
            if (mediaCompatEnabled && intBody && Array.isArray(intBody.files) && intBody.files.length > 0 && (intBody.message == null || !String(intBody.message).trim())) {
              init = Object.assign({}, init, {
                body: JSON.stringify(Object.assign({}, intBody, { message: ATTACH_ONLY_CONTENT })),
              });
            }
          } else if (mediaCompatEnabled && methodStr === 'POST' && /\/api\/conversations(?:[?#]|$)/i.test(urlStr)) {
            var createBody = JSON.parse(rawBodyStr);
            var defFiles = createBody && createBody.extra && Array.isArray(createBody.extra.default_files)
              ? createBody.extra.default_files.filter(Boolean)
              : [];
            var rawName = typeof createBody.name === 'string' ? createBody.name : '';
            if (defFiles.length > 0 && !rawName.replace(/[\u200B\uFEFF\s]/g, '')) {
              var fallbackTitle = buildAttachFallbackTitle(defFiles);
              init = Object.assign({}, init, {
                body: JSON.stringify(Object.assign({}, createBody, { name: fallbackTitle })),
              });
              pendingGuidInit = {
                files: defFiles,
                isAionrs: Boolean((createBody.model && !createBody.type) || createBody.type === 'aionrs'),
              };
            }
          } else if (mediaCompatEnabled && /\/api\/conversations\/[^/?#]+(?:[?#]|$)/i.test(urlStr)) {
            var patchBody = JSON.parse(rawBodyStr);
            if (patchBody && typeof patchBody.name === 'string'
              && patchBody.name.indexOf(ATTACH_ONLY_CONTENT) !== -1
              && !patchBody.name.replace(/[\u200B\uFEFF\s]/g, '')) {
              init = Object.assign({}, init, {
                body: JSON.stringify(Object.assign({}, patchBody, { name: '图片消息' })),
              });
            }
          }
        } else if (isReqObj && !rawBodyStr && canAutoPlugin && (methodStr === 'POST' || methodStr === 'PATCH' || methodStr === 'PUT')) {
          if (/\/api\/(?:conversations|teams)\/[^/?#]+(?:\/agents\/[^/?#]+)?\/(?:messages|interrupt|side-question)(?:[?#]|$)/i.test(urlStr)
            && typeof input.clone === 'function'
            && !isExplicitNonAntigravityContext(urlStr)) {
            return input.clone().text().then(function (txt) {
              var reqMatched = [];
              var reqText = '';
              try {
                var parsedReq = JSON.parse(txt || '{}');
                reqText = typeof parsedReq.content === 'string'
                  ? parsedReq.content
                  : (typeof parsedReq.message === 'string'
                    ? parsedReq.message
                    : (typeof parsedReq.question === 'string' ? parsedReq.question : ''));
                if (reqText) reqMatched = matchAutoPluginKeywords(reqText);
              } catch (e) { /* ignore */ }
              if (reqMatched.length > 0) {
                return ensureAutoPluginsBeforeSend(origFetch, reqText, reqMatched).then(function () {
                  return origFetch(input, init);
                });
              }
              return origFetch(input, init);
            }).catch(function () {
              return origFetch(input, init);
            });
          }
        }
      } catch (e) { /* keep original request */ }
      if (autoMatched.length > 0 && canAutoPlugin) {
        return ensureAutoPluginsBeforeSend(origFetch, autoPluginText, autoMatched).then(function () {
          return origFetch(input, init);
        });
      }
      var fetchPromise = origFetch(input, init);
      if (pendingGuidInit && fetchPromise && typeof fetchPromise.then === 'function') {
        return fetchPromise.then(function (resp) {
          if (resp && resp.ok && typeof resp.clone === 'function' && typeof sessionStorage !== 'undefined') {
            return resp.clone().json().then(function (data) {
              try {
                var convObj = (data && typeof data === 'object' && 'data' in data && data.data) ? data.data : data;
                var convId = convObj && typeof convObj.id === 'string' ? convObj.id : '';
                var isAionrs = Boolean((convObj && convObj.type === 'aionrs') || pendingGuidInit.isAionrs);
                if (convId) {
                  var sKey = (isAionrs ? 'aionrs_initial_message_' : 'acp_initial_message_') + convId;
                  if (!sessionStorage.getItem(sKey)) {
                    sessionStorage.setItem(sKey, JSON.stringify({
                      input: ATTACH_ONLY_CONTENT,
                      files: pendingGuidInit.files,
                    }));
                  }
                }
              } catch (e) { /* ignore */ }
              return resp;
            }).catch(function () { return resp; });
          }
          return resp;
        });
      }
      return fetchPromise;
    };
  }
  installImageFetchNormalizer();

  var NATIVE_IMG_EXTS = {
    '.jpg': 1, '.jpeg': 1, '.png': 1, '.gif': 1, '.bmp': 1, '.webp': 1, '.svg': 1,
  };
  var EXTRA_IMG_EXTS = {
    '.avif': 1, '.ico': 1, '.tif': 1, '.tiff': 1, '.jfif': 1,
  };
  var STREAM_EXTS = {
    '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.opus': 'audio', '.flac': 'audio',
    '.m4a': 'audio', '.aac': 'audio', '.wma': 'audio', '.amr': 'audio', '.aiff': 'audio', '.aif': 'audio', '.mid': 'audio',
    '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.mkv': 'video',
    '.avi': 'video', '.m4v': 'video', '.ogv': 'video', '.wmv': 'video', '.flv': 'video', '.3gp': 'video', '.ts': 'video',
  };
  var NATIVE_DOC_EXTS = {
    '.md': 1, '.markdown': 1, '.html': 1, '.htm': 1, '.pdf': 1,
    '.docx': 1, '.pptx': 1, '.xlsx': 1, '.csv': 1,
    '.js': 1, '.ts': 1, '.json': 1, '.txt': 1, '.py': 1, '.cs': 1, '.cpp': 1, '.c': 1, '.h': 1,
  };

  var STYLE_ID = 'cb-aionui-media-style';
  var TOP_STYLE_ID = 'cb-aionui-lightbox-style';
  // Shadow DOM 内部排版（不进顶层）
  var SHADOW_STYLE_TEXT = [
    '.markdown-shadow-body{--cb-body-fg:#1f2937;--cb-strong-fg:#0b1220;--cb-muted-fg:#4b5563;--cb-heading-1:#0b1220;--cb-heading-2:#111827;--cb-heading-3:#1e293b;--cb-heading-4:#334155;--cb-accent-bar:rgba(37,99,235,.62);--cb-divider:rgba(15,23,42,.12);--cb-divider-soft:rgba(15,23,42,.08);--cb-tbl-bg:#ffffff;--cb-tbl-border:#dce1ea;--cb-tbl-head-border:#c5cedd;--cb-tbl-th-bg:#f3f5f9;--cb-tbl-th-fg:#111827;--cb-tbl-stripe:rgba(15,23,42,.024);--cb-tbl-hover:rgba(37,99,235,.06);--cb-tbl-shadow:0 1px 3px rgba(15,23,42,.06);--cb-code-bg:rgba(15,23,42,.055);--cb-code-border:rgba(15,23,42,.12);--cb-code-fg:#1e293b;--cb-codeblock-border:#e2e6ef;--cb-quote-bg:rgba(15,23,42,.03);--cb-quote-border:rgba(37,99,235,.52);--cb-quote-fg:#374151;--cb-marker:rgba(15,23,42,.45);--cb-link-fg:#1d4ed8;--cb-kbd-bg:#f3f4f6;--cb-kbd-border:#cbd5e1;--cb-kbd-shadow:rgba(15,23,42,.14);--cb-mark-bg:rgba(254,240,138,.82);--cb-mark-fg:#1f2937;--cb-scroll-thumb:rgba(15,23,42,.18);box-sizing:border-box;width:100%;max-width:100%;color:var(--cb-body-fg);-webkit-font-smoothing:antialiased}',
    '.markdown-shadow-body[data-cb-theme="dark"]{--cb-body-fg:#e5e9f0;--cb-strong-fg:#ffffff;--cb-muted-fg:#9ca3af;--cb-heading-1:#ffffff;--cb-heading-2:#f3f6fc;--cb-heading-3:#e6edf7;--cb-heading-4:#cfd8e6;--cb-accent-bar:rgba(141,184,232,.68);--cb-divider:rgba(255,255,255,.13);--cb-divider-soft:rgba(255,255,255,.08);--cb-tbl-bg:rgba(255,255,255,.02);--cb-tbl-border:rgba(255,255,255,.13);--cb-tbl-head-border:rgba(255,255,255,.22);--cb-tbl-th-bg:rgba(255,255,255,.068);--cb-tbl-th-fg:#f8fafc;--cb-tbl-stripe:rgba(255,255,255,.026);--cb-tbl-hover:rgba(77,159,255,.09);--cb-tbl-shadow:0 2px 6px rgba(0,0,0,.22);--cb-code-bg:rgba(255,255,255,.085);--cb-code-border:rgba(255,255,255,.15);--cb-code-fg:#e2e8f0;--cb-codeblock-border:rgba(255,255,255,.10);--cb-quote-bg:rgba(255,255,255,.032);--cb-quote-border:rgba(141,184,232,.58);--cb-quote-fg:#d1d9e6;--cb-marker:rgba(255,255,255,.45);--cb-link-fg:#6cb0ff;--cb-kbd-bg:rgba(255,255,255,.08);--cb-kbd-border:rgba(255,255,255,.22);--cb-kbd-shadow:rgba(0,0,0,.45);--cb-mark-bg:rgba(250,204,21,.22);--cb-mark-fg:#fef08a;--cb-scroll-thumb:rgba(255,255,255,.22)}',
    '.markdown-shadow-body p{margin-block:10px;line-height:1.7}',
    '.markdown-shadow-body>p:first-child,.markdown-shadow-body>:is(h1,h2,h3,h4,h5,h6):first-child{margin-top:0}',
    '.markdown-shadow-body>p:last-child{margin-bottom:0}',
    '.markdown-shadow-body strong{font-weight:700;color:var(--cb-strong-fg)}',
    '.markdown-shadow-body h1{font-size:1.38em;line-height:1.35;font-weight:700;letter-spacing:-.01em;margin:20px 0 12px;padding-bottom:7px;border-bottom:1px solid var(--cb-divider);color:var(--cb-heading-1)}',
    '.markdown-shadow-body h2{font-size:1.18em;line-height:1.4;font-weight:700;margin:18px 0 10px;padding-bottom:5px;border-bottom:1px solid var(--cb-divider-soft);color:var(--cb-heading-2)}',
    '.markdown-shadow-body h3{font-size:1.08em;line-height:1.45;font-weight:700;margin:16px 0 8px;padding-left:0;border-left:0;color:var(--cb-heading-3)}',
    '.markdown-shadow-body h3:has(.katex){padding-left:0;border-left:0}',
    '.markdown-shadow-body h3:has([data-cb-color-fix="1"]),.aionui-markdown h3:has([data-cb-color-fix="1"]){padding-left:0;border-left:0}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) [data-cb-color-fix="1"],.aionui-markdown :is(h1,h2,h3,h4,h5,h6) [data-cb-color-fix="1"]{font-weight:700}',
    '.markdown-shadow-body h3[data-cb-color-fix="1"],.aionui-markdown h3[data-cb-color-fix="1"]{padding-left:0;border-left:0}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6)[data-cb-color-fix="1"],.aionui-markdown :is(h1,h2,h3,h4,h5,h6)[data-cb-color-fix="1"]{font-weight:700}',
    '.markdown-shadow-body [data-cb-color-fix="1"] :is(strong,b,em,span),.aionui-markdown [data-cb-color-fix="1"] :is(strong,b,em,span){color:inherit!important}',
    '.markdown-shadow-body h4,.markdown-shadow-body h5,.markdown-shadow-body h6{font-size:.98em;line-height:1.5;font-weight:600;margin:12px 0 6px;color:var(--cb-heading-4)}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex{font-family:var(--app-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif)!important;font-size:1em!important;line-height:inherit!important;white-space:normal!important}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex .base{display:inline!important;white-space:normal!important;width:auto!important}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex .textbf,.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex .textrm,.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex .text,.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) .katex .mord{font-family:inherit!important}',
    '.markdown-shadow-body div[data-cb-table-wrap="1"],.markdown-shadow-body div:has(>table:not([data-cb-media-table="1"])){display:block;width:fit-content!important;max-width:100%!important;overflow-x:auto!important;margin:12px 0!important;border:1px solid var(--cb-tbl-border);border-radius:8px;background:transparent;box-shadow:none;scrollbar-width:thin;scrollbar-color:var(--cb-scroll-thumb) transparent}',
    '.markdown-shadow-body div[data-cb-table-wrap="1"]::-webkit-scrollbar,.markdown-shadow-body div:has(>table:not([data-cb-media-table="1"]))::-webkit-scrollbar{height:6px;background:transparent}',
    '.markdown-shadow-body div[data-cb-table-wrap="1"]::-webkit-scrollbar-thumb,.markdown-shadow-body div:has(>table:not([data-cb-media-table="1"]))::-webkit-scrollbar-thumb{background:var(--cb-scroll-thumb);border-radius:3px}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]){width:auto!important;min-width:0!important;max-width:100%;border-collapse:collapse!important;border:0!important;margin:0!important;background:transparent}',
    '.markdown-shadow-body>table:not([data-cb-media-table="1"]){border:1px solid var(--cb-tbl-border)!important;margin:12px 0!important}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) th{padding:7px 14px!important;min-width:0!important;background:var(--cb-tbl-th-bg)!important;color:var(--cb-tbl-th-fg)!important;font-weight:600!important;font-size:.91em!important;line-height:1.45!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid var(--cb-tbl-head-border)!important;word-break:keep-all;overflow-wrap:break-word;vertical-align:middle}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) td{padding:7px 14px!important;min-width:0!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid var(--cb-tbl-border)!important;font-size:.93em!important;line-height:1.55!important;vertical-align:top;font-variant-numeric:tabular-nums;word-break:normal;overflow-wrap:break-word}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) :is(th,td) :is(strong,em,span,a,p,div,del,s){font-size:inherit;line-height:inherit}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) thead>tr:first-child>th,.markdown-shadow-body table:not([data-cb-media-table="1"]) thead>tr:first-child>td,.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody:first-child>tr:first-child>td,.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody:first-child>tr:first-child>th{border-top:0!important}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody:last-child>tr:last-child>td,.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody:last-child>tr:last-child>th,.markdown-shadow-body table:not([data-cb-media-table="1"]) tfoot:last-child>tr:last-child>td{border-bottom:0!important}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) tr>th:first-child,.markdown-shadow-body table:not([data-cb-media-table="1"]) tr>td:first-child{border-left:0!important}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) tr>th:last-child,.markdown-shadow-body table:not([data-cb-media-table="1"]) tr>td:last-child{border-right:0!important}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody tr{transition:background-color .12s ease}',
    '.markdown-shadow-body table:not([data-cb-media-table="1"]) tbody tr:hover{background:var(--cb-tbl-hover)}',
    '.markdown-shadow-body code:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:500!important;font-size:.875em!important;line-height:1.45!important;padding:1px 5px!important;margin:0 1px;vertical-align:baseline;border-radius:4px!important;background:var(--cb-code-bg)!important;border:1px solid transparent!important;color:var(--cb-code-fg)!important;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Consolas),"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif!important;word-break:break-word;overflow-wrap:anywhere}',
    '.markdown-shadow-body code[data-cb-code-tone="idx"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]),.markdown-shadow-body code[data-cb-code-tone="tag"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important}',
    '.markdown-shadow-body code[data-cb-code-tone="ok"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important;color:#15803d!important;background:rgba(22,163,74,.08)!important}',
    '.markdown-shadow-body[data-cb-theme="dark"] code[data-cb-code-tone="ok"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#7FC8A0!important;background:rgba(127,200,160,.11)!important}',
    '.markdown-shadow-body code[data-cb-code-tone="err"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important;color:#b91c1c!important;background:rgba(220,38,38,.08)!important}',
    '.markdown-shadow-body[data-cb-theme="dark"] code[data-cb-code-tone="err"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#DB9A94!important;background:rgba(219,154,148,.12)!important}',
    '.markdown-shadow-body code[data-cb-code-tone="file"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#0369a1!important;background:rgba(2,132,199,.06)!important}',
    '.markdown-shadow-body[data-cb-theme="dark"] code[data-cb-code-tone="file"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#8DB8E8!important;background:rgba(141,184,232,.09)!important}',
    '.markdown-shadow-body div.group[dir="ltr"]{margin:12px 0}',
    '.markdown-shadow-body div.group[dir="ltr"]>div{border:1px solid var(--cb-codeblock-border);border-radius:10px!important}',
    '.markdown-shadow-body blockquote{margin:12px 0;padding:10px 14px;border-left:3.5px solid var(--cb-quote-border);background:var(--cb-quote-bg);border-radius:0 8px 8px 0;color:var(--cb-quote-fg)}',
    '.markdown-shadow-body blockquote>p:first-child{margin-top:0}.markdown-shadow-body blockquote>p:last-child{margin-bottom:0}',
    '.markdown-shadow-body blockquote blockquote{margin:8px 0;background:transparent}',
    '.markdown-shadow-body ul,.markdown-shadow-body ol{box-sizing:border-box;max-width:100%;margin:8px 0 12px;padding-inline-start:22px}',
    '.markdown-shadow-body li{box-sizing:border-box;max-width:100%;margin-block:5px;line-height:1.7}',
    '.markdown-shadow-body>ol>li,.markdown-shadow-body>ul>li{margin-block:7px}',
    '.markdown-shadow-body li>p{margin-block:4px}',
    '.markdown-shadow-body li::marker{color:var(--cb-marker);font-weight:600}',
    '.markdown-shadow-body li>ul,.markdown-shadow-body li>ol{margin:4px 0 6px;padding-inline-start:18px;font-size:1em;color:var(--cb-body-fg)}',
    '.markdown-shadow-body input[type="checkbox"]{accent-color:var(--primary,#4d9fff);vertical-align:middle;margin-right:6px;transform:translateY(-1px)}',
    '.markdown-shadow-body a{color:var(--cb-link-fg);word-break:normal;overflow-wrap:anywhere;text-underline-offset:3px;text-decoration-thickness:1px}',
    '.markdown-shadow-body a:hover{text-decoration:underline}',
    '.markdown-shadow-body hr{margin:18px 0;border:none;border-top:1px solid var(--cb-divider)}',
    '.markdown-shadow-body kbd{display:inline-block;padding:1px 5px;font-size:.82em;line-height:1.4;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Consolas),"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;color:var(--cb-strong-fg);background:var(--cb-kbd-bg);border:1px solid var(--cb-kbd-border);border-radius:5px;box-shadow:inset 0 -1px 0 var(--cb-kbd-shadow)}',
    '.markdown-shadow-body del,.markdown-shadow-body s{color:var(--cb-muted-fg)}',
    '.markdown-shadow-body mark{background:var(--cb-mark-bg);color:var(--cb-mark-fg);padding:0 4px;border-radius:4px}',
    '.markdown-shadow-body details{margin:10px 0;padding:8px 12px;border:1px solid var(--cb-divider-soft);border-radius:8px;background:var(--cb-tbl-bg)}',
    '.markdown-shadow-body summary{cursor:pointer;font-weight:600;color:var(--cb-strong-fg)}',
    '.markdown-shadow-body .markdown-local-file-link,.markdown-shadow-body [data-local-file-path] .markdown-local-file-link{color:#0369a1;background:rgba(2,132,199,.05);border-color:transparent}',
    '.markdown-shadow-body[data-cb-theme="dark"] .markdown-local-file-link,.markdown-shadow-body[data-cb-theme="dark"] [data-local-file-path] .markdown-local-file-link{color:#8DB8E8;background:rgba(141,184,232,.08);border-color:transparent}',
    '.markdown-shadow-body table[data-cb-media-table="1"]{width:100%;table-layout:fixed;border-collapse:collapse;margin:12px 0;border:1px solid rgba(127,127,127,.28);border-radius:10px;overflow:hidden}',
    '.markdown-shadow-body table[data-cb-media-table="1"] th{text-align:left;padding:8px 10px;min-width:0!important}',
    '.markdown-shadow-body table[data-cb-media-table="1"] td{min-width:0!important;text-align:center;vertical-align:top;padding:10px}',
    '.markdown-shadow-body table[data-cb-media-table="1"] td img{width:100%;max-width:100%;max-height:300px;height:auto;object-fit:contain;border-radius:8px;display:block;margin:0 auto;cursor:zoom-in}',
    '.markdown-shadow-body table[data-cb-media-table="1"] em,.markdown-shadow-body table[data-cb-media-table="1"] .caption{display:block;text-align:center;opacity:.75;font-size:.9em}',
    '.markdown-shadow-body img[data-cb-img-mode="wide"]{max-width:100%;max-height:460px;height:auto;border-radius:10px;cursor:zoom-in}',
    '.markdown-shadow-body img[data-cb-img-mode="tall"]{max-width:min(100%,420px);max-height:440px;height:auto;border-radius:10px;cursor:zoom-in}',
    '.markdown-shadow-body img[data-cb-img-mode="pixel"]{width:auto;height:auto;max-width:none;image-rendering:pixelated;border-radius:4px;cursor:zoom-in}',
    '.markdown-shadow-body p[data-cb-gallery]{display:grid;gap:10px;align-items:center}',
    '.markdown-shadow-body p[data-cb-gallery="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="4"]{grid-template-columns:repeat(2,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="many"]{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}',
    '@media (max-width:720px){.markdown-shadow-body p[data-cb-gallery]{grid-template-columns:repeat(2,minmax(0,1fr))!important}}',
    '.markdown-shadow-body [data-local-file-path]:has(img) .markdown-local-file-link,.markdown-shadow-body .markdown-local-file-link:has(img){background:transparent!important;border:none!important;padding:0!important;box-shadow:none!important}',
    '.markdown-shadow-body [data-local-file-path]:has(img) .markdown-local-file-copy,.markdown-shadow-body .markdown-local-file-link:has(img) button{display:none!important}',
    '.cb-inline-player{margin:10px 0;padding:10px;border:1px solid var(--color-border-2,var(--border-base,rgba(127,127,127,.3)));border-radius:10px;background:var(--color-bg-2,var(--bg-2,rgba(32,35,44,.88)));color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-inline-player video,.cb-inline-player audio{width:100%;max-width:720px;display:block;border-radius:8px;background:#000}',
    '.cb-inline-player .cb-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:center}',
    '.cb-inline-player button{border:1px solid var(--color-border-2,rgba(127,127,127,.35));background:var(--color-fill-2,rgba(127,127,127,.16));border-radius:6px;padding:3px 9px;cursor:pointer;color:var(--color-text-1,var(--text-primary,#e5e7eb));font-size:12px;line-height:1.4}',
    '.cb-inline-player button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-inline-player button.is-active{color:rgb(var(--primary-6,64,128,255));border-color:rgba(var(--primary-6,64,128,255),.55);background:rgba(var(--primary-6,64,128,255),.14);font-weight:600}',
    '.cb-speed-wrap{position:relative;display:inline-flex;align-items:center}',
    '.cb-speed-menu{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);min-width:68px;padding:4px;border-radius:8px;background:var(--color-bg-popup,var(--color-bg-3,#23262f));border:1px solid var(--color-border-2,rgba(127,127,127,.35));box-shadow:0 8px 24px rgba(0,0,0,.38);display:none;flex-direction:column;gap:2px;z-index:60}',
    '.cb-speed-menu::after{content:"";position:absolute;left:0;right:0;top:100%;height:8px}',
    '.cb-speed-wrap:hover .cb-speed-menu,.cb-speed-wrap.open .cb-speed-menu{display:flex}',
    '.cb-speed-opt{border:0!important;background:transparent!important;color:var(--color-text-1,var(--text-primary,#e5e7eb))!important;padding:4px 10px!important;border-radius:6px!important;font-size:12px!important;text-align:center;cursor:pointer;white-space:nowrap;width:100%}',
    '.cb-speed-opt:hover{background:var(--color-fill-2,rgba(127,127,127,.22))!important}',
    '.cb-speed-opt.is-active{color:rgb(var(--primary-6,64,128,255))!important;background:rgba(var(--primary-6,64,128,255),.16)!important;font-weight:600}',
    '.markdown-shadow-body .katex,.markdown-shadow-body .katex *{line-height:normal}',
    '.markdown-shadow-body .cb-nar-src-hidden{display:none!important}',
    '.markdown-shadow-body .cb-nar-root{--cb-nar-bg:rgba(15,23,42,.03);--cb-nar-bd:rgba(15,23,42,.12);--cb-nar-hd-hover:rgba(15,23,42,.05);--cb-nar-card-bg:rgba(255,255,255,.78);--cb-nar-fg:#111827;--cb-nar-fg2:#374151;--cb-nar-muted:#64748b;--cb-nar-rail:rgba(15,23,42,.14);--cb-nar-btn-bg:rgba(22,93,255,.08);--cb-nar-btn-fg:#165dff;margin:2px 0 12px;display:flex;flex-direction:column;gap:8px}',
    '.markdown-shadow-body[data-cb-theme="dark"] .cb-nar-root{--cb-nar-bg:rgba(255,255,255,.032);--cb-nar-bd:rgba(148,163,184,.22);--cb-nar-hd-hover:rgba(255,255,255,.055);--cb-nar-card-bg:rgba(255,255,255,.04);--cb-nar-fg:#f1f5f9;--cb-nar-fg2:#cbd5e1;--cb-nar-muted:#94a3b8;--cb-nar-rail:rgba(148,163,184,.26);--cb-nar-btn-bg:rgba(59,130,246,.14);--cb-nar-btn-fg:#93c5fd}',
    '.markdown-shadow-body .cb-nar-steps{border:1px solid var(--cb-nar-bd);border-radius:9px;background:var(--cb-nar-bg);overflow:hidden}',
    '.markdown-shadow-body .cb-nar-steps-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;cursor:pointer;font-size:12px!important;line-height:1.45!important;color:var(--cb-nar-fg2);user-select:none}',
    '.markdown-shadow-body .cb-nar-steps-hd:hover{background:var(--cb-nar-hd-hover)}',
    '.markdown-shadow-body .cb-nar-steps-l{display:flex;align-items:center;gap:6px;min-width:0;flex:1}',
    '.markdown-shadow-body .cb-nar-badge{font-size:10.5px!important;line-height:16px!important;height:17px;padding:0 6px;border-radius:4px;font-weight:600;background:var(--cb-nar-btn-bg);color:var(--cb-nar-btn-fg);white-space:nowrap;flex-shrink:0}',
    '.markdown-shadow-body .cb-nar-prev{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px!important;color:var(--cb-nar-muted)}',
    '.markdown-shadow-body .cb-nar-btn{border:none;background:var(--cb-nar-btn-bg);color:var(--cb-nar-btn-fg);border-radius:5px;padding:2px 8px;font-size:11px!important;line-height:16px!important;font-weight:600;cursor:pointer;flex-shrink:0}',
    '.markdown-shadow-body .cb-nar-btn:hover{filter:brightness(1.12)}',
    '.markdown-shadow-body .cb-nar-timeline{padding:9px 11px 10px 12px;border-top:1px solid var(--cb-nar-bd);display:flex;flex-direction:column;gap:8px}',
    '.markdown-shadow-body .cb-nar-step{display:flex;align-items:flex-start;gap:8px;position:relative;padding-left:2px;font-size:12.5px!important;line-height:1.58!important;color:var(--cb-nar-fg2);animation:cbNarSlideIn .18s ease-out}',
    '.markdown-shadow-body .cb-nar-step:not(:last-child)::before{content:"";position:absolute;left:10px;top:21px;bottom:-8px;width:1.5px;background:var(--cb-nar-rail)}',
    '.markdown-shadow-body .cb-nar-step.is-milestone{color:var(--cb-nar-fg);font-weight:500}',
    '.markdown-shadow-body .cb-nar-step.is-milestone .cb-nar-step-idx{background:var(--cb-nar-btn-bg);color:var(--cb-nar-btn-fg)}',
    '.markdown-shadow-body .cb-nar-step.is-substep{margin-left:14px;padding-left:8px;border-left:1.5px dashed var(--cb-nar-rail);font-size:12px!important;color:var(--cb-nar-muted)}',
    '.markdown-shadow-body .cb-nar-step.is-substep::before{display:none}',
    '.markdown-shadow-body .cb-nar-step.is-substep .cb-nar-step-idx{min-width:16px;height:16px;line-height:16px!important;font-size:9.5px!important;margin-top:2px;opacity:.82}',
    '.markdown-shadow-body .cb-nar-step-idx{min-width:18px;height:18px;border-radius:999px;background:rgba(148,163,184,.16);color:var(--cb-nar-muted);font-size:10px!important;line-height:18px!important;text-align:center;font-weight:600;flex-shrink:0;margin-top:1px;position:relative;z-index:1}',
    '.markdown-shadow-body .cb-nar-tag{font-size:10px!important;line-height:16px!important;height:16px;padding:0 5px;border-radius:4px;font-weight:600;flex-shrink:0;margin-top:2px;background:rgba(148,163,184,.16);color:var(--cb-nar-fg2)}',
    '.markdown-shadow-body .cb-nar-tag.is-blue{background:rgba(59,130,246,.14);color:#60a5fa}',
    '.markdown-shadow-body .cb-nar-tag.is-amber{background:rgba(245,158,11,.15);color:#f59e0b}',
    '.markdown-shadow-body .cb-nar-tag.is-green{background:rgba(34,197,94,.14);color:#22c55e}',
    '.markdown-shadow-body .cb-nar-tag.is-purple{background:rgba(168,85,247,.16);color:#c084fc}',
    '.markdown-shadow-body .cb-nar-tag.is-cyan{background:rgba(6,182,212,.14);color:#22d3ee}',
    '.markdown-shadow-body .cb-nar-step-body{min-width:0;flex:1;word-break:break-word;overflow-wrap:anywhere}',
    '.markdown-shadow-body .cb-nar-step-body code,.markdown-shadow-body .cb-nar-card-line code{font-size:.86em!important;padding:1px 5px;border-radius:4px;background:var(--cb-code-bg,rgba(148,163,184,.14));color:var(--cb-code-fg,var(--cb-nar-fg))}',
    '.markdown-shadow-body .cb-nar-card{border:1px solid var(--cb-nar-bd);border-left:3.5px solid #4ade80;border-radius:9px;padding:10px 13px;background:var(--cb-nar-card-bg);box-shadow:0 2px 10px rgba(0,0,0,.08);display:flex;flex-direction:column;gap:6px}',
    '.markdown-shadow-body .cb-nar-card.is-wait{border-left-color:#f59e0b}',
    '.markdown-shadow-body .cb-nar-card.is-run{border-left-color:#60a5fa}',
    '.markdown-shadow-body .cb-nar-card.is-warn{border-left-color:#f87171}',
    '.markdown-shadow-body .cb-nar-card.is-done{border-left-color:#4ade80}',
    '.markdown-shadow-body code[data-cb-img-chip="1"],.aionui-markdown code[data-cb-img-chip="1"]{cursor:pointer;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px}',
    '.markdown-shadow-body .cb-code-img-card,.aionui-markdown .cb-code-img-card{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 12px}',
    '.markdown-shadow-body .cb-code-img-thumb,.aionui-markdown .cb-code-img-thumb{display:block;max-width:min(520px,100%);max-height:360px;object-fit:contain;border-radius:8px;border:1px solid var(--cb-divider,rgba(148,163,184,.18));background:var(--cb-tbl-bg,rgba(15,23,42,.03));cursor:zoom-in;box-shadow:none}',
    '.markdown-shadow-body[data-cb-theme="dark"] .cb-code-img-thumb,[data-theme="dark"] .aionui-markdown .cb-code-img-thumb,body[arco-theme="dark"] .aionui-markdown .cb-code-img-thumb{border-color:rgba(255,255,255,.11);background:rgba(255,255,255,.02);box-shadow:none}',
    '.markdown-shadow-body .cb-receipt-badge,.aionui-markdown .cb-receipt-badge{display:inline-flex;align-items:center;vertical-align:middle;margin-right:6px;padding:0 6px;border-radius:4px;font-size:11px!important;font-weight:500;line-height:1.5!important;border:0;white-space:nowrap}',
    '.markdown-shadow-body .cb-receipt-badge.is-warn,.aionui-markdown .cb-receipt-badge.is-warn{color:#b45309;background:rgba(217,119,6,.08)}',
    '.markdown-shadow-body .cb-receipt-badge.is-info,.aionui-markdown .cb-receipt-badge.is-info{color:#1d4ed8;background:rgba(37,99,235,.07)}',
    '.markdown-shadow-body .cb-receipt-badge.is-err,.aionui-markdown .cb-receipt-badge.is-err{color:#b91c1c;background:rgba(220,38,38,.08)}',
    '.markdown-shadow-body[data-cb-theme="dark"] .cb-receipt-badge.is-warn,[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-warn,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-warn{color:#D9B97A;background:rgba(217,185,122,.10)}',
    '.markdown-shadow-body[data-cb-theme="dark"] .cb-receipt-badge.is-info,[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-info,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-info{color:#8DB8E8;background:rgba(141,184,232,.10)}',
    '.markdown-shadow-body[data-cb-theme="dark"] .cb-receipt-badge.is-err,[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-err,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-err{color:#DB9A94;background:rgba(219,154,148,.11)}',
    '.markdown-shadow-body .cb-nar-card-hd{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.markdown-shadow-body .cb-nar-st{display:inline-flex;align-items:center;gap:6px;font-size:11.5px!important;line-height:1.3!important;font-weight:700;color:var(--cb-nar-fg)}',
    '.markdown-shadow-body .cb-nar-dot{width:7px;height:7px;border-radius:50%;background:#4ade80;flex-shrink:0}',
    '.markdown-shadow-body .cb-nar-card.is-wait .cb-nar-dot{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.22);animation:cbNarPulse 1.6s ease-in-out infinite}',
    '.markdown-shadow-body .cb-nar-card.is-run .cb-nar-dot{background:#60a5fa;box-shadow:0 0 0 3px rgba(96,165,250,.22);animation:cbNarPulse 1.4s ease-in-out infinite}',
    '.markdown-shadow-body .cb-nar-card.is-warn .cb-nar-dot{background:#f87171}',
    '.markdown-shadow-body .cb-nar-card-body{display:flex;flex-direction:column;gap:7px;color:var(--cb-nar-fg);font-size:13.5px!important;line-height:1.72!important}',
    '.markdown-shadow-body .cb-nar-card-line{margin:0;word-break:break-word;overflow-wrap:anywhere}',
    '.markdown-shadow-body .cb-nar-card-line.is-sub{font-size:12.5px!important;color:var(--cb-nar-fg2);padding-top:4px;border-top:1px dashed var(--cb-nar-bd)}',
    '.markdown-shadow-body .cb-nar-raw-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 9px;margin:0 0 8px;border:1px dashed var(--cb-nar-bd);border-radius:7px;font-size:11.5px!important;color:var(--cb-nar-muted)}',
    '@keyframes cbNarPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.5;transform:scale(1.18)}}',
    '@keyframes cbNarSlideIn{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}',
    '@media (prefers-reduced-motion:reduce){.markdown-shadow-body .cb-nar-dot,.markdown-shadow-body .cb-nar-step{animation:none!important}}',
  ].join('\n');
  // 顶层灯箱与右侧文档预览区 (.aionui-markdown) 样式（必须注入 document.head，Shadow 隔离看不到）
  var TOP_STYLE_TEXT = [
    '.aionui-markdown{--cb-body-fg:#1f2937;--cb-strong-fg:#0b1220;--cb-muted-fg:#4b5563;--cb-heading-1:#0b1220;--cb-heading-2:#111827;--cb-heading-3:#1e293b;--cb-heading-4:#334155;--cb-accent-bar:rgba(37,99,235,.62);--cb-divider:rgba(15,23,42,.12);--cb-divider-soft:rgba(15,23,42,.08);--cb-tbl-bg:#ffffff;--cb-tbl-border:#dce1ea;--cb-tbl-head-border:#c5cedd;--cb-tbl-th-bg:#f3f5f9;--cb-tbl-th-fg:#111827;--cb-tbl-stripe:rgba(15,23,42,.024);--cb-tbl-hover:rgba(37,99,235,.06);--cb-tbl-shadow:0 1px 3px rgba(15,23,42,.06);--cb-code-bg:rgba(15,23,42,.055);--cb-code-border:rgba(15,23,42,.12);--cb-code-fg:#1e293b;--cb-quote-bg:rgba(15,23,42,.03);--cb-quote-border:rgba(37,99,235,.52);--cb-quote-fg:#374151;--cb-marker:rgba(15,23,42,.45);--cb-link-fg:#1d4ed8;--cb-scroll-thumb:rgba(15,23,42,.18);color:var(--cb-body-fg);-webkit-font-smoothing:antialiased}',
    '[data-theme="dark"] .aionui-markdown,body[arco-theme="dark"] .aionui-markdown{--cb-body-fg:#e5e9f0;--cb-strong-fg:#ffffff;--cb-muted-fg:#9ca3af;--cb-heading-1:#ffffff;--cb-heading-2:#f3f6fc;--cb-heading-3:#e6edf7;--cb-heading-4:#cfd8e6;--cb-accent-bar:rgba(141,184,232,.68);--cb-divider:rgba(255,255,255,.13);--cb-divider-soft:rgba(255,255,255,.08);--cb-tbl-bg:rgba(255,255,255,.02);--cb-tbl-border:rgba(255,255,255,.13);--cb-tbl-head-border:rgba(255,255,255,.22);--cb-tbl-th-bg:rgba(255,255,255,.068);--cb-tbl-th-fg:#f8fafc;--cb-tbl-stripe:rgba(255,255,255,.026);--cb-tbl-hover:rgba(77,159,255,.09);--cb-tbl-shadow:0 2px 6px rgba(0,0,0,.22);--cb-code-bg:rgba(255,255,255,.085);--cb-code-border:rgba(255,255,255,.15);--cb-code-fg:#e2e8f0;--cb-quote-bg:rgba(255,255,255,.032);--cb-quote-border:rgba(141,184,232,.58);--cb-quote-fg:#d1d9e6;--cb-marker:rgba(255,255,255,.45);--cb-link-fg:#6cb0ff;--cb-scroll-thumb:rgba(255,255,255,.22)}',
    '.aionui-markdown strong{font-weight:700;color:var(--cb-strong-fg)}',
    '.aionui-markdown h1{padding-bottom:7px;border-bottom:1px solid var(--cb-divider);color:var(--cb-heading-1)}',
    '.aionui-markdown h2{padding-bottom:5px;border-bottom:1px solid var(--cb-divider-soft);color:var(--cb-heading-2)}',
    '.aionui-markdown h3{padding-left:0;border-left:0;color:var(--cb-heading-3)}',
    '.aionui-markdown h3:has(.katex){padding-left:0;border-left:0}',
    '.markdown-shadow-body h3:has([data-cb-color-fix="1"]),.aionui-markdown h3:has([data-cb-color-fix="1"]){padding-left:0;border-left:0}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6) [data-cb-color-fix="1"],.aionui-markdown :is(h1,h2,h3,h4,h5,h6) [data-cb-color-fix="1"]{font-weight:700}',
    '.markdown-shadow-body h3[data-cb-color-fix="1"],.aionui-markdown h3[data-cb-color-fix="1"]{padding-left:0;border-left:0}',
    '.markdown-shadow-body :is(h1,h2,h3,h4,h5,h6)[data-cb-color-fix="1"],.aionui-markdown :is(h1,h2,h3,h4,h5,h6)[data-cb-color-fix="1"]{font-weight:700}',
    '.markdown-shadow-body [data-cb-color-fix="1"] :is(strong,b,em,span),.aionui-markdown [data-cb-color-fix="1"] :is(strong,b,em,span){color:inherit!important}',
    '.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex{font-family:var(--app-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif)!important;font-size:1em!important;line-height:inherit!important;white-space:normal!important}',
    '.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex .base{display:inline!important;white-space:normal!important;width:auto!important}',
    '.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex .textbf,.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex .textrm,.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex .text,.aionui-markdown :is(h1,h2,h3,h4,h5,h6) .katex .mord{font-family:inherit!important}',
    '.aionui-markdown div[data-cb-table-wrap="1"],.aionui-markdown div:has(>table:not([data-cb-media-table="1"])){display:block;width:fit-content!important;max-width:100%!important;overflow-x:auto!important;margin:12px 0!important;border:1px solid var(--cb-tbl-border);border-radius:8px;background:transparent;box-shadow:none;scrollbar-width:thin;scrollbar-color:var(--cb-scroll-thumb) transparent}',
    '.aionui-markdown table:not([data-cb-media-table="1"]){width:auto!important;min-width:0!important;max-width:100%;border-collapse:collapse!important;border:0!important;margin:0!important;background:transparent}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) th{padding:7px 14px!important;min-width:0!important;background:var(--cb-tbl-th-bg)!important;color:var(--cb-tbl-th-fg)!important;font-weight:600!important;font-size:.91em!important;line-height:1.45!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid var(--cb-tbl-head-border)!important;word-break:keep-all;overflow-wrap:break-word;vertical-align:middle}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) td{padding:7px 14px!important;min-width:0!important;border-top:0!important;border-left:0!important;border-right:0!important;border-bottom:1px solid var(--cb-tbl-border)!important;font-size:.93em!important;line-height:1.55!important;vertical-align:top;font-variant-numeric:tabular-nums;word-break:normal;overflow-wrap:break-word}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) thead>tr:first-child>th,.aionui-markdown table:not([data-cb-media-table="1"]) thead>tr:first-child>td,.aionui-markdown table:not([data-cb-media-table="1"]) tbody:first-child>tr:first-child>td,.aionui-markdown table:not([data-cb-media-table="1"]) tbody:first-child>tr:first-child>th{border-top:0!important}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) tbody:last-child>tr:last-child>td,.aionui-markdown table:not([data-cb-media-table="1"]) tbody:last-child>tr:last-child>th,.aionui-markdown table:not([data-cb-media-table="1"]) tfoot:last-child>tr:last-child>td{border-bottom:0!important}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) tr>th:first-child,.aionui-markdown table:not([data-cb-media-table="1"]) tr>td:first-child{border-left:0!important}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) tr>th:last-child,.aionui-markdown table:not([data-cb-media-table="1"]) tr>td:last-child{border-right:0!important}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) tbody tr{transition:background-color .12s ease}',
    '.aionui-markdown table:not([data-cb-media-table="1"]) tbody tr:hover{background:var(--cb-tbl-hover)}',
    '.aionui-markdown code:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:500!important;font-size:.875em!important;line-height:1.45!important;padding:1px 5px!important;vertical-align:baseline;border-radius:4px!important;background:var(--cb-code-bg)!important;border:1px solid transparent!important;color:var(--cb-code-fg)!important;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Consolas),"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif!important}',
    '.aionui-markdown code[data-cb-code-tone="idx"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]),.aionui-markdown code[data-cb-code-tone="tag"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important}',
    '.aionui-markdown code[data-cb-img-chip="1"]{cursor:pointer;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px}',
    '.aionui-markdown .cb-code-img-card{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0 12px}',
    '.aionui-markdown .cb-code-img-thumb{display:block;max-width:min(520px,100%);max-height:360px;object-fit:contain;border-radius:8px;border:1px solid var(--cb-divider,rgba(148,163,184,.18));background:var(--cb-tbl-bg,rgba(15,23,42,.03));cursor:zoom-in;box-shadow:none}',
    '.aionui-markdown .cb-receipt-badge{display:inline-flex;align-items:center;vertical-align:middle;margin-right:6px;padding:0 6px;border-radius:4px;font-size:11px!important;font-weight:500;line-height:1.5!important;border:0;white-space:nowrap}',
    '.aionui-markdown .cb-receipt-badge.is-warn{color:#b45309;background:rgba(217,119,6,.08)}',
    '.aionui-markdown .cb-receipt-badge.is-info{color:#1d4ed8;background:rgba(37,99,235,.07)}',
    '.aionui-markdown .cb-receipt-badge.is-err{color:#b91c1c;background:rgba(220,38,38,.08)}',
    '[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-warn,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-warn{color:#D9B97A;background:rgba(217,185,122,.10)}',
    '[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-info,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-info{color:#8DB8E8;background:rgba(141,184,232,.10)}',
    '[data-theme="dark"] .aionui-markdown .cb-receipt-badge.is-err,body[arco-theme="dark"] .aionui-markdown .cb-receipt-badge.is-err{color:#DB9A94;background:rgba(219,154,148,.11)}',
    '.aionui-markdown code[data-cb-code-tone="ok"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important;color:#15803d!important;background:rgba(22,163,74,.08)!important}',
    '[data-theme="dark"] .aionui-markdown code[data-cb-code-tone="ok"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#7FC8A0!important;background:rgba(127,200,160,.11)!important}',
    '.aionui-markdown code[data-cb-code-tone="err"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){font-weight:600!important;color:#b91c1c!important;background:rgba(220,38,38,.08)!important}',
    '[data-theme="dark"] .aionui-markdown code[data-cb-code-tone="err"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#DB9A94!important;background:rgba(219,154,148,.12)!important}',
    '.aionui-markdown code[data-cb-code-tone="file"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#0369a1!important;background:rgba(2,132,199,.06)!important}',
    '[data-theme="dark"] .aionui-markdown code[data-cb-code-tone="file"]:not(pre code):not(.group code):not([data-streamdown="code-block"] code):not([class*="language-"]){color:#8DB8E8!important;background:rgba(141,184,232,.09)!important}',
    '.aionui-markdown blockquote{margin:12px 0;padding:10px 14px;border-inline-start:3.5px solid var(--cb-quote-border);background:var(--cb-quote-bg);border-radius:0 8px 8px 0;color:var(--cb-quote-fg)}',
    '.aionui-markdown blockquote>p:first-child{margin-top:0}.aionui-markdown blockquote>p:last-child{margin-bottom:0}',
    '.aionui-markdown :is(ul,ol) :is(ul,ol){margin:4px 0 6px;padding-inline-start:18px;font-size:1em;color:var(--cb-body-fg)}',
    '.aionui-markdown li::marker{color:var(--cb-marker);font-weight:600}',
    '.aionui-markdown a{color:var(--cb-link-fg);word-break:normal;overflow-wrap:anywhere;text-underline-offset:3px}',
    '.aionui-markdown hr{margin:18px 0;border:none;border-top:1px solid var(--cb-divider)}',
    '.cb-attach-send-enabled{cursor:pointer!important;pointer-events:auto!important;opacity:1!important}',
    '#cb-lightbox-root{position:fixed;inset:0;z-index:2147483647;background:rgba(10,12,16,.86);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center}',
    '#cb-lightbox-root.open{display:flex}',
    '#cb-lightbox-root .cb-stage{position:fixed;inset:0;z-index:1;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none}',
    '#cb-lightbox-root img,#cb-lightbox-root video{max-width:90vw;max-height:82vh;border-radius:10px;box-shadow:0 18px 56px rgba(0,0,0,.55);transform-origin:center center;user-select:none;-webkit-user-drag:none}',
    '#cb-lightbox-root .cb-nav,#cb-lightbox-root .cb-top,#cb-lightbox-root .cb-zoombar,#cb-lightbox-root .cb-caption{z-index:2}',
    '#cb-lightbox-root .cb-nav{position:fixed;top:50%;transform:translateY(-50%);width:44px;height:44px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:rgba(18,20,26,.84);backdrop-filter:blur(12px);color:#fff;cursor:pointer;font-size:22px;box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-nav:hover{background:rgba(40,44,56,.92)}',
    '#cb-lightbox-root .cb-prev{left:16px}#cb-lightbox-root .cb-next{right:16px}',
    '#cb-lightbox-root .cb-top{position:fixed;top:14px;right:14px;display:flex;gap:8px;padding:6px;border-radius:14px;background:rgba(18,20,26,.84);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-top button{border:0;border-radius:10px;padding:7px 12px;background:transparent;color:#fff;cursor:pointer}',
    '#cb-lightbox-root .cb-top button:hover{background:rgba(255,255,255,.12)}',
    '#cb-lightbox-root .cb-zoombar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;gap:10px;align-items:center;padding:8px 14px;border-radius:999px;background:rgba(18,20,26,.84);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-zoombar button{border:0;background:transparent;color:#fff;cursor:pointer;font-size:14px;min-width:28px;padding:4px 6px;border-radius:8px}',
    '#cb-lightbox-root .cb-zoombar button:hover{background:rgba(255,255,255,.12)}',
    '#cb-lightbox-root .cb-caption{position:fixed;left:50%;bottom:68px;transform:translateX(-50%);max-width:min(80vw,720px);padding:6px 14px;border-radius:999px;background:rgba(18,20,26,.72);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.1);color:rgba(255,255,255,.9);font-size:13px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}',
    '#cb-lightbox-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;background:rgba(20,24,32,.9);color:#fff;font-size:13px;display:none}',
    '.cb-attach-media{margin-top:6px;border:1px solid var(--color-border-2,var(--border-base,rgba(127,127,127,.3)));border-radius:10px;background:var(--color-bg-2,var(--bg-2,rgba(32,35,44,.88)));color:var(--color-text-1,var(--text-primary,#e5e7eb));padding:8px;max-width:440px}',
    '.cb-attach-media.is-compact{margin-top:0;padding:4px;max-width:190px;border-radius:8px}',
    '.cb-attach-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:6px;color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-attach-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:280px;font-weight:500;color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-attach-size{color:var(--color-text-2,var(--text-secondary,#9ca3af));flex-shrink:0}',
    '.cb-attach-media video{width:100%;max-height:280px;border-radius:8px;display:block;background:#000}',
    '.cb-attach-media.is-compact video{width:176px;height:98px;max-height:98px;object-fit:cover;border-radius:6px}',
    '.cb-attach-media audio{width:100%;min-width:260px;height:36px;display:block}',
    '.cb-attach-media.is-compact audio{width:196px;min-width:160px;height:32px}',
    '.cb-attach-img{width:100%;max-width:280px;max-height:220px;object-fit:contain;border-radius:8px;display:block;cursor:zoom-in}',
    '.cb-attach-media.is-compact .cb-attach-img{width:64px;height:64px;object-fit:cover;object-position:center;border-radius:6px}',
    '.arco-image.object-cover .arco-image-img{width:100%!important;height:100%!important;object-fit:cover!important;object-position:center!important;display:block!important}',
    '.arco-image.object-contain .arco-image-img{width:100%!important;height:100%!important;object-fit:contain!important;object-position:center!important;display:block!important}',
    '.arco-image-preview-img{object-fit:contain!important;max-width:92vw;max-height:86vh}',
    '.sendbox-panel .arco-image.object-cover{width:64px!important;height:64px!important;background:var(--color-fill-2,rgba(127,127,127,.14));border-radius:7px;overflow:hidden}',
    '.message-item .arco-image.object-cover:not(.cb-in-group){width:auto!important;height:auto!important;max-width:min(320px,76vw)!important;max-height:260px!important;background:var(--color-fill-2,rgba(127,127,127,.12));border-radius:8px;overflow:hidden}',
    '.message-item .arco-image-preview-group .arco-image.object-cover{width:108px!important;height:108px!important;border-radius:8px;overflow:hidden}',
    '.message-item .arco-image.object-cover:not(.cb-in-group) .arco-image-img{width:auto!important;height:auto!important;max-width:min(320px,76vw)!important;max-height:260px!important;min-width:60px;min-height:60px;object-fit:contain!important;object-position:center!important}',
    '.message-item .arco-image-preview-group .arco-image.object-cover .arco-image-img{width:100%!important;height:100%!important;object-fit:cover!important}',
    '.sendbox-panel.cb-drop-active{outline:2px dashed var(--color-primary-6,#3b82f6)!important;outline-offset:2px}',
    '@media (max-width:767px){',
    '  .message-item .arco-image-preview-group .arco-image.object-cover{width:88px!important;height:88px!important}',
    '  .cb-attach-media{max-width:100%!important}',
    '  .cb-attach-tools button,.cb-attach-file-actions button{min-height:32px;padding:4px 11px;font-size:12.5px}',
    '  #cb-lightbox-root .cb-top{top:max(10px,env(safe-area-inset-top));right:10px;padding:4px}',
    '  #cb-lightbox-root .cb-top button{padding:7px 10px;font-size:13px}',
    '  #cb-lightbox-root .cb-zoombar{bottom:max(12px,env(safe-area-inset-bottom));padding:6px 12px}',
    '  #cb-lightbox-root .cb-caption{bottom:calc(62px + env(safe-area-inset-bottom));max-width:88vw}',
    '  #cb-lightbox-root .cb-nav{width:38px;height:38px;font-size:20px}',
    '  #cb-lightbox-root .cb-prev{left:8px}',
    '  #cb-lightbox-root .cb-next{right:8px}',
    '}',
    '.cb-attach-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center}',
    '.cb-attach-media.is-compact .cb-attach-tools{margin-top:4px;gap:4px}',
    '.cb-attach-tools button{border:1px solid var(--color-border-2,rgba(127,127,127,.32));background:var(--color-fill-2,rgba(127,127,127,.16));color:var(--color-text-1,var(--text-primary,#e5e7eb));border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer;line-height:1.4}',
    '.cb-attach-tools button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-attach-tools button.is-active{color:rgb(var(--primary-6,64,128,255));border-color:rgba(var(--primary-6,64,128,255),.55);background:rgba(var(--primary-6,64,128,255),.14);font-weight:600}',
    '.cb-speed-wrap{position:relative;display:inline-flex;align-items:center}',
    '.cb-speed-menu{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);min-width:68px;padding:4px;border-radius:8px;background:var(--color-bg-popup,var(--color-bg-3,#23262f));border:1px solid var(--color-border-2,rgba(127,127,127,.35));box-shadow:0 8px 24px rgba(0,0,0,.38);display:none;flex-direction:column;gap:2px;z-index:60}',
    '.cb-speed-menu::after{content:"";position:absolute;left:0;right:0;top:100%;height:8px}',
    '.cb-speed-wrap:hover .cb-speed-menu,.cb-speed-wrap.open .cb-speed-menu{display:flex}',
    '.cb-speed-opt{border:0!important;background:transparent!important;color:var(--color-text-1,var(--text-primary,#e5e7eb))!important;padding:4px 10px!important;border-radius:6px!important;font-size:12px!important;text-align:center;cursor:pointer;white-space:nowrap;width:100%}',
    '.cb-speed-opt:hover{background:var(--color-fill-2,rgba(127,127,127,.22))!important}',
    '.cb-speed-opt.is-active{color:rgb(var(--primary-6,64,128,255))!important;background:rgba(var(--primary-6,64,128,255),.16)!important;font-weight:600}',
    '.cb-attach-file-actions{display:flex;gap:6px;margin-top:4px}',
    '.cb-attach-file-actions button{border:1px solid var(--color-border-2,rgba(127,127,127,.32));background:var(--color-fill-2,rgba(127,127,127,.16));color:var(--color-text-1,var(--text-primary,#e5e7eb));border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer;line-height:1.4}',
    '.cb-attach-file-actions button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-attach-err{font-size:12px;color:var(--color-text-2,var(--text-secondary,#9ca3af));margin-top:4px}',
  ].join('\n');

  function extOf(p) {
    var s = String(p || '').split('?')[0].split('#')[0];
    var m = s.toLowerCase().match(/(\.[a-z0-9]+)$/);
    return m ? m[1] : '';
  }

  function isStreamPath(p) {
    return !!STREAM_EXTS[extOf(p)];
  }

  function isNativeDocPath(p) {
    return !!NATIVE_DOC_EXTS[extOf(p)];
  }

  function isDesktopElectron() {
    if (typeof window !== 'undefined' && window.electronAPI) return true;
    return typeof location !== 'undefined' && location && location.protocol === 'file:';
  }

  function getApiBase() {
    if (typeof window !== 'undefined' && window.__backendPort) {
      return 'http://127.0.0.1:' + window.__backendPort;
    }
    return '';
  }

  function fileUrlFromWinPath(localPath) {
    var clean = normalizeWinDrivePath(localPath).replace(/\\/g, '/');
    if (!/^[A-Za-z]:\//.test(clean)) return '';
    var parts = clean.split('/');
    var drive = parts[0];
    var rest = parts.slice(1).map(function (seg) { return encodeURIComponent(seg); }).join('/');
    return 'file:///' + drive + '/' + rest;
  }

  function rawMediaUrl(localPath) {
    return mediaBase + '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(localPath) + '&tok=' + encodeURIComponent(mediaToken);
  }

  function mediaStreamSources(localPath) {
    var clean = normalizeWinDrivePath(localPath);
    if (!clean) return [];
    var sources = [];
    var desktop = isDesktopElectron();
    var isWinAbs = /^[A-Za-z]:[\\/]/.test(clean);
    var apiBase = getApiBase();

    if (desktop && isWinAbs) {
      var furl = fileUrlFromWinPath(clean);
      if (furl) sources.push(furl);
    }
    sources.push(apiBase + '/api/fs/stream?kind=local&path=' + encodeURIComponent(clean));
    if (!desktop || !isWinAbs) {
      sources.push(apiBase + '/api/fs/stream?kind=upload&path=' + encodeURIComponent(clean));
    }
    var isRemoteWeb = typeof location !== 'undefined' && location
      && (location.protocol === 'http:' || location.protocol === 'https:')
      && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost'
      && location.hostname !== '::1' && location.hostname !== '[::1]'
      && !window.__backendPort;
    if (isRemoteWeb) {
      sources.push('/api/__cb/local-media?path=' + encodeURIComponent(clean));
    } else {
      sources.push(rawMediaUrl(clean));
    }
    return sources;
  }

  function attachMediaWithFallback(mediaEl, sources, onAllFailed) {
    var idx = 0;
    var tryNext = function () {
      if (idx >= sources.length) {
        if (typeof onAllFailed === 'function') onAllFailed();
        return;
      }
      mediaEl.src = sources[idx++];
    };
    mediaEl.addEventListener('error', function () {
      tryNext();
    });
    tryNext();
  }

  function openInSystem(localPath) {
    var clean = normalizeWinDrivePath(localPath);
    if (!clean || typeof window.fetch !== 'function') return;
    var headers = { 'Content-Type': 'application/json' };
    var csrf = readCsrfToken();
    if (csrf) headers['x-csrf-token'] = csrf;
    window.fetch(getApiBase() + '/api/fs/open-system', {
      method: 'POST',
      credentials: 'include',
      headers: headers,
      body: JSON.stringify({ path: clean }),
    }).then(function (r) {
      if (!r || !r.ok) toast('打开失败');
    }).catch(function () { toast('打开失败'); });
  }

  function currentAionUiTheme() {
    try {
      var docEl = document.documentElement;
      if (docEl && typeof docEl.getAttribute === 'function') {
        var dt = docEl.getAttribute('data-theme');
        if (dt === 'dark') return 'dark';
        if (dt === 'light') return 'light';
      }
      if (document.body && typeof document.body.getAttribute === 'function') {
        if (document.body.getAttribute('arco-theme') === 'dark') return 'dark';
      }
    } catch (e) { /* */ }
    return 'light';
  }

  function syncShadowTheme(root) {
    try {
      if (!root || typeof root.querySelector !== 'function') return;
      var bodyEl = root.querySelector('.markdown-shadow-body');
      if (!bodyEl || typeof bodyEl.setAttribute !== 'function') return;
      var theme = currentAionUiTheme();
      if (typeof bodyEl.getAttribute !== 'function' || bodyEl.getAttribute('data-cb-theme') !== theme) {
        bodyEl.setAttribute('data-cb-theme', theme);
      }
    } catch (e) { /* */ }
  }

  function syncAllShadowThemes() {
    try {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
      var hosts = document.querySelectorAll('.markdown-shadow');
      for (var i = 0; i < hosts.length; i += 1) {
        var sr = hosts[i] && hosts[i].shadowRoot;
        if (!sr) continue;
        syncShadowTheme(sr);
        ensureStyle(sr);
      }
    } catch (e) { /* */ }
  }

  function ensureStyle(root) {
    try {
      if (!root) return;
      var existing = typeof root.getElementById === 'function' ? root.getElementById(STYLE_ID) : null;
      if (existing) {
        if (existing.textContent !== SHADOW_STYLE_TEXT) {
          existing.textContent = SHADOW_STYLE_TEXT;
        }
        // AionUi 切换主题时会删掉再追加自带 <style>，需确保本样式始终位于末尾保持层叠优先级
        if (root.lastElementChild && root.lastElementChild !== existing && typeof root.appendChild === 'function') {
          root.appendChild(existing);
        }
        return;
      }
      var st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = SHADOW_STYLE_TEXT;
      root.appendChild(st);
    } catch (e) { /* */ }
  }

  function ensureTopStyle() {
    try {
      if (document.getElementById(TOP_STYLE_ID)) return;
      var st = document.createElement('style');
      st.id = TOP_STYLE_ID;
      st.textContent = TOP_STYLE_TEXT;
      (document.head || document.documentElement).appendChild(st);
    } catch (e) { /* */ }
  }

  function toast(msg, durationMs) {
    ensureTopStyle();
    var el = document.getElementById('cb-lightbox-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cb-lightbox-toast';
      document.body.appendChild(el);
    }
    el.textContent = String(msg || '');
    el.style.display = 'block';
    clearTimeout(toast._t);
    var ms = (typeof durationMs === 'number' && durationMs > 0) ? durationMs : 1400;
    toast._t = setTimeout(function () { el.style.display = 'none'; }, ms);
  }

  var lb = {
    open: false,
    items: [],
    index: 0,
    scale: 1,
    fit: true,
    tx: 0,
    ty: 0,
    drag: null,
    kind: 'image',
  };

  function activeMediaEl(root) {
    root = root || ensureLightbox();
    return lb.kind === 'video' ? root.querySelector('video') : root.querySelector('img');
  }

  function bindMediaDrag(el) {
    if (!el || el.__cbDragBound) return;
    el.__cbDragBound = true;
    el.draggable = false;
    el.addEventListener('dblclick', function (ev) {
      ev.preventDefault();
      toggleFitNative();
    });
    el.addEventListener('pointerdown', function (ev) {
      if (lb.scale <= 1.01 && lb.fit) return;
      if (ev.button != null && ev.button !== 0) return;
      lb.drag = { x: ev.clientX, y: ev.clientY, tx: lb.tx, ty: lb.ty };
      el.style.cursor = 'grabbing';
      try { el.setPointerCapture(ev.pointerId); } catch (e) { /* */ }
    });
    el.addEventListener('pointermove', function (ev) {
      if (!lb.drag) return;
      lb.tx = lb.drag.tx + (ev.clientX - lb.drag.x);
      lb.ty = lb.drag.ty + (ev.clientY - lb.drag.y);
      applyTransform();
    });
    el.addEventListener('pointerup', function () {
      lb.drag = null;
      applyTransform();
    });
    el.addEventListener('pointercancel', function () {
      lb.drag = null;
      applyTransform();
    });
  }

  function ensureLightbox() {
    ensureTopStyle();
    var root = document.getElementById('cb-lightbox-root');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'cb-lightbox-root';
    root.innerHTML = ''
      + '<div class="cb-stage">'
      + '  <img alt="" hidden />'
      + '  <video controls playsinline hidden></video>'
      + '</div>'
      + '<button type="button" class="cb-nav cb-prev" aria-label="prev">‹</button>'
      + '<button type="button" class="cb-nav cb-next" aria-label="next">›</button>'
      + '<div class="cb-caption"></div>'
      + '<div class="cb-top">'
      + '  <button type="button" data-act="copy">复制</button>'
      + '  <button type="button" data-act="download">下载</button>'
      + '  <button type="button" data-act="close">×</button>'
      + '</div>'
      + '<div class="cb-zoombar">'
      + '  <button type="button" data-act="zoom-out" title="缩小" aria-label="缩小">−</button>'
      + '  <button type="button" data-act="zoom-pct" title="在适配与 1:1 间切换" aria-label="缩放比例">100%</button>'
      + '  <button type="button" data-act="zoom-in" title="放大" aria-label="放大">+</button>'
      + '</div>';
    document.body.appendChild(root);

    var stage = root.querySelector('.cb-stage');
    root.addEventListener('click', function (ev) {
      if (ev.target === root || ev.target === stage) closeLightbox();
    });
    root.querySelector('[data-act="close"]').addEventListener('click', closeLightbox);
    root.querySelector('.cb-prev').addEventListener('click', function () { showIndex(lb.index - 1); });
    root.querySelector('.cb-next').addEventListener('click', function () { showIndex(lb.index + 1); });
    root.querySelector('[data-act="zoom-in"]').addEventListener('click', function () { setScale(lb.scale * 1.2); });
    root.querySelector('[data-act="zoom-out"]').addEventListener('click', function () { setScale(lb.scale / 1.2); });
    root.querySelector('[data-act="zoom-pct"]').addEventListener('click', toggleFitNative);
    root.querySelector('[data-act="copy"]').addEventListener('click', copyCurrent);
    root.querySelector('[data-act="download"]').addEventListener('click', downloadCurrent);

    root.addEventListener('wheel', function (ev) {
      if (!lb.open) return;
      ev.preventDefault();
      setScale(lb.scale * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    // 移动端触控手势：单指左右滑动切图（1x 态），双指捏合缩放
    var touchState = null;
    stage.addEventListener('touchstart', function (ev) {
      if (!lb.open || !ev.touches) return;
      if (ev.touches.length === 2) {
        var t0 = ev.touches[0];
        var t1 = ev.touches[1];
        var dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
        touchState = { mode: 'pinch', dist: dist, baseScale: lb.scale };
      } else if (ev.touches.length === 1 && lb.scale <= 1.05) {
        touchState = { mode: 'swipe', x: ev.touches[0].clientX, y: ev.touches[0].clientY, t: Date.now() };
      } else {
        touchState = null;
      }
    }, { passive: true });
    stage.addEventListener('touchmove', function (ev) {
      if (!lb.open || !touchState || !ev.touches) return;
      if (touchState.mode === 'pinch' && ev.touches.length === 2) {
        ev.preventDefault();
        var t0 = ev.touches[0];
        var t1 = ev.touches[1];
        var dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY) || 1;
        setScale(touchState.baseScale * (dist / touchState.dist));
      }
    }, { passive: false });
    stage.addEventListener('touchend', function (ev) {
      if (!lb.open || !touchState) return;
      if (touchState.mode === 'swipe' && ev.changedTouches && ev.changedTouches.length) {
        var ct = ev.changedTouches[0];
        var dx = ct.clientX - touchState.x;
        var dy = ct.clientY - touchState.y;
        if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.35 && Date.now() - touchState.t < 700) {
          showIndex(lb.index + (dx < 0 ? 1 : -1));
        }
      }
      touchState = null;
    }, { passive: true });

    var img = root.querySelector('img');
    var video = root.querySelector('video');
    bindMediaDrag(img);
    bindMediaDrag(video);

    document.addEventListener('keydown', function (ev) {
      if (!lb.open) return;
      if (ev.key === 'Escape') closeLightbox();
      else if (ev.key === 'ArrowLeft') showIndex(lb.index - 1);
      else if (ev.key === 'ArrowRight') showIndex(lb.index + 1);
      else if (ev.key === '+' || ev.key === '=') setScale(lb.scale * 1.2);
      else if (ev.key === '-' || ev.key === '_') setScale(lb.scale / 1.2);
      else if (ev.key === '0') {
        lb.fit = true;
        lb.scale = 1;
        lb.tx = 0;
        lb.ty = 0;
        applyTransform();
      }
    });
    return root;
  }

  function applyTransform() {
    var root = ensureLightbox();
    var el = activeMediaEl(root);
    el.style.transform = 'translate(' + lb.tx + 'px,' + lb.ty + 'px) scale(' + lb.scale + ')';
    el.style.cursor = (lb.scale > 1.01) ? (lb.drag ? 'grabbing' : 'grab') : 'zoom-in';
    var pct = root.querySelector('[data-act="zoom-pct"]');
    // 适配态也显示 100%；滚轮/加减或 1:1 后同步实际比例
    pct.textContent = Math.round(lb.scale * 100) + '%';
    pct.title = lb.fit ? '当前：适配（点击切到 1:1）' : '当前：' + Math.round(lb.scale * 100) + '%（点击切回适配）';
    pct.setAttribute('aria-label', pct.title);
  }

  function setScale(s) {
    lb.scale = Math.max(0.25, Math.min(5, s));
    lb.fit = false;
    applyTransform();
  }

  function toggleFitNative() {
    var el = activeMediaEl();
    if (lb.fit) {
      var nw = el.naturalWidth || el.videoWidth || 0;
      var cw = el.clientWidth || 0;
      var realRatio = (nw && cw) ? (nw / Math.max(1, cw)) : 2;
      lb.fit = false;
      lb.scale = Math.max(1.5, Math.min(5, realRatio));
      lb.tx = 0;
      lb.ty = 0;
    } else {
      lb.fit = true;
      lb.scale = 1;
      lb.tx = 0;
      lb.ty = 0;
    }
    applyTransform();
  }

  function showIndex(i) {
    if (!lb.items.length) return;
    lb.index = (i + lb.items.length) % lb.items.length;
    var item = lb.items[lb.index];
    var root = ensureLightbox();
    var img = root.querySelector('img');
    var video = root.querySelector('video');
    var cap = root.querySelector('.cb-caption');
    lb.kind = item.kind || 'image';
    lb.scale = 1;
    lb.fit = true;
    lb.tx = 0;
    lb.ty = 0;
    if (lb.kind === 'video') {
      img.hidden = true;
      video.hidden = false;
      video.src = item.src;
      try { video.play(); } catch (e) { /* */ }
    } else {
      video.pause();
      video.removeAttribute('src');
      video.hidden = true;
      img.hidden = false;
      img.src = item.src;
      img.alt = item.alt || '';
    }
    cap.textContent = (lb.items.length > 1 ? (lb.index + 1) + '/' + lb.items.length + ' · ' : '') + (item.alt || '');
    root.querySelector('.cb-prev').style.display = lb.items.length > 1 ? '' : 'none';
    root.querySelector('.cb-next').style.display = lb.items.length > 1 ? '' : 'none';
    applyTransform();
  }

  function openLightbox(items, index) {
    lb.items = items || [];
    if (!lb.items.length) return;
    ensureLightbox().classList.add('open');
    lb.open = true;
    showIndex(index || 0);
  }

  function closeLightbox() {
    var root = document.getElementById('cb-lightbox-root');
    if (!root) return;
    root.classList.remove('open');
    lb.open = false;
    var video = root.querySelector('video');
    try { video.pause(); } catch (e) { /* */ }
  }

  function copyImageElement(img) {
    if (!img) { toast('复制失败'); return; }
    var writeBlob = function (blob) {
      if (!blob || !navigator.clipboard || !window.ClipboardItem) {
        toast('复制失败');
        return;
      }
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(function () {
        toast('已复制图片');
      }).catch(function () { toast('复制失败'); });
    };
    try {
      var w = img.naturalWidth || img.width || 0;
      var h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0) {
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob(function (blob) {
          if (blob) {
            writeBlob(blob);
          } else if (typeof window.fetch === 'function' && (img.currentSrc || img.src)) {
            window.fetch(img.currentSrc || img.src).then(function (r) { return r.blob(); }).then(writeBlob).catch(function () { toast('复制失败'); });
          } else {
            toast('复制失败');
          }
        }, 'image/png');
        return;
      }
    } catch (e) { /* try fetch fallback below */ }
    var src = img.currentSrc || img.src || '';
    if (src && typeof window.fetch === 'function') {
      window.fetch(src).then(function (r) { return r.blob(); }).then(writeBlob).catch(function () { toast('复制失败'); });
    } else {
      toast('复制失败');
    }
  }

  function downloadMediaSrc(src, alt) {
    if (!src) return;
    var name = String(alt || 'media').replace(/[\\/:*?"<>|]+/g, '_');
    if (!/\.[a-z0-9]{1,8}$/i.test(name)) {
      var mimeExt = '';
      var m = String(src || '').match(/^data:image\/([a-z0-9+.-]+);/i);
      if (m) {
        var sub = String(m[1] || '').toLowerCase().split('+')[0];
        if (sub === 'jpeg') sub = 'jpg';
        if (sub) mimeExt = '.' + sub;
      }
      if (mimeExt) name += mimeExt;
    }
    var a = document.createElement('a');
    a.href = src;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function copyCurrent() {
    var item = lb.items[lb.index];
    if (!item || item.kind === 'video') { toast('当前媒体不支持复制'); return; }
    copyImageElement(ensureLightbox().querySelector('img'));
  }

  function downloadCurrent() {
    var item = lb.items[lb.index];
    if (!item) return;
    downloadMediaSrc(item.src, item.alt);
  }

  function collectGallery(img) {
    var body = img.closest && img.closest('.markdown-shadow-body');
    var list = [];
    if (body) {
      var imgs = body.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i += 1) {
        var el = imgs[i];
        list.push({
          src: el.currentSrc || el.src,
          alt: el.alt || '',
          kind: 'image',
          el: el,
        });
      }
    }
    if (!list.length) {
      list = [{ src: img.currentSrc || img.src, alt: img.alt || '', kind: 'image', el: img }];
    }
    var idx = 0;
    for (var j = 0; j < list.length; j += 1) {
      if (list[j].el === img) { idx = j; break; }
    }
    return { items: list, index: idx };
  }

  function tagImage(img) {
    if (!img || img.dataset.cbTagged === '1') return;
    var apply = function () {
      var w = img.naturalWidth || 0;
      var h = img.naturalHeight || 0;
      if (w > 0 && h > 0) {
        if (w <= 140 && h <= 140) img.setAttribute('data-cb-img-mode', 'pixel');
        else if (h > w * 1.15) img.setAttribute('data-cb-img-mode', 'tall');
        else img.setAttribute('data-cb-img-mode', 'wide');
      } else {
        img.setAttribute('data-cb-img-mode', 'wide');
      }
      img.dataset.cbTagged = '1';
    };
    if (img.complete) apply();
    else img.addEventListener('load', apply, { once: true });
  }

  function enhanceTables(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var tables = root.querySelectorAll('table');
    for (var i = 0; i < tables.length; i += 1) {
      var t = tables[i];
      var isMedia = Boolean(t.querySelector && t.querySelector('img'));
      var parent = t.parentElement;
      var isWrapperDiv = Boolean(
        parent
        && parent.tagName === 'DIV'
        && parent.children
        && parent.children.length === 1
        && (!parent.classList || (!parent.classList.contains('markdown-shadow-body') && !parent.classList.contains('aionui-markdown')))
      );
      if (isMedia) {
        t.setAttribute('data-cb-media-table', '1');
        if (isWrapperDiv && typeof parent.removeAttribute === 'function' && parent.getAttribute && parent.getAttribute('data-cb-table-wrap') === '1') {
          parent.removeAttribute('data-cb-table-wrap');
        }
      } else {
        if (typeof t.removeAttribute === 'function' && t.getAttribute && t.getAttribute('data-cb-media-table')) {
          t.removeAttribute('data-cb-media-table');
        }
        if (isWrapperDiv && typeof parent.setAttribute === 'function' && (!parent.getAttribute || parent.getAttribute('data-cb-table-wrap') !== '1')) {
          parent.setAttribute('data-cb-table-wrap', '1');
        }
      }
    }
  }

  function enhanceGalleries(root) {
    var ps = root.querySelectorAll('p');
    for (var i = 0; i < ps.length; i += 1) {
      var p = ps[i];
      if (p.closest('table')) continue;
      var imgs = p.querySelectorAll(':scope > img');
      if (imgs.length < 2) continue;
      var text = (p.textContent || '').replace(/\s+/g, '');
      // only images / whitespace
      var clone = p.cloneNode(true);
      var rm = clone.querySelectorAll('img');
      for (var r = 0; r < rm.length; r += 1) rm[r].remove();
      if ((clone.textContent || '').replace(/\s+/g, '').length > 0) continue;
      var n = imgs.length;
      p.setAttribute('data-cb-gallery', n === 2 ? '2' : n === 3 ? '3' : n === 4 ? '4' : 'many');
    }
  }

  function localPathFromAnchor(a) {
    if (!a) return '';
    var p = a.getAttribute('data-local-file-path') || '';
    if (p) return p;
    var href = a.getAttribute('href') || '';
    try { href = decodeURIComponent(href); } catch (e) { /* */ }
    href = href.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:/.test(href)) href = href.slice(1);
    if (/^[A-Za-z]:[\\/]/.test(href) || href.indexOf('/workspace/') === 0 || href.indexOf('/extra/') === 0) return href.replace(/\\/g, '/');
    return '';
  }

  var activeSpeedWrap = null;
  function closeActiveSpeedMenu(exceptWrap) {
    if (activeSpeedWrap && activeSpeedWrap !== exceptWrap) {
      activeSpeedWrap.classList.remove('open');
      activeSpeedWrap = null;
    }
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !window.__CB_SPEED_DOC_CLOSE__) {
    window.__CB_SPEED_DOC_CLOSE__ = true;
    document.addEventListener('click', function (ev) {
      if (activeSpeedWrap && (!ev || !ev.target || typeof activeSpeedWrap.contains !== 'function' || !activeSpeedWrap.contains(ev.target))) {
        closeActiveSpeedMenu(null);
      }
    });
  }

  function createSpeedControl(mediaEl) {
    var wrap = document.createElement('div');
    wrap.className = 'cb-speed-wrap';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cb-speed-btn';
    btn.textContent = '倍速';
    btn.title = '播放倍速';
    var menu = document.createElement('div');
    menu.className = 'cb-speed-menu';

    var speeds = [2, 1.5, 1.25, 1, 0.75, 0.5];
    var optButtons = [];
    var syncUi = function (rate) {
      var cur = Number(rate) || 1;
      btn.textContent = cur === 1 ? '倍速' : (cur.toFixed(2).replace(/\.?0+$/, '') + 'x');
      btn.classList.toggle('is-active', cur !== 1);
      for (var i = 0; i < optButtons.length; i += 1) {
        var ob = optButtons[i];
        ob.el.classList.toggle('is-active', Math.abs(ob.val - cur) < 0.01);
      }
    };

    speeds.forEach(function (sp) {
      var opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'cb-speed-opt';
      opt.textContent = (sp === 2 || sp === 1 ? sp.toFixed(1) : String(sp)) + 'x';
      opt.addEventListener('click', function (ev) {
        ev.stopPropagation();
        mediaEl.playbackRate = sp;
        syncUi(sp);
        wrap.classList.remove('open');
        if (activeSpeedWrap === wrap) activeSpeedWrap = null;
      });
      menu.appendChild(opt);
      optButtons.push({ val: sp, el: opt });
    });

    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var nextOpen = !wrap.classList.contains('open');
      closeActiveSpeedMenu(wrap);
      wrap.classList.toggle('open', nextOpen);
      activeSpeedWrap = nextOpen ? wrap : null;
    });

    wrap.appendChild(btn);
    wrap.appendChild(menu);
    syncUi(mediaEl.playbackRate || 1);
    return wrap;
  }

  function mountStreamPlayer(anchor, kind, localPath) {
    if (anchor.dataset.cbPlayer === '1') return;
    var cleanPath = normalizeWinDrivePath(localPath);
    var host = document.createElement('div');
    host.className = 'cb-inline-player';
    host.dataset.cbPlayer = '1';
    var media = document.createElement(kind);
    media.controls = true;
    media.preload = 'metadata';
    if (kind === 'video') media.playsInline = true;
    var failedShown = false;
    attachMediaWithFallback(media, mediaStreamSources(cleanPath), function () {
      if (failedShown) return;
      failedShown = true;
      var tip = document.createElement('div');
      tip.textContent = '当前编码可能不支持网页内播，可下载或使用系统播放器打开';
      tip.style.opacity = '0.75';
      tip.style.fontSize = '12px';
      tip.style.marginTop = '4px';
      host.appendChild(tip);
    });
    host.appendChild(media);
    var tools = document.createElement('div');
    tools.className = 'cb-tools';
    tools.appendChild(createSpeedControl(media));
    var loopBtn = document.createElement('button');
    loopBtn.type = 'button';
    loopBtn.textContent = '循环';
    loopBtn.addEventListener('click', function () {
      media.loop = !media.loop;
      loopBtn.classList.toggle('is-active', Boolean(media.loop));
    });
    tools.appendChild(loopBtn);
    if (kind === 'video') {
      var enlarge = document.createElement('button');
      enlarge.type = 'button';
      enlarge.textContent = '放大';
      enlarge.addEventListener('click', function () {
        openLightbox([{ src: media.currentSrc || media.src, alt: cleanPath.split(/[\\/]/).pop() || 'video', kind: 'video' }], 0);
      });
      tools.appendChild(enlarge);
    }
    var dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载';
    dlBtn.addEventListener('click', function () {
      downloadMediaSrc(media.currentSrc || media.src, cleanPath.split(/[\\/]/).pop() || kind);
    });
    tools.appendChild(dlBtn);
    if (isDesktopElectron()) {
      var sysBtn = document.createElement('button');
      sysBtn.type = 'button';
      sysBtn.textContent = '系统打开';
      sysBtn.addEventListener('click', function () { openInSystem(cleanPath); });
      tools.appendChild(sysBtn);
    }
    host.appendChild(tools);
    if (anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
    anchor.dataset.cbPlayer = '1';
  }

  function enhanceStreamLinks(root) {
    var nodes = root.querySelectorAll('[data-local-file-path], a');
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      // 内层 <a> 由外层 [data-local-file-path] 统一处理，避免重复挂载
      if (el.tagName === 'A' && el.closest && el.closest('[data-local-file-path]')) continue;
      var lp = localPathFromAnchor(el);
      if (!lp) continue;
      if (isNativeDocPath(lp)) continue;
      var kind = STREAM_EXTS[extOf(lp)];
      if (!kind) continue;
      mountStreamPlayer(el, kind, lp);
    }
  }

  function onClickCapture(ev) {
    var t = ev.target;
    if (!t) return;
    var img = t.closest ? t.closest('img') : null;
    if (img && img.closest && img.closest('.markdown-shadow-body')) {
      // ignore if inside stream player
      if (img.closest('.cb-inline-player')) return;
      ev.preventDefault();
      ev.stopPropagation();
      var g = collectGallery(img);
      openLightbox(g.items, g.index);
      return;
    }
    var chip = t.closest ? t.closest('code[data-cb-img-chip="1"]') : null;
    if (chip && chip.getAttribute) {
      var chipPath = String(chip.getAttribute('data-cb-img-path') || chip.textContent || '').trim();
      if (chipPath) {
        ev.preventDefault();
        ev.stopPropagation();
        var hostRoot = chip.closest ? chip.closest('.markdown-shadow-body, .aionui-markdown') : null;
        var matchedImg = null;
        if (hostRoot && hostRoot.querySelectorAll) {
          var thumbs = hostRoot.querySelectorAll('img[data-cb-code-img-path]');
          for (var ti = 0; ti < thumbs.length; ti += 1) {
            if (thumbs[ti].getAttribute('data-cb-code-img-path') === chipPath) { matchedImg = thumbs[ti]; break; }
          }
        }
        if (matchedImg && (matchedImg.currentSrc || matchedImg.src)) {
          var gc = collectGallery(matchedImg);
          openLightbox(gc.items, gc.index);
          return;
        }
        var cSrcs = resolveInlineCodeImageSources(chipPath);
        if (cSrcs.length) {
          var chipName = chipPath.split(/[\\/]/).pop() || chipPath;
          openLightbox([{ src: cSrcs[0], alt: chipName, kind: 'image', el: null }], 0);
        }
        return;
      }
    }
    var link = t.closest ? t.closest('[data-local-file-path], .markdown-local-file-link') : null;
    if (link && link.querySelector('img')) {
      var inner = link.querySelector('img');
      if (inner) {
        ev.preventDefault();
        ev.stopPropagation();
        var g2 = collectGallery(inner);
        openLightbox(g2.items, g2.index);
      }
    }
  }

  function readCsrfToken() {
    var tok = typeof window.__coreCsrfToken === 'string' ? window.__coreCsrfToken : '';
    if (!tok && typeof document.cookie === 'string') {
      var m = document.cookie.match(/(?:^|;\s*)aionui-csrf-token=([^;]+)/);
      if (m) {
        try { tok = decodeURIComponent(m[1]); } catch (e) { tok = m[1]; }
      }
    }
    return tok || '';
  }

  function repairBrokenWinPathImage(img) {
    if (!img || img.dataset.cbPathRepaired === '1') return;
    var raw = img.getAttribute('src') || '';
    if (!raw) return;
    var decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch (e) { /* */ }
    if (!/^\/+[A-Za-z]:[\\/]/.test(decoded) && !/^file:\/\//i.test(decoded)) return;
    var fixed = normalizeWinDrivePath(decoded);
    if (!fixed || fixed === decoded) return;
    img.dataset.cbPathRepaired = '1';

    var apiBase = window.__backendPort ? ('http://127.0.0.1:' + window.__backendPort) : '';
    var headers = { 'Content-Type': 'application/json' };
    var csrf = readCsrfToken();
    if (csrf) headers['x-csrf-token'] = csrf;

    window.fetch(apiBase + '/api/fs/image-base64', {
      method: 'POST',
      credentials: 'include',
      headers: headers,
      body: JSON.stringify({ path: fixed }),
    }).then(function (resp) {
      if (!resp || !resp.ok) return null;
      return resp.json();
    }).then(function (j) {
      var data = (j && typeof j === 'object' && 'data' in j) ? j.data : j;
      if (typeof data === 'string' && data.indexOf('data:') === 0) {
        img.src = data;
        delete img.dataset.cbTagged;
        tagImage(img);
      }
    }).catch(function () { /* ignore */ });
  }

  function escNarHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isProgressNarrationLine(txt) {
    var s = String(txt || '').replace(/\s+/g, ' ').trim();
    if (!s || s.length > 260) return false;
    return /(正在|马上|随后|准备|先备份|现切至|已读完|已确认|已完成|已核对|已将|已把|已派|已修|已补|收到|刚才|当前正在|静候|等待|继续静候|核对|查图|实拍|取证|回归|复审|终审|快审|落盘|读取|检查|排查|分析中|执行中|切入|同步|下一步|Checking|Reading|Running|Updating|Waiting|Verified|Completed)/i.test(s);
  }

  function classifyNarrationTag(txt) {
    var s = String(txt || '');
    if (/(静候|等待|等.*结论|等.*回执|在等)/.test(s)) return { text: '等待', tone: 'amber' };
    if (/(复审|终审|快审|派发|审稿|回执)/.test(s)) return { text: '派审', tone: 'purple' };
    if (/(方案|规划|设计|收到.*意见)/.test(s)) return { text: '方案', tone: 'blue' };
    if (/(回归|测试|校验|核验|取证|实拍|查图|全绿|PASS)/.test(s)) return { text: '验证', tone: 'cyan' };
    if (/(已完成|已确认|已核对|已备份|已通过|全绿|完成)/.test(s)) return { text: '完成', tone: 'green' };
    return { text: '执行', tone: 'slate' };
  }

  function detectConclusionTone(lines) {
    var joined = [];
    for (var i = 0; i < lines.length; i += 1) {
      if (lines[i] && lines[i].text) joined.push(lines[i].text);
    }
    var txt = joined.join(' ');
    if (/(失败|报错|异常|卡住|blocked|error|fail)/i.test(txt) && !/0\s*失败|Failures:\s*0|无新增报错/i.test(txt)) {
      return { tone: 'warn', label: '需关注' };
    }
    if (/(当前正在等|正在等|静候|等待.*结论|等待.*回执|稍等)/.test(txt)) {
      return { tone: 'wait', label: '等待回执' };
    }
    if (/^(?:正在|马上|准备|开始|继续)/.test(joined[joined.length - 1] || '')) {
      return { tone: 'run', label: '执行中' };
    }
    return { tone: 'done', label: '阶段汇总' };
  }

  function extractParagraphLogicalLines(pEl, paraIdx) {
    var out = [];
    var curText = '';
    var curHtml = '';
    var refSeq = 0;
    var interSel = 'a, button, [data-local-file-path], [role="button"], .markdown-local-file-link';
    function tagInteractiveNode(node) {
      if (!node || node.nodeType !== 1) return;
      if (node.matches && node.matches(interSel)) {
        if (!node.getAttribute('data-cb-nar-ref')) {
          node.setAttribute('data-cb-nar-ref', paraIdx + ':' + refSeq);
        }
        refSeq += 1;
      }
      if (node.querySelectorAll) {
        var subs = node.querySelectorAll(interSel);
        for (var k = 0; k < subs.length; k += 1) {
          if (subs[k] && !subs[k].getAttribute('data-cb-nar-ref')) {
            subs[k].setAttribute('data-cb-nar-ref', paraIdx + ':s' + refSeq);
          }
          refSeq += 1;
        }
      }
    }
    function flush() {
      var t = curText.replace(/\s+/g, ' ').trim();
      var h = curHtml.replace(/^\s+|\s+$/g, '');
      if (t) out.push({ text: t, html: h || escNarHtml(t), paraIdx: paraIdx });
      curText = '';
      curHtml = '';
    }
    var nodes = pEl && pEl.childNodes ? pEl.childNodes : [];
    for (var i = 0; i < nodes.length; i += 1) {
      var nd = nodes[i];
      if (!nd) continue;
      if (nd.nodeType === 1 && nd.tagName === 'BR') {
        flush();
        continue;
      }
      if (nd.nodeType === 3) {
        var val = String(nd.nodeValue || '');
        if (val.indexOf('\n') >= 0) {
          var parts = val.split('\n');
          for (var pi = 0; pi < parts.length; pi += 1) {
            curText += parts[pi];
            curHtml += escNarHtml(parts[pi]);
            if (pi < parts.length - 1) flush();
          }
        } else {
          curText += val;
          curHtml += escNarHtml(val);
        }
      } else if (nd.nodeType === 1) {
        if (nd.tagName === 'IMG' || nd.tagName === 'VIDEO' || nd.tagName === 'AUDIO') continue;
        tagInteractiveNode(nd);
        curText += String(nd.textContent || '');
        curHtml += nd.outerHTML || escNarHtml(nd.textContent || '');
      }
    }
    flush();
    return out;
  }

  function cleanupNarrationView(body, pNodes) {
    if (body) {
      var oldViews = body.querySelectorAll('[data-cb-nar-view="1"]');
      for (var i = 0; i < oldViews.length; i += 1) {
        if (oldViews[i] && oldViews[i].parentNode) oldViews[i].parentNode.removeChild(oldViews[i]);
      }
      if (body.dataset) delete body.dataset.cbNarSig;
    }
    var list = pNodes || (body ? body.querySelectorAll('.cb-nar-src-hidden') : []);
    for (var j = 0; j < list.length; j += 1) {
      if (list[j] && list[j].classList) list[j].classList.remove('cb-nar-src-hidden');
    }
  }

  function enhanceNarrations(shadowRoot) {
    if (!shadowRoot || !shadowRoot.host) return;
    var host = shadowRoot.host;
    if (host.closest && host.closest('.message-item.justify-end, .bg-aou-2')) return;
    var body = shadowRoot.querySelector('.markdown-shadow-body');
    if (!body || !body.children) return;

    var leadParas = [];
    var hasStructuredTail = false;
    var chs = body.children;
    for (var ci = 0; ci < chs.length; ci += 1) {
      var ch = chs[ci];
      if (!ch || (ch.getAttribute && ch.getAttribute('data-cb-nar-view') === '1')) continue;
      if (ch.tagName === 'P') {
        if (ch.querySelector && ch.querySelector('img, video, audio, svg')) {
          hasStructuredTail = true;
          break;
        }
        leadParas.push(ch);
      } else {
        hasStructuredTail = true;
        break;
      }
    }

    if (!leadParas.length) {
      cleanupNarrationView(body);
      return;
    }

    var isExpandedPre = Boolean(shadowRoot.__cbNarExpanded);
    var isRawPre = Boolean(shadowRoot.__cbNarRaw);
    var quickSigParts = [(isRawPre ? 'R1' : 'R0'), (isExpandedPre ? 'E1' : 'E0'), (hasStructuredTail ? 'S1' : 'S0'), leadParas.length];
    for (var qpi = 0; qpi < leadParas.length; qpi += 1) {
      var qp = leadParas[qpi];
      quickSigParts.push((qp.textContent ? qp.textContent.length : 0) + ':' + (qp.innerHTML ? qp.innerHTML.length : 0));
    }
    var quickSig = quickSigParts.join('|');
    if (body.dataset && body.dataset.cbNarQuickSig === quickSig) {
      return;
    }
    if (body.dataset) body.dataset.cbNarQuickSig = quickSig;

    var allLines = [];
    var hasMultiLinePara = false;
    for (var pi = 0; pi < leadParas.length; pi += 1) {
      var pLines = extractParagraphLogicalLines(leadParas[pi], pi);
      if (pLines.length >= 2) hasMultiLinePara = true;
      for (var li = 0; li < pLines.length; li += 1) {
        allLines.push(pLines[li]);
      }
    }

    if (allLines.length < 2) {
      cleanupNarrationView(body, leadParas);
      return;
    }

    var narHits = 0;
    for (var hi = 0; hi < allLines.length; hi += 1) {
      if (isProgressNarrationLine(allLines[hi].text)) narHits += 1;
    }

    var qualified = false;
    if (hasStructuredTail) {
      qualified = narHits >= 2 && (narHits / allLines.length) >= 0.6;
    } else if (allLines.length === 2) {
      var l0 = allLines[0].text;
      var l1 = allLines[1].text;
      qualified = (/^(?:正在|先|马上|准备|开始|Checking|Reading|Running)/.test(l0) || (l0.indexOf('正在') >= 0 && l1.indexOf('正在') !== 0)) && narHits >= 2;
    } else {
      qualified = (hasMultiLinePara || leadParas.length >= 3) && narHits >= 2 && (narHits / allLines.length) >= 0.5;
    }

    if (!qualified) {
      cleanupNarrationView(body, leadParas);
      return;
    }

    var srcChars = 0;
    for (var sci = 0; sci < allLines.length; sci += 1) {
      srcChars += allLines[sci].text ? allLines[sci].text.length : 0;
    }
    var isExpanded = Boolean(shadowRoot.__cbNarExpanded);
    var isRaw = Boolean(shadowRoot.__cbNarRaw);
    var lastText = allLines[allLines.length - 1] ? allLines[allLines.length - 1].text : '';
    var sig = (isRaw ? 'R1' : 'R0') + '|' + (isExpanded ? 'E1' : 'E0') + '|' + (hasStructuredTail ? 'S1' : 'S0') + '|' + allLines.length + '|' + leadParas.length + '|' + srcChars + '|' + lastText.slice(0, 24);
    if (body.dataset && body.dataset.cbNarSig === sig && body.querySelector('[data-cb-nar-view="1"]')) return;
    if (body.dataset) body.dataset.cbNarSig = sig;

    var oldViews = body.querySelectorAll('[data-cb-nar-view="1"]');
    for (var oi = 0; oi < oldViews.length; oi += 1) {
      if (oldViews[oi] && oldViews[oi].parentNode) oldViews[oi].parentNode.removeChild(oldViews[oi]);
    }

    if (isRaw) {
      for (var rpi = 0; rpi < leadParas.length; rpi += 1) {
        leadParas[rpi].classList.remove('cb-nar-src-hidden');
      }
      var rawBar = document.createElement('div');
      rawBar.className = 'cb-nar-root';
      rawBar.setAttribute('data-cb-nar-view', '1');
      var rbInner = document.createElement('div');
      rbInner.className = 'cb-nar-raw-bar';
      var rbSpan = document.createElement('span');
      rbSpan.textContent = '已展开原始过程文本（共 ' + allLines.length + ' 条）';
      var rbBtn = document.createElement('button');
      rbBtn.type = 'button';
      rbBtn.className = 'cb-nar-btn';
      rbBtn.textContent = '切回精简卡片';
      rbBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        shadowRoot.__cbNarRaw = false;
        if (body.dataset) delete body.dataset.cbNarSig;
        enhanceNarrations(shadowRoot);
      });
      rbInner.appendChild(rbSpan);
      rbInner.appendChild(rbBtn);
      rawBar.appendChild(rbInner);
      body.insertBefore(rawBar, leadParas[0]);
      return;
    }

    for (var hpi = 0; hpi < leadParas.length; hpi += 1) {
      leadParas[hpi].classList.add('cb-nar-src-hidden');
    }

    var processLines = [];
    var conclusionLines = [];
    if (hasStructuredTail) {
      processLines = allLines;
    } else if (allLines.length === 2) {
      processLines = [allLines[0]];
      conclusionLines = [allLines[1]];
    } else {
      var lastLineObj = allLines[allLines.length - 1];
      var prevLineObj = allLines[allLines.length - 2];
      var splitLast2 = false;
      if (lastLineObj && prevLineObj) {
        var sepPara = lastLineObj.paraIdx > prevLineObj.paraIdx && /(?:已确认|已完成|已派发|已修复|已核对|已提交|已生成|已通过|全绿)/.test(prevLineObj.text) && !/^正在/.test(prevLineObj.text);
        var waitTail = lastLineObj.text.length <= 54 && /^(?:当前|正在等|等待|继续静候|下一步)/.test(lastLineObj.text) && /(?:已确认|已完成|已派|已修|已通过|结果|结论)/.test(prevLineObj.text);
        if (sepPara || waitTail) splitLast2 = true;
      }
      var cut = splitLast2 ? allLines.length - 2 : allLines.length - 1;
      processLines = allLines.slice(0, cut);
      conclusionLines = allLines.slice(cut);
    }

    var rootWrap = document.createElement('div');
    rootWrap.className = 'cb-nar-root';
    rootWrap.setAttribute('data-cb-nar-view', '1');
    rootWrap.addEventListener('click', function (ev) {
      var t = ev && ev.target;
      var targetEl = (t && t.nodeType === 1) ? t : (t && t.parentElement ? t.parentElement : null);
      if (!targetEl || !targetEl.closest) return;
      if (targetEl.closest('button.cb-nar-btn, .cb-nar-steps-hd, img')) return;
      var refEl = targetEl.closest('[data-cb-nar-ref]');
      if (!refEl) return;
      var refVal = refEl.getAttribute('data-cb-nar-ref');
      if (!refVal) return;
      var orig = null;
      for (var pi3 = 0; pi3 < leadParas.length; pi3 += 1) {
        if (leadParas[pi3] && leadParas[pi3].querySelector) {
          orig = leadParas[pi3].querySelector('[data-cb-nar-ref="' + refVal + '"]');
          if (orig) break;
        }
      }
      if (orig && typeof orig.click === 'function') {
        ev.preventDefault();
        ev.stopPropagation();
        orig.click();
      }
    });

    if (processLines.length) {
      var stepsBox = document.createElement('div');
      stepsBox.className = 'cb-nar-steps';
      var hd = document.createElement('div');
      hd.className = 'cb-nar-steps-hd';
      hd.addEventListener('click', function (ev) {
        ev.stopPropagation();
        shadowRoot.__cbNarExpanded = !Boolean(shadowRoot.__cbNarExpanded);
        if (body.dataset) delete body.dataset.cbNarSig;
        enhanceNarrations(shadowRoot);
      });

      var hdl = document.createElement('div');
      hdl.className = 'cb-nar-steps-l';
      var bdg = document.createElement('span');
      bdg.className = 'cb-nar-badge';
      bdg.textContent = (isExpanded ? '▾ ' : '▸ ') + '过程播报 · ' + processLines.length + ' 步';
      hdl.appendChild(bdg);

      if (!isExpanded) {
        var lastProc = processLines[processLines.length - 1].text;
        var prevTxt = document.createElement('span');
        prevTxt.className = 'cb-nar-prev';
        prevTxt.textContent = lastProc.length > 52 ? (lastProc.slice(0, 51) + '…') : lastProc;
        hdl.appendChild(prevTxt);
      }
      hd.appendChild(hdl);

      var hdrActs = document.createElement('div');
      hdrActs.style.cssText = 'display:inline-flex;align-items:center;gap:5px;flex-shrink:0;';
      if (!conclusionLines.length) {
        var rawBtnTop = document.createElement('button');
        rawBtnTop.type = 'button';
        rawBtnTop.className = 'cb-nar-btn';
        rawBtnTop.textContent = '原文';
        rawBtnTop.title = '切换为未折叠的原始文本排版';
        rawBtnTop.addEventListener('click', function (ev) {
          ev.stopPropagation();
          shadowRoot.__cbNarRaw = true;
          if (body.dataset) delete body.dataset.cbNarSig;
          enhanceNarrations(shadowRoot);
        });
        hdrActs.appendChild(rawBtnTop);
      }

      var tog = document.createElement('button');
      tog.type = 'button';
      tog.className = 'cb-nar-btn';
      tog.textContent = isExpanded ? '收起' : '展开详情';
      tog.addEventListener('click', function (ev) {
        ev.stopPropagation();
        shadowRoot.__cbNarExpanded = !Boolean(shadowRoot.__cbNarExpanded);
        if (body.dataset) delete body.dataset.cbNarSig;
        enhanceNarrations(shadowRoot);
      });
      hdrActs.appendChild(tog);
      hd.appendChild(hdrActs);
      stepsBox.appendChild(hd);

      if (isExpanded) {
        var tl = document.createElement('div');
        tl.className = 'cb-nar-timeline';
        var hasSeenMilestone = false;
        for (var si = 0; si < processLines.length; si += 1) {
          var item = processLines[si];
          var tagInfo = classifyNarrationTag(item.text);
          var isMs = tagInfo.tone !== 'slate';
          if (isMs) hasSeenMilestone = true;
          var row = document.createElement('div');
          row.className = 'cb-nar-step' + (isMs ? ' is-milestone' : (hasSeenMilestone ? ' is-substep' : ''));

          var idxEl = document.createElement('span');
          idxEl.className = 'cb-nar-step-idx';
          idxEl.textContent = si + 1 < 10 ? ('0' + (si + 1)) : String(si + 1);
          row.appendChild(idxEl);

          var tagEl = document.createElement('span');
          tagEl.className = 'cb-nar-tag is-' + tagInfo.tone;
          tagEl.textContent = tagInfo.text;
          row.appendChild(tagEl);

          var bodyEl = document.createElement('div');
          bodyEl.className = 'cb-nar-step-body';
          bodyEl.innerHTML = item.html;
          row.appendChild(bodyEl);
          tl.appendChild(row);
        }
        stepsBox.appendChild(tl);
      }
      rootWrap.appendChild(stepsBox);
    }

    if (conclusionLines.length) {
      var toneInfo = detectConclusionTone(conclusionLines);
      var card = document.createElement('div');
      card.className = 'cb-nar-card is-' + toneInfo.tone;

      var cHd = document.createElement('div');
      cHd.className = 'cb-nar-card-hd';
      var stWrap = document.createElement('div');
      stWrap.className = 'cb-nar-st';
      var dot = document.createElement('span');
      dot.className = 'cb-nar-dot';
      var stTxt = document.createElement('span');
      stTxt.textContent = toneInfo.label;
      stWrap.appendChild(dot);
      stWrap.appendChild(stTxt);
      cHd.appendChild(stWrap);

      var rawBtn = document.createElement('button');
      rawBtn.type = 'button';
      rawBtn.className = 'cb-nar-btn';
      rawBtn.textContent = '原文';
      rawBtn.title = '切换为未折叠的原始文本排版';
      rawBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        shadowRoot.__cbNarRaw = true;
        if (body.dataset) delete body.dataset.cbNarSig;
        enhanceNarrations(shadowRoot);
      });
      cHd.appendChild(rawBtn);
      card.appendChild(cHd);

      var cBody = document.createElement('div');
      cBody.className = 'cb-nar-card-body';
      for (var ci2 = 0; ci2 < conclusionLines.length; ci2 += 1) {
        var lnEl = document.createElement('p');
        lnEl.className = 'cb-nar-card-line' + (ci2 > 0 ? ' is-sub' : '');
        lnEl.innerHTML = conclusionLines[ci2].html;
        cBody.appendChild(lnEl);
      }
      card.appendChild(cBody);
      rootWrap.appendChild(card);
    }

    body.insertBefore(rootWrap, leadParas[0]);
  }

  function classifyInlineCodeTone(codeEl) {
    if (!codeEl) return '';
    var txt = String(codeEl.textContent || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 96) return '';
    var prevTxt = (codeEl.previousSibling && codeEl.previousSibling.nodeType === 3) ? String(codeEl.previousSibling.textContent || '') : '';
    var nextTxt = (codeEl.nextSibling && codeEl.nextSibling.nodeType === 3) ? String(codeEl.nextSibling.textContent || '') : '';
    var parentTag = codeEl.parentNode ? String(codeEl.parentNode.tagName || '').toUpperCase() : '';
    var atStart = Boolean(parentTag === 'LI' && (!codeEl.previousSibling || /^\s*$/.test(prevTxt)));

    if (/^(?:\d{2}|P[0-3])$/.test(txt) || (atStart && /^(?:\d{1,2}\.?|[A-F])$/.test(txt))) {
      return 'idx';
    }
    if (/^(?:\[?(?:通过|已通过|完成|已完成|成功|全绿|实测|PASS|OK|DONE)\]?)$/i.test(txt)) {
      return 'ok';
    }
    if (/\bPASS\b/i.test(txt) && /(?:Failures?:\s*0\b|0\s*(?:失败|错误|fail))/i.test(txt)) {
      return 'ok';
    }
    if (/\b(?:\d+\s*PASS|PASS\s*\d+)\b/i.test(txt) && !/(?:Failures?|fails?|失败|错误|errors?)\s*[:：]?\s*[1-9]/i.test(txt)) {
      return 'ok';
    }
    if (txt === '0' && /^\s*(?:条\s*(?:error|报错|错误|warn|警告)|failures?\b|fails?\b|错误|失败)/i.test(nextTxt)) {
      return 'ok';
    }
    if (/^(?:\[?(?:失败|未通过|报错|异常|风险|阻塞|驳回|FAIL|FAILED|ERROR|REJECT)\]?)$/i.test(txt)
      || (/(?:\b(?:FAIL|FAILED|ERROR)\b|退出码\s*[1-9]|Failures?:\s*[1-9])/i.test(txt) && !/(?:Failures?:\s*0\b|0\s*(?:条\s*)?(?:error|失败))/i.test(txt))) {
      return 'err';
    }
    if (/^(?:working|running|pending|in_progress|复审中|进行中|待确认|待决策|待复审|排队中|现象|原因|局限|注意|暂缓|保留|提醒|阻塞中)$/i.test(txt)) {
      return 'warn';
    }
    if (/^(?:目标|视觉|数值|回归与基线|回归|基线|结论|结果|依据|改法|建议|方案|需要你|回复|下一步|步骤|产物|验收|检查|对比|影响|范围|说明|备注|着色器|场景|网格|脚本|记录|备份|性能|配置|入口|定位|现状|进展)$/.test(txt)) {
      return 'tag';
    }
    if ((codeEl.closest && codeEl.closest('[data-local-file-path], .markdown-local-file-link'))
      || /(?:[A-Za-z0-9_\u4e00-\u9fa5.-]+\.(?:gdshader|gd|tscn|tres|res|glb|gltf|png|jpg|jpeg|webp|js|mjs|cjs|ts|tsx|json|py|ps1|sh|md|txt|css|html|yaml|yml|toml|sql))(?:[:L]\d+(?:[-–~]L?\d+)?)?$/i.test(txt)
      || (/^[A-Za-z0-9_\u4e00-\u9fa5.:/\\-]+\/[A-Za-z0-9_\u4e00-\u9fa5./\\-]*$/.test(txt) && !/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/.test(txt))) {
      return 'file';
    }
    if (/^v\d+(?:\.\d+)*[a-z]?$/i.test(txt)
      || /^L\d+(?:[-–~]L?\d+)?$/.test(txt)
      || /^#[0-9a-f]{6,}(?:-[0-9a-f]{4,}){0,4}$/i.test(txt)
      || /^(?:VPS\s*Claude|Antigravity|Claude|Gemini|Opus|Sonnet|Fable|Neon|Carbon|Hydrogen|Helium|Argon|Orchestrator)(?:\s*[·•]\s*(?:低|中|高|超高|极高|标准))?$/i.test(txt)) {
      return 'ver';
    }
    if (/\d/.test(txt) && /(?:→|<=|>=|±|%|\u00B0|\b(?:ms|px|fps|MB|KB|GB|Hz|m|s|x)\b|=)/.test(txt)) {
      return 'num';
    }
    return '';
  }

  function enhanceSemanticHighlights(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    var codes = root.querySelectorAll('code');
    for (var i = 0; i < codes.length; i += 1) {
      var el = codes[i];
      if (!el || !el.closest) continue;
      if (el.closest('pre, .group, [data-streamdown="code-block"], [class*="language-"], .cb-nar-src-hidden')) {
        if (el.hasAttribute('data-cb-code-tone')) el.removeAttribute('data-cb-code-tone');
        continue;
      }
      var raw = String(el.textContent || '');
      if (el.getAttribute('data-cb-code-sig') === raw) continue;
      el.setAttribute('data-cb-code-sig', raw);
      var tone = classifyInlineCodeTone(el);
      if (tone) {
        if (el.getAttribute('data-cb-code-tone') !== tone) el.setAttribute('data-cb-code-tone', tone);
      } else if (el.hasAttribute('data-cb-code-tone')) {
        el.removeAttribute('data-cb-code-tone');
      }
    }
  }

  function hideCbStateMarkers(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    var re = /^\[\/\/\]:\s*#\s*\(cb-state:[a-z_]+\)$/i;
    var ps = root.querySelectorAll('p');
    var hidden = 0;
    for (var i = 0; i < ps.length; i += 1) {
      var p = ps[i];
      if (!p || (p.getAttribute && p.getAttribute('data-cb-state-hidden') === '1')) continue;
      var txt = String(p.textContent == null ? '' : p.textContent).trim();
      if (!re.test(txt)) continue;
      if (p.style) p.style.display = 'none';
      if (p.setAttribute) p.setAttribute('data-cb-state-hidden', '1');
      hidden += 1;
    }
    return hidden;
  }

  // 兜底渲染被 Markdown 转义为纯文本的安全十六进制彩色标签（严禁 innerHTML，仅走文本节点）
  function fixEscapedColorTags(root) {
    if (!root || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return 0;
    var showText = (typeof NodeFilter !== 'undefined' && NodeFilter.SHOW_TEXT) ? NodeFilter.SHOW_TEXT : 4;
    var walker = document.createTreeWalker(root, showText, null, false);
    var nodes = [];
    var cur;
    while ((cur = walker.nextNode())) {
      var val = String(cur.nodeValue == null ? '' : cur.nodeValue);
      if (val.indexOf('<') < 0) continue;
      var skip = false;
      var anc = cur.parentNode;
      while (anc && anc !== root) {
        if (anc.nodeType === 1) {
          var tag = String(anc.tagName || '').toUpperCase();
          if (tag === 'CODE' || tag === 'PRE' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') {
            skip = true;
            break;
          }
          if (anc.classList && typeof anc.classList.contains === 'function' && anc.classList.contains('katex')) {
            skip = true;
            break;
          }
          if (anc.getAttribute && (anc.getAttribute('data-streamdown') === 'code-block'
            || (anc.getAttribute('data-cb-color-fix') === '1' && anc.getAttribute('data-cb-color-wrapped') !== '1'))) {
            skip = true;
            break;
          }
        }
        anc = anc.parentNode;
      }
      if (!skip) nodes.push(cur);
    }
    var colorTagRe = /<font\s+color\s*=\s*(?:["'])?(#[0-9a-fA-F]{3,8})(?:["'])?\s*>([^<>]{1,300})<\/font>|<span\s+style\s*=\s*(?:["'])?\s*color\s*:\s*(#[0-9a-fA-F]{3,8})\s*;?\s*(?:["'])?\s*>([^<>]{1,300})<\/span>/gi;
    var hexRe = /^#[0-9a-fA-F]{3,8}$/;
    var replacedTotal = 0;
    var parents = [];
    function isSkippedEl(el) {
      var p = el;
      while (p && p !== root) {
        if (p.nodeType === 1) {
          var pTag = String(p.tagName || '').toUpperCase();
          if (pTag === 'CODE' || pTag === 'PRE' || pTag === 'SCRIPT' || pTag === 'STYLE' || pTag === 'TEXTAREA') return true;
          if (p.classList && typeof p.classList.contains === 'function' && p.classList.contains('katex')) return true;
          if (p.getAttribute) {
            if (p.getAttribute('data-streamdown') === 'code-block') return true;
            if (p.getAttribute('data-cb-color-mirror') === '1') return true;
            if (p.getAttribute('data-cb-color-fix') === '1' && p.getAttribute('data-cb-color-wrapped') !== '1') return true;
          }
        }
        p = p.parentNode;
      }
      return false;
    }
    function pushUniqueParent(p) {
      if (!p || p.nodeType !== 1) return;
      if (isSkippedEl(p)) return;
      for (var pi = 0; pi < parents.length; pi += 1) {
        if (parents[pi] === p) return;
      }
      parents.push(p);
    }
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      var parent = node.parentNode;
      if (!parent || typeof parent.replaceChild !== 'function') continue;
      var txt = String(node.nodeValue == null ? '' : node.nodeValue);
      colorTagRe.lastIndex = 0;
      var lastIdx = 0;
      var frag = null;
      var m;
      var matched = 0;
      while ((m = colorTagRe.exec(txt)) !== null) {
        var hex = m[1] || m[3] || '';
        var inner = m[1] ? m[2] : m[4];
        if (!hexRe.test(hex)) continue;
        if (!frag) frag = document.createDocumentFragment();
        if (m.index > lastIdx) {
          frag.appendChild(document.createTextNode(txt.slice(lastIdx, m.index)));
        }
        var span = document.createElement('span');
        span.setAttribute('data-cb-color-fix', '1');
        // 强保色：用 !important 防止被 h3/strong 等祖先白色规则覆盖
        if (span.style && typeof span.style.setProperty === 'function') span.style.setProperty('color', hex, 'important');
        else if (span.style) span.style.color = hex;
        span.appendChild(document.createTextNode(String(inner == null ? '' : inner)));
        frag.appendChild(span);
        lastIdx = m.index + m[0].length;
        matched += 1;
      }
      if (matched > 0 && frag) {
        if (lastIdx < txt.length) {
          frag.appendChild(document.createTextNode(txt.slice(lastIdx)));
        }
        parent.replaceChild(frag, node);
        replacedTotal += matched;
      } else if (node.parentNode === parent && /<(?:font|span)\b/i.test(txt)) {
        pushUniqueParent(parent);
      }
    }
    // 第二阶段：跨兄弟节点 React-safe 配对处理（保留原始 React Text 节点，严禁 removeChild/replaceChild/innerHTML）
    var openTagRe = /<(font)\s+color\s*=\s*(?:["'])?(#[0-9a-fA-F]{3,8})(?:["'])?\s*>|<(span)\s+style\s*=\s*(?:["'])?\s*color\s*:\s*(#[0-9a-fA-F]{3,8})\s*;?\s*(?:["'])?\s*>/i;
    var blockOrCodeRe = /^(?:DIV|P|UL|OL|LI|TABLE|PRE|CODE|H[1-6])$/;
    var wsOnlyRe = /^\s*$/;
    function setColorImportant(el, colorHex) {
      if (!el || !el.style) return;
      if (typeof el.style.setProperty === 'function') el.style.setProperty('color', colorHex, 'important');
      else el.style.color = colorHex;
    }
    function makeMirrorSpan(colorHex, text) {
      var sp = document.createElement('span');
      sp.setAttribute('data-cb-color-fix', '1');
      sp.setAttribute('data-cb-color-mirror', '1');
      setColorImportant(sp, colorHex);
      sp.appendChild(document.createTextNode(String(text == null ? '' : text)));
      return sp;
    }
    function nextSiblingOf(p, ref) {
      if (!ref) return null;
      if (typeof ref.nextSibling !== 'undefined') return ref.nextSibling || null;
      var kids = p && p.childNodes ? p.childNodes : [];
      for (var ki = 0; ki < kids.length; ki += 1) {
        if (kids[ki] === ref) return ki + 1 < kids.length ? kids[ki + 1] : null;
      }
      return null;
    }
    function hasNonWsNode(arr, fromIdx, toIdx) {
      for (var hi = fromIdx; hi < toIdx; hi += 1) {
        var nd = arr[hi];
        if (!nd) continue;
        if (nd.nodeType === 1) return true;
        if (nd.nodeType === 3) {
          var nv = String(nd.nodeValue == null ? '' : nd.nodeValue);
          if (!wsOnlyRe.test(nv)) return true;
        }
      }
      return false;
    }
    for (var pi2 = 0; pi2 < parents.length; pi2 += 1) {
      var par = parents[pi2];
      if (!par || !par.childNodes || !par.childNodes.length) continue;
      var snap = [];
      for (var si = 0; si < par.childNodes.length; si += 1) {
        snap.push(par.childNodes[si]);
      }
      var replacedInParent = 0;
      for (var oi = 0; oi < snap.length; oi += 1) {
        var openNode = snap[oi];
        if (!openNode || openNode.nodeType !== 3 || openNode.parentNode !== par) continue;
        var openVal = String(openNode.nodeValue == null ? '' : openNode.nodeValue);
        if (openVal.indexOf('<') < 0) continue;
        var om = openTagRe.exec(openVal);
        if (!om) continue;
        var isFont = Boolean(om[1]);
        var pairHex = om[1] ? om[2] : om[4];
        if (!hexRe.test(pairHex)) continue;
        var closeRe = isFont ? /<\/font\s*>/i : /<\/span\s*>/i;
        var ci = -1;
        var closeMatch = null;
        var blocked = false;
        for (var sj = oi + 1; sj < snap.length && (sj - oi) <= 12; sj += 1) {
          var cand = snap[sj];
          if (!cand || cand.parentNode !== par) continue;
          if (cand.nodeType === 1) {
            var cTag = String(cand.tagName || '').toUpperCase();
            if (blockOrCodeRe.test(cTag)) {
              blocked = true;
              break;
            }
            if (cand.classList && typeof cand.classList.contains === 'function' && cand.classList.contains('katex')) {
              blocked = true;
              break;
            }
            if (cand.getAttribute && cand.getAttribute('data-streamdown') === 'code-block') {
              blocked = true;
              break;
            }
            continue;
          }
          if (cand.nodeType === 3) {
            var cVal = String(cand.nodeValue == null ? '' : cand.nodeValue);
            var cm = closeRe.exec(cVal);
            if (cm) {
              ci = sj;
              closeMatch = cm;
              break;
            }
          }
        }
        if (blocked || ci < 0 || !closeMatch) continue;
        var closeNode = snap[ci];
        var closeVal = String(closeNode.nodeValue == null ? '' : closeNode.nodeValue);
        var openBefore = openVal.slice(0, om.index);
        var openAfter = openVal.slice(om.index + om[0].length);
        var closeBefore = closeVal.slice(0, closeMatch.index);
        var closeAfter = closeVal.slice(closeMatch.index + closeMatch[0].length);
        var isWholeParent = replacedInParent === 0
          && wsOnlyRe.test(openBefore)
          && wsOnlyRe.test(closeAfter)
          && !hasNonWsNode(snap, 0, oi)
          && !hasNonWsNode(snap, ci + 1, snap.length)
          && !/<(?:font|span)\b/i.test(openAfter)
          && !closeRe.test(openAfter);
        if (isWholeParent) {
          openNode.nodeValue = openBefore + openAfter;
          closeNode.nodeValue = closeBefore + closeAfter;
          if (par.setAttribute) {
            par.setAttribute('data-cb-color-fix', '1');
            par.setAttribute('data-cb-color-wrapped', '1');
          }
          setColorImportant(par, pairHex);
          replacedTotal += 1;
          replacedInParent += 1;
          oi = ci;
        } else {
          if (typeof par.insertBefore !== 'function') continue;
          openNode.nodeValue = openBefore;
          if (openAfter.length > 0) {
            par.insertBefore(makeMirrorSpan(pairHex, openAfter), nextSiblingOf(par, openNode));
          }
          for (var mid = oi + 1; mid < ci; mid += 1) {
            var midNode = snap[mid];
            if (!midNode || midNode.parentNode !== par) continue;
            if (midNode.nodeType === 1) {
              var mTag = String(midNode.tagName || '').toUpperCase();
              var mIsFixed = midNode.getAttribute && midNode.getAttribute('data-cb-color-fix') === '1'
                && midNode.getAttribute('data-cb-color-wrapped') !== '1';
              var mIsMirror = midNode.getAttribute && midNode.getAttribute('data-cb-color-mirror') === '1';
              if (mTag !== 'CODE' && mTag !== 'PRE' && !mIsFixed && !mIsMirror) {
                if (midNode.setAttribute) {
                  midNode.setAttribute('data-cb-color-fix', '1');
                  midNode.setAttribute('data-cb-color-wrapped', '1');
                }
                setColorImportant(midNode, pairHex);
              }
            } else if (midNode.nodeType === 3) {
              var midTxt = String(midNode.nodeValue == null ? '' : midNode.nodeValue);
              if (midTxt.length > 0) {
                par.insertBefore(makeMirrorSpan(pairHex, midTxt), midNode);
                midNode.nodeValue = '';
              }
            }
          }
          if (closeBefore.length > 0) {
            par.insertBefore(makeMirrorSpan(pairHex, closeBefore), closeNode);
          }
          closeNode.nodeValue = closeAfter;
          replacedTotal += 1;
          replacedInParent += 1;
          oi = openTagRe.test(closeAfter) ? (ci - 1) : ci;
        }
      }
    }
    return replacedTotal;
  }

  // 1A：兜底识别反引号内的安全本地图片路径，点击弹窗预览；带看图引导词或纯路径行时下方自动出图（失败自动移除，不露裂图框）
  function isSafeInlineImagePath(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s || s.length > 260) return false;
    if (/^(?:https?:|data:|blob:|javascript:)/i.test(s)) return false;
    if (/[\s<>:"|?*\x00-\x1f]/.test(s.replace(/^[A-Za-z]:(?=[\\/])/, ''))) return false;
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return false;
    if (s.indexOf('/') < 0 && s.indexOf('\\') < 0) return false;
    return /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i.test(s);
  }

  function resolveInlineCodeImageSources(rawPath) {
    var raw = String(rawPath == null ? '' : rawPath).trim();
    if (!isSafeInlineImagePath(raw)) return [];
    var isAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.indexOf('/workspace/') === 0 || raw.indexOf('/extra/') === 0 || raw.indexOf('/') === 0;
    var out = [];
    var seen = {};
    function pushList(arr) {
      if (!arr || !arr.length) return;
      for (var i = 0; i < arr.length; i += 1) {
        var u = String(arr[i] || '');
        if (u && !seen[u]) { seen[u] = true; out.push(u); }
      }
    }
    var activeWs = (typeof window !== 'undefined' && window && typeof window.__CB_ACTIVE_WORKSPACE__ === 'string')
      ? window.__CB_ACTIVE_WORKSPACE__.trim()
      : '';
    if (!isAbs && activeWs) {
      var joined = activeWs.replace(/\\/g, '/').replace(/\/+$/, '') + '/' + raw.replace(/\\/g, '/').replace(/^\/+/, '');
      pushList(mediaStreamSources(joined));
    }
    pushList(mediaStreamSources(raw));
    return out;
  }

  function enhanceInlineCodeImagePreviews(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return 0;
    var codes = root.querySelectorAll('code');
    if (!codes || !codes.length) return 0;
    var cueRe = /(?:总览图|预览图|对比图|对照图|效果图|概念图|实机图|截图|四联图|三联图|二联图|俯视图|正视图|侧视图|原图|参考图|附图|图片|图)\s*[：:]/;
    var byContainer = [];
    var containerList = [];
    var mounted = 0;

    for (var i = 0; i < codes.length; i += 1) {
      var el = codes[i];
      if (!el || !el.closest) continue;
      if (el.closest('pre, .group, [data-streamdown="code-block"], [class*="language-"], .cb-nar-src-hidden, a, [data-cb-code-img-wrap="1"]')) continue;
      var raw = String(el.textContent || '').trim();
      if (!isSafeInlineImagePath(raw)) continue;
      if (el.getAttribute('data-cb-img-chip') !== '1') {
        el.setAttribute('data-cb-img-chip', '1');
        el.setAttribute('data-cb-img-path', raw);
        el.setAttribute('title', '点击预览图片');
      }
      var box = el.closest('p, li');
      if (!box) continue;
      var fullText = String(box.textContent || '').trim();
      if (fullText.length > 160) continue;
      var idx = containerList.indexOf(box);
      if (idx < 0) {
        idx = containerList.length;
        containerList.push(box);
        byContainer.push({ box: box, paths: [], fullText: fullText, hasCue: cueRe.test(fullText) });
      }
      if (byContainer[idx].paths.indexOf(raw) < 0) {
        byContainer[idx].paths.push(raw);
      }
    }

    for (var j = 0; j < byContainer.length; j += 1) {
      var item = byContainer[j];
      var boxEl = item.box;
      var paths = item.paths;
      if (!paths.length) continue;
      var leftover = item.fullText;
      for (var p = 0; p < paths.length; p += 1) {
        leftover = leftover.split(paths[p]).join('');
      }
      leftover = leftover.replace(/[\s,，、;；。.!！:：()（）\[\]'"\x60·•\-—]+/g, '');
      var shouldAutoPreview = Boolean(item.hasCue || leftover.length <= 2);
      if (!shouldAutoPreview) continue;
      if (boxEl.querySelector && boxEl.querySelector('img')) continue;

      var sig = paths.join('|');
      var isLi = String(boxEl.tagName || '').toUpperCase() === 'LI';
      var existing = null;
      if (isLi && boxEl.querySelector) {
        existing = boxEl.querySelector('[data-cb-code-img-wrap="1"]');
      } else if (boxEl.nextElementSibling && boxEl.nextElementSibling.getAttribute && boxEl.nextElementSibling.getAttribute('data-cb-code-img-wrap') === '1') {
        existing = boxEl.nextElementSibling;
      }
      if (existing && existing.getAttribute('data-cb-code-img-sig') === sig) continue;
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      var card = document.createElement('div');
      card.className = 'cb-code-img-card';
      card.setAttribute('data-cb-code-img-wrap', '1');
      card.setAttribute('data-cb-code-img-sig', sig);
      card.setAttribute('data-cb-lin-ui', '1');

      for (var pi = 0; pi < paths.length; pi += 1) {
        (function (imgPath, wrapCard) {
          var sources = resolveInlineCodeImageSources(imgPath);
          if (!sources.length) return;
          var img = document.createElement('img');
          img.className = 'cb-code-img-thumb';
          img.setAttribute('data-cb-code-img-path', imgPath);
          img.setAttribute('alt', imgPath.split(/[\\/]/).pop() || imgPath);
          img.setAttribute('loading', 'lazy');
          img.addEventListener('load', function () {
            if (typeof tagImage === 'function') tagImage(img);
          });
          wrapCard.appendChild(img);
          attachMediaWithFallback(img, sources, function () {
            if (img.parentNode) img.parentNode.removeChild(img);
            if (!wrapCard.querySelector || !wrapCard.querySelector('img')) {
              if (wrapCard.parentNode) wrapCard.parentNode.removeChild(wrapCard);
            }
          });
          mounted += 1;
        })(paths[pi], card);
      }
      if (!card.childNodes || !card.childNodes.length) continue;
      if (isLi) {
        boxEl.appendChild(card);
      } else if (boxEl.parentNode && typeof boxEl.parentNode.insertBefore === 'function') {
        boxEl.parentNode.insertBefore(card, boxEl.nextSibling || null);
      }
    }
    return mounted;
  }

  // 2A：净化面向用户的行首英文四态回执前缀（保留原 React Text 节点引用，防卸载异常）
  function beautifyReceiptStatusPrefix(root) {
    if (!root || typeof root.querySelectorAll !== 'function' || typeof document === 'undefined') return 0;
    var paras = root.querySelectorAll('p');
    if (!paras || !paras.length) return 0;
    var tagRe = /^\s*\[(DONE|DONE_WITH_CONCERNS|NEEDS_CONTEXT|BLOCKED)\](?:[ \t\u00A0]+|(?=\S))/;
    var metaMap = {
      DONE: null,
      DONE_WITH_CONCERNS: { label: '有待核项', cls: 'is-warn', tip: '内部回执：已完成，存在待核实项' },
      NEEDS_CONTEXT: { label: '待补信息', cls: 'is-info', tip: '内部回执：需要补充上下文' },
      BLOCKED: { label: '受阻', cls: 'is-err', tip: '内部回执：当前步骤受阻' },
    };
    var changed = 0;

    for (var i = 0; i < paras.length; i += 1) {
      var p = paras[i];
      if (!p || !p.childNodes || !p.childNodes.length) continue;
      if (p.getAttribute && p.getAttribute('data-cb-receipt-handled') === '1') continue;
      if (p.closest && p.closest('pre, code, .katex, [data-streamdown="code-block"], [data-cb-nar-view="1"]')) continue;
      var targetNode = null;
      for (var ci = 0; ci < p.childNodes.length; ci += 1) {
        var ch = p.childNodes[ci];
        if (!ch) continue;
        if (ch.nodeType === 3) {
          if (String(ch.nodeValue || '').replace(/[\s\u00A0]+/g, '') === '') continue;
          targetNode = ch;
          break;
        }
        if (ch.nodeType === 1) {
          var tName = String(ch.tagName || '').toUpperCase();
          if (tName === 'STRONG' || tName === 'B') {
            var firstInner = ch.childNodes && ch.childNodes[0];
            if (firstInner && firstInner.nodeType === 3) targetNode = firstInner;
          }
          break;
        }
      }
      if (!targetNode) continue;
      var orig = String(targetNode.nodeValue == null ? '' : targetNode.nodeValue);
      var m = tagRe.exec(orig);
      if (!m) continue;
      var key = m[1];
      targetNode.nodeValue = orig.slice(m[0].length);
      if (p.setAttribute) p.setAttribute('data-cb-receipt-handled', '1');
      var meta = metaMap[key];
      if (meta && targetNode.parentNode && typeof targetNode.parentNode.insertBefore === 'function') {
        var badge = document.createElement('span');
        badge.className = 'cb-receipt-badge ' + meta.cls;
        badge.setAttribute('data-cb-receipt-badge', '1');
        badge.setAttribute('data-cb-lin-ui', '1');
        badge.setAttribute('title', meta.tip);
        badge.appendChild(document.createTextNode(meta.label));
        targetNode.parentNode.insertBefore(badge, targetNode);
      }
      changed += 1;
    }
    return changed;
  }

  function computeRootScanSig(root) {
    if (!root) return '';
    try {
      var body = root.querySelector ? (root.querySelector('.markdown-shadow-body') || root) : root;
      var txtLen = body.textContent ? body.textContent.length : 0;
      var chLen = body.childNodes ? body.childNodes.length : 0;
      var mediaLen = body.querySelectorAll ? body.querySelectorAll('img,video,audio,table,pre,a').length : 0;
      var isDark = document.documentElement && document.documentElement.getAttribute('data-theme') === 'dark' ? 'd' : 'l';
      return txtLen + ':' + chLen + ':' + mediaLen + ':' + isDark;
    } catch (e) {
      return '';
    }
  }

  var activeShadowObservers = [];

  function enhanceRoot(shadowRoot, forceHeavy) {
    if (!shadowRoot) return;
    var needShadowMedia = featOn('galleryLightbox') || featOn('mediaInlinePlayer') || featOn('pathCompat');
    if (!needShadowMedia) return;
    ensureStyle(shadowRoot);
    syncShadowTheme(shadowRoot);
    if (featOn('galleryLightbox') && !shadowRoot.__cbClickBound) {
      shadowRoot.addEventListener('click', onClickCapture, true);
      shadowRoot.__cbClickBound = true;
    }
    var nowMs = Date.now();
    var lastMutAt = shadowRoot.__cbLastMutAt || 0;
    var lastHeavyAt = shadowRoot.__cbLastHeavyAt || 0;
    var sinceMut = nowMs - lastMutAt;
    var sinceHeavy = nowMs - lastHeavyAt;
    if (!forceHeavy && lastHeavyAt > 0 && sinceMut < 380 && sinceHeavy < 1200) {
      if (shadowRoot.__cbSettleTimer) clearTimeout(shadowRoot.__cbSettleTimer);
      shadowRoot.__cbSettleTimer = setTimeout(function () {
        shadowRoot.__cbSettleTimer = null;
        if (!shadowRoot.host || shadowRoot.host.isConnected === false) return;
        enhanceRoot(shadowRoot, true);
      }, 480);
      if (!shadowRoot.__cbCapTimer) {
        shadowRoot.__cbCapTimer = setTimeout(function () {
          shadowRoot.__cbCapTimer = null;
          if (!shadowRoot.host || shadowRoot.host.isConnected === false) return;
          enhanceRoot(shadowRoot, true);
        }, Math.max(100, 1200 - sinceHeavy));
      }
      return;
    }
    if (shadowRoot.__cbSettleTimer) {
      clearTimeout(shadowRoot.__cbSettleTimer);
      shadowRoot.__cbSettleTimer = null;
    }
    if (shadowRoot.__cbCapTimer) {
      clearTimeout(shadowRoot.__cbCapTimer);
      shadowRoot.__cbCapTimer = null;
    }
    shadowRoot.__cbLastHeavyAt = nowMs;
    var bodyEl = shadowRoot.querySelector ? shadowRoot.querySelector('.markdown-shadow-body') : null;
    var rootSig = computeRootScanSig(shadowRoot);
    if (rootSig && shadowRoot.__cbScanSig === rootSig && shadowRoot.__cbClickBound) {
      return;
    }
    if (rootSig) shadowRoot.__cbScanSig = rootSig;
    fixEscapedColorTags(bodyEl || shadowRoot);
    beautifyReceiptStatusPrefix(bodyEl || shadowRoot);
    cleanupNarrationView(bodyEl || shadowRoot);
    enhanceSemanticHighlights(shadowRoot);
    if (featOn('galleryLightbox') || featOn('pathCompat')) enhanceInlineCodeImagePreviews(bodyEl || shadowRoot);
    if (featOn('galleryLightbox')) enhanceTables(shadowRoot);
    if (featOn('galleryLightbox') || featOn('pathCompat')) {
      var imgs = shadowRoot.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i += 1) {
        if (featOn('pathCompat')) repairBrokenWinPathImage(imgs[i]);
        if (featOn('galleryLightbox')) tagImage(imgs[i]);
      }
    }
    if (featOn('galleryLightbox')) enhanceGalleries(shadowRoot);
    if (featOn('mediaInlinePlayer')) enhanceStreamLinks(shadowRoot);
    function isSelfShadowNode(nd) {
      if (!nd || nd.nodeType !== 1) return false;
      if (nd.getAttribute && nd.getAttribute('data-cb-nar-view') === '1') return true;
      if (nd.getAttribute && nd.getAttribute('data-cb-color-fix') === '1') return true;
      if (nd.getAttribute && nd.getAttribute('data-cb-code-img-wrap') === '1') return true;
      if (nd.getAttribute && nd.getAttribute('data-cb-receipt-badge') === '1') return true;
      if (nd.hasAttribute && nd.hasAttribute('data-cb-media-style')) return true;
      if (nd.closest && nd.closest('[data-cb-nar-view="1"], [data-cb-color-fix="1"], [data-cb-code-img-wrap="1"], [data-cb-receipt-badge="1"]')) return true;
      return false;
    }
    function isSelfShadowMutationRecord(rec) {
      if (!rec) return false;
      if (rec.type === 'characterData' && rec.target) {
        var tv = String(rec.target.nodeValue == null ? '' : rec.target.nodeValue);
        if (/<\/?(?:font|span)\b/i.test(tv) || /\[(?:DONE|DONE_WITH_CONCERNS|NEEDS_CONTEXT|BLOCKED)\]/.test(tv)) {
          return false;
        }
      }
      var mt = rec.target;
      var mel = mt && mt.nodeType === 1 ? mt : (mt && mt.parentElement ? mt.parentElement : null);
      if (mel && mel.closest && mel.closest('[data-cb-nar-view="1"], [data-cb-color-fix="1"], [data-cb-code-img-wrap="1"], [data-cb-receipt-badge="1"]')) return true;
      if (rec.type === 'childList') {
        var hasChangedNodes = false;
        var added = rec.addedNodes || [];
        var removed = rec.removedNodes || [];
        for (var ai = 0; ai < added.length; ai += 1) {
          hasChangedNodes = true;
          if (!isSelfShadowNode(added[ai])) return false;
        }
        for (var ri = 0; ri < removed.length; ri += 1) {
          hasChangedNodes = true;
          if (!isSelfShadowNode(removed[ri])) return false;
        }
        if (hasChangedNodes) return true;
      }
      return false;
    }
    // Shadow 内部异步换图 / 流式更新对外层 document MO 不可见，需每棵 shadowRoot 自绑
    if (!shadowRoot.__cbObserver) {
      var clearShadowTimer = function () {
        if (shadowRoot.__cbSettleTimer) {
          clearTimeout(shadowRoot.__cbSettleTimer);
          shadowRoot.__cbSettleTimer = null;
        }
        if (shadowRoot.__cbCapTimer) {
          clearTimeout(shadowRoot.__cbCapTimer);
          shadowRoot.__cbCapTimer = null;
        }
      };
      var disconnectDeadShadow = function (obsRef) {
        clearShadowTimer();
        if (obsRef && typeof obsRef.disconnect === 'function') {
          try { obsRef.disconnect(); } catch (eDisc) { /* */ }
        }
        if (shadowRoot.__cbObserver === obsRef) {
          try { delete shadowRoot.__cbObserver; } catch (eDel) { shadowRoot.__cbObserver = null; }
        }
        for (var oi = activeShadowObservers.length - 1; oi >= 0; oi -= 1) {
          if (activeShadowObservers[oi].sr === shadowRoot) {
            activeShadowObservers.splice(oi, 1);
          }
        }
      };
      var obs = new MutationObserver(function (muts) {
        var hasNonNar = !muts || !muts.length;
        if (muts && muts.length) {
          for (var mi = 0; mi < muts.length; mi += 1) {
            if (!isSelfShadowMutationRecord(muts[mi])) {
              hasNonNar = true;
              break;
            }
          }
        }
        if (!hasNonNar) return;
        var mutNow = Date.now();
        var prevMut = shadowRoot.__cbLastMutAt || 0;
        shadowRoot.__cbLastMutAt = mutNow;
        var sinceLastHeavy = mutNow - (shadowRoot.__cbLastHeavyAt || 0);
        // 高频流式变更期间重置 480ms 收尾定时器，并限制重型增强最多每 1200ms 刷新一次
        if (shadowRoot.__cbSettleTimer) clearTimeout(shadowRoot.__cbSettleTimer);
        shadowRoot.__cbSettleTimer = setTimeout(function () {
          shadowRoot.__cbSettleTimer = null;
          if (!shadowRoot.host || shadowRoot.host.isConnected === false) {
            disconnectDeadShadow(obs);
            return;
          }
          enhanceRoot(shadowRoot, true);
        }, 480);
        if (!shadowRoot.__cbCapTimer) {
          var capDelay = (prevMut === 0 || (mutNow - prevMut) >= 380) && sinceLastHeavy >= 1200
            ? 140
            : Math.max(120, 1200 - sinceLastHeavy);
          shadowRoot.__cbCapTimer = setTimeout(function () {
            shadowRoot.__cbCapTimer = null;
            if (!shadowRoot.host || shadowRoot.host.isConnected === false) {
              disconnectDeadShadow(obs);
              return;
            }
            enhanceRoot(shadowRoot, true);
          }, capDelay);
        }
      });
      shadowRoot.__cbObserver = obs;
      try {
        obs.observe(shadowRoot, { childList: true, subtree: true, characterData: true });
        activeShadowObservers.push({
          sr: shadowRoot,
          host: shadowRoot.host || null,
          obs: obs,
          clearTimer: clearShadowTimer,
        });
      } catch (e) {
        try { delete shadowRoot.__cbObserver; } catch (eDel2) { shadowRoot.__cbObserver = null; }
      }
    } else if (typeof shadowRoot.__cbObserver.takeRecords === 'function') {
      shadowRoot.__cbObserver.takeRecords();
    }
  }

  function findArcoPreviewImg(toolbar) {
    var wrap = toolbar && toolbar.closest ? toolbar.closest('.arco-image-preview-wrapper, .arco-image-preview') : null;
    if (wrap) {
      var inner = wrap.querySelector('.arco-image-preview-img, img');
      if (inner) return inner;
    }
    return document.querySelector('.arco-image-preview-img');
  }

  function enhanceArcoImagePreviews() {
    var toolbars = document.querySelectorAll('.arco-image-preview-toolbar');
    for (var i = 0; i < toolbars.length; i += 1) {
      var tb = toolbars[i];
      if (!tb || tb.dataset.cbPreviewEnhanced === '1') continue;
      tb.dataset.cbPreviewEnhanced = '1';

      var makeBtn = function (label, cls, handler) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'arco-image-preview-toolbar-action ' + cls;
        btn.textContent = label;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.style.cssText = 'border:0;background:transparent;color:inherit;padding:0 8px;font-size:12px;cursor:pointer;user-select:none;white-space:nowrap;display:inline-flex;align-items:center;';
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          handler();
        });
        return btn;
      };

      tb.appendChild(makeBtn('复制', 'cb-arco-copy-btn', function () {
        copyImageElement(findArcoPreviewImg(tb));
      }));
      tb.appendChild(makeBtn('下载', 'cb-arco-download-btn', function () {
        var img = findArcoPreviewImg(tb);
        if (img) downloadMediaSrc(img.currentSrc || img.src, img.alt || 'image');
      }));
    }
  }

  function findReactProps(el) {
    if (!el) return null;
    try {
      var keys = Object.keys(el);
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i].indexOf('__reactProps$') === 0) return el[keys[i]];
      }
    } catch (e) { /* */ }
    return null;
  }

  function findReactFiber(el) {
    if (!el) return null;
    try {
      var keys = Object.keys(el);
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i].indexOf('__reactFiber$') === 0) return el[keys[i]];
      }
    } catch (e) { /* */ }
    return null;
  }

  function isInsideModalDialog(el) {
    return Boolean(el && el.closest && el.closest('.arco-modal-wrapper, [role="dialog"]'));
  }

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      var st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
      var rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    } catch (e) {
      return el.offsetParent !== null;
    }
  }

  function findDropTarget(startEl) {
    var seed = startEl && startEl.nodeType === 1 ? startEl : null;
    if (seed && isInsideModalDialog(seed)) return null;
    var candidates = [];
    if (seed && isElementVisible(seed)) candidates.push(seed);
    if (document.activeElement && document.activeElement !== seed && !isInsideModalDialog(document.activeElement) && isElementVisible(document.activeElement)) {
      candidates.push(document.activeElement);
    }
    var visibleInputs = document.querySelectorAll('[data-testid="sendbox-input"], .sendbox-panel textarea');
    for (var v = visibleInputs.length - 1; v >= 0; v -= 1) {
      if (!isInsideModalDialog(visibleInputs[v]) && isElementVisible(visibleInputs[v])) {
        candidates.push(visibleInputs[v]);
      }
    }
    var tas = document.querySelectorAll('textarea');
    for (var t = tas.length - 1; t >= 0; t -= 1) {
      if (!isInsideModalDialog(tas[t])) candidates.push(tas[t]);
    }
    for (var c = 0; c < candidates.length; c += 1) {
      var cur = candidates[c];
      for (var depth = 0; cur && depth < 28; depth += 1) {
        var props = findReactProps(cur);
        if (props && typeof props.onDrop === 'function') {
          return { el: cur, props: props };
        }
        cur = cur.parentElement;
      }
    }
    if (candidates.length && findOnFilesAdded(candidates[0])) {
      return { el: candidates[0], props: null };
    }
    return null;
  }

  function findOnFilesAdded(el) {
    var f = findReactFiber(el);
    for (var d = 0; f && d < 28; d += 1) {
      if (f.memoizedProps && typeof f.memoizedProps.onFilesAdded === 'function') {
        return f.memoizedProps.onFilesAdded;
      }
      f = f.return;
    }
    return null;
  }

  function detectImageMagicFromBytes(u8) {
    if (!u8 || u8.length < 4) return null;
    if (u8.length >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47
      && u8[4] === 0x0d && u8[5] === 0x0a && u8[6] === 0x1a && u8[7] === 0x0a) {
      return { mime: 'image/png', ext: '.png' };
    }
    if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
      return { mime: 'image/jpeg', ext: '.jpg' };
    }
    if (u8.length >= 6 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38
      && (u8[4] === 0x37 || u8[4] === 0x39) && u8[5] === 0x61) {
      return { mime: 'image/gif', ext: '.gif' };
    }
    if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46
      && u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) {
      return { mime: 'image/webp', ext: '.webp' };
    }
    if (u8[0] === 0x42 && u8[1] === 0x4d) {
      return { mime: 'image/bmp', ext: '.bmp' };
    }
    if (u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0x01 && u8[3] === 0x00) {
      return { mime: 'image/x-icon', ext: '.ico' };
    }
    if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
      var b4 = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]).toLowerCase();
      if (b4 === 'avif' || b4 === 'avis') return { mime: 'image/avif', ext: '.avif' };
      if (b4 === 'heic' || b4 === 'heix' || b4 === 'mif1') return { mime: 'image/heic', ext: '.heic' };
    }
    var headStr = '';
    for (var hi = 0; hi < Math.min(u8.length, 384); hi += 1) {
      headStr += String.fromCharCode(u8[hi]);
    }
    if (/^\s*(?:<\?xml\b[^>]*>\s*)?(?:<!DOCTYPE\s+svg\b[^>]*>\s*)?<svg\b/i.test(headStr)) {
      return { mime: 'image/svg+xml', ext: '.svg' };
    }
    return null;
  }

  function convertImageFileToPngIfNeeded(file) {
    if (!file || typeof document === 'undefined' || typeof Image === 'undefined') return Promise.resolve(file);
    var mime = String(file.type || '').toLowerCase();
    var ext = extOf(file.name);
    if (mime !== 'image/avif' && ext !== '.avif') return Promise.resolve(file);
    return new Promise(function (resolve) {
      var objUrl = '';
      try {
        objUrl = URL.createObjectURL(file);
        var img = new Image();
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = img.naturalWidth || img.width || 1;
            c.height = img.naturalHeight || img.height || 1;
            var ctx = c.getContext('2d');
            if (!ctx) { URL.revokeObjectURL(objUrl); resolve(file); return; }
            ctx.drawImage(img, 0, 0);
            c.toBlob(function (blob) {
              try { URL.revokeObjectURL(objUrl); } catch (e0) {}
              if (blob && typeof File === 'function') {
                var base = String(file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
                resolve(new File([blob], base + '.png', { type: 'image/png' }));
              } else {
                resolve(file);
              }
            }, 'image/png');
          } catch (e1) {
            try { URL.revokeObjectURL(objUrl); } catch (e2) {}
            resolve(file);
          }
        };
        img.onerror = function () {
          try { URL.revokeObjectURL(objUrl); } catch (e3) {}
          resolve(file);
        };
        img.src = objUrl;
      } catch (e4) {
        if (objUrl) { try { URL.revokeObjectURL(objUrl); } catch (e5) {} }
        resolve(file);
      }
    });
  }

  function normalizeSingleFileForSendBox(file, idx) {
    if (!file || typeof File !== 'function') return Promise.resolve(file);
    var rawName = String(file.name || '').trim() || ('pasted_file_' + (Date.now() + (idx || 0)));
    var rawExt = extOf(rawName);
    var mime = String(file.type || '').toLowerCase();
    var needHeaderSniff = (!rawExt || rawExt === '.jfif' || rawExt === '.tmp' || rawExt === '.dat' || rawExt === '.pic' || rawExt === '.bin' || rawExt !== rawName.slice(rawName.lastIndexOf('.')) || !mime || mime === 'application/octet-stream' || mime === 'image/avif' || rawExt === '.avif');
    if (!needHeaderSniff && !NATIVE_IMG_EXTS[rawExt]) {
      return Promise.resolve(file);
    }
    var headSlice = typeof file.slice === 'function' ? file.slice(0, 512) : file;
    if (!headSlice || typeof headSlice.arrayBuffer !== 'function') {
      return Promise.resolve(file);
    }
    return headSlice.arrayBuffer().then(function (ab) {
      var magic = detectImageMagicFromBytes(new Uint8Array(ab));
      if (!magic) {
        if (rawExt && rawName.slice(-rawExt.length) !== rawExt) {
          return new File([file], rawName.slice(0, -rawExt.length) + rawExt, { type: file.type || 'application/octet-stream' });
        }
        return file;
      }
      var targetExt = magic.ext === '.jfif' ? '.jpg' : magic.ext;
      var base = rawExt ? rawName.slice(0, -rawExt.length) : rawName;
      if (!base) base = 'image_' + (Date.now() + (idx || 0));
      var outFile = (rawName === base + targetExt && file.type === magic.mime)
        ? file
        : new File([file], base + targetExt, { type: magic.mime });
      return convertImageFileToPngIfNeeded(outFile);
    }).catch(function () { return file; });
  }

  function normalizeFilesForSendBox(rawFiles) {
    var arr = Array.prototype.slice.call(rawFiles || []).filter(Boolean);
    if (!arr.length) return Promise.resolve([]);
    return Promise.all(arr.map(function (f, i) { return normalizeSingleFileForSendBox(f, i); }));
  }

  function getActiveConvIdFromLocation() {
    try {
      var h = String((window.location && window.location.hash) || '');
      var p = String((window.location && window.location.pathname) || '');
      var m = (h + ' ' + p).match(/\/conversation\/([^/?#]+)/);
      return m && m[1] ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }

  function uploadFilesDirectFallback(targetInfo, files) {
    var fn = targetInfo && targetInfo.el ? findOnFilesAdded(targetInfo.el) : null;
    if (typeof fn !== 'function' || typeof FormData === 'undefined') return Promise.resolve(false);
    var convId = getActiveConvIdFromLocation();
    var m = String(document.cookie || '').match(/(?:^|;\s*)aionui-csrf-token=([^;]+)/);
    var csrf = window.__coreCsrfToken || (m && m[1] ? decodeURIComponent(m[1]) : '');
    var jobs = files.map(function (file) {
      var fd = new FormData();
      fd.append('file', file);
      if (convId) fd.append('conversation_id', convId);
      var headers = {};
      if (csrf) headers['x-csrf-token'] = csrf;
      return fetch(getApiBase() + '/api/fs/upload', {
        method: 'POST',
        credentials: 'include',
        headers: headers,
        body: fd,
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }).then(function (data) {
        if (!data || !data.success || typeof data.data !== 'string') throw new Error('UPLOAD_FAIL');
        return { name: file.name, path: data.data, size: file.size || 0, type: file.type || 'application/octet-stream', lastModified: Date.now() };
      });
    });
    return Promise.all(jobs).then(function (items) {
      fn(items);
      return true;
    }).catch(function () { return false; });
  }

  function dispatchFilesToSendBox(targetInfo, files) {
    if (!targetInfo || !files || !files.length) return false;
    try {
      if (typeof DataTransfer === 'function' && targetInfo.el) {
        var dt = new DataTransfer();
        for (var i = 0; i < files.length; i += 1) dt.items.add(files[i]);
        if (targetInfo.props && typeof targetInfo.props.onDrop === 'function') {
          var syn = {
            preventDefault: function () {},
            stopPropagation: function () {},
            target: targetInfo.el,
            currentTarget: targetInfo.el,
            nativeEvent: { dataTransfer: dt },
            dataTransfer: dt,
          };
          targetInfo.props.onDrop(syn);
          return true;
        }
        if (typeof DragEvent === 'function' && typeof targetInfo.el.dispatchEvent === 'function') {
          targetInfo.el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    uploadFilesDirectFallback(targetInfo, files);
    return true;
  }

  function needsAsyncNormalize(file) {
    if (!file || typeof File !== 'function') return false;
    if (typeof file.slice !== 'function' && typeof file.arrayBuffer !== 'function') return false;
    var rawName = String(file.name || '').trim();
    if (!rawName) return true;
    var dot = rawName.lastIndexOf('.');
    if (dot < 0) return true;
    var rawExt = extOf(rawName);
    var origExt = rawName.slice(dot);
    var mime = String(file.type || '').toLowerCase();
    if (rawExt === '.jfif' || rawExt === '.tmp' || rawExt === '.dat' || rawExt === '.pic' || rawExt === '.bin' || rawExt === '.avif' || mime === 'image/avif') return true;
    if (rawExt !== origExt) return true;
    if (NATIVE_IMG_EXTS[rawExt] && (!mime || mime === 'application/octet-stream')) return true;
    return false;
  }

  function dispatchNormalizedFiles(targetInfo, rawFiles, toastLabel) {
    var arr = Array.prototype.slice.call(rawFiles || []).filter(Boolean);
    if (!arr.length) return Promise.resolve(false);
    var anyAsync = false;
    for (var i = 0; i < arr.length; i += 1) {
      if (needsAsyncNormalize(arr[i])) { anyAsync = true; break; }
    }
    if (!anyAsync) {
      var okSync = dispatchFilesToSendBox(targetInfo, arr);
      if (okSync) toast(toastLabel || ('已添加 ' + arr.length + ' 张图片/文件'));
      return Promise.resolve(okSync);
    }
    return normalizeFilesForSendBox(arr).then(function (normFiles) {
      if (!normFiles || !normFiles.length) return false;
      var ok = dispatchFilesToSendBox(targetInfo, normFiles);
      if (ok) toast(toastLabel || ('已添加 ' + normFiles.length + ' 张图片/文件'));
      return ok;
    });
  }

  function dataUrlToFile(dataUrl, baseName) {
    try {
      var parts = String(dataUrl || '').split(',');
      if (parts.length < 2) return null;
      var mimeMatch = parts[0].match(/^data:([^;]+)(;base64)?/i);
      if (!mimeMatch) return null;
      var mime = mimeMatch[1].toLowerCase();
      var extMap = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/svg+xml': '.svg' };
      var ext = extMap[mime] || '.png';
      var bytes;
      if (mimeMatch[2]) {
        var bin = atob(parts[1]);
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      } else {
        var dec = decodeURIComponent(parts[1]);
        bytes = new Uint8Array(dec.length);
        for (var j = 0; j < dec.length; j += 1) bytes[j] = dec.charCodeAt(j);
      }
      return new File([bytes], (baseName || ('image_' + Date.now())) + ext, { type: mime });
    } catch (e) { return null; }
  }

  function fetchWebImageAsFile(urlStr, referer) {
    var apiFetchImg = function () {
      var urls = [];
      if (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol || '')) {
        urls.push({ url: '/api/__cb/fetch-image', creds: 'same-origin' });
      }
      if (mediaBase && typeof location !== 'undefined' && (location.protocol === 'file:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
        urls.push({ url: mediaBase + '/__takt/fetch-image?tok=' + encodeURIComponent(mediaToken), creds: 'omit' });
      }
      var idx = 0;
      function tryOne() {
        if (idx >= urls.length) return Promise.resolve(null);
        var u = urls[idx++];
        return fetch(u.url, {
          method: 'POST',
          credentials: u.creds,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: urlStr, referer: referer || '' }),
        }).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          var hdrName = res.headers && res.headers.get('X-CB-Image-Name');
          var fName = hdrName ? decodeURIComponent(hdrName) : ('web_image_' + Date.now() + '.png');
          var mime = (res.headers && res.headers.get('Content-Type')) || 'image/png';
          return res.arrayBuffer().then(function (ab) {
            return new File([ab], fName, { type: mime.split(';')[0].trim() });
          });
        }).catch(function () { return tryOne(); });
      }
      return tryOne();
    };
    if (window.__cbClipboard && typeof window.__cbClipboard.fetchImageUrl === 'function') {
      return window.__cbClipboard.fetchImageUrl(urlStr, referer || '').then(function (r) {
        if (r && r.ok && r.bytes && typeof File === 'function') {
          var u8 = r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
          return new File([u8], r.name || 'web_image.png', { type: r.mime || 'image/png' });
        }
        return apiFetchImg();
      }).catch(apiFetchImg);
    }
    return apiFetchImg();
  }

  function resolveImageSourcesToFiles(sources, referer) {
    var arr = (sources || []).slice(0, 10);
    var jobs = arr.map(function (src, idx) {
      var s = String(src || '').trim();
      if (!s) return Promise.resolve(null);
      if (/^data:image\//i.test(s)) {
        return Promise.resolve(dataUrlToFile(s, 'pasted_image_' + (Date.now() + idx)));
      }
      if (/^(?:file:\/\/|[A-Za-z]:[\\/])/i.test(s)) {
        if (window.__cbClipboard && typeof window.__cbClipboard.readLocalImage === 'function') {
          return window.__cbClipboard.readLocalImage(s).then(function (r) {
            if (r && r.ok && r.bytes && typeof File === 'function') {
              var u8 = r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
              return new File([u8], r.name || ('local_image_' + idx + '.png'), { type: r.mime || 'image/png' });
            }
            return null;
          }).catch(function () { return null; });
        }
        return Promise.resolve(null);
      }
      if (/^https?:\/\//i.test(s)) {
        return fetchWebImageAsFile(s, referer || '');
      }
      return Promise.resolve(null);
    });
    return Promise.all(jobs).then(function (out) { return out.filter(Boolean); });
  }

  function extractHtmlImgSources(html) {
    if (!html || !/<img\b/i.test(html)) return [];
    var out = [];
    var seen = {};
    var rx = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
    var m;
    while ((m = rx.exec(html)) !== null && out.length < 10) {
      var u = String(m[1] || '').replace(/&amp;/g, '&').trim();
      if (u && !seen[u]) {
        seen[u] = true;
        out.push(u);
      }
    }
    return out;
  }

  function collectClipboardFiles(cd) {
    var out = [];
    var seen = {};
    var pushFile = function (f) {
      if (!f) return;
      var k = String(f.name || '') + ':' + String(f.size || 0) + ':' + String(f.type || '');
      if (!seen[k]) { seen[k] = true; out.push(f); }
    };
    if (cd && cd.files && cd.files.length) {
      for (var i = 0; i < cd.files.length; i += 1) pushFile(cd.files[i]);
    }
    if (cd && cd.items && cd.items.length) {
      for (var j = 0; j < cd.items.length; j += 1) {
        var it = cd.items[j];
        if (it && it.kind === 'file' && typeof it.getAsFile === 'function') {
          var gf = it.getAsFile();
          if (gf) pushFile(gf);
        }
      }
    }
    return out;
  }

  function looksLikeImagePlaceholderText(txt) {
    var t = String(txt || '').replace(/[\r\n\t]+/g, ' ').trim();
    if (!t) return true;
    if (/^\[?(?:图片|image|图|photo|img)\]?$/i.test(t)) return true;
    if (/^data:image\//i.test(t)) return true;
    if (/^(?:file:\/\/\/|[A-Za-z]:[\\/]).{1,300}$/i.test(t) && /\.(?:png|jpe?g|gif|webp|bmp|svg|jfif|avif|ico|tiff?)(?:[?#].*)?$/i.test(t)) return true;
    if (/^https?:\/\/\S+$/i.test(t) && (/\.(?:png|jpe?g|gif|webp|bmp|svg|jfif|avif)(?:[?#].*)?$/i.test(t) || /\/(?:image|img|pic|avatar|thumb|media)\b/i.test(t))) return true;
    return false;
  }

  function tryWebNavigatorClipboardRead(targetInfo) {
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      return Promise.resolve(false);
    }
    return navigator.clipboard.read().then(function (items) {
      var jobs = [];
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        if (!item || !Array.isArray(item.types)) continue;
        var imgType = '';
        for (var j = 0; j < item.types.length; j += 1) {
          if (String(item.types[j]).indexOf('image/') === 0) { imgType = item.types[j]; break; }
        }
        if (imgType) {
          (function (it, tp) {
            jobs.push(it.getType(tp).then(function (blob) {
              var ext = tp === 'image/jpeg' ? '.jpg' : (tp === 'image/webp' ? '.webp' : (tp === 'image/gif' ? '.gif' : '.png'));
              return typeof File === 'function' ? new File([blob], 'pasted_image_' + Date.now() + ext, { type: tp }) : null;
            }).catch(function () { return null; }));
          })(item, imgType);
        }
      }
      return Promise.all(jobs).then(function (files) {
        var valid = files.filter(Boolean);
        if (!valid.length) return false;
        return dispatchNormalizedFiles(targetInfo, valid, '已粘贴 ' + valid.length + ' 张图片');
      });
    }).catch(function () { return false; });
  }

  function addLocalPathsDirectly(targetInfo, entries) {
    if (!targetInfo || !entries || !entries.length) return false;
    var fn = findOnFilesAdded(targetInfo.el);
    if (typeof fn !== 'function') return false;
    var items = entries.map(function (it) {
      return {
        name: it.name,
        path: it.path,
        size: it.size || 0,
        type: it.mime || 'application/octet-stream',
        lastModified: Date.now(),
      };
    });
    fn(items);
    return true;
  }

  var MAX_CLIP_UPLOAD_BYTES = 80 * 1024 * 1024;
  function pasteNativeClipboardMedia(startEl) {
    var targetInfo = findDropTarget(startEl);
    if (!targetInfo) return Promise.resolve(false);
    if (typeof window === 'undefined' || !window.__cbClipboard) {
      return tryWebNavigatorClipboardRead(targetInfo);
    }
    var reader = typeof window.__cbClipboard.readMedia === 'function'
      ? window.__cbClipboard.readMedia()
      : (typeof window.__cbClipboard.readFiles === 'function'
        ? window.__cbClipboard.readFiles().then(function (list) { return { ok: true, kind: list && list.length ? 'files' : 'empty', files: list || [] }; })
        : Promise.resolve({ ok: false, kind: 'empty' }));

    return reader.then(function (res) {
      if (!res || !res.ok || res.kind === 'empty') return false;
      if (res.kind === 'imageBytes' && res.bytes && typeof File === 'function') {
        var u8 = res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes);
        var f = new File([u8], res.name || ('pasted_image_' + Date.now() + '.png'), { type: res.mime || 'image/png' });
        return dispatchNormalizedFiles(targetInfo, [f], '已粘贴图片');
      }
      if (res.kind === 'htmlImages' && Array.isArray(res.images) && res.images.length) {
        var htmlFiles = [];
        for (var hi = 0; hi < res.images.length; hi += 1) {
          var im = res.images[hi];
          if (im && im.bytes && typeof File === 'function') {
            var iu8 = im.bytes instanceof Uint8Array ? im.bytes : new Uint8Array(im.bytes);
            htmlFiles.push(new File([iu8], im.name || ('pasted_image_' + hi + '.png'), { type: im.mime || 'image/png' }));
          } else if (im && im.dataUrl) {
            var df = dataUrlToFile(im.dataUrl, 'pasted_image_' + hi);
            if (df) htmlFiles.push(df);
          }
        }
        if (htmlFiles.length) return dispatchNormalizedFiles(targetInfo, htmlFiles, '已粘贴 ' + htmlFiles.length + ' 张图片');
        return false;
      }
      var list = res.files || [];
      if (!Array.isArray(list) || !list.length) return false;
      var uploadQueue = [];
      var directQueue = [];
      var jobs = list.map(function (entry) {
        if (!entry || !entry.id) return Promise.resolve();
        if (entry.size > MAX_CLIP_UPLOAD_BYTES || typeof window.__cbClipboard.readFileBytes !== 'function') {
          directQueue.push(entry);
          return Promise.resolve();
        }
        return window.__cbClipboard.readFileBytes(entry.id).then(function (rb) {
          if (rb && rb.ok && rb.bytes && typeof File === 'function') {
            var u8b = rb.bytes instanceof Uint8Array ? rb.bytes : new Uint8Array(rb.bytes);
            uploadQueue.push(new File([u8b], rb.name || entry.name, { type: rb.mime || entry.mime || 'application/octet-stream' }));
          } else {
            directQueue.push(entry);
          }
        }).catch(function () {
          directQueue.push(entry);
        });
      });
      return Promise.all(jobs).then(function () {
        var p1 = uploadQueue.length ? dispatchNormalizedFiles(targetInfo, uploadQueue, '已粘贴 ' + uploadQueue.length + ' 个文件') : Promise.resolve(false);
        return p1.then(function (ok1) {
          var addedDirect = false;
          if (directQueue.length) {
            addedDirect = addLocalPathsDirectly(targetInfo, directQueue);
            if (addedDirect) toast('已添加 ' + directQueue.length + ' 个本地文件');
          }
          return ok1 || addedDirect;
        });
      });
    }).catch(function () { return false; });
  }

  function installUniversalFilePaste() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (window.__CB_UNIVERSAL_PASTE__) return;
    window.__CB_UNIVERSAL_PASTE__ = true;

    document.addEventListener('paste', function (ev) {
      try {
        var target = ev.target && ev.target.nodeType === 1 ? ev.target : document.activeElement;
        if (isInsideModalDialog(target)) return;
        var dropInfo = findDropTarget(target);
        if (!dropInfo) return;

        var cd = ev.clipboardData;
        var files = collectClipboardFiles(cd);
        if (files.length > 0) {
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          dispatchNormalizedFiles(dropInfo, files, '正在添加 ' + files.length + ' 个图片/文件');
          return;
        }

        var html = cd && typeof cd.getData === 'function' ? String(cd.getData('text/html') || '') : '';
        var plain = cd && typeof cd.getData === 'function' ? String(cd.getData('text/plain') || '').trim() : '';
        var imgSrcs = extractHtmlImgSources(html);
        var htmlPlain = html ? html.replace(/<!--StartFragment-->|<!--EndFragment-->/gi, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').trim() : '';

        if (imgSrcs.length > 0 && looksLikeImagePlaceholderText(plain || htmlPlain)) {
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          resolveImageSourcesToFiles(imgSrcs, '').then(function (resolved) {
            if (resolved.length) {
              dispatchNormalizedFiles(dropInfo, resolved, '已粘贴 ' + resolved.length + ' 张图片');
            } else {
              pasteNativeClipboardMedia(target);
            }
          });
          return;
        }

        if (plain && (looksLikeImagePlaceholderText(plain) && (/^data:image\//i.test(plain) || /^(?:file:\/\/\/|[A-Za-z]:[\\/])/i.test(plain)))) {
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          resolveImageSourcesToFiles([plain], '').then(function (resolved) {
            if (resolved.length) dispatchNormalizedFiles(dropInfo, resolved, '已粘贴图片');
          });
          return;
        }

        if (!plain || looksLikeImagePlaceholderText(plain)) {
          if (plain && window.__cbClipboard && typeof window.__cbClipboard.readMedia === 'function') {
            ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            ev.stopPropagation();
          }
          pasteNativeClipboardMedia(target);
        }
      } catch (e) { /* keep native paste on unexpected errors */ }
    }, true);

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('cb-paste-clipboard-files', function () {
        pasteNativeClipboardMedia(document.activeElement);
      });
    }
  }
  if (featOn('universalPaste')) installUniversalFilePaste();

  function setDropHighlight(on) {
    if (typeof document === 'undefined') return;
    var panels = document.querySelectorAll('.sendbox-panel');
    for (var i = 0; i < panels.length; i += 1) {
      var p = panels[i];
      if (!on || !isElementVisible(p)) {
        if (p.classList) p.classList.remove('cb-drop-active');
      } else if (p.classList) {
        p.classList.add('cb-drop-active');
      }
    }
  }

  function shouldIgnoreDragArea(el) {
    if (!el || el.nodeType !== 1 || !el.closest) return true;
    if (isInsideModalDialog(el)) return true;
    if (el.closest('.layout-sider, #cb-tr-proj-sidebar, [data-testid="team-tab-bar"], #cb-lightbox-root')) return true;
    return false;
  }

  function hasExternalMediaDragPayload(dt) {
    if (!dt) return false;
    if (dt.files && dt.files.length > 0) return true;
    if (dt.types) {
      for (var i = 0; i < dt.types.length; i += 1) {
        var tp = String(dt.types[i] || '');
        if (tp === 'Files' || tp === 'text/html' || tp === 'text/uri-list' || tp === 'DownloadURL' || tp === 'URL') return true;
      }
    }
    return false;
  }

  function installUniversalDragDrop() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (window.__CB_UNIVERSAL_DROP__) return;
    window.__CB_UNIVERSAL_DROP__ = true;

    document.addEventListener('dragenter', function (ev) {
      var dt = ev.dataTransfer;
      if (!dt || !hasExternalMediaDragPayload(dt) || shouldIgnoreDragArea(ev.target)) return;
      if (!findDropTarget(ev.target)) return;
      ev.preventDefault();
      setDropHighlight(true);
    }, true);

    document.addEventListener('dragover', function (ev) {
      var dt = ev.dataTransfer;
      if (!dt || !hasExternalMediaDragPayload(dt) || shouldIgnoreDragArea(ev.target)) return;
      if (!findDropTarget(ev.target)) return;
      ev.preventDefault();
      try { dt.dropEffect = 'copy'; } catch (e) {}
      setDropHighlight(true);
    }, true);

    document.addEventListener('dragleave', function (ev) {
      if (!ev.relatedTarget || ev.relatedTarget === document.documentElement) {
        setDropHighlight(false);
      }
    }, true);

    document.addEventListener('drop', function (ev) {
      setDropHighlight(false);
      try {
        var dt = ev.dataTransfer;
        if (!dt || shouldIgnoreDragArea(ev.target)) return;
        var dropInfo = findDropTarget(ev.target);
        if (!dropInfo) return;

        var files = collectClipboardFiles(dt);
        if (files.length > 0) {
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          dispatchNormalizedFiles(dropInfo, files, '正在添加拖入的 ' + files.length + ' 个文件/图片');
          return;
        }

        var srcs = [];
        var dlUrl = typeof dt.getData === 'function' ? String(dt.getData('DownloadURL') || '') : '';
        if (dlUrl) {
          var colonIdx = dlUrl.indexOf(':http');
          if (colonIdx < 0) colonIdx = dlUrl.indexOf(':file');
          if (colonIdx >= 0) srcs.push(dlUrl.slice(colonIdx + 1).trim());
        }
        var html = typeof dt.getData === 'function' ? String(dt.getData('text/html') || '') : '';
        var htmlImgs = extractHtmlImgSources(html);
        for (var hi = 0; hi < htmlImgs.length; hi += 1) {
          if (srcs.indexOf(htmlImgs[hi]) < 0) srcs.push(htmlImgs[hi]);
        }
        var uriList = typeof dt.getData === 'function' ? String(dt.getData('text/uri-list') || dt.getData('URL') || '') : '';
        if (uriList) {
          var uLines = uriList.split(/\r?\n/);
          for (var ui = 0; ui < uLines.length; ui += 1) {
            var ul = uLines[ui].trim();
            if (!ul || ul.charAt(0) === '#') continue;
            if (srcs.indexOf(ul) < 0) srcs.push(ul);
          }
        }
        var plainDrop = typeof dt.getData === 'function' ? String(dt.getData('text/plain') || '').trim() : '';
        if (!srcs.length && plainDrop && (/^(?:https?:\/\/|data:image\/|file:\/\/\/|[A-Za-z]:[\\/])/i.test(plainDrop))) {
          srcs.push(plainDrop);
        }

        if (srcs.length > 0) {
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          toast('正在读取拖入的图片...');
          resolveImageSourcesToFiles(srcs, '').then(function (resolved) {
            if (resolved.length) {
              dispatchNormalizedFiles(dropInfo, resolved, '已添加 ' + resolved.length + ' 张图片');
            } else {
              toast('无法直接读取该来源图片，请先保存本地或截图粘贴');
            }
          });
        }
      } catch (e) { /* keep native drop */ }
    }, true);
  }
  if (featOn('universalPaste')) installUniversalDragDrop();

  function readCardMetaFromFiber(cardEl) {
    var f = findReactFiber(cardEl);
    for (var d = 0; f && d < 12; d += 1) {
      var p = f.memoizedProps;
      if (p && typeof p.path === 'string' && p.path) {
        return { path: p.path, readonly: Boolean(p.readonly) };
      }
      f = f.return;
    }
    return null;
  }

  function buildAttachTools(cleanPath, mediaEl, kind, compact) {
    var tools = document.createElement('div');
    tools.className = 'cb-attach-tools';
    if (!compact && (kind === 'video' || kind === 'audio') && mediaEl) {
      tools.appendChild(createSpeedControl(mediaEl));
      var loopBtn = document.createElement('button');
      loopBtn.type = 'button';
      loopBtn.textContent = '循环';
      loopBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        mediaEl.loop = !mediaEl.loop;
        loopBtn.classList.toggle('is-active', Boolean(mediaEl.loop));
      });
      tools.appendChild(loopBtn);
    }
    if (kind === 'video' && mediaEl) {
      var zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.textContent = '放大';
      zoomBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openLightbox([{ src: mediaEl.currentSrc || mediaEl.src, alt: cleanPath.split(/[\\/]/).pop() || 'video', kind: 'video' }], 0);
      });
      tools.appendChild(zoomBtn);
    }
    var dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载';
    dlBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var src = (mediaEl && (mediaEl.currentSrc || mediaEl.src)) || (mediaStreamSources(cleanPath)[0] || '');
      downloadMediaSrc(src, cleanPath.split(/[\\/]/).pop() || 'file');
    });
    tools.appendChild(dlBtn);
    if (isDesktopElectron()) {
      var openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openInSystem(cleanPath);
      });
      tools.appendChild(openBtn);
    }
    return tools;
  }

  function mountAttachEnhancement(outer, box, rawPath, meta) {
    outer.dataset.cbAttachEnhanced = '1';
    var cleanPath = normalizeWinDrivePath(rawPath);
    var fileName = cleanPath.split(/[\\/]/).pop() || 'file';
    var ext = extOf(cleanPath);
    var streamKind = STREAM_EXTS[ext] || '';
    var isExtraImg = !!EXTRA_IMG_EXTS[ext];
    var isReadonly = meta ? meta.readonly : !outer.querySelector('.rd-50\\%');
    var compact = !isReadonly;

    if (!streamKind && !isExtraImg) {
      // 任意普通附件：保留原生卡片，在下方补一行下载 / 桌面打开动作
      var actRow = document.createElement('div');
      actRow.className = 'cb-attach-file-actions';
      var dBtn = document.createElement('button');
      dBtn.type = 'button';
      dBtn.textContent = '下载';
      dBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        downloadMediaSrc(mediaStreamSources(cleanPath)[0] || '', fileName);
      });
      actRow.appendChild(dBtn);
      if (isDesktopElectron()) {
        var oBtn = document.createElement('button');
        oBtn.type = 'button';
        oBtn.textContent = '打开';
        oBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openInSystem(cleanPath);
        });
        actRow.appendChild(oBtn);
      }
      outer.appendChild(actRow);
      return;
    }

    // 媒体文件：保留 React 管理的原生子节点只做视觉隐藏，避免切会话或移除时 removeChild 冲突
    box.style.display = 'none';
    var wrap = document.createElement('div');
    wrap.className = 'cb-attach-media' + (compact ? ' is-compact' : '');
    if (!compact) {
      var head = document.createElement('div');
      head.className = 'cb-attach-head';
      var nm = document.createElement('span');
      nm.className = 'cb-attach-name';
      nm.title = cleanPath;
      nm.textContent = fileName;
      head.appendChild(nm);
      var metaSpans = box.querySelectorAll('span');
      var sizeText = metaSpans.length >= 2 ? String(metaSpans[1].textContent || '').trim() : '';
      if (sizeText && sizeText.indexOf('...') < 0) {
        var sz = document.createElement('span');
        sz.className = 'cb-attach-size';
        sz.textContent = sizeText;
        head.appendChild(sz);
      }
      wrap.appendChild(head);
    }

    var sources = mediaStreamSources(cleanPath);
    if (isExtraImg) {
      var imgEl = document.createElement('img');
      imgEl.className = 'cb-attach-img';
      imgEl.alt = fileName;
      attachMediaWithFallback(imgEl, sources);
      imgEl.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openLightbox([{ src: imgEl.currentSrc || imgEl.src, alt: fileName, kind: 'image' }], 0);
      });
      wrap.appendChild(imgEl);
      wrap.appendChild(buildAttachTools(cleanPath, imgEl, 'image', compact));
    } else {
      var mediaEl = document.createElement(streamKind);
      mediaEl.controls = true;
      mediaEl.preload = 'metadata';
      if (streamKind === 'video') mediaEl.playsInline = true;
      var errShown = false;
      attachMediaWithFallback(mediaEl, sources, function () {
        if (errShown) return;
        errShown = true;
        var errTip = document.createElement('div');
        errTip.className = 'cb-attach-err';
        errTip.textContent = '浏览器暂不支持直接解码该封装格式，请下载或用系统播放器打开';
        wrap.appendChild(errTip);
      });
      wrap.appendChild(mediaEl);
      wrap.appendChild(buildAttachTools(cleanPath, mediaEl, streamKind, compact));
    }
    outer.appendChild(wrap);
  }

  function enhanceFilePreviewCards() {
    if (typeof document === 'undefined') return;
    var icons = document.querySelectorAll('img[alt="File Icon"]');
    for (var i = 0; i < icons.length; i += 1) {
      var icon = icons[i];
      var outer = icon && icon.closest ? icon.closest('div.relative') : null;
      if (!outer || outer.dataset.cbAttachEnhanced === '1') continue;
      var box = outer.querySelector('.h-60px');
      if (!box) continue;

      var meta = readCardMetaFromFiber(outer);
      var rawPath = meta && meta.path ? meta.path : '';
      if (!rawPath) {
        var nameSpan = box.querySelector('span.truncate');
        var baseName = nameSpan ? String(nameSpan.textContent || '').trim() : '';
        if (baseName && knownMetaPaths.has(baseName)) {
          rawPath = knownMetaPaths.get(baseName);
        }
      }
      if (!rawPath) continue;
      mountAttachEnhancement(outer, box, rawPath, meta);
    }
  }

  function findSendBoxProps(panel) {
    if (!panel) return null;
    var seeds = [panel];
    try {
      var input = panel.querySelector ? panel.querySelector('[data-testid="sendbox-input"]') : null;
      if (input) seeds.unshift(input);
    } catch (e) { /* */ }
    for (var s = 0; s < seeds.length; s += 1) {
      var f = findReactFiber(seeds[s]);
      for (var d = 0; f && d < 28; d += 1) {
        var mp = f.memoizedProps;
        if (mp && typeof mp.onSend === 'function' && ('hasPendingAttachments' in mp)) {
          return mp;
        }
        f = f.return;
      }
    }
    return null;
  }

  function getSendBoxAttachmentState(panel) {
    var props = findSendBoxProps(panel);
    if (!props) return null;
    var hasAttachments = Boolean(props.hasPendingAttachments);
    var val = typeof props.value === 'string' ? props.value : '';
    var textEmpty = !val.trim();
    var loadingBlocked = !props.allowSendWhileLoading && Boolean(props.loading);
    var canSendNow = Boolean(
      hasAttachments
      && textEmpty
      && !props.disabled
      && !props.sendDisabled
      && !loadingBlocked
      && !panel.__cbSendingAttach
    );
    var canAddToDraft = Boolean(
      hasAttachments
      && textEmpty
      && !props.disabled
      && typeof props.onAddToDraft === 'function'
      && (!canSendNow || !props.addToDraftDisabled)
    );
    return {
      props: props,
      hasAttachments: hasAttachments,
      textEmpty: textEmpty,
      canSendNow: canSendNow,
      canAddToDraft: canAddToDraft,
    };
  }

  function syncSendBoxAttachmentButtons() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var panels = document.querySelectorAll('.sendbox-panel');
    for (var i = 0; i < panels.length; i += 1) {
      var panel = panels[i];
      var state = getSendBoxAttachmentState(panel);
      var sendBtn = panel.querySelector ? panel.querySelector('[data-testid="sendbox-send-btn"]') : null;
      if (sendBtn) {
        if (state && state.canSendNow) {
          sendBtn.disabled = false;
          if (typeof sendBtn.removeAttribute === 'function') sendBtn.removeAttribute('disabled');
          if (sendBtn.classList) {
            sendBtn.classList.remove('send-button-custom--disabled', 'arco-btn-disabled');
            sendBtn.classList.add('send-button-custom--enabled', 'cb-attach-send-enabled');
          }
          if (sendBtn.dataset) sendBtn.dataset.cbAttachSendReady = '1';
        } else if (sendBtn.dataset && sendBtn.dataset.cbAttachSendReady === '1') {
          delete sendBtn.dataset.cbAttachSendReady;
          if (sendBtn.classList) sendBtn.classList.remove('cb-attach-send-enabled');
          if (state && state.textEmpty && !state.canSendNow) {
            sendBtn.disabled = true;
            if (typeof sendBtn.setAttribute === 'function') sendBtn.setAttribute('disabled', '');
            if (sendBtn.classList) {
              sendBtn.classList.remove('send-button-custom--enabled');
              sendBtn.classList.add('send-button-custom--disabled', 'arco-btn-disabled');
            }
          }
        }
      }
      var draftBtn = panel.querySelector ? panel.querySelector('[data-testid="sendbox-add-to-draft-btn"]') : null;
      if (draftBtn) {
        if (state && state.canAddToDraft) {
          draftBtn.disabled = false;
          if (typeof draftBtn.removeAttribute === 'function') draftBtn.removeAttribute('disabled');
          if (draftBtn.classList) {
            draftBtn.classList.remove('sendbox-draft-tool-action--disabled', 'arco-btn-disabled');
            draftBtn.classList.add('sendbox-draft-tool-action--enabled', 'cb-attach-send-enabled');
          }
          if (draftBtn.dataset) draftBtn.dataset.cbAttachDraftReady = '1';
        } else if (draftBtn.dataset && draftBtn.dataset.cbAttachDraftReady === '1') {
          delete draftBtn.dataset.cbAttachDraftReady;
          if (draftBtn.classList) draftBtn.classList.remove('cb-attach-send-enabled');
          if (state && state.textEmpty && !state.canAddToDraft) {
            draftBtn.disabled = true;
            if (typeof draftBtn.setAttribute === 'function') draftBtn.setAttribute('disabled', '');
            if (draftBtn.classList) {
              draftBtn.classList.remove('sendbox-draft-tool-action--enabled');
              draftBtn.classList.add('sendbox-draft-tool-action--disabled', 'arco-btn-disabled');
            }
          }
        }
      }
    }
  }

  function triggerAttachmentOnlySend(panel, props) {
    if (!panel || !props || typeof props.onSend !== 'function' || panel.__cbSendingAttach) return;
    panel.__cbSendingAttach = true;
    try {
      if (typeof props.value === 'string' && props.value.length > 0 && typeof props.onChange === 'function') {
        props.onChange('');
      }
    } catch (e) { /* ignore */ }
    Promise.resolve().then(function () {
      return props.onSend(ATTACH_ONLY_CONTENT);
    }).catch(function () {
      /* errors surfaced by caller */
    }).then(function () {
      panel.__cbSendingAttach = false;
      syncSendBoxAttachmentButtons();
    });
  }

  function readMediaInputPrefs() {
    if (!featOn('composerPrefs')) return { followUpMode: 'queue', sendKey: 'enter' };
    try {
      var raw = window.localStorage && window.localStorage.getItem('cb_aionui_input_prefs_v1');
      if (raw) {
        var parsed = JSON.parse(raw);
        var src = parsed && typeof parsed === 'object' ? parsed : {};
        return {
          followUpMode: src.followUpMode === 'smart' ? 'smart' : (src.followUpMode === 'immediate' ? 'immediate' : 'queue'),
          sendKey: src.sendKey === 'ctrl_enter' ? 'ctrl_enter' : 'enter',
        };
      }
    } catch (e) {}
    return { followUpMode: 'queue', sendKey: 'enter' };
  }

  function installAttachmentOnlySend() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (window.__CB_ATTACH_ONLY_SEND__) return;
    window.__CB_ATTACH_ONLY_SEND__ = true;

    document.addEventListener('click', function (ev) {
      try {
        var t = ev && ev.target;
        if (!t || typeof t.closest !== 'function') return;
        var sendBtn = t.closest('[data-testid="sendbox-send-btn"]');
        if (sendBtn) {
          var panel = sendBtn.closest('.sendbox-panel');
          var st = panel ? getSendBoxAttachmentState(panel) : null;
          if (st && st.canSendNow) {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            triggerAttachmentOnlySend(panel, st.props);
            return;
          }
        }
        var draftBtn = t.closest('[data-testid="sendbox-add-to-draft-btn"]');
        if (draftBtn) {
          var dPanel = draftBtn.closest('.sendbox-panel');
          var dSt = dPanel ? getSendBoxAttachmentState(dPanel) : null;
          if (dSt && dSt.canAddToDraft && typeof dSt.props.onAddToDraft === 'function') {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            dSt.props.onAddToDraft();
          }
        }
      } catch (e) { /* keep native behavior */ }
    }, true);

    document.addEventListener('keydown', function (ev) {
      try {
        if (!ev || ev.key !== 'Enter' || ev.shiftKey || ev.altKey || ev.isComposing || ev.keyCode === 229) return;
        var t = ev.target;
        if (!t || typeof t.closest !== 'function') return;
        var inputEl = t.closest('[data-testid="sendbox-input"]');
        if (!inputEl) return;
        var panel = inputEl.closest('.sendbox-panel');
        var st = panel ? getSendBoxAttachmentState(panel) : null;
        if (!st || !st.hasAttachments || !st.textEmpty) return;
        var prefs = readMediaInputPrefs();
        var hasMod = Boolean(ev.ctrlKey || ev.metaKey);
        if (prefs.sendKey === 'ctrl_enter') {
          if (!hasMod) return;
          if (st.canSendNow) {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            triggerAttachmentOnlySend(panel, st.props);
          }
          return;
        }
        if (hasMod) {
          if (st.canAddToDraft && typeof st.props.onAddToDraft === 'function') {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            st.props.onAddToDraft();
          }
          return;
        }
        if (st.canSendNow) {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          triggerAttachmentOnlySend(panel, st.props);
        }
      } catch (e) { /* keep native behavior */ }
    }, true);
  }

  function hideEmptyAttachmentBubbles() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    var contents = document.querySelectorAll('[data-testid="message-text-content"]');
    for (var i = 0; i < contents.length; i += 1) {
      var el = contents[i];
      var bubble = el && el.parentElement;
      if (!bubble || !bubble.classList || !bubble.classList.contains('bg-aou-2')) continue;
      var raw = String(el.textContent || '');
      var shadowHost = el.querySelector ? el.querySelector('.markdown-shadow') : null;
      var hasShadowMedia = false;
      if (shadowHost && shadowHost.shadowRoot) {
        raw += String(shadowHost.shadowRoot.textContent || '');
        if (shadowHost.shadowRoot.querySelector && shadowHost.shadowRoot.querySelector('img,video,audio,pre,table,canvas,svg')) {
          hasShadowMedia = true;
        }
      }
      var stripped = raw.replace(/[\u200B\uFEFF\s]/g, '');
      var hasMediaInside = hasShadowMedia || Boolean(el.querySelector && el.querySelector('img,video,audio,pre,table'));
      var hasPrevSibling = Boolean(bubble.previousElementSibling);
      if (stripped === '' && !hasMediaInside && (hasPrevSibling || raw.indexOf(ATTACH_ONLY_CONTENT) !== -1)) {
        bubble.style.display = 'none';
        if (bubble.dataset) bubble.dataset.cbEmptyAttachBubble = '1';
      } else if (bubble.dataset && bubble.dataset.cbEmptyAttachBubble === '1') {
        bubble.style.display = '';
        delete bubble.dataset.cbEmptyAttachBubble;
      }
    }
  }

  var lastFullSweepAt = 0;
  var fullSweepTimer = null;
  var pendingShadowHosts = [];

  function flushPendingShadowHosts() {
    if (!pendingShadowHosts.length) return;
    if (!(featOn('galleryLightbox') || featOn('mediaInlinePlayer') || featOn('pathCompat'))) {
      pendingShadowHosts.length = 0;
      return;
    }
    var batch = pendingShadowHosts.splice(0, pendingShadowHosts.length);
    for (var bi = 0; bi < batch.length; bi += 1) {
      var bh = batch[bi];
      if (bh && bh.isConnected !== false && bh.shadowRoot) {
        enhanceRoot(bh.shadowRoot);
      }
    }
  }

  function scan(forceFull) {
    for (var oi = activeShadowObservers.length - 1; oi >= 0; oi -= 1) {
      var oe = activeShadowObservers[oi];
      var oHost = (oe && oe.host) || (oe && oe.sr && oe.sr.host);
      if (!oe || !oHost || oHost.isConnected === false) {
        if (oe) {
          if (typeof oe.clearTimer === 'function') oe.clearTimer();
          if (oe.obs && typeof oe.obs.disconnect === 'function') {
            try { oe.obs.disconnect(); } catch (eDisc) { /* */ }
          }
          if (oe.sr && oe.sr.__cbObserver === oe.obs) {
            try { delete oe.sr.__cbObserver; } catch (eDel) { oe.sr.__cbObserver = null; }
          }
        }
        activeShadowObservers.splice(oi, 1);
      }
    }
    flushPendingShadowHosts();
    var nowScan = Date.now();
    // 高频流式变更期间将全量历史 shadow/markdown/空附件气泡扫描节流至 900ms 一次，新增消息根仍立即挂载
    if (!forceFull && lastFullSweepAt > 0 && (nowScan - lastFullSweepAt) < 900) {
      if (!fullSweepTimer) {
        fullSweepTimer = setTimeout(function () {
          fullSweepTimer = null;
          if (document.visibilityState === 'hidden') return;
          scan(true);
        }, Math.max(100, 900 - (nowScan - lastFullSweepAt)));
      }
      return;
    }
    if (fullSweepTimer) {
      clearTimeout(fullSweepTimer);
      fullSweepTimer = null;
    }
    lastFullSweepAt = nowScan;
    if (featOn('galleryLightbox') || featOn('mediaInlinePlayer') || featOn('pathCompat')) {
      var hosts = document.querySelectorAll('.markdown-shadow');
      for (var i = 0; i < hosts.length; i += 1) {
        var h = hosts[i];
        if (h.shadowRoot) enhanceRoot(h.shadowRoot);
      }
    }
    var mdDocs = document.querySelectorAll('.aionui-markdown');
    for (var d = 0; d < mdDocs.length; d += 1) {
      var mdSig = computeRootScanSig(mdDocs[d]);
      if (mdSig && mdDocs[d].__cbScanSig === mdSig) continue;
      if (mdSig) mdDocs[d].__cbScanSig = mdSig;
      fixEscapedColorTags(mdDocs[d]);
      hideCbStateMarkers(mdDocs[d]);
      beautifyReceiptStatusPrefix(mdDocs[d]);
      if (featOn('galleryLightbox') || featOn('pathCompat')) enhanceInlineCodeImagePreviews(mdDocs[d]);
      if (featOn('galleryLightbox')) {
        enhanceTables(mdDocs[d]);
        enhanceSemanticHighlights(mdDocs[d]);
      }
    }
    // 补扫非 .aionui-markdown 的 streamdown 根容器，排除代码区与已转换节点
    var sdRoots = document.querySelectorAll('[data-streamdown]');
    for (var sd = 0; sd < sdRoots.length; sd += 1) {
      var sdEl = sdRoots[sd];
      if (!sdEl || !sdEl.getAttribute) continue;
      if (sdEl.getAttribute('data-streamdown') === 'code-block') continue;
      if (sdEl.closest && sdEl.closest('.aionui-markdown, pre, code, [data-streamdown="code-block"], [data-cb-color-fix="1"]')) continue;
      if (sdEl.parentElement && sdEl.parentElement.closest && sdEl.parentElement.closest('[data-streamdown]')) continue;
      var sdSig = computeRootScanSig(sdEl);
      if (sdSig && sdEl.__cbScanSig === sdSig) continue;
      if (sdSig) sdEl.__cbScanSig = sdSig;
      fixEscapedColorTags(sdEl);
      hideCbStateMarkers(sdEl);
    }
    if (featOn('imageCopyDownload')) enhanceArcoImagePreviews();
    if (featOn('mediaInlinePlayer')) enhanceFilePreviewCards();
    if (featOn('universalPaste') || featOn('mediaInlinePlayer') || featOn('galleryLightbox')) {
      syncSendBoxAttachmentButtons();
      hideEmptyAttachmentBubbles();
    }
  }

  ensureTopStyle();
  if (featOn('universalPaste')) installAttachmentOnlySend();

  var scanTimer = null;
  var scanDirty = true;
  var OWN_CB_CLASS_PREFIX_RE = /(?:^|\s)cb-(?:tr-|live-|ov-|split-|sb-live-|inline-player|attach-|arco-|team-roles|clear-ctx|council|quick-route|conv-|err-rec|receipt-badge|flow-|btw-|ac-)/;
  function isOwnInjectedNode(nd) {
    if (!nd || nd.nodeType !== 1) return false;
    if (nd.getAttribute && nd.getAttribute('data-cb-own') === '1') return true;
    var idStr = nd.id;
    if (typeof idStr === 'string' && idStr.indexOf('cb-') === 0) return true;
    var clsStr = typeof nd.className === 'string' ? nd.className : '';
    if (clsStr && OWN_CB_CLASS_PREFIX_RE.test(clsStr)) return true;
    if (nd.getAttribute) {
      if (nd.getAttribute('data-cb-lin-ui') === '1'
        || nd.getAttribute('data-cb-live-dock') === '1'
        || nd.getAttribute('data-cb-ac-banner') === '1'
        || nd.getAttribute('data-cb-thought-hint') === '1'
        || nd.getAttribute('data-cb-btw-card') === '1'
        || nd.getAttribute('data-cb-err-recovery') === '1'
        || nd.getAttribute('data-cb-subagent-hdr') === '1'
        || nd.getAttribute('data-cb-color-fix') === '1'
        || nd.getAttribute('data-cb-code-img-wrap') === '1'
        || nd.getAttribute('data-cb-receipt-badge') === '1'
        || nd.getAttribute('data-testid') === 'cb-flow-live-status'
        || nd.getAttribute('data-testid') === 'cb-bottom-steps-card'
        || nd.getAttribute('data-testid') === 'cb-chat-live-card') {
        return true;
      }
    }
    if (nd.classList && (nd.classList.contains('cb-live-dock') || nd.classList.contains('cb-split-sel-wrap') || nd.classList.contains('cb-tr-send-mode'))) return true;
    return Boolean(nd.closest && nd.closest('.cb-live-dock, #cb-tr-proj-sidebar, .cb-split-sel-wrap, .cb-tr-send-mode, #cb-aionui-quota-host, [data-cb-err-recovery="1"], [data-cb-subagent-hdr="1"], [data-cb-lin-ui="1"], [data-cb-ac-banner="1"], [data-testid="cb-flow-live-status"], [data-testid="cb-bottom-steps-card"], [data-testid="cb-chat-live-card"], [data-cb-thought-hint="1"], [data-cb-btw-card="1"], [data-cb-color-fix="1"], [data-cb-code-img-wrap="1"], [data-cb-receipt-badge="1"]'));
  }
  function collectNewShadowHosts(added) {
    if (!added || !added.length) return;
    for (var ai = 0; ai < added.length; ai += 1) {
      var node = added[ai];
      if (!node || node.nodeType !== 1) continue;
      if (node.classList && node.classList.contains('markdown-shadow')) {
        if (pendingShadowHosts.indexOf(node) === -1) pendingShadowHosts.push(node);
      } else if (node.querySelectorAll) {
        var found = node.querySelectorAll('.markdown-shadow');
        for (var fi = 0; fi < found.length; fi += 1) {
          if (pendingShadowHosts.indexOf(found[fi]) === -1) pendingShadowHosts.push(found[fi]);
        }
      }
    }
  }
  function hasRelevantMutation(muts) {
    if (!muts || !muts.length) return true;
    var relevant = false;
    for (var i = 0; i < muts.length; i += 1) {
      var m = muts[i];
      var t = m && m.target;
      var el = t && t.nodeType === 1 ? t : (t && t.parentElement ? t.parentElement : null);
      if (el && isOwnInjectedNode(el)) continue;
      if (m && m.type === 'childList') {
        var added = m.addedNodes || [];
        var removed = m.removedNodes || [];
        var hasChg = false;
        var allOwn = true;
        for (var ai = 0; ai < added.length; ai += 1) {
          hasChg = true;
          if (!isOwnInjectedNode(added[ai])) { allOwn = false; break; }
        }
        if (allOwn) {
          for (var ri = 0; ri < removed.length; ri += 1) {
            hasChg = true;
            if (!isOwnInjectedNode(removed[ri])) { allOwn = false; break; }
          }
        }
        if (hasChg && allOwn) continue;
        if (added.length) collectNewShadowHosts(added);
      }
      if (m && m.type === 'characterData' && el && el.closest && el.closest('.markdown-shadow-body, .aionui-markdown')) continue;
      relevant = true;
    }
    return relevant;
  }
  function scheduleScan(muts) {
    if (muts && !hasRelevantMutation(muts)) return;
    scanDirty = true;
    if (pendingShadowHosts.length && document.visibilityState !== 'hidden') {
      flushPendingShadowHosts();
    }
    if (scanTimer) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      if (document.visibilityState === 'hidden') return;
      scanDirty = false;
      scan(false);
    }, 220);
  }

  var mo = new MutationObserver(function (muts) {
    scheduleScan(muts);
  });
  try {
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) { /* */ }

  if (typeof MutationObserver === 'function' && document && document.documentElement) {
    try {
      var themeMo = new MutationObserver(function () {
        syncAllShadowThemes();
      });
      themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    } catch (e) { /* */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      ensureTopStyle();
      scanDirty = false;
      scan();
    });
  } else {
    scanDirty = false;
    scan();
  }
  setInterval(function () {
    if (document.visibilityState === 'visible' && scanDirty) {
      scanDirty = false;
      scan();
    }
  }, 3500);
})();
