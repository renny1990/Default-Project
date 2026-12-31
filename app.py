import json
import sys
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, urlencode
from urllib.request import Request, urlopen
from urllib.error import URLError, HTTPError
import socket

HOST = "127.0.0.1"
PORT = 8765
TIMEOUT = 15


def normalize_base_url(raw: str) -> str:
    url = raw.strip()
    if not url:
        raise ValueError("Server URL is required.")
    # Add scheme if missing
    if "://" not in url:
        url = "http://" + url
    parsed = urlparse(url)
    if not parsed.scheme or not parsed.netloc:
        raise ValueError("Invalid server URL.")
    # Strip trailing slashes and common endpoint suffixes
    path = parsed.path.rstrip("/")
    for suffix in ("/player_api.php", "/xmltv.php", "/get.php"):
        if path.lower().endswith(suffix):
            path = path[: -len(suffix)]
            break
    base = f"{parsed.scheme}://{parsed.netloc}{path}"
    return base.rstrip("/")


def make_url(base: str, endpoint: str, params: dict) -> str:
    return f"{base}/{endpoint}?{urlencode(params)}"


def fetch_json(url: str, timeout: int = TIMEOUT):
    req = Request(url, headers={"User-Agent": "XtreamChecker/1.0"})
    with urlopen(req, timeout=timeout) as resp:
        charset = resp.headers.get_content_charset() or "utf-8"
        data = resp.read().decode(charset, errors="replace")
    return json.loads(data)


def fetch_text_head(url: str, timeout: int = TIMEOUT, max_bytes: int = 4096):
    """Fetch just the beginning of a response to detect EPG without downloading the whole file."""
    req = Request(url, headers={"User-Agent": "XtreamChecker/1.0"})
    with urlopen(req, timeout=timeout) as resp:
        status = getattr(resp, "status", 200)
        content_type = resp.headers.get("Content-Type", "")
        content_length = resp.headers.get("Content-Length")
        # Read a small chunk
        chunk = resp.read(max_bytes)
        charset = resp.headers.get_content_charset() or "utf-8"
        snippet = chunk.decode(charset, errors="replace")
        return {
            "status": status,
            "content_type": content_type,
            "content_length": content_length,
            "snippet": snippet,
        }


def safe_count(value):
    if isinstance(value, list):
        return len(value)
    return None


def check_xtream(server: str, username: str, password: str) -> dict:
    base = normalize_base_url(server)
    username = username.strip()
    password = password.strip()
    if not username or not password:
        raise ValueError("Username and password are required.")

    result = {
        "ok": False,
        "base_url": base,
        "account": {},
        "server_info": {},
        "counts": {"live": None, "vod": None, "series": None},
        "epg": {"available": False, "details": ""},
        "errors": [],
    }

    # 1) Auth / account info
    auth_url = make_url(base, "player_api.php", {"username": username, "password": password})
    try:
        auth = fetch_json(auth_url)
    except HTTPError as e:
        body = ""
        try:
            body = e.read(200).decode("utf-8", errors="replace")
        except Exception:
            pass
        raise ValueError(f"Server returned HTTP {e.code} when checking credentials. {body}".strip())
    except URLError as e:
        raise ValueError(f"Could not connect to server: {e.reason}")
    except socket.timeout:
        raise ValueError("Connection timed out while checking credentials.")
    except json.JSONDecodeError:
        raise ValueError("Server did not return valid JSON for the credentials check (not an Xtream Codes API?).")
    except Exception as e:
        raise ValueError(f"Failed to check credentials: {e}")

    if not isinstance(auth, dict):
        raise ValueError("Unexpected response from server (expected a JSON object).")

    user_info = auth.get("user_info") or {}
    server_info = auth.get("server_info") or {}

    # Determine validity
    auth_flag = user_info.get("auth")
    status = user_info.get("status")
    is_valid = False
    if auth_flag == 1 or auth_flag == "1" or auth_flag is True:
        is_valid = True
    elif status and str(status).lower() in ("active", "trial", "banned", "disabled", "expired"):
        # Some panels omit auth but include status; treat as "credentials recognized"
        is_valid = True
    elif user_info or server_info:
        # If we got a structured response with user_info/server_info, consider it recognized
        # but check for explicit failure markers
        if auth_flag in (0, "0", False) or str(status).lower() in ("expired", "disabled", "banned"):
            is_valid = False
        elif user_info:
            is_valid = True

    result["account"] = {
        "username": user_info.get("username", username),
        "status": status,
        "auth": auth_flag,
        "exp_date": user_info.get("exp_date"),
        "is_trial": user_info.get("is_trial"),
        "active_cons": user_info.get("active_cons"),
        "max_connections": user_info.get("max_connections"),
        "created_at": user_info.get("created_at"),
        "message": user_info.get("message"),
        "allowed_output_formats": user_info.get("allowed_output_formats"),
    }
    result["server_info"] = {
        "url": server_info.get("url"),
        "port": server_info.get("port"),
        "https_port": server_info.get("https_port"),
        "server_protocol": server_info.get("server_protocol"),
        "timezone": server_info.get("timezone"),
        "time_now": server_info.get("time_now"),
        "process": server_info.get("process"),
    }
    result["ok"] = is_valid

    if not is_valid:
        # Still return what we know
        msg = user_info.get("message") or "Authentication failed (invalid credentials or inactive account)."
        result["errors"].append(str(msg))
        # Even if not "active", counts may not be meaningful; but try to be informative.
        # We'll skip count fetching when clearly invalid.
        if auth_flag in (0, "0", False, None) and not status:
            return result

    # 2) Counts (only if we have some confidence it's a valid panel)
    actions = {
        "live": "get_live_streams",
        "vod": "get_vod_streams",
        "series": "get_series",
    }
    for key, action in actions.items():
        url = make_url(base, "player_api.php", {"username": username, "password": password, "action": action})
        try:
            data = fetch_json(url)
            count = safe_count(data)
            if count is None and isinstance(data, dict):
                # Some panels wrap results
                for k in ("available_channels", "data", "results"):
                    if isinstance(data.get(k), list):
                        count = len(data[k])
                        break
            result["counts"][key] = count if count is not None else 0
        except Exception as e:
            result["counts"][key] = None
            result["errors"].append(f"Could not fetch {key} count: {e}")

    # 3) EPG check (lightweight)
    # Strategy: try xmltv.php but only read a small prefix. If it looks like XML/EPG, mark available.
    epg_url = make_url(base, "xmltv.php", {"username": username, "password": password})
    try:
        head = fetch_text_head(epg_url, timeout=10, max_bytes=8192)
        snippet = (head.get("snippet") or "").lstrip().lower()
        ctype = (head.get("content_type") or "").lower()
        is_xml = snippet.startswith("<?xml") or "<tv" in snippet[:2000] or "xml" in ctype
        has_epg_marker = "<tv" in snippet or "<programme" in snippet or "<channel" in snippet
        if head.get("status") == 200 and (is_xml or has_epg_marker):
            result["epg"]["available"] = True
            detail_parts = ["xmltv.php responded with EPG data"]
            if head.get("content_length"):
                detail_parts.append(f"content-length: {head['content_length']}")
            result["epg"]["details"] = " (".join(detail_parts) + (")" if len(detail_parts) > 1 else "")
        elif head.get("status") == 200 and snippet:
            # Some servers return something else; report cautiously
            result["epg"]["available"] = False
            result["epg"]["details"] = f"xmltv.php responded (HTTP 200) but did not look like EPG XML. Content-Type: {head.get('content_type') or 'unknown'}"
        else:
            result["epg"]["available"] = False
            result["epg"]["details"] = f"xmltv.php returned HTTP {head.get('status')}"
    except HTTPError as e:
        result["epg"]["available"] = False
        result["epg"]["details"] = f"xmltv.php returned HTTP {e.code}"
    except Exception as e:
        # Fallback: try get_short_epg on a live stream if we have any
        result["epg"]["details"] = f"xmltv.php check failed: {e}"
        result["epg"]["available"] = False

    # Fallback EPG probe: if xmltv failed but there are live streams, try short EPG for one stream
    if not result["epg"]["available"] and result["counts"].get("live"):
        try:
            live_url = make_url(base, "player_api.php", {"username": username, "password": password, "action": "get_live_streams"})
            live_data = fetch_json(live_url)
            if isinstance(live_data, list) and live_data:
                stream_id = live_data[0].get("stream_id") or live_data[0].get("id")
                if stream_id:
                    short_epg_url = make_url(base, "player_api.php", {
                        "username": username, "password": password,
                        "action": "get_short_epg", "stream_id": str(stream_id), "limit": "1"
                    })
                    epg_data = fetch_json(short_epg_url)
                    listings = None
                    if isinstance(epg_data, dict):
                        listings = epg_data.get("epg_listings")
                    if isinstance(listings, list) and len(listings) > 0:
                        result["epg"]["available"] = True
                        result["epg"]["details"] = "EPG available via get_short_epg (xmltv.php may be unavailable or blocked)."
                    elif isinstance(epg_data, dict) and epg_data:
                        # Response exists but maybe empty
                        result["epg"]["details"] = (result["epg"]["details"] + " | short EPG endpoint responded but no listings found.").strip(" |")
        except Exception:
            pass

    return result


INDEX_HTML = r'''<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Xtream Codes Checker</title>
  <style>
    :root {
      --bg: #0b1020;
      --bg2: #121a33;
      --card: #151d38;
      --card2: #1a2445;
      --text: #e8ecf6;
      --muted: #9aa6c3;
      --accent: #5b8cff;
      --accent2: #7c5cff;
      --good: #2ecc71;
      --bad: #ff5c7a;
      --warn: #ffb020;
      --border: #26345f;
      --shadow: 0 10px 30px rgba(0,0,0,0.35);
      --radius: 16px;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Segoe UI", Tahoma, Geneva, Verdana, sans-serif;
      color: var(--text);
      background:
        radial-gradient(1200px 600px at 10% -10%, #223a7a 0%, transparent 60%),
        radial-gradient(900px 500px at 100% 0%, #3a1f6b 0%, transparent 55%),
        linear-gradient(180deg, var(--bg) 0%, #0a0f1d 100%);
      min-height: 100vh;
      padding: 32px 20px 48px;
    }
    .wrap { max-width: 1100px; margin: 0 auto; }
    header { margin-bottom: 28px; }
    .badge {
      display: inline-block;
      padding: 6px 12px;
      border-radius: 999px;
      background: rgba(91,140,255,0.15);
      color: #b9ccff;
      font-size: 12px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      border: 1px solid rgba(91,140,255,0.25);
      margin-bottom: 14px;
    }
    h1 {
      margin: 0 0 10px;
      font-size: clamp(28px, 4vw, 42px);
      line-height: 1.15;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .sub {
      margin: 0;
      color: var(--muted);
      font-size: 16px;
      max-width: 720px;
      line-height: 1.6;
    }
    .grid {
      display: grid;
      grid-template-columns: minmax(0, 420px) minmax(0, 1fr);
      gap: 22px;
      align-items: start;
    }
    @media (max-width: 920px) { .grid { grid-template-columns: 1fr; } }
    .card {
      background: linear-gradient(180deg, var(--card) 0%, #121936 100%);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
      padding: 24px;
    }
    .card h2 { margin: 0 0 18px; font-size: 18px; font-weight: 650; color: #f0f3fa; }
    label { display: block; font-size: 13px; color: #c9d4ea; margin-bottom: 8px; font-weight: 550; }
    .field { margin-bottom: 16px; }
    input {
      width: 100%; padding: 13px 14px; border-radius: 10px; border: 1px solid #31406f;
      background: #0f1630; color: var(--text); font-size: 14px; outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input::placeholder { color: #6f7da3; }
    input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(91,140,255,0.18); }
    .hint { margin-top: 8px; font-size: 12px; color: var(--muted); line-height: 1.5; }
    .actions { display: flex; gap: 12px; align-items: center; margin-top: 20px; flex-wrap: wrap; }
    button {
      appearance: none; border: 0; padding: 13px 20px; border-radius: 10px; font-size: 14px;
      font-weight: 650; cursor: pointer; color: white;
      background: linear-gradient(135deg, var(--accent) 0%, var(--accent2) 100%);
      box-shadow: 0 6px 18px rgba(91,140,255,0.3);
      transition: transform 0.08s ease, filter 0.15s ease, opacity 0.15s; min-width: 160px;
    }
    button:hover { filter: brightness(1.06); }
    button:active { transform: translateY(1px); }
    button:disabled { opacity: 0.65; cursor: not-allowed; transform: none; }
    .ghost { background: transparent; border: 1px solid #3a4a7a; box-shadow: none; color: #d5def2; min-width: auto; }
    .status-bar {
      display: flex; align-items: center; gap: 12px; padding: 14px 16px; border-radius: 12px;
      background: #101734; border: 1px solid #24305a; margin-bottom: 20px; min-height: 54px;
    }
    .dot { width: 12px; height: 12px; border-radius: 50%; background: #5a678a; flex: 0 0 auto; box-shadow: 0 0 0 4px rgba(90,103,138,0.15); }
    .dot.good { background: var(--good); box-shadow: 0 0 0 4px rgba(46,204,113,0.15); }
    .dot.bad { background: var(--bad); box-shadow: 0 0 0 4px rgba(255,92,122,0.15); }
    .dot.warn { background: var(--warn); box-shadow: 0 0 0 4px rgba(255,176,32,0.15); }
    .dot.loading { background: var(--accent); box-shadow: 0 0 0 4px rgba(91,140,255,0.15); animation: pulse 1s infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.35} }
    .status-text { font-size: 14px; color: #dbe3f7; line-height: 1.4; }
    .status-text.muted { color: var(--muted); }
    .stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; margin-bottom: 20px; }
    @media (max-width: 700px) { .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 420px) { .stats { grid-template-columns: 1fr; } }
    .stat { background: var(--card2); border: 1px solid #2a3763; border-radius: 12px; padding: 16px; min-width: 0; }
    .stat-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 8px; }
    .stat-value { font-size: 28px; font-weight: 700; color: #f3f6fd; line-height: 1.1; word-break: break-word; }
    .stat-value.small { font-size: 18px; font-weight: 650; line-height: 1.3; }
    .stat-value.good { color: #7ee2a8; }
    .stat-value.bad { color: #ff9ab0; }
    .stat-value.warn { color: #ffd27a; }
    .section-title { font-size: 13px; color: #c9d4ea; font-weight: 650; margin: 18px 0 10px; text-transform: uppercase; letter-spacing: 0.05em; }
    .details { background: #101734; border: 1px solid #24305a; border-radius: 12px; overflow: hidden; }
    .row { display: flex; justify-content: space-between; gap: 16px; padding: 12px 14px; border-bottom: 1px solid #1f2a52; font-size: 13px; }
    .row:last-child { border-bottom: 0; }
    .k { color: var(--muted); flex: 0 0 auto; }
    .v { color: #e6ebf7; text-align: right; word-break: break-word; }
    .v.good { color: #7ee2a8; } .v.bad { color: #ff9ab0; } .v.warn { color: #ffd27a; }
    .errors { margin-top: 16px; padding: 12px 14px; border-radius: 10px; background: rgba(255,176,32,0.08); border: 1px solid rgba(255,176,32,0.25); color: #ffe2a8; font-size: 13px; line-height: 1.6; display: none; white-space: pre-wrap; }
    .errors.show { display: block; }
    footer { margin-top: 22px; color: #7f8bb0; font-size: 12px; line-height: 1.7; }
    code { background: #0f1630; padding: 2px 6px; border-radius: 6px; border: 1px solid #26345f; color: #cdd8f3; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="badge">Xtream Codes Tool</div>
      <h1>Xtream Login Checker</h1>
      <p class="sub">Check whether Xtream Codes credentials are valid and see account details, channel/VOD/series counts, and EPG availability.</p>
    </header>

    <div class="grid">
      <div class="card">
        <h2>Connection details</h2>
        <form id="form">
          <div class="field">
            <label for="server">Server URL / Host</label>
            <input id="server" name="server" type="text" placeholder="http://example.com:8080" autocomplete="off" required />
            <div class="hint">Accepts a full URL or host:port. The scheme (<code>http://</code>) is added if missing.</div>
          </div>
          <div class="field">
            <label for="username">Username</label>
            <input id="username" name="username" type="text" placeholder="Username" autocomplete="off" required />
          </div>
          <div class="field">
            <label for="password">Password</label>
            <input id="password" name="password" type="password" placeholder="Password" autocomplete="off" required />
          </div>
          <div class="actions">
            <button id="submitBtn" type="submit">Check credentials</button>
            <button id="clearBtn" type="button" class="ghost">Clear</button>
          </div>
        </form>
        <footer>Runs locally. Your credentials are sent only to this local app and then to the Xtream server you entered for verification.</footer>
      </div>

      <div class="card">
        <h2>Results</h2>
        <div class="status-bar">
          <div id="statusDot" class="dot"></div>
          <div id="statusText" class="status-text muted">Enter credentials and click <strong>Check credentials</strong>.</div>
        </div>

        <div class="stats">
          <div class="stat"><div class="stat-label">Credentials</div><div id="statCreds" class="stat-value small">—</div></div>
          <div class="stat"><div class="stat-label">Live TV Channels</div><div id="statLive" class="stat-value">—</div></div>
          <div class="stat"><div class="stat-label">Movies (VOD)</div><div id="statVod" class="stat-value">—</div></div>
          <div class="stat"><div class="stat-label">Series</div><div id="statSeries" class="stat-value">—</div></div>
        </div>

        <div class="section-title">Account</div>
        <div class="details" id="accountDetails">
          <div class="row"><span class="k">Status</span><span class="v" id="accStatus">—</span></div>
          <div class="row"><span class="k">Username</span><span class="v" id="accUser">—</span></div>
          <div class="row"><span class="k">Expiry</span><span class="v" id="accExpiry">—</span></div>
          <div class="row"><span class="k">Trial</span><span class="v" id="accTrial">—</span></div>
          <div class="row"><span class="k">Active connections</span><span class="v" id="accActive">—</span></div>
          <div class="row"><span class="k">Max connections</span><span class="v" id="accMax">—</span></div>
          <div class="row"><span class="k">Created</span><span class="v" id="accCreated">—</span></div>
          <div class="row"><span class="k">Formats</span><span class="v" id="accFormats">—</span></div>
        </div>

        <div class="section-title">Server &amp; EPG</div>
        <div class="details">
          <div class="row"><span class="k">EPG</span><span class="v" id="epgStatus">—</span></div>
          <div class="row"><span class="k">EPG details</span><span class="v" id="epgDetails">—</span></div>
          <div class="row"><span class="k">Server URL</span><span class="v" id="srvUrl">—</span></div>
          <div class="row"><span class="k">Server port</span><span class="v" id="srvPort">—</span></div>
          <div class="row"><span class="k">Protocol</span><span class="v" id="srvProto">—</span></div>
          <div class="row"><span class="k">Timezone</span><span class="v" id="srvTz">—</span></div>
          <div class="row"><span class="k">Server time</span><span class="v" id="srvTime">—</span></div>
        </div>

        <div id="errors" class="errors"></div>
      </div>
    </div>
  </div>

  <script>
    const form = document.getElementById('form');
    const submitBtn = document.getElementById('submitBtn');
    const clearBtn = document.getElementById('clearBtn');
    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');
    const errorsBox = document.getElementById('errors');

    function setStatus(kind, text) {
      statusDot.className = 'dot ' + (kind || '');
      statusText.className = 'status-text' + (kind ? '' : ' muted');
      statusText.innerHTML = text;
    }
    function fmtDate(ts) {
      if (ts === null || ts === undefined || ts === '') return '—';
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) return String(ts);
      const d = new Date(n * 1000);
      if (isNaN(d.getTime())) return String(ts);
      return d.toLocaleString();
    }
    function show(v) {
      if (v === null || v === undefined || v === '') return '—';
      if (Array.isArray(v)) return v.length ? v.join(', ') : '—';
      return String(v);
    }
    function setText(id, value, cls) {
      const el = document.getElementById(id);
      el.textContent = show(value);
      el.className = 'v' + (cls ? ' ' + cls : '');
    }
    function setStat(id, value, cls) {
      const el = document.getElementById(id);
      el.textContent = value;
      el.className = 'stat-value' + (cls ? ' ' + cls : '');
    }
    function escapeHtml(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    }
    function resetResults() {
      setStatus('', 'Enter credentials and click <strong>Check credentials</strong>.');
      setStat('statCreds', '—', 'small'); setStat('statLive', '—', ''); setStat('statVod', '—', ''); setStat('statSeries', '—', '');
      ['accStatus','accUser','accExpiry','accTrial','accActive','accMax','accCreated','accFormats','epgStatus','epgDetails','srvUrl','srvPort','srvProto','srvTz','srvTime'].forEach(id => setText(id,'—'));
      errorsBox.textContent = ''; errorsBox.classList.remove('show');
    }
    function render(data) {
      const ok = !!data.ok;
      const acc = data.account || {};
      const srv = data.server_info || {};
      const counts = data.counts || {};
      const epg = data.epg || {};
      const errs = data.errors || [];

      if (ok) {
        setStatus('good', '<strong>Credentials are valid.</strong> Account information was retrieved successfully.');
        setStat('statCreds', 'Valid', 'small good');
      } else {
        const msg = errs.length ? errs[0] : 'Credentials were not accepted by the server.';
        setStatus('bad', '<strong>Invalid or inactive credentials.</strong> ' + escapeHtml(msg));
        setStat('statCreds', 'Invalid', 'small bad');
      }

      function countVal(n) { return (n === null || n === undefined) ? 'N/A' : Number(n).toLocaleString(); }
      setStat('statLive', countVal(counts.live), counts.live === null ? 'small warn' : '');
      setStat('statVod', countVal(counts.vod), counts.vod === null ? 'small warn' : '');
      setStat('statSeries', countVal(counts.series), counts.series === null ? 'small warn' : '');

      const status = (acc.status || '').toString();
      const sl = status.toLowerCase();
      let statusCls = '';
      if (sl === 'active') statusCls = 'good';
      else if (sl === 'expired' || sl === 'banned' || sl === 'disabled') statusCls = 'bad';
      else if (status) statusCls = 'warn';
      setText('accStatus', status || (ok ? 'Active (inferred)' : '—'), statusCls);
      setText('accUser', acc.username || '—');
      setText('accExpiry', fmtDate(acc.exp_date));
      const trial = acc.is_trial;
      let trialText = '—';
      if (trial === 1 || trial === '1' || trial === true) trialText = 'Yes';
      else if (trial === 0 || trial === '0' || trial === false) trialText = 'No';
      setText('accTrial', trialText, trialText === 'Yes' ? 'warn' : '');
      setText('accActive', acc.active_cons);
      setText('accMax', acc.max_connections);
      setText('accCreated', fmtDate(acc.created_at));
      setText('accFormats', acc.allowed_output_formats);

      setText('epgStatus', epg.available ? 'Available' : 'Not detected', epg.available ? 'good' : 'warn');
      setText('epgDetails', epg.details || '—');

      const proto = srv.server_protocol || (data.base_url || '').split(':')[0] || '—';
      let host = srv.url || '—';
      try { if (!srv.url && data.base_url) host = new URL(data.base_url).hostname; } catch(e) {}
      setText('srvUrl', host);
      let port = srv.port || srv.https_port || '—';
      try { if (!srv.port && !srv.https_port && data.base_url) { const u = new URL(data.base_url); port = u.port || (u.protocol === 'https:' ? '443' : '80'); } } catch(e) {}
      setText('srvPort', port);
      setText('srvProto', proto);
      setText('srvTz', srv.timezone);
      setText('srvTime', srv.time_now);

      if (errs.length > 0) { errorsBox.textContent = 'Notes / warnings:\n- ' + errs.join('\n- '); errorsBox.classList.add('show'); }
      else { errorsBox.textContent = ''; errorsBox.classList.remove('show'); }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const server = document.getElementById('server').value.trim();
      const username = document.getElementById('username').value.trim();
      const password = document.getElementById('password').value;
      if (!server || !username || !password) return;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Checking...';
      setStatus('loading', 'Connecting to server and checking credentials...');
      errorsBox.classList.remove('show');
      try {
        const res = await fetch('/api/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ server, username, password })
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const msg = (data && (data.error || data.message)) || ('Request failed (HTTP ' + res.status + ')');
          setStatus('bad', '<strong>Check failed.</strong> ' + escapeHtml(msg));
          setStat('statCreds', 'Error', 'small bad');
          errorsBox.textContent = msg; errorsBox.classList.add('show');
          return;
        }
        render(data);
      } catch (err) {
        setStatus('bad', '<strong>Request failed.</strong> ' + escapeHtml(err && err.message ? err.message : String(err)));
        setStat('statCreds', 'Error', 'small bad');
        errorsBox.textContent = 'Could not reach the local checker app. Make sure app.py is running.';
        errorsBox.classList.add('show');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Check credentials';
      }
    });

    clearBtn.addEventListener('click', () => { form.reset(); resetResults(); document.getElementById('server').focus(); });
  </script>
</body>
</html>'''


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, content_type, body: bytes):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, "application/json; charset=utf-8", body)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/" or parsed.path == "/index.html":
            self._send(200, "text/html; charset=utf-8", INDEX_HTML.encode("utf-8"))
            return
        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True})
            return
        self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path != "/api/check":
            self._send_json(404, {"error": "Not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            payload = json.loads(raw.decode("utf-8") or "{}")
        except Exception:
            self._send_json(400, {"error": "Invalid JSON body."})
            return

        server = (payload.get("server") or "").strip()
        username = (payload.get("username") or "").strip()
        password = (payload.get("password") or "").strip()
        if not server or not username or not password:
            self._send_json(400, {"error": "Server URL, username, and password are required."})
            return

        try:
            result = check_xtream(server, username, password)
            self._send_json(200, result)
        except ValueError as e:
            self._send_json(400, {"error": str(e)})
        except Exception as e:
            traceback.print_exc()
            self._send_json(500, {"error": f"Unexpected error: {e}"})

    def log_message(self, fmt, *args):
        # Keep console output clean and readable
        sys.stdout.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))


def run():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Xtream Checker running at http://{HOST}:{PORT}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping...")
    finally:
        server.server_close()


if __name__ == "__main__":
    run()
