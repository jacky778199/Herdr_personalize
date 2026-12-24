"""Fetch Cursor usage summary, daily/model breakdowns, and per-call today events.

Data strategy:
1. Event-driven / change-only updates (--if-changed):
   - Computes a fast local activity fingerprint from:
     - ~/.cursor/ai-tracking/ai-code-tracking.db (+ -wal)
     - ~/.cursor/chats/**/meta.json (latest updated mtime)
     - %APPDATA%/Cursor/User/globalStorage/state.vscdb
   - If local files did not change (and cache is within fallback TTL), returns
     {"ok": true, "changed": false} in <10ms without network or UI re-render.
2. Live Cursor RPC with the Cursor CLI's access token, read from auth.dpapi
   (DPAPI-encrypted) or auth.json (older CLI). The token can live for only one
   hour, so when it is expired or refused, `agent status` is run once: the CLI
   renews its own login. The token stays in memory and only goes to api2.cursor.sh.
   (state.vscdb also has an accessToken, but the API refuses it as stored.)
   - GetMonthlyBillingCycle + GetDailySpendByCategory -> up-to-date monthly/daily/model spend
   - GetFilteredUsageEvents (today 00:00..now) -> every individual AI call today
3. Offline fallback:
   - If network/auth is unavailable, falls back to local state.vscdb snapshot + usage_cache.json.
"""

import base64
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(BASE_DIR)), "data", "cursor-usage")
os.makedirs(DATA_DIR, exist_ok=True)
CACHE_PATH = os.path.join(DATA_DIR, "usage_cache.json")
FALLBACK_SYNC_SEC = 1500  # below the panel's 30 min timer, so every tick really syncs
LIVE_BUDGET_SEC = 40  # total time for the RPC calls
RENEW_TIMEOUT_SEC = 60  # `agent status` takes about 20 s; the panel allows 120 s in total


def fmt_tokens(tok):
    tok = int(tok or 0)
    if tok >= 1e9:
        return f"{tok/1e9:.2f}B"
    if tok >= 1e6:
        return f"{tok/1e6:.1f}M"
    if tok >= 1e3:
        return f"{tok/1e3:.1f}k"
    return str(tok)


def fmt_cents_precise(cents):
    val = float(cents or 0) / 100.0
    if val == 0:
        return "$0.00"
    if val < 0.1:
        return f"${val:.3f}"
    return f"${val:.2f}"


def get_local_activity_signature():
    """Fast stat-only signature across local Cursor activity files."""
    parts = []
    home = os.path.expanduser("~")
    appdata = os.environ.get("APPDATA", "") or os.path.join(home, "AppData", "Roaming")

    candidates = [
        os.path.join(home, ".cursor", "ai-tracking", "ai-code-tracking.db"),
        os.path.join(home, ".cursor", "ai-tracking", "ai-code-tracking.db-wal"),
        os.path.join(appdata, "Cursor", "User", "globalStorage", "state.vscdb"),
        os.path.join(appdata, "cursor", "auth.json"),
    ]
    for p in candidates:
        try:
            st = os.stat(p)
            parts.append(f"{os.path.basename(p)}:{int(st.st_mtime_ns)}:{st.st_size}")
        except OSError:
            pass

    chats_dir = os.path.join(home, ".cursor", "chats")
    max_chat_mtime = 0
    chat_count = 0
    if os.path.isdir(chats_dir):
        for root, _dirs, files in os.walk(chats_dir):
            for fn in files:
                if fn in ("meta.json", "store.db-wal", "store.db"):
                    chat_count += 1
                    try:
                        mt = os.stat(os.path.join(root, fn)).st_mtime_ns
                        if mt > max_chat_mtime:
                            max_chat_mtime = mt
                    except OSError:
                        pass
    parts.append(f"chats:{chat_count}:{max_chat_mtime}")
    parts.append(f"day:{datetime.now().strftime('%Y-%m-%d')}")
    return hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:16]


def load_chat_titles():
    """Map conversationId -> title from ~/.cursor/chats/*/*/meta.json."""
    titles = {}
    chats_dir = os.path.join(os.path.expanduser("~"), ".cursor", "chats")
    if not os.path.isdir(chats_dir):
        return titles
    for root, _dirs, files in os.walk(chats_dir):
        if "meta.json" in files:
            conv_id = os.path.basename(root)
            try:
                with open(os.path.join(root, "meta.json"), "r", encoding="utf-8") as f:
                    meta = json.load(f)
                t = (meta.get("title") or "").strip()
                if t:
                    titles[conv_id] = t
            except Exception:
                pass
    return titles


def read_local_state_metadata():
    """Read account info, teamId/userId, and offline snapshot from Cursor state.vscdb."""
    appdata = os.environ.get("APPDATA", "") or os.path.expanduser(r"~\AppData\Roaming")
    db_path = os.path.join(appdata, "Cursor", "User", "globalStorage", "state.vscdb")

    meta = {
        "email": "Unknown",
        "team": "Personal",
        "membership": "Pro",
        "team_id": None,
        "user_id": None,
        "snapshot": None,
        "db_exists": os.path.exists(db_path),
    }
    if not meta["db_exists"]:
        return meta

    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3.0)
        cur = conn.cursor()

        cur.execute("SELECT value FROM ItemTable WHERE key = 'cursorAuth/cachedEmail'")
        r = cur.fetchone()
        if r and r[0]:
            meta["email"] = r[0]

        cur.execute("SELECT value FROM ItemTable WHERE key = 'cursorAuth/cachedTeam'")
        r = cur.fetchone()
        if r and r[0]:
            tdata = json.loads(r[0])
            meta["team"] = tdata.get("name", "Team")
            meta["team_id"] = tdata.get("teamId")

        cur.execute("SELECT value FROM ItemTable WHERE key = 'cursorAuth/stripeMembershipType'")
        r = cur.fetchone()
        if r and r[0]:
            meta["membership"] = r[0].capitalize()

        cur.execute("SELECT value FROM ItemTable WHERE key = 'aiSettings.enterprisePlanUsageSnapshot'")
        r = cur.fetchone()
        if r and r[0]:
            snap = json.loads(r[0])
            meta["snapshot"] = snap
            if not meta["team_id"]:
                meta["team_id"] = snap.get("teamId")
            if not meta["user_id"]:
                meta["user_id"] = snap.get("userId")
        conn.close()
    except Exception:
        pass
    return meta


class SyncError(Exception):
    """Live sync failure with a message that is safe to show in the panel."""


def appdata_dir():
    return os.environ.get("APPDATA", "") or os.path.expanduser(r"~\AppData\Roaming")


def dpapi_unprotect(blob):
    """Decrypt a CurrentUser-scope DPAPI blob; works only for the same Windows user."""
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_char))]

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    kernel32.LocalFree.restype = ctypes.c_void_p
    buf = ctypes.create_string_buffer(blob, len(blob))
    src = Blob(len(blob), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    out = Blob()
    ui_forbidden = 0x1
    if not crypt32.CryptUnprotectData(
        ctypes.byref(src), None, None, None, None, ui_forbidden, ctypes.byref(out)
    ):
        raise SyncError(f"DPAPI 解密失敗 ({ctypes.get_last_error()})")
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        kernel32.LocalFree(ctypes.cast(out.data, ctypes.c_void_p))


def read_cli_dpapi_token():
    path = os.path.join(appdata_dir(), "cursor", "auth.dpapi")
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if data.get("version") != 1:
        raise SyncError("auth.dpapi 版本不支援")
    secret = json.loads(dpapi_unprotect(base64.b64decode(data["dpapi"])).decode("utf-8"))
    return secret.get("accessToken") or None


def read_cli_json_token():
    path = os.path.join(appdata_dir(), "cursor", "auth.json")
    if not os.path.exists(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f).get("accessToken") or None


def read_cli_token():
    return read_cli_dpapi_token() or read_cli_json_token()


def renew_cli_login():
    """Let the Cursor CLI renew its own stored token."""
    local = os.environ.get("LOCALAPPDATA", "")
    exe = os.path.join(local, "cursor-agent", "agent.cmd")
    if not os.path.exists(exe):
        exe = shutil.which("agent")
    if not exe:
        raise SyncError("找不到 Cursor CLI (agent)，無法更新登入")
    proc = subprocess.Popen(
        [exe, "status"],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    try:
        code = proc.wait(timeout=RENEW_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        # agent.cmd starts child processes, so end the whole tree.
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
        raise SyncError("Cursor CLI 更新登入逾時")
    if code != 0:
        raise SyncError(f"Cursor CLI 無法執行 (代碼 {code})，請在終端機執行 agent status 查看")


def token_expired(token):
    """True only when the token is a JWT that has expired or will within a minute."""
    try:
        part = token.split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
        return float(claims["exp"]) <= time.time() + 60
    except Exception:
        return False


def describe_error(e):
    """Short reason for the panel. Never includes file contents or tokens."""
    if isinstance(e, SyncError):
        return str(e)
    if isinstance(e, urllib.error.HTTPError):
        return f"登入被拒 (HTTP {e.code})" if e.code in (401, 403) else f"伺服器錯誤 (HTTP {e.code})"
    if isinstance(e, (urllib.error.URLError, TimeoutError, ConnectionError)):
        return "網路連線失敗"
    return f"讀取失敗 ({type(e).__name__})"


def rpc_call(token, method, body, deadline):
    req = urllib.request.Request(
        f"https://api2.cursor.sh/aiserver.v1.DashboardService/{method}",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "User-Agent": "Cursor/1.0",
        },
        method="POST",
    )
    for attempt in range(2):
        left = deadline - time.monotonic()
        if left <= 0:
            raise SyncError("同步逾時")
        try:
            with urllib.request.urlopen(req, timeout=min(10, left)) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if attempt or (e.code < 500 and e.code != 429):
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt:
                raise
        time.sleep(1)


def fetch_live(token, team_id, user_id, snapshot, deadline):
    """Everything the panel needs from one token, or an exception. Never partial."""
    cycle = rpc_call(token, "GetMonthlyBillingCycle", {}, deadline)
    start_ms = int(cycle.get("startDateEpochMillis") or 0)
    end_ms = int(cycle.get("endDateEpochMillis") or 0)
    if not (start_ms and end_ms) and snapshot:
        start_ms = int(snapshot.get("periodStartMs") or 0)
        end_ms = int(snapshot.get("periodEndMs") or 0)
    if not (start_ms and end_ms and start_ms <= time.time() * 1000 < end_ms):
        raise SyncError("找不到目前的帳單週期")

    spend = rpc_call(token, "GetDailySpendByCategory", {
        "teamId": team_id,
        "userId": user_id,
        "periodStartMs": str(start_ms),
        "periodEndMs": str(end_ms),
        "groupBy": "MODEL",
        "spendType": "ALL",
    }, deadline)
    summary, calls = fetch_today_calls(token, team_id, user_id, load_chat_titles(), deadline)
    return {
        "start_ms": start_ms,
        "end_ms": end_ms,
        "daily_spend": spend.get("dailySpend") or [],
        "limit_cents": int(spend.get("effectiveLimitCents") or 65000),
        "today_summary": summary,
        "today_calls": calls,
    }


def sync_live(team_id, user_id, snapshot):
    """Returns (live, error). Renews the CLI login at most once."""
    if not team_id or not user_id:
        return None, "找不到 Cursor 團隊或使用者 ID，請開啟 Cursor 並登入"

    def fetch(token):
        return fetch_live(token, team_id, user_id, snapshot, time.monotonic() + LIVE_BUDGET_SEC)

    try:
        try:
            token = read_cli_token()
        except Exception:
            token = None  # unreadable store: the CLI may rewrite it
        if token and not token_expired(token):
            try:
                return fetch(token), None
            except urllib.error.HTTPError as e:
                if e.code not in (401, 403):
                    raise
        renew_cli_login()
        token = read_cli_token()
        if not token or token_expired(token):
            raise SyncError("Cursor CLI 未登入，請在終端機執行 agent login")
        return fetch(token), None
    except Exception as e:
        return None, describe_error(e)


def build_models_and_daily(daily_spend):
    total_cents = sum(int(item.get("spendCents", 0) or 0) for item in daily_spend)

    models_map = {}
    for item in daily_spend:
        cat = item.get("category", "Other")
        cents = int(item.get("spendCents", 0) or 0)
        tok = int(item.get("totalTokens", 0) or 0)
        if cat not in models_map:
            models_map[cat] = {"spendCents": 0, "tokens": 0}
        models_map[cat]["spendCents"] += cents
        models_map[cat]["tokens"] += tok

    models_list = []
    for cat, stats in sorted(models_map.items(), key=lambda x: x[1]["spendCents"], reverse=True):
        m_spent = stats["spendCents"] / 100.0
        m_pct = round((stats["spendCents"] / total_cents) * 100.0, 1) if total_cents > 0 else 0.0
        models_list.append({
            "name": cat,
            "spent": m_spent,
            "spent_str": f"${m_spent:.2f}",
            "percent": m_pct,
            "tokens": stats["tokens"],
            "tokens_str": fmt_tokens(stats["tokens"]),
        })

    days_map = {}
    for item in daily_spend:
        d_ms = int(item.get("day", 0) or 0)
        d_str = datetime.fromtimestamp(d_ms / 1000.0).strftime("%Y-%m-%d")
        cents = int(item.get("spendCents", 0) or 0)
        tok = int(item.get("totalTokens", 0) or 0)
        if d_str not in days_map:
            days_map[d_str] = {"spendCents": 0, "tokens": 0, "models": []}
        days_map[d_str]["spendCents"] += cents
        days_map[d_str]["tokens"] += tok
        days_map[d_str]["models"].append({"name": item.get("category", "Other"), "cents": cents})

    daily_list = []
    for d_str, stats in sorted(days_map.items(), key=lambda x: x[0], reverse=True):
        d_cents = stats["spendCents"]
        d_spent = d_cents / 100.0

        named_models = sorted(
            [m for m in stats["models"] if m["name"] != "Other" and m["cents"] > 0],
            key=lambda x: x["cents"],
            reverse=True,
        )
        other_cents = sum(m["cents"] for m in stats["models"] if m["name"] == "Other" and m["cents"] > 0)
        top3 = named_models[:3]
        rest_cents = other_cents + sum(m["cents"] for m in named_models[3:])

        segments = []
        for m in top3:
            pct = round((m["cents"] / d_cents) * 100.0, 1) if d_cents > 0 else 0.0
            segments.append({
                "name": m["name"],
                "spent": round(m["cents"] / 100.0, 2),
                "spent_str": f"${m['cents']/100.0:.2f}",
                "percent": pct,
                "is_others": False,
            })
        if rest_cents > 0:
            pct = round((rest_cents / d_cents) * 100.0, 1) if d_cents > 0 else 0.0
            segments.append({
                "name": "Others",
                "spent": round(rest_cents / 100.0, 2),
                "spent_str": f"${rest_cents/100.0:.2f}",
                "percent": pct,
                "is_others": True,
            })

        daily_list.append({
            "date": d_str,
            "date_short": d_str[5:],
            "spent": d_spent,
            "spent_str": f"${d_spent:.2f}",
            "tokens": stats["tokens"],
            "tokens_str": fmt_tokens(stats["tokens"]),
            "segments": segments,
            "top_models": segments,
        })

    return total_cents, models_list, daily_list


def fetch_today_calls(token, team_id, user_id, chat_titles, deadline):
    now_dt = datetime.now()
    today_start = datetime(now_dt.year, now_dt.month, now_dt.day, 0, 0, 0)
    start_ms = int(today_start.timestamp() * 1000)
    end_ms = int(time.time() * 1000)

    all_events = []
    page = 1
    page_size = 200
    total_count = 0

    while page <= 5:
        res = rpc_call(token, "GetFilteredUsageEvents", {
            "teamId": team_id,
            "userId": user_id,
            "startDate": str(start_ms),
            "endDate": str(end_ms),
            "page": page,
            "pageSize": page_size,
        }, deadline)
        batch = res.get("usageEventsDisplay") or res.get("usageEvents") or []
        total_count = int(res.get("totalUsageEventsCount") or len(batch))
        all_events.extend(batch)
        if len(all_events) >= total_count or len(batch) < page_size:
            break
        page += 1

    calls = []
    total_charged_cents = 0.0
    total_in = 0
    total_out = 0
    total_cr = 0
    total_cw = 0

    for ev in all_events:
        ts_ms = int(ev.get("timestamp") or 0)
        time_str = datetime.fromtimestamp(ts_ms / 1000.0).strftime("%H:%M:%S") if ts_ms else "--:--:--"
        model = ev.get("model") or "unknown"
        tu = ev.get("tokenUsage") or {}
        in_tok = int(tu.get("inputTokens") or 0)
        out_tok = int(tu.get("outputTokens") or 0)
        cr_tok = int(tu.get("cacheReadTokens") or 0)
        cw_tok = int(tu.get("cacheWriteTokens") or 0)

        charged_cents = float(ev.get("chargedCents") or 0.0)
        list_cents = float(tu.get("totalCents") or charged_cents)
        discount_pct = int(tu.get("enterpriseUsageDiscountPercent") or 0)
        token_fee = float(ev.get("cursorTokenFee") or 0.0)
        req_cost = ev.get("requestsCosts")
        is_token_call = bool(ev.get("isTokenBasedCall", True))

        conv_id = str(ev.get("conversationId") or "")
        if conv_id.startswith("sand-subagent-"):
            conv_label = f"Subagent · {conv_id.replace('sand-subagent-', '')[:8]}"
        elif conv_id in chat_titles:
            conv_label = chat_titles[conv_id]
        elif conv_id:
            conv_label = f"Session {conv_id[:8]}"
        else:
            conv_label = "-"

        total_charged_cents += charged_cents
        total_in += in_tok
        total_out += out_tok
        total_cr += cr_tok
        total_cw += cw_tok

        calls.append({
            "id": ev.get("usageEventId") or f"{ts_ms}-{model}",
            "ts_ms": ts_ms,
            "time": time_str,
            "model": model,
            "conv_id": conv_id,
            "conv_title": conv_label,
            "charged_cents": round(charged_cents, 4),
            "cost_str": fmt_cents_precise(charged_cents) if charged_cents > 0 else ("Included" if not is_token_call else "$0.00"),
            "list_cost_str": fmt_cents_precise(list_cents),
            "discount_pct": discount_pct,
            "token_fee": token_fee,
            "req_cost": req_cost,
            "is_token_call": is_token_call,
            "input_tokens": in_tok,
            "output_tokens": out_tok,
            "cache_read_tokens": cr_tok,
            "cache_write_tokens": cw_tok,
            "in_str": fmt_tokens(in_tok),
            "out_str": fmt_tokens(out_tok),
            "cr_str": fmt_tokens(cr_tok),
            "cw_str": fmt_tokens(cw_tok),
        })

    # Ensure newest first
    calls.sort(key=lambda c: c["ts_ms"], reverse=True)

    summary = {
        "date": now_dt.strftime("%Y-%m-%d"),
        "count": total_count or len(calls),
        "charged_cents": round(total_charged_cents, 2),
        "spent_str": f"${total_charged_cents / 100.0:.2f}",
        "in_str": fmt_tokens(total_in),
        "out_str": fmt_tokens(total_out),
        "cr_str": fmt_tokens(total_cr),
        "cw_str": fmt_tokens(total_cw),
        "total_tokens_str": fmt_tokens(total_in + total_out + total_cr + total_cw),
    }
    return summary, calls


def load_cache():
    if not os.path.exists(CACHE_PATH):
        return None
    try:
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def save_cache(payload):
    """Atomic write: other mods read this file, so they must never see half of it."""
    tmp = f"{CACHE_PATH}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        for attempt in range(5):
            try:
                os.replace(tmp, CACHE_PATH)
                return
            except PermissionError:  # a reader has the file open
                if attempt == 4:
                    raise
                time.sleep(0.1)
    except OSError as e:
        print(f"usage cache not saved: {e}", file=sys.stderr)
        try:
            os.remove(tmp)
        except OSError:
            pass


def compute_data_signature(payload):
    q = payload.get("quota", {})
    ts = payload.get("today_summary", {})
    calls = payload.get("today_calls", [])
    latest_id = calls[0]["id"] if calls else ""
    latest_ts = calls[0]["ts_ms"] if calls else 0
    raw = f"{ts.get('date')}|{q.get('spent')}|{q.get('limit')}|{ts.get('count')}|{ts.get('charged_cents')}|{latest_id}|{latest_ts}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def cache_data_ms(cached):
    """Time (ms) the cached payload was fetched from a successful live sync; 0 otherwise."""
    if not cached or not cached.get("ok") or cached.get("source_mode") != "live":
        return 0.0
    if cached.get("data_ts_ms"):
        return float(cached["data_ts_ms"])
    return float(cached.get("synced_ts") or 0) * 1000.0


def cache_fallback(cached, sync_error):
    """Last good live payload, returned as-is and flagged as not freshly synced."""
    result = dict(cached)
    result["changed"] = True
    result["source_mode"] = "cache"
    result["sync_warning"] = sync_error
    return result


def get_cursor_usage_details(if_changed=False, force=False):
    now_ts = time.time()
    local_sig = get_local_activity_signature()
    cached = load_cache()

    if if_changed and not force and cached and cached.get("ok"):
        last_local = cached.get("local_sig")
        age = now_ts - float(cached.get("synced_ts") or 0)
        if last_local == local_sig and age < FALLBACK_SYNC_SEC:
            return {
                "ok": True,
                "changed": False,
                "skip_reason": "no_local_activity",
                "checked_at": datetime.fromtimestamp(now_ts).strftime("%H:%M:%S"),
            }

    meta = read_local_state_metadata()
    team_id = meta.get("team_id")
    user_id = meta.get("user_id")
    if cached and (cached.get("account") or {}).get("email") == meta["email"]:
        # Cursor's snapshot can disappear; the ids of the same account do not change.
        ids = cached.get("ids") or {}
        team_id = team_id or ids.get("team_id")
        user_id = user_id or ids.get("user_id")

    p_start_ms = None
    p_end_ms = None
    limit_cents = 65000
    daily_spend = []
    fetched_at_ms = now_ts * 1000
    today_summary = {
        "date": datetime.now().strftime("%Y-%m-%d"),
        "count": 0,
        "charged_cents": 0.0,
        "spent_str": "$0.00",
        "in_str": "0",
        "out_str": "0",
        "cr_str": "0",
        "cw_str": "0",
        "total_tokens_str": "0",
    }
    today_calls = []
    source_mode = "offline"
    live, sync_error = sync_live(team_id, user_id, meta.get("snapshot"))
    if live:
        p_start_ms = live["start_ms"]
        p_end_ms = live["end_ms"]
        daily_spend = live["daily_spend"]
        limit_cents = live["limit_cents"]
        today_summary = live["today_summary"]
        today_calls = live["today_calls"]
        source_mode = "live"

    # Live RPC failed or unavailable. Use the last live payload when it is newer
    # than Cursor's local snapshot. Never combine quota from one source with
    # call lists from another: that is what produced the wrong numbers.
    if source_mode != "live":
        snap = meta.get("snapshot")
        snap_ms = float((snap or {}).get("fetchedAt") or 0)
        cached_ms = cache_data_ms(cached)
        if cached_ms > 0 and cached_ms >= snap_ms:
            return cache_fallback(cached, sync_error)

        if snap and snap.get("charts"):
            charts = snap["charts"]
            now_ms = now_ts * 1000
            chosen_chart = next(
                (c for c in charts if c.get("periodStartMs", 0) <= now_ms <= c.get("periodEndMs", 0)),
                charts[-1],
            )
            p_start_ms = snap.get("periodStartMs") or chosen_chart.get("periodStartMs") or now_ms
            p_end_ms = snap.get("periodEndMs") or chosen_chart.get("periodEndMs") or now_ms
            fetched_at_ms = snap.get("fetchedAt") or chosen_chart.get("fetchedAt") or now_ms
            resp = json.loads(chosen_chart.get("response", "{}"))
            daily_spend = resp.get("dailySpend", [])
            limit_cents = int(resp.get("effectiveLimitCents", 65000) or 65000)
            # The snapshot has no per-call list, so today's calls stay empty here
            # instead of showing older calls next to this snapshot's quota.
        elif cached and cached.get("ok"):
            return cache_fallback(cached, sync_error)
        else:
            return {"ok": False, "error": sync_error or "找不到本機用量快照或憑證"}

    p_start_s = (p_start_ms or now_ts * 1000) / 1000.0
    p_end_s = (p_end_ms or now_ts * 1000) / 1000.0
    total_sec = max(1.0, p_end_s - p_start_s)
    passed_sec = max(0.0, min(total_sec, now_ts - p_start_s))

    days_passed = round(passed_sec / 86400.0, 1)
    days_total = round(total_sec / 86400.0, 1)
    time_pct = round((passed_sec / total_sec) * 100.0, 1)

    total_cents, models_list, daily_list = build_models_and_daily(daily_spend)
    spent = total_cents / 100.0
    limit = limit_cents / 100.0 if limit_cents > 0 else 650.0
    spent_pct = round((spent / limit) * 100.0, 1) if limit > 0 else 0.0
    remaining = max(0.0, limit - spent)

    pace = "normal"
    if spent_pct > time_pct + 15:
        pace = "danger"
    elif spent_pct > time_pct:
        pace = "warning"

    payload = {
        "ok": True,
        "changed": True,
        "source_mode": source_mode,
        "sync_warning": sync_error,
        "ids": {"team_id": team_id, "user_id": user_id},
        "local_sig": local_sig,
        "synced_ts": now_ts,
        "account": {
            "email": meta["email"],
            "team": meta["team"],
            "membership": meta["membership"],
        },
        "cycle": {
            "start": datetime.fromtimestamp(p_start_s).strftime("%Y-%m-%d"),
            "end": datetime.fromtimestamp(p_end_s).strftime("%Y-%m-%d"),
            "days_passed": days_passed,
            "days_total": days_total,
            "time_percent": time_pct,
        },
        "quota": {
            "spent": round(spent, 2),
            "spent_str": f"${spent:.2f}",
            "limit": round(limit, 2),
            "limit_str": f"${limit:.0f}",
            "remaining": round(remaining, 2),
            "remaining_str": f"${remaining:.2f}",
            "percent": spent_pct,
            "daily_avg": round(spent / max(1.0, days_passed), 2),
            "daily_avg_str": f"${round(spent / max(1.0, days_passed), 2):.2f}",
            "pace": pace,
        },
        "models": models_list,
        "daily": daily_list,
        "today_summary": today_summary,
        "today_calls": today_calls,
        "fetched_at": datetime.fromtimestamp(fetched_at_ms / 1000.0).strftime("%Y-%m-%d %H:%M:%S"),
        "data_ts_ms": fetched_at_ms,
    }

    data_sig = compute_data_signature(payload)
    payload["data_sig"] = data_sig

    # Only a live result may replace the cache: a stored offline snapshot would
    # destroy the last good data and delay the next real sync.
    if source_mode != "live":
        return payload
    save_cache(payload)

    if if_changed and not force and cached and cached.get("data_sig") == data_sig:
        return {
            "ok": True,
            "changed": False,
            "skip_reason": "same_data",
            "fetched_at": payload["fetched_at"],
            "data_ts_ms": payload["data_ts_ms"],
            "checked_at": datetime.fromtimestamp(now_ts).strftime("%H:%M:%S"),
        }
    return payload


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    if_changed = "--if-changed" in sys.argv
    force = "--force" in sys.argv
    print(json.dumps(get_cursor_usage_details(if_changed=if_changed, force=force), ensure_ascii=False))
