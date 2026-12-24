'use strict';
/**
 * Python 3.7-compatible runtime guard script generator for team-roles-engine.
 */

function buildRuntimeGuardPythonSource(storePath, ruleCatalog) {
  const storeLit = JSON.stringify(String(storePath || ''));
  const labelsJson = JSON.stringify(
    (Array.isArray(ruleCatalog) ? ruleCatalog : []).reduce((acc, r) => {
      acc[r.id] = r.label;
      return acc;
    }, {}),
  );
  return `# -*- coding: utf-8 -*-
"""云桥台多端 AI 分工与规则勾选 — 动态守卫与提醒执行器 (Python 3.7 兼容)。
只读读取 aionui-team-roles.json，绝不向未配置目录写入任何隐藏文件。
"""
import io
import json
import os
import re
import sys

STORE_PATH = ${storeLit}
RULE_LABELS = ${labelsJson}


def _sha256_hex(data):
    import hashlib
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()

CLAUDE_DIR = re.compile(r"(^|[/\\\\\\s\\\"'~:])\\.claude(/|\\\\|\\s|$|[\\\"':])", re.I)
GIT_COMMIT = re.compile(r"\\bgit\\b[^\\n]*\\bcommit\\b", re.I)
KILL_BY_NAME = re.compile(
    r"(Stop-Process\\b(?![^\\n]*-Id\\b)[^\\n]*-Name\\b|Get-Process\\b(?![^\\n|]*-Id\\b)[^\\n]*\\|\\s*Stop-Process\\b"
    r"|\\btaskkill\\b[^\\n]*/IM\\b|\\bpkill\\b|\\bkillall\\b)",
    re.I,
)
READ_TOOLS = re.compile(
    r"(read|read_?file|view_?file|view_file_outline|view_code_item|read_resource|list_resources"
    r"|mcp_agy-dart_fast_read_slices|mcp_agy-dart_fast_batch_search"
    r"|grep|grep_search|glob|ls|list_?dir|find_by_name|search"
    r"|semantic_?search|codebase_?search|web_?search|web_?fetch|fetch|mcp__\\w+__(read|grep|glob))",
    re.I,
)
SUBAGENT_TOOLS = re.compile(r"^(?:invoke_subagent|agent|task)$", re.I)
READONLY_SUBAGENT_TYPES = {"research", "explore", "plan"}
SUBAGENT_TYPE_KEY = re.compile(r"^(?:TypeName|type|subagent_type)$", re.I)
SHELL_TOOLS = re.compile(r"(shell|terminal|run_?terminal_?command|run_command|bash|powershell)", re.I)
READ_OPS = re.compile(r"^(read|get|list|search|find|state|results_get|inspect)", re.I)
SHELL_WRITE = re.compile(
    r"(Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Remove-Item|Rename-Item|New-Item"
    r"|\\bcp\\b|\\bmv\\b|\\brm\\b|\\bdel\\b|\\bcopy\\b|\\bmove\\b|\\bren\\b|\\btee\\b|\\bsed\\s+-i|(?<![0-9=-])>|open\\([^)]*['\\\"][wa])",
    re.I,
)
PATH_KEY = re.compile(r"(?:path|file|uri|dir|directory|folder|destination|dest|source|target|lineranges|outlines|slices|glob|^cwd$)", re.I)
PROSE_BODY_KEY = re.compile(r"^(?:content|contents|new_?string|old_?string|replacement|targetcontent|codecontent|body|text|message|prompt|plan|description|summary)$", re.I)
CMD_KEY = re.compile(r"^(command|commandline|cmd|script)$", re.I)
OP_KEY = re.compile(r"^(op|action|operation)$", re.I)


def values_excluding_keys(obj, skip_re):
    out = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if skip_re.search(str(k)):
                continue
            out.extend(values_excluding_keys(v, skip_re))
    elif isinstance(obj, list):
        for item in obj:
            out.extend(values_excluding_keys(item, skip_re))
    elif isinstance(obj, str):
        out.append(obj)
    return out


def norm_path(p):
    if not p:
        return ""
    try:
        r = os.path.abspath(os.path.expanduser(str(p).strip()))
    except Exception:
        r = str(p).strip()
    r = r.rstrip("/\\\\") or r
    return r.lower() if os.name == "nt" else r


def is_ancestor(anc, child):
    if not anc or not child:
        return False
    if anc == child:
        return True
    sep = "\\\\" if os.name == "nt" else "/"
    prefix = anc if anc.endswith(sep) else anc + sep
    return child.startswith(prefix)


def load_store():
    if not os.path.isfile(STORE_PATH):
        return {}
    try:
        with io.open(STORE_PATH, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _min_window_pct(tool_obj, kinds):
    if not isinstance(tool_obj, dict):
        return None
    windows = tool_obj.get("windows")
    if not isinstance(windows, list):
        return None
    min_val = None
    for w in windows:
        if not isinstance(w, dict):
            continue
        wk = str(w.get("kind") or w.get("id") or w.get("key") or "")
        if wk not in kinds:
            continue
        raw = w.get("remainingPercent")
        if raw is None:
            raw = w.get("remainingPct")
        if raw is None:
            continue
        try:
            n = float(raw)
        except Exception:
            continue
        if n < 0 or n > 100:
            continue
        if min_val is None or n < min_val:
            min_val = n
    return min_val


def read_own_pool_pct(client):
    c = str(client or "").strip().lower()
    if not c:
        return None
    snap_path = os.path.join(os.path.dirname(STORE_PATH), "ai-limits-snapshot.json")
    if not os.path.isfile(snap_path):
        return None
    try:
        with io.open(snap_path, encoding="utf-8") as f:
            payload = json.load(f)
    except Exception:
        return None
    tools = payload.get("tools") if isinstance(payload, dict) else None
    if not isinstance(tools, list):
        return None
    if c == "claude":
        tool = next((t for t in tools if isinstance(t, dict) and t.get("id") == "claude"), None)
        return _min_window_pct(tool, ("fiveHour", "sevenDay", "scoped-fable"))
    if c == "antigravity":
        tool = next((t for t in tools if isinstance(t, dict) and t.get("id") == "antigravity"), None)
        pct = _min_window_pct(tool, ("gemini-5h", "gemini-weekly"))
        if pct is None:
            pct = _min_window_pct(tool, ("3p-5h", "3p-weekly"))
        return pct
    return None


def get_archived_team_ids(cfg):
    archived = set()
    raw = cfg.get("archivedTeamIds")
    if isinstance(raw, list):
        for tid in raw:
            if tid:
                archived.add(str(tid))
    projects = cfg.get("projects")
    if isinstance(projects, dict):
        for proj in projects.values():
            if not isinstance(proj, dict):
                continue
            p_arch = proj.get("archivedTeamIds")
            if isinstance(p_arch, list):
                for tid in p_arch:
                    if tid:
                        archived.add(str(tid))
    return archived


def candidate_aionui_db_paths():
    paths = []
    env_p = str(os.environ.get("CLAUDEBRIDGE_AIONUI_DB_PATH") or "").strip()
    if env_p:
        paths.append(env_p)
    appdata = str(os.environ.get("APPDATA") or "").strip()
    if appdata:
        paths.append(os.path.join(appdata, "AionUi", "aionui", "aionui-backend.db"))
    home = os.path.expanduser("~")
    if home:
        paths.append(os.path.join(home, ".config", "AionUi", "aionui", "aionui-backend.db"))
        paths.append(os.path.join(home, "Library", "Application Support", "AionUi", "aionui", "aionui-backend.db"))
    return paths


def _acp_conv_cache_path():
    return os.path.join(os.path.dirname(STORE_PATH), ".cb_acp_conv_cache.json")


def _load_acp_conv_cache():
    cp = _acp_conv_cache_path()
    if not os.path.isfile(cp):
        return {}
    try:
        with io.open(cp, encoding="utf-8") as f:
            obj = json.load(f)
            return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}


def _save_acp_conv_cache(cache):
    try:
        if len(cache) > 128:
            items = sorted(
                cache.items(),
                key=lambda kv: float((kv[1] or {}).get("at") or 0) if isinstance(kv[1], dict) else 0.0,
                reverse=True,
            )[:128]
            cache = dict(items)
        cp = _acp_conv_cache_path()
        parent = os.path.dirname(cp)
        if parent and not os.path.isdir(parent):
            os.makedirs(parent)
        with io.open(cp, "w", encoding="utf-8") as f:
            f.write(json.dumps(cache, ensure_ascii=False))
    except Exception:
        pass


def resolve_effective_conv_id(cfg, raw_conv_id):
    cid = str(raw_conv_id or "").strip()
    if not cid:
        return ""
    if isinstance(cfg, dict):
        convs = cfg.get("conversations") or {}
        if isinstance(convs, dict):
            if cid in convs:
                return cid
            for ck, cv in convs.items():
                if isinstance(cv, dict) and str(cv.get("acpSessionId") or "").strip() == cid:
                    return str(cv.get("id") or ck)
        teams = cfg.get("teams") or {}
        if isinstance(teams, dict):
            for t in teams.values():
                if not isinstance(t, dict):
                    continue
                for m in (t.get("members") or []):
                    if not isinstance(m, dict):
                        continue
                    mc = str(m.get("conversationId") or "").strip()
                    ms = str(m.get("acpSessionId") or "").strip()
                    if mc == cid or (ms and ms == cid):
                        return mc or cid
    import time
    now = time.time()
    cache = _load_acp_conv_cache()
    entry = cache.get(cid)
    if isinstance(entry, dict):
        try:
            at = float(entry.get("at") or 0)
        except Exception:
            at = 0.0
        cached_cid = str(entry.get("cid") or "").strip()
        ttl = 3600.0 if cached_cid else 300.0
        if at > 0 and (now - at) < ttl:
            return cached_cid or cid
    try:
        import sqlite3
    except Exception:
        sqlite3 = None
    try:
        from urllib.parse import quote as url_quote
    except Exception:
        url_quote = None
    resolved = ""
    checked_db = False
    if sqlite3 is not None:
        for db_p in candidate_aionui_db_paths():
            if not db_p or not os.path.isfile(db_p):
                continue
            checked_db = True
            conn = None
            try:
                norm_db = os.path.abspath(db_p).replace("\\\\", "/")
                if url_quote is not None:
                    q_db = url_quote(norm_db, safe="/:")
                    uri = ("file:///" + q_db + "?mode=ro") if re.match(r"^[A-Za-z]:/", norm_db) else ("file://" + q_db + "?mode=ro")
                    conn = sqlite3.connect(uri, uri=True, timeout=0.3)
                else:
                    conn = sqlite3.connect(db_p, timeout=0.3)
                row = conn.execute("SELECT conversation_id FROM acp_session WHERE session_id = ? LIMIT 1", (cid,)).fetchone()
                if row and row[0]:
                    resolved = str(row[0]).strip()
                    break
            except Exception:
                continue
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
    if checked_db:
        cache[cid] = {"cid": resolved, "at": now}
        _save_acp_conv_cache(cache)
    return resolved or cid


def find_team_and_member(cfg, dirs, conv_id="", client=""):
    teams = cfg.get("teams") or {}
    archived_teams = get_archived_team_ids(cfg)
    if conv_id:
        for tid, t in teams.items():
            if not isinstance(t, dict):
                continue
            if str(tid) in archived_teams or str(t.get("id") or "") in archived_teams:
                continue
            for m in (t.get("members") or []):
                if not isinstance(m, dict):
                    continue
                mc = str(m.get("conversationId") or "").strip()
                ms = str(m.get("acpSessionId") or "").strip()
                if mc == conv_id or (ms and ms == conv_id):
                    return t, m
    best_team = None
    best_len = -1
    best_score = -1
    for d in dirs:
        dk = norm_path(d)
        if not dk:
            continue
        for tid, t in teams.items():
            if not isinstance(t, dict):
                continue
            if str(tid) in archived_teams or str(t.get("id") or "") in archived_teams:
                continue
            wk = norm_path(t.get("workspace") or "")
            if not (wk and is_ancestor(wk, dk)):
                continue
            cand_score = 0
            if client:
                cm = match_member_for_client(t.get("members") or [], client)
                if isinstance(cm, dict):
                    cand_score = 2 if (cm.get("preferSubagent") is True) else 1
            if len(wk) > best_len or (len(wk) == best_len and cand_score > best_score):
                best_len = len(wk)
                best_score = cand_score
                best_team = t
    return best_team, None


def match_member_for_client(members, client):
    c = str(client or "").strip().lower()
    if not c or not isinstance(members, list):
        return None
    fallback = None
    for m in members:
        if not isinstance(m, dict):
            continue
        st = str(m.get("status") or "active").strip().lower()
        if st == "disabled":
            continue
        aid = str(m.get("assistantId") or "").strip().lower()
        name = str(m.get("name") or "").strip().lower()
        hay = aid + " " + name
        matched = (
            (c == "antigravity" and ("a9f3c21e" in hay or "antigravity" in hay or "反重力" in hay))
            or (c == "cursor" and ("a0dfb1ec" in hay or "cursor" in hay))
            or (c == "claude" and ("vps_claude" in hay or "claude" in hay))
        )
        if matched:
            if st == "active":
                return m
            if fallback is None:
                fallback = m
    return fallback


def find_default_preset_prefer_subagent(cfg, kind, client):
    if not isinstance(cfg, dict) or not client:
        return False
    preset_id = str(cfg.get("defaultConvPresetId" if kind == "conversation" else "defaultTeamPresetId") or "").strip()
    if not preset_id:
        return False
    presets = cfg.get("divisionPresets")
    if not isinstance(presets, list):
        return False
    for p in presets:
        if not isinstance(p, dict):
            continue
        if str(p.get("id") or "").strip() == preset_id:
            m = match_member_for_client(p.get("members") or [], client)
            return bool(isinstance(m, dict) and m.get("preferSubagent") is True and str(m.get("status") or "active").strip().lower() != "disabled")
    return False


def extract_disabled_team_state(cfg, best_team):
    disabled = []
    active = []
    if isinstance(best_team, dict):
        for m in (best_team.get("members") or []):
            if not isinstance(m, dict):
                continue
            item = {
                "slotId": str(m.get("slotId") or "").strip(),
                "assistantId": str(m.get("assistantId") or "").strip(),
                "conversationId": str(m.get("conversationId") or "").strip(),
                "name": str(m.get("name") or m.get("assistantId") or "").strip(),
                "isLead": m.get("isLead") is True,
            }
            if str(m.get("status") or "").strip().lower() == "disabled":
                disabled.append(item)
            else:
                active.append(item)

    all_disabled_slots = {}
    for tid, t in (cfg.get("teams") or {}).items():
        if not isinstance(t, dict):
            continue
        t_name = str(t.get("name") or tid or "团队")
        act_names = []
        for m in (t.get("members") or []):
            if isinstance(m, dict) and str(m.get("status") or "").strip().lower() != "disabled":
                act_names.append(str(m.get("name") or m.get("assistantId") or "").strip())
        for m in (t.get("members") or []):
            if isinstance(m, dict) and str(m.get("status") or "").strip().lower() == "disabled":
                sid = str(m.get("slotId") or "").strip()
                if sid:
                    all_disabled_slots[sid] = {
                        "slotId": sid,
                        "name": str(m.get("name") or m.get("assistantId") or sid),
                        "team": t_name,
                        "activeNames": [x for x in act_names if x],
                    }
    return disabled, active, all_disabled_slots


def resolve_policy(cfg, dirs, conv_id="", include_council=True, client=""):
    gd = cfg.get("globalDefaults") or {}
    gd_rules = gd.get("rules")
    gd_prot = gd.get("protectedFiles")
    rules = list(gd_rules) if isinstance(gd_rules, list) else ["zh", "report"]
    protected = list(gd_prot) if isinstance(gd_prot, list) else []
    scope = "global"
    label = "全局默认"

    best_dir = None
    best_dir_len = -1
    dir_map = cfg.get("directories") or {}
    for d in dirs:
        dk = norm_path(d)
        if not dk:
            continue
        for k, entry in dir_map.items():
            if not isinstance(entry, dict):
                continue
            ek = norm_path(entry.get("path") or k)
            if ek and is_ancestor(ek, dk) and len(ek) > best_dir_len:
                best_dir_len = len(ek)
                best_dir = entry

    if best_dir is not None:
        dir_rules = best_dir.get("rules")
        dir_prot = best_dir.get("protectedFiles")
        inh_rules = list(dir_rules) if isinstance(dir_rules, list) else list(rules)
        inh_protected = list(dir_prot) if isinstance(dir_prot, list) else list(protected)
    else:
        inh_rules = list(rules)
        inh_protected = list(protected)

    conv_map = cfg.get("conversations") or {}
    matched_conv = None
    if conv_id and isinstance(conv_map, dict):
        cand_conv = conv_map.get(conv_id)
        if isinstance(cand_conv, dict):
            matched_conv = cand_conv

    best_team = None
    matched_member = None
    if matched_conv is None:
        best_team, matched_member = find_team_and_member(cfg, dirs, conv_id, client=client)
        if best_team is not None and matched_member is None and client:
            matched_member = match_member_for_client(best_team.get("members") or [], client)
    disabled_members, active_members, all_disabled_slots = extract_disabled_team_state(cfg, best_team)

    if matched_conv is not None:
        mc_rules = matched_conv.get("rules")
        mc_prot = matched_conv.get("protectedFiles")
        use_inherit = bool(matched_conv.get("inheritRules")) or not isinstance(mc_rules, list)
        mc_prefer_sub = bool(matched_conv.get("preferSubagent") is True and str(matched_conv.get("status") or "active").strip().lower() != "disabled")
        return {
            "scope": "conversation",
            "label": matched_conv.get("name") or matched_conv.get("id") or conv_id,
            "rules": list(inh_rules) if use_inherit else list(mc_rules),
            "protectedFiles": list(inh_protected) if use_inherit else (list(mc_prot) if isinstance(mc_prot, list) else []),
            "disabledMembers": disabled_members,
            "activeMembers": active_members,
            "allDisabledSlots": all_disabled_slots,
            "preferSubagent": mc_prefer_sub,
        }

    if best_team is not None:
        pwc_summary = ""
        if include_council:
            pwc = best_team.get("preWorkCouncil") or {}
            if isinstance(pwc, dict) and pwc.get("enabled") is True:
                non_dis = [m for m in (best_team.get("members") or []) if isinstance(m, dict) and str(m.get("status") or "").lower() != "disabled"]
                pids = [strip_bare(x).lower() for x in (pwc.get("participantIds") or []) if x]
                if pids:
                    part_mems = [m for m in non_dis if strip_bare(m.get("assistantId")).lower() in pids]
                else:
                    part_mems = [m for m in non_dis if str(m.get("status") or "active").lower() == "active"]
                if len(part_mems) >= 2:
                    pnames = [str(m.get("name") or m.get("assistantId") or "") for m in part_mems]
                    rounds = int(pwc.get("maxRounds") or 2)
                    trig = str(pwc.get("trigger") or "complex").lower()
                    trig_cn = "每次任务" if trig == "always" else ("手动触发" if trig == "manual" else "复杂/核心任务")
                    pwc_summary = trig_cn + " · 参与: " + "、".join([x for x in pnames if x]) + " · 最多" + str(rounds) + "轮"
        bt_rules = best_team.get("rules")
        bt_prot = best_team.get("protectedFiles")
        use_inherit = bool(best_team.get("inheritRules")) or not isinstance(bt_rules, list)
        bt_prefer_sub = bool(isinstance(matched_member, dict) and matched_member.get("preferSubagent") is True and str(matched_member.get("status") or "active").strip().lower() != "disabled")
        return {
            "scope": "team",
            "label": best_team.get("name") or best_team.get("id") or "团队",
            "rules": list(inh_rules) if use_inherit else list(bt_rules),
            "protectedFiles": list(inh_protected) if use_inherit else (list(bt_prot) if isinstance(bt_prot, list) else []),
            "disabledMembers": disabled_members,
            "activeMembers": active_members,
            "allDisabledSlots": all_disabled_slots,
            "preWorkCouncil": pwc_summary,
            "preferSubagent": bt_prefer_sub,
        }

    default_prefer_sub = find_default_preset_prefer_subagent(cfg, "team", client) if client else False
    if best_dir is not None:
        return {
            "scope": "directory",
            "label": best_dir.get("path") or "目录覆盖",
            "rules": inh_rules,
            "protectedFiles": inh_protected,
            "disabledMembers": disabled_members,
            "activeMembers": active_members,
            "allDisabledSlots": all_disabled_slots,
            "preferSubagent": default_prefer_sub,
        }

    return {
        "scope": scope,
        "label": label,
        "rules": rules,
        "protectedFiles": protected,
        "disabledMembers": disabled_members,
        "activeMembers": active_members,
        "allDisabledSlots": all_disabled_slots,
        "preferSubagent": default_prefer_sub,
    }


def values_by_key(node, key_re):
    if isinstance(node, dict):
        for k, v in node.items():
            if key_re.search(str(k)):
                if isinstance(v, str):
                    yield v
                elif isinstance(v, (list, tuple)):
                    for item in v:
                        if isinstance(item, str):
                            yield item
                        elif isinstance(item, (dict, list, tuple)):
                            for x in values_by_key(item, key_re):
                                yield x
                elif isinstance(v, dict):
                    for x in values_by_key(v, key_re):
                        yield x
            elif isinstance(v, (dict, list, tuple)):
                for x in values_by_key(v, key_re):
                    yield x
    elif isinstance(node, (list, tuple)):
        for v in node:
            for x in values_by_key(v, key_re):
                yield x


TEAM_MSG_TOOL_RE = re.compile(
    r"(?:^|__)(?:team_send_message|team_broadcast|team_task_create|team_task_update|team_interrupt_agent|team_clear_agent_context|team_shutdown_agent)$",
    re.I,
)
TEAM_BROADCAST_TOOL_RE = re.compile(r"(?:^|__)team_broadcast$", re.I)
TEAM_TARGET_KEY_RE = re.compile(
    r"^(?:to|to_agent_id|to_slot|recipient|owner|assignee|target|slot_id|agent_id|member)$",
    re.I,
)
TEAM_CLI_BIN_RE = re.compile(r"(?:AIONUI_HELPER_BIN|aioncore(?:\\.exe)?)", re.I)
TEAM_CLI_ACT_RE = re.compile(
    r"(?:\\bsend-message\\b|\\binterrupt-agent\\b|\\bshutdown-agent\\b|\\bclear-agent-context\\b|\\btask[\\s\\x22',]+(?:create|update)\\b)",
    re.I,
)
TEAM_CLI_TARGET_RE = re.compile(
    r"(?:[\\x22'](?:to|to_agent_id|to_slot|recipient|owner|assignee|target|slot_id|agent_id|member)[\\x22']\\s*:\\s*[\\x22']([^\\x22']+)[\\x22']|--(?:to|owner|assignee|target)\\s+(?:[\\x22']([^\\x22']+)[\\x22']|([^\\s\\x22']+)))",
    re.I,
)


def strip_bare(val):
    s = str(val or "").strip()
    return s[5:] if s.lower().startswith("bare:") else s


def check_team_target_blocked(targets, is_broadcast, policy):
    all_dis = policy.get("allDisabledSlots") or {}
    cur_dis = policy.get("disabledMembers") or []
    cur_act = policy.get("activeMembers") or []
    active_names = [m.get("name") for m in cur_act if m.get("name")]

    for t in targets:
        tv = str(t or "").strip()
        if not tv:
            continue
        if tv in all_dis:
            info = all_dis[tv]
            hint_act = info.get("activeNames") or active_names
            tail = ("请改发给启用成员（" + "、".join(hint_act) + "）" if hint_act else "当前无其他启用成员，请直接向用户汇报")
            return "规则拦截：目标成员「" + info["name"] + "」（slot: " + tv + "）已停用，禁止发送消息/派单或通知，以免唤醒停用 AI；" + tail + "。"
        tl = tv.lower()
        tb = strip_bare(tv).lower()
        for dm in cur_dis:
            dname = str(dm.get("name") or "").strip()
            daid = str(dm.get("assistantId") or "").strip()
            dbare = strip_bare(daid).lower()
            if (dname and dname.lower() == tl) or (daid and daid.lower() == tl) or (dbare and dbare == tb):
                tail = ("请改发给启用成员（" + "、".join(active_names) + "）" if active_names else "当前无其他启用成员，请直接向用户汇报")
                return "规则拦截：成员「" + (dname or tv) + "」在当前团队已停用，禁止发送消息/派单或通知；" + tail + "。"
        if tl in ("lead", "leader", "队长") and any(dm.get("isLead") for dm in cur_dis):
            lead_names = [dm.get("name") for dm in cur_dis if dm.get("isLead") and dm.get("name")]
            tail = ("请改发给启用成员（" + "、".join(active_names) + "）" if active_names else "当前无其他启用成员，请直接向用户汇报")
            return "规则拦截：团队原队长（" + ("、".join(lead_names) or "leader") + "）当前已停用，禁止给队长发消息或锁通知；" + tail + "。"
        if tl in ("*", "all", "broadcast", "everyone", "所有人") and cur_dis:
            dis_names = [dm.get("name") for dm in cur_dis if dm.get("name")]
            tail = ("请定向发给启用成员（" + "、".join(active_names) + "）" if active_names else "当前无其他启用成员，请直接向用户汇报")
            return "规则拦截：当前团队存在已停用成员（" + "、".join(dis_names) + "），禁止群发广播；" + tail + "。"

    if is_broadcast and cur_dis:
        dis_names = [dm.get("name") for dm in cur_dis if dm.get("name")]
        tail = ("请定向发给启用成员（" + "、".join(active_names) + "）" if active_names else "当前无其他启用成员，请直接向用户汇报")
        return "规则拦截：当前团队存在已停用成员（" + "、".join(dis_names) + "），禁止群发广播；" + tail + "。"
    return None


def protected_regex(items):
    names = []
    for p in items or []:
        if not p:
            continue
        seg = str(p).replace("\\\\", "/").rstrip("/").split("/")[-1]
        if seg:
            names.append(seg)
    if not names:
        return None
    return re.compile("(?<![A-Za-z0-9_.-])(" + "|".join(re.escape(n) for n in names) + ")(?![A-Za-z0-9_.-])", re.I)


def check_guard(tool, args, policy):
    if not isinstance(args, dict):
        args = {"value": args}
    paths = "\\n".join(values_by_key(args, PATH_KEY)).replace("\\\\", "/")
    cmd = "\\n".join(values_by_key(args, CMD_KEY))
    cmd_norm = cmd.replace("\\\\", "/")
    op = str(args.get("op", ""))
    is_readonly_subagent = False
    if SUBAGENT_TOOLS.fullmatch(tool):
        sub_types = [str(v).strip().lower() for v in values_by_key(args, SUBAGENT_TYPE_KEY)]
        if any(st in READONLY_SUBAGENT_TYPES for st in sub_types):
            is_readonly_subagent = True
    is_read = bool(READ_TOOLS.fullmatch(tool)) or bool(op and READ_OPS.match(op)) or is_readonly_subagent
    is_shell = bool(SHELL_TOOLS.fullmatch(tool))
    shell_writes = is_shell and bool(SHELL_WRITE.search(cmd))
    rules = set(policy.get("rules") or [])

    non_prose_args = "\\n".join(values_excluding_keys(args, PROSE_BODY_KEY)).replace("\\\\", "/")
    if CLAUDE_DIR.search(paths) or (is_shell and CLAUDE_DIR.search(cmd_norm)) or CLAUDE_DIR.search(non_prose_args):
        return "deny", "受保护凭据红线：禁止读写 ~/.claude 目录。"
    if is_shell and KILL_BY_NAME.search(cmd):
        return "deny", "安全红线：禁止按进程名批量结束进程，请仅操作已知 PID。"

    if TEAM_MSG_TOOL_RE.search(tool):
        targets = [str(v) for v in values_by_key(args, TEAM_TARGET_KEY_RE)]
        block_msg = check_team_target_blocked(targets, bool(TEAM_BROADCAST_TOOL_RE.search(tool)), policy)
        if block_msg:
            return "deny", block_msg
    elif tool.lower() == "send_message":
        targets = [str(v) for v in values_by_key(args, TEAM_TARGET_KEY_RE)]
        all_dis = policy.get("allDisabledSlots") or {}
        if any(str(t).strip() in all_dis for t in targets):
            block_msg = check_team_target_blocked(targets, False, policy)
            if block_msg:
                return "deny", block_msg

    if is_shell and cmd and TEAM_CLI_BIN_RE.search(cmd) and TEAM_CLI_ACT_RE.search(cmd):
        cli_targets = []
        all_dis = policy.get("allDisabledSlots") or {}
        for sid in all_dis:
            if sid and sid in cmd:
                cli_targets.append(sid)
        for m in TEAM_CLI_TARGET_RE.finditer(cmd):
            val = m.group(1) or m.group(2) or m.group(3)
            if val:
                cli_targets.append(val)
        block_msg = check_team_target_blocked(cli_targets, False, policy)
        if block_msg:
            return "deny", block_msg

    if "nogit" in rules and is_shell and GIT_COMMIT.search(cmd):
        return "ask", "规则勾选[拦git提交]：未经用户在本轮明确要求，禁止自动 git commit。"
    if "lock" in rules:
        prot = protected_regex(policy.get("protectedFiles"))
        if prot and ((not is_read and not is_shell and prot.search(paths)) or (shell_writes and prot.search(cmd_norm))):
            return "deny", "规则勾选[受保护文件锁]：目标在受保护文件清单中，禁止修改。"
    return None, None


def emit_guard(client, decision, reason):
    if client == "claude":
        if decision:
            obj = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": decision, "permissionDecisionReason": reason}}
        else:
            obj = {}
    elif client == "antigravity":
        if decision == "ask":
            obj = {"decision": "ask", "reason": reason}
        elif decision:
            obj = {"decision": "deny", "reason": reason}
        else:
            obj = {"decision": "allow"}
    else:
        obj = {"permission": "deny", "user_message": reason, "agent_message": reason} if decision else {"permission": "allow"}
    sys.stdout.buffer.write(json.dumps(obj, ensure_ascii=True).encode("ascii"))
    sys.stdout.flush()


DRIVE_PATH_RE = re.compile(r"(?:[A-Za-z]:[\\\\/][^\\s\\x22'|,;()]*)", re.I)


def strip_drive_paths(text):
    if not text:
        return ""
    def _repl(m):
        val = m.group(0).replace("\\\\", "/").rstrip("/")
        parts = [p for p in val.split("/") if p]
        return parts[-1] if parts else ""
    return DRIVE_PATH_RE.sub(_repl, text)


def _run_git_ro(args, timeout_sec=2):
    import subprocess
    env = dict(os.environ)
    env["GIT_OPTIONAL_LOCKS"] = "0"
    return subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        universal_newlines=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_sec,
        env=env,
    )


def collect_git_snapshot(dirs, max_lines=18, max_chars=1000):
    git_root = ""
    seen = set()
    for d in dirs or []:
        if not d:
            continue
        cand = str(d).strip()
        if not cand or not os.path.isdir(cand):
            continue
        nk = norm_path(cand)
        if nk in seen:
            continue
        seen.add(nk)
        try:
            r = _run_git_ro(["git", "-C", cand, "rev-parse", "--show-toplevel"], timeout_sec=2)
            if r.returncode == 0:
                lines_out = (r.stdout or "").strip().splitlines()
                if lines_out and lines_out[0].strip():
                    git_root = lines_out[0].strip()
                    break
        except Exception:
            continue
    if not git_root:
        return ""
    try:
        hd = _run_git_ro(["git", "-C", git_root, "rev-parse", "--verify", "HEAD"], timeout_sec=3)
        if hd.returncode != 0:
            return "(当前分支尚无初始提交，跳过全量未跟踪目录列举)"
    except Exception:
        pass
    chunks = []
    try:
        st = _run_git_ro(["git", "-c", "core.quotepath=false", "-C", git_root, "status", "--short"], timeout_sec=2)
        if st.returncode == 0 and (st.stdout or "").strip():
            chunks.append(st.stdout.strip())
    except Exception:
        pass
    try:
        df = _run_git_ro(["git", "-c", "core.quotepath=false", "-C", git_root, "diff", "--stat"], timeout_sec=2)
        if df.returncode == 0 and (df.stdout or "").strip():
            chunks.append(df.stdout.strip())
    except Exception:
        pass
    if not chunks:
        return ""
    raw_lines = []
    for ch in chunks:
        for ln in ch.splitlines():
            clean_ln = strip_drive_paths(ln.rstrip())
            if re.search(r"[A-Za-z]:[\\\\/]", clean_ln):
                continue
            if clean_ln.strip():
                raw_lines.append(clean_ln)
    if not raw_lines:
        return ""
    total = len(raw_lines)
    if total > max_lines:
        raw_lines = raw_lines[:max_lines] + ["...(+%d)" % (total - max_lines)]
    out = "\\n".join(raw_lines)
    if len(out) > max_chars:
        out = out[:max_chars].rstrip() + "..."
    return out


def find_workspace_gate_script(dirs):
    seen = set()
    for d in dirs or []:
        if not d:
            continue
        raw_d = str(d).strip()
        if not raw_d:
            continue
        try:
            abs_d = os.path.abspath(os.path.expanduser(raw_d))
        except Exception:
            abs_d = raw_d
        if not os.path.isdir(abs_d):
            continue
        cur = abs_d
        for _ in range(5):
            nk = norm_path(cur)
            if not nk or nk in seen:
                break
            seen.add(nk)
            gate_path = os.path.join(cur, ".claude-bridge", "delivery-gate.py")
            if os.path.isfile(gate_path):
                return cur, gate_path
            parent = os.path.dirname(cur)
            if parent == cur:
                break
            cur = parent
    return None, None


EDIT_PATH_KEY = re.compile(r"^(?:path|targetfile|target_file|file_path|filepath|file|absolutepath)$", re.I)
POST_EDIT_SKIP_EXTS = {
    ".md", ".txt", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg",
    ".pdf", ".zip", ".bak", ".log", ".lock", ".ico", ".mp3", ".wav",
    ".ogg", ".mp4", ".glb", ".gltf", ".blend",
}


def find_gate_for_file(file_path):
    if not file_path:
        return None, None
    try:
        cur = os.path.dirname(os.path.abspath(str(file_path)))
    except Exception:
        return None, None
    for _ in range(7):
        if not cur:
            break
        cand = os.path.join(cur, ".claude-bridge", "delivery-gate.py")
        if os.path.isfile(cand):
            return cur, cand
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return None, None


def extract_edited_paths(args, base_dir):
    if not isinstance(args, dict):
        return []
    eff_base = str(args.get("cwd") or base_dir or "").strip()
    if not eff_base:
        try:
            eff_base = os.getcwd()
        except Exception:
            eff_base = "."
    raw_paths = []
    for p in values_by_key(args, EDIT_PATH_KEY):
        raw_paths.append(p)
    edits_list = args.get("edits")
    if isinstance(edits_list, list):
        for item in edits_list:
            if isinstance(item, dict):
                ep = item.get("path")
                if isinstance(ep, str):
                    raw_paths.append(ep)
    out = []
    seen = set()
    for rp in raw_paths:
        if not isinstance(rp, str):
            continue
        s = rp.strip()
        if not s or "\\n" in s or "\\r" in s:
            continue
        try:
            s_exp = os.path.expanduser(s)
            abs_p = os.path.abspath(s_exp if os.path.isabs(s_exp) else os.path.join(eff_base, s_exp))
        except Exception:
            continue
        if not os.path.isfile(abs_p):
            continue
        _, ext = os.path.splitext(abs_p)
        if ext.lower() in POST_EDIT_SKIP_EXTS:
            continue
        nk = norm_path(abs_p)
        if not nk or nk in seen:
            continue
        seen.add(nk)
        out.append(abs_p)
    return out


def _write_stdout_utf8(text):
    buf = getattr(sys.stdout, "buffer", None)
    if buf is not None:
        buf.write(text.encode("utf-8"))
        buf.flush()
    else:
        sys.stdout.write(text)
        sys.stdout.flush()


def emit_post_edit(client, msg):
    if not msg:
        obj = {}
    elif client == "antigravity":
        obj = {"overwriteResult": msg}
    elif client == "cursor":
        obj = {"additional_context": msg}
    elif client == "claude":
        obj = {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": msg}}
    else:
        obj = {}
    _write_stdout_utf8(json.dumps(obj, ensure_ascii=False) + "\\n")


def build_remind_text(cfg, dirs=None, conv_id="", include_git=False, max_git_lines=15, max_git_chars=1000, client=""):
    policy = resolve_policy(cfg, dirs or [], conv_id, client=client)
    rules = policy.get("rules") or []
    dis_members = policy.get("disabledMembers") or []
    pwc = str(policy.get("preWorkCouncil") or "").strip()
    prefer_sub = bool(policy.get("preferSubagent"))
    _, gate_path = find_workspace_gate_script(dirs or [])
    git_snap = ""
    if include_git:
        git_snap = collect_git_snapshot(dirs or [], max_lines=max_git_lines, max_chars=max_git_chars)
    if not rules and not dis_members and not pwc and not gate_path and not git_snap and not prefer_sub:
        return ""
    parts = []
    if rules:
        names = [RULE_LABELS.get(r, r) for r in rules]
        parts.append("[规则同步·" + str(policy.get("label") or "全局默认") + "] 已启用: " + "、".join(names))
        if "lock" in rules and policy.get("protectedFiles"):
            parts.append("受保护文件: " + ", ".join(policy.get("protectedFiles")))
    if dis_members:
        dis_labels = []
        for dm in dis_members:
            nm = str(dm.get("name") or dm.get("assistantId") or dm.get("slotId") or "")
            sid = str(dm.get("slotId") or "")
            tag = "[原队长]" if dm.get("isLead") else ""
            dis_labels.append(nm + (("(slot:" + sid + ")") if sid else "") + tag)
        parts.append("已停用成员(严禁发消息/派单/发锁通知): " + "、".join(dis_labels))
    if pwc:
        parts.append("开工前多AI会商(" + pwc + "): 须先只读对齐共识再改文件")
    orch_mode = str(((cfg or {}).get("modelRouting") or {}).get("orchestrationMode") or "auto").strip().lower()
    own_pct = read_own_pool_pct(client)
    c_low = str(client or "").strip().lower()
    if prefer_sub:
        low_note = ("（注意：当前额度池仅剩约 %d%%，如非加急可控制并发路数）" % int(round(own_pct))) if (own_pct is not None and own_pct < 10) else ""
        if c_low == "antigravity":
            parts.append("[优先子代理提速·内置1x] 当前AI已开启强优先多子代理/蜂巢协同（高于默认1-2文件主线程直做习惯）：① >=2个独立只读排查/读码/算数据/长日志/审校维度，首回合立即同回合并发2-4路 invoke_subagent(TypeName='research', Model='Gemini Helium (High)')；② >=2个零文件交集子项，或「主线跑独占引擎(如独占编辑器/构建)+旁路同步写探针脚本/核数据/拟回执」，立即并发 invoke_subagent(TypeName='self', Model='Gemini Helium (High)'|'inherit', Workspace='share'|'inherit') 或 run_workflow(phase + parallel/pipeline, model='Gemini Helium (High)')（独占引擎仅限主线单实例防撞锁）；③ 多步骤/跨模块直接升档【蜂巢模式：探针扇出→无冲突波次并行→回旋镖验证】；仅整单100%单点几行替换且无旁路工作才主线直做（严禁.agents/agents/*、--agent与盲目高配/swarm）" + low_note)
        elif c_low == "claude":
            parts.append("[优先子代理提速] 当前AI已开启强优先多子代理/蜂巢协同（高于默认1-2文件主线程直做习惯）：① >=2个独立只读排查维度，首回合立即同回合并发2-4路 Agent(subagent_type='Explore', model='haiku'|'sonnet', run_in_background=true)；② >=2个零文件交集改动模块或旁路脚本/数据准备/验证任务，立即并发 Agent(subagent_type='general-purpose', isolation='worktree', run_in_background=true) 波次推进；③ 多步骤/跨模块直接升档【蜂巢模式：探针扇出→无冲突波次并行→回旋镖验证】；仅整单100%单点几行替换且无旁路工作才主线直做" + low_note)
        else:
            parts.append("[优先子代理提速] 当前AI已开启强优先多子代理/蜂巢协同（高于默认单线程习惯）：>=2个独立只读排查、零文件交集子任务或旁路准备维度，优先并发调用内置轻量只读/并行子代理分波次提速；多步骤/跨模块直接升档蜂巢三段协同；仅整单100%单点几行替换才主线直做" + low_note)
    if (not prefer_sub or orch_mode == "hive") and ("fast_pace" in rules or (rules and orch_mode in ("auto", "parallel", "hive"))):
        if orch_mode == "hive":
            if c_low == "antigravity":
                parts.append("[蜂巢协同模式·内置1x][按需合理用子代理] 蜂巢全火力编排：① 多模块调研同回合并发2-4路 invoke_subagent(TypeName='research', Model='Gemini Helium (High)') 探针扇出；② 批量文件/多阶段任务优先用 run_workflow(phase + parallel/pipeline, model='Gemini Helium (High)')；③ >=2独立模块按Wave波次并发 invoke_subagent(TypeName='self', Workspace='share'|'inherit') 隔离写边界+回旋镖独立验证（只回结论与diff回执，不灌长日志；团队队长优先写任务板并发派空闲队友；严禁.agents/agents/*、--agent与盲目高配/swarm）")
            elif c_low == "claude":
                parts.append("[蜂巢协同模式][按需合理用子代理] 蜂巢全火力编排：① 多模块调研同回合并发2-4路 Agent(subagent_type='Explore', model='haiku'|'sonnet', run_in_background=true) 探针扇出；② >=2独立模块按Wave波次并发 Agent(subagent_type='general-purpose', isolation='worktree', run_in_background=true) 隔离写边界+回旋镖独立验证（只回结论与diff回执，不灌长日志；团队队长优先写任务板并发派空闲队友）")
            else:
                parts.append("[蜂巢协同模式][按需合理用子代理] 蜂巢全火力编排：① 多模块调研同回合并发2-4路轻量只读探针扇出；② 批量文件/多阶段任务按无交集分片并行推进；③ >=2独立模块按Wave波次隔离写边界+回旋镖独立验证（只回结论与diff回执，不灌长日志；团队队长优先写任务板并发派空闲队友）")
        elif orch_mode == "parallel":
            if c_low == "antigravity":
                parts.append("[并发子代理模式·内置1x][按需合理用子代理] 积极读写分离并发：① >=2大文件/跨模块排查同回合并发2-4路 invoke_subagent(TypeName='research', Model='Gemini Helium (High)')；② 批量/多阶段用 run_workflow(parallel/pipeline)，独立无交集模块用 invoke_subagent(TypeName='self', Model='Gemini Helium (High)'|'inherit', Workspace='share'|'inherit') 波次推进+回旋镖验证（内置1x非4倍，仍禁自定义--agent与高配/swarm）")
            elif c_low == "claude":
                parts.append("[并发子代理模式][按需合理用子代理] 积极读写分离并发：① >=2大文件/跨模块排查同回合并发2-4路 Agent(subagent_type='Explore', model='haiku'|'sonnet', run_in_background=true)；② 独立无交集模块用 Agent(subagent_type='general-purpose', isolation='worktree', run_in_background=true) 波次推进+回旋镖验证")
            else:
                parts.append("[并发子代理模式][按需合理用子代理] 积极读写分离并发：① >=2大文件/跨模块排查同回合并发2-4路轻量只读探针；② 独立无交集模块按隔离波次并行推进+回旋镖验证")
        elif orch_mode == "lean":
            if c_low == "antigravity":
                parts.append("[按需合理用子代理] 省流单兵优先：常规读写主线程直做；仅超长日志或>=4个大文件只读检索会撑胖主对话时按需拉轻量 invoke_subagent(TypeName='research', Model='Gemini Helium (High)') 隔离脏上下文（内置1x非4倍，禁自定义--agent与高配/swarm）")
            elif c_low == "claude":
                parts.append("[按需合理用子代理] 省流单兵优先：常规读写主线程直做；仅超长日志或>=4个大文件只读检索会撑胖主对话时按需拉轻量 Agent(subagent_type='Explore', model='haiku'|'sonnet', run_in_background=true) 隔离脏上下文")
            else:
                parts.append("[按需合理用子代理] 省流单兵优先：常规读写主线程直做；仅超长日志或>=4个大文件只读检索会撑胖主对话时按需拉轻量只读探针隔离脏上下文")
        elif own_pct is not None and own_pct < 15:
            parts.append("[智能自适应·低额护航] 当前额度池仅剩约 %d%%，自动切入省流直做：常规修改主线程完成、暂不并发重型写子代理，仅超长日志可按需拉最轻只读探针（内置1x安全，禁自定义--agent与高配/swarm）" % int(round(own_pct)))
        elif own_pct is not None and own_pct < 35:
            parts.append("[智能自适应·护额均衡] 当前额度池剩余约 %d%%：小改与问答主线程直做；>=3个大文件只读检索可用轻量只读探针(Gemini Helium (High)/haiku|sonnet)隔离上下文，暂缓重型多写子代理（内置1x安全，禁自定义--agent与高配/swarm）" % int(round(own_pct)))
        elif c_low == "antigravity":
            parts.append("[智能自适应·内置1x][按需合理用子代理] 按任务复杂度与额度自动分流：① 单文件小改/纯问答主线程直做省额；② >=3大文件只读排查/长日志并发2-4路 invoke_subagent(TypeName='research', Model='Gemini Helium (High)')；③ 多独立模块/批量任务用 run_workflow(parallel/pipeline) 或 invoke_subagent(TypeName='self', Workspace='share')；④ 高复杂跨模块攻坚或队长多队友任务自动升档蜂巢三段协同+回旋镖验证（禁.agents/agents/*、--agent与盲目高配/swarm）")
        elif c_low == "claude":
            parts.append("[智能自适应][按需合理用子代理] 按任务复杂度与额度自动分流：① 单文件小改/纯问答主线程直做省额；② >=3大文件只读排查并发2-4路 Agent(subagent_type='Explore', model='haiku'|'sonnet', run_in_background=true)；③ 多独立模块用 Agent(subagent_type='general-purpose', isolation='worktree', run_in_background=true)；④ 高复杂跨模块攻坚或队长多队友任务自动升档蜂巢波次协同+回旋镖验证")
        else:
            parts.append("[智能自适应][按需合理用子代理] 按任务复杂度与额度自动分流：① 单文件小改/纯问答主线程直做省额；② >=3大文件只读排查并发轻量只读探针隔离上下文；③ 多独立模块/批量任务走波次并行或工作流；④ 高复杂跨模块攻坚自动升档蜂巢协同+回旋镖验证（内置1x安全，禁自定义--agent与高配/swarm）")
    if gate_path:
        parts.append("交付前请先运行 python .claude-bridge/delivery-gate.py 确定性质量闸门")
    if git_snap:
        parts.append("[Git改动快照]\\n" + git_snap)
    return " | ".join(parts)


def emit_remind(client, text):
    if client == "cursor":
        payload = json.dumps({"additional_context": text} if text else {}, ensure_ascii=False) + "\\n"
    elif client == "antigravity":
        payload = json.dumps({"injectSteps": [{"systemMessage": {"systemMessage": text}}]} if text else {}, ensure_ascii=False) + "\\n"
    else:
        payload = text
    _write_stdout_utf8(payload)


USER_REQ_TAG_RE = re.compile(r"</?USER_REQUEST>", re.I)
ACK_ONLY_RE = re.compile(r"^(?:ok|yes|no|y|n|a|b|c|d|[1-9][a-d]?|好的?|收到|明白|继续|行|嗯|算了|停|停止|取消|不用了)$", re.I)
COMPLEX_MULTI_RE = re.compile(
    r"(?:蜂巢|蜂群|多子代理|开子代理|并行|并发|批量|重构|架构|全局|全库|跨模块|深度优化|全面排查|系统性"
    r"|[1-9][.、）)]|[①②③④⑤]|同时|分别|逐一|逐个|探针|回归|验收|截图|脚本|并且|另外)",
    re.I,
)


def strip_user_req_tags(raw_txt):
    s = USER_REQ_TAG_RE.sub(" ", str(raw_txt or ""))
    return re.sub(r"\\s+", " ", s).strip()


def hook_state_path(data, raw_conv_id):
    art_dir = str((data or {}).get("artifactDirectoryPath") or "").strip() if isinstance(data, dict) else ""
    if art_dir:
        return os.path.join(art_dir, "scratch", ".cb_team_hook_state.json")
    safe_id = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(raw_conv_id or "default")).strip("_") or "default"
    return os.path.join(os.path.dirname(STORE_PATH), "hook-state", safe_id + ".json")


def load_hook_state(path):
    if not path or not os.path.isfile(path):
        return {}
    try:
        with io.open(path, encoding="utf-8") as f:
            obj = json.load(f)
            return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}


def save_hook_state(path, obj):
    if not path:
        return
    try:
        parent = os.path.dirname(path)
        if parent and not os.path.isdir(parent):
            os.makedirs(parent)
        with io.open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps(obj, ensure_ascii=True))
    except Exception:
        pass


def emit_pre_invoke(client, text):
    if client == "antigravity":
        if text:
            obj = {"injectSteps": [{"systemMessage": {"systemMessage": text}}], "terminationBehavior": ""}
        else:
            obj = {}
        payload = json.dumps(obj, ensure_ascii=False) + "\\n"
    elif client == "cursor":
        payload = json.dumps({"additional_context": text} if text else {}, ensure_ascii=False) + "\\n"
    else:
        payload = text
    _write_stdout_utf8(payload)


def extract_init_steps(data):
    if isinstance(data, dict) and data.get("initialNumSteps") is not None:
        try:
            return int(data.get("initialNumSteps"))
        except Exception:
            return None
    return None


def compute_policy_sig(cfg, dirs, conv_id, client):
    policy = resolve_policy(cfg, dirs or [], conv_id, client=client)
    orch_mode = str(((cfg or {}).get("modelRouting") or {}).get("orchestrationMode") or "auto").strip().lower()
    prefer_sub = bool(policy.get("preferSubagent"))
    sig_obj = {
        "scope": policy.get("scope"),
        "label": policy.get("label"),
        "rules": policy.get("rules") or [],
        "prot": policy.get("protectedFiles") or [],
        "dis": [str(x.get("slotId") or x.get("assistantId") or "") for x in (policy.get("disabledMembers") or [])],
        "pwc": policy.get("preWorkCouncil") or "",
        "pref": prefer_sub,
        "orch": orch_mode,
    }
    sig = _sha256_hex(json.dumps(sig_obj, ensure_ascii=True, sort_keys=True))[:16]
    return sig, policy, orch_mode, prefer_sub


def build_pre_invoke_text(cfg, data, dirs, conv_id, raw_conv_id, client):
    if isinstance(data, dict):
        inv_raw = data.get("invocationNum")
        if inv_raw is None:
            inv_raw = data.get("invocation_num")
        if inv_raw is not None:
            try:
                if int(inv_raw) != 0:
                    return ""
            except Exception:
                pass
    init_steps = extract_init_steps(data)
    sig, policy, orch_mode, prefer_sub = compute_policy_sig(cfg, dirs, conv_id, client)

    st_path = hook_state_path(data, raw_conv_id or conv_id)
    prev = load_hook_state(st_path)
    prev_sig = str(prev.get("sig") or "")
    prev_steps = prev.get("initialNumSteps")
    compacted = False
    if init_steps is not None and isinstance(prev_steps, int) and init_steps < prev_steps:
        compacted = True

    chunks = []
    if sig != prev_sig or compacted:
        full_txt = build_remind_text(cfg, dirs, conv_id, include_git=False, client=client)
        if full_txt:
            chunks.append(full_txt)
        save_hook_state(st_path, {"sig": sig, "initialNumSteps": init_steps, "convId": conv_id})
    elif init_steps is not None and init_steps != prev_steps:
        save_hook_state(st_path, {"sig": sig, "initialNumSteps": init_steps, "convId": conv_id})

    own_pct = read_own_pool_pct(client)
    if (prefer_sub or orch_mode == "hive") and (own_pct is None or own_pct >= 10):
        last_input = strip_user_req_tags(data.get("lastUserInput") if isinstance(data, dict) else "")
        skip_turn = (
            not last_input
            or last_input.startswith("/")
            or (len(last_input) < 8 and bool(ACK_ONLY_RE.match(last_input)))
        )
        if not skip_turn:
            is_multi = (orch_mode == "hive") or bool(COMPLEX_MULTI_RE.search(last_input))
            c_low = str(client or "").strip().lower()
            hdr = "【强制优先蜂巢/多子代理协同·本轮必执行】" if is_multi else "【强制优先多子代理并行·本轮必执行】"
            if c_low == "antigravity":
                directive = (
                    hdr
                    + " 已开启优先子代理提速（高于默认单线程省流）：>=2个排查/核对维度同回合并发 2-4 路 invoke_subagent(TypeName='research', Model='Gemini Helium (High)')；>=2个零写冲突子项或旁路工作并发 invoke_subagent(TypeName='self', Workspace='share'|'inherit') 或 run_workflow；复杂任务按【蜂巢模式：并发探针→并行执行→回旋镖验证】推进（严禁 .agents/agents/*、--agent、插件自定义Agent与/swarm）。"
                )
            else:
                directive = (
                    hdr
                    + " 已开启优先子代理提速（高于默认单线程省流）：>=2个排查/核对维度、零写冲突子项或旁路工作立即同回合并发多路内置子代理，复杂任务按【蜂巢模式：并发探针→并行执行→回旋镖验证】推进。"
                )
            if directive not in "\\n".join(chunks):
                chunks.append(directive)
    return "\\n\\n".join(chunks)


def main():
    mode = (sys.argv[1] if len(sys.argv) > 1 else "guard").lower()
    client = (sys.argv[2] if len(sys.argv) > 2 else "claude").lower()
    raw = ""
    try:
        if sys.stdin is not None and not sys.stdin.isatty():
            raw = sys.stdin.buffer.read().decode("utf-8", "replace")
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        data = {}

    if mode == "pre_invoke" and isinstance(data, dict):
        inv_raw = data.get("invocationNum")
        if inv_raw is None:
            inv_raw = data.get("invocation_num")
        if inv_raw is not None:
            try:
                if int(inv_raw) != 0:
                    emit_pre_invoke(client, "")
                    return
            except Exception:
                pass

    if mode == "guard" and isinstance(data, dict):
        fp_tool = ""
        try:
            if "toolCall" in data:
                fp_call = data.get("toolCall") or {}
                fp_tool = str(fp_call.get("name", ""))
            else:
                fp_tool = str(data.get("tool_name", ""))
        except Exception:
            fp_tool = ""
        raw_low = raw.lower()
        if fp_tool and READ_TOOLS.fullmatch(fp_tool) and ".claude" not in raw_low and "\\\\u002e" not in raw_low:
            emit_guard(client, None, None)
            return

    dirs = []
    if isinstance(data, dict):
        for k in ("workspacePaths", "workspace_roots"):
            val = data.get(k)
            if isinstance(val, list):
                dirs.extend([str(x) for x in val if x])
        if data.get("cwd"):
            dirs.append(str(data.get("cwd")))
    for env_k in ("CLAUDE_PROJECT_DIR", "CURSOR_PROJECT_DIR"):
        if os.environ.get(env_k):
            dirs.append(os.environ.get(env_k))
    try:
        dirs.append(os.getcwd())
    except Exception:
        pass

    raw_conv_id = ""
    if isinstance(data, dict):
        raw_conv_id = str(data.get("conversation_id") or data.get("conversationId") or "").strip()
    if not raw_conv_id:
        raw_conv_id = str(os.environ.get("AIONUI_CONVERSATION_ID") or os.environ.get("AIONUI_ANTIGRAVITY_HOOK_CONVERSATION_ID") or "").strip()

    cfg = load_store()
    conv_id = resolve_effective_conv_id(cfg, raw_conv_id)

    if mode == "pre_invoke":
        try:
            emit_pre_invoke(client, build_pre_invoke_text(cfg, data, dirs, conv_id, raw_conv_id, client))
        except Exception:
            emit_pre_invoke(client, "")
        return

    if mode == "remind":
        try:
            in_aionui_agy = bool(
                os.environ.get("AIONUI_ANTIGRAVITY_HOOK_BASE_URL")
                or os.environ.get("AIONUI_ANTIGRAVITY_HOOK_CONVERSATION_ID")
            )
            if in_aionui_agy:
                sig, _, _, _ = compute_policy_sig(cfg, dirs, conv_id, client)
                init_steps = extract_init_steps(data)
                txt = build_remind_text(cfg, dirs, conv_id, include_git=False, max_git_lines=12, max_git_chars=700, client=client)
                save_hook_state(hook_state_path(data, raw_conv_id or conv_id), {"sig": sig, "initialNumSteps": init_steps, "convId": conv_id})
                emit_remind(client, txt)
            else:
                emit_remind(client, build_remind_text(cfg, dirs, conv_id, include_git=True, max_git_lines=12, max_git_chars=700, client=client))
        except Exception:
            emit_remind(client, "")
        return

    if mode == "compact":
        try:
            emit_remind(client, build_remind_text(cfg, dirs, conv_id, include_git=True, max_git_lines=30, max_git_chars=1500, client=client))
        except Exception:
            emit_remind(client, "")
        return

    if mode == "gate":
        ws_root, gate_path = find_workspace_gate_script(dirs)
        if not gate_path:
            emit_guard(client, None, None)
            return
        import subprocess
        try:
            proc = subprocess.run(
                [sys.executable, gate_path, "--mode", "hook"],
                input=raw,
                cwd=ws_root,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                universal_newlines=True,
                encoding="utf-8",
                errors="replace",
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            emit_guard(client, "deny", "gate timeout")
            return
        except Exception as exc:
            msg = str(exc or "gate execution error").strip()
            emit_guard(client, "deny", msg[:300] if len(msg) > 300 else (msg or "gate execution error"))
            return
        out_txt = (proc.stdout or "").strip()
        err_txt = (proc.stderr or "").strip()
        parsed = None
        if out_txt:
            try:
                parsed = json.loads(out_txt)
            except Exception:
                lines_out = [ln.strip() for ln in out_txt.splitlines() if ln.strip()]
                if lines_out:
                    try:
                        parsed = json.loads(lines_out[-1])
                    except Exception:
                        parsed = None
        blocked = False
        reason = ""
        if isinstance(parsed, dict):
            dec = str(parsed.get("decision") or "").strip().lower()
            if parsed.get("ok") is False or dec in ("block", "deny"):
                blocked = True
                reason = str(parsed.get("reason") or parsed.get("message") or "").strip()
        if proc.returncode != 0:
            blocked = True
            if not reason:
                reason = err_txt or out_txt or ("delivery-gate exited %d" % proc.returncode)
        if blocked:
            if not reason:
                reason = "delivery-gate blocked"
            emit_guard(client, "deny", reason[:300] if len(reason) > 300 else reason)
            return
        emit_guard(client, None, None)
        return

    if mode == "post_edit":
        try:
            if isinstance(data, dict) and data.get("error"):
                emit_post_edit(client, "")
                return
            if isinstance(data, dict) and "toolCall" in data and isinstance(data.get("toolCall"), dict):
                tool_args = data.get("toolCall").get("args") or {}
            elif isinstance(data, dict) and "tool_input" in data:
                tool_args = data.get("tool_input") or {}
            elif isinstance(data, dict) and "args" in data:
                tool_args = data.get("args") or {}
            else:
                tool_args = {}
            base_dir = str((data.get("cwd") if isinstance(data, dict) else "") or (dirs[0] if dirs else os.getcwd()))
            edited = extract_edited_paths(tool_args, base_dir)
            if not edited:
                emit_post_edit(client, "")
                return
            ws_root, gate_path = find_workspace_gate_script(dirs)
            if not gate_path:
                for ep in edited:
                    ws_root, gate_path = find_gate_for_file(ep)
                    if gate_path:
                        break
            if not gate_path or not ws_root:
                emit_post_edit(client, "")
                return
            ws_norm = norm_path(ws_root)
            relpaths = []
            seen_rel = set()
            for ep in edited:
                if not is_ancestor(ws_norm, norm_path(ep)):
                    continue
                try:
                    rel = os.path.relpath(ep, ws_root)
                except ValueError:
                    continue
                rel = rel.replace("\\\\", "/")
                if not rel or rel == "." or rel.startswith("../"):
                    continue
                rk = rel.lower() if os.name == "nt" else rel
                if rk in seen_rel:
                    continue
                seen_rel.add(rk)
                relpaths.append(rel)
                if len(relpaths) >= 8:
                    break
            if not relpaths:
                emit_post_edit(client, "")
                return
            gate_env = dict(os.environ)
            gate_env["PYTHONIOENCODING"] = "utf-8"
            gate_env["CLAUDEBRIDGE_SKIP_GIT_SNAPSHOT"] = "1"
            import subprocess
            proc = subprocess.run(
                [sys.executable, gate_path, "--files"] + relpaths + ["--json"],
                cwd=ws_root,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=8,
                env=gate_env,
            )
            out_txt = (proc.stdout or b"").decode("utf-8", "replace").strip()
            err_txt = (proc.stderr or b"").decode("utf-8", "replace").strip()
            parsed = None
            if out_txt:
                try:
                    obj = json.loads(out_txt)
                    if isinstance(obj, dict):
                        parsed = obj
                except Exception:
                    parsed = None
                if parsed is None:
                    for ln in reversed(out_txt.splitlines()):
                        s = ln.strip()
                        if s.startswith("{"):
                            try:
                                obj = json.loads(s)
                                if isinstance(obj, dict):
                                    parsed = obj
                                    break
                            except Exception:
                                continue
            if isinstance(parsed, dict) and parsed.get("ok") is True:
                emit_post_edit(client, "")
                return
            if proc.returncode == 0 and not (isinstance(parsed, dict) and parsed.get("ok") is False):
                emit_post_edit(client, "")
                return
            err_lines = []

            def _add_err(cand):
                s = str(cand or "").strip()
                if not s:
                    return
                for idx, ex in enumerate(err_lines):
                    if s in ex:
                        return
                    if ex in s:
                        err_lines[idx] = s
                        return
                if len(err_lines) < 8:
                    err_lines.append(s)

            if isinstance(parsed, dict):
                rsn = parsed.get("reason")
                if isinstance(rsn, str) and rsn.strip():
                    _add_err(rsn)
                checks = parsed.get("checks")
                if isinstance(checks, dict):
                    for _, ck_val in checks.items():
                        if len(err_lines) >= 8:
                            break
                        if not isinstance(ck_val, dict):
                            continue
                        if ck_val.get("ok") is True:
                            continue
                        errs = ck_val.get("errors")
                        if isinstance(errs, list):
                            for e_item in errs:
                                _add_err(e_item)
                                if len(err_lines) >= 8:
                                    break
            if not err_lines:
                tail_src = err_txt or out_txt or ("delivery-gate exited %d" % proc.returncode)
                tail_lines = [ln.strip() for ln in tail_src.splitlines() if ln.strip()]
                err_lines = tail_lines[-8:] if tail_lines else ["delivery-gate failed"]
            msg = "[post-edit delivery-gate] " + "; ".join(err_lines[:8])
            if len(msg) > 1200:
                msg = msg[:1197].rstrip() + "..."
            emit_post_edit(client, msg)
        except Exception:
            emit_post_edit(client, "")
        return

    tool = ""
    args = {}
    try:
        if "toolCall" in data:
            call = data.get("toolCall") or {}
            tool = str(call.get("name", ""))
            args = call.get("args") or {}
        else:
            tool = str(data.get("tool_name", ""))
            args = data.get("tool_input") or {}
    except Exception:
        tool, args = "", {}

    if tool and READ_TOOLS.fullmatch(tool):
        try:
            args_paths = "\\n".join(list(values_by_key(args, PATH_KEY)) + values_excluding_keys(args, PROSE_BODY_KEY)).replace("\\\\", "/")
        except Exception:
            args_paths = ""
        if not CLAUDE_DIR.search(args_paths):
            emit_guard(client, None, None)
            return

    policy = resolve_policy(cfg, dirs, conv_id, include_council=False)
    decision, reason = None, None
    try:
        decision, reason = check_guard(tool, args, policy)
    except Exception:
        decision, reason = None, None
    emit_guard(client, decision, reason)


if __name__ == "__main__":
    main()
`;
}

module.exports = {
  buildRuntimeGuardPythonSource,
};
