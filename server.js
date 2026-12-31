const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");

const app = express();
const PORT = process.env.PORT || 3000;
const APP_VERSION = "2026-12-31.6";

// Optional: allow self-signed TLS certificates on XC panels
if (process.env.ALLOW_SELF_SIGNED === "1" || process.env.ALLOW_SELF_SIGNED === "true") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  console.warn("ALLOW_SELF_SIGNED enabled: TLS certificate verification is disabled.");
}

app.use(express.json({ limit: "1mb" }));

// In-memory session store: sessionId -> { base, username, password, allowedHosts: Set }
const sessions = new Map();

function normalizeBaseUrl(raw) {
  let url = String(raw || "").trim();
  if (!url) throw new Error("Server URL is required.");
  if (!/^https?:\/\//i.test(url)) url = "http://" + url;
  const u = new URL(url);
  let p = u.pathname.replace(/\/+$/, "");
  for (const suffix of ["/player_api.php", "/xmltv.php", "/get.php"]) {
    if (p.toLowerCase().endsWith(suffix)) {
      p = p.slice(0, -suffix.length);
      break;
    }
  }
  return `${u.protocol}//${u.host}${p}`.replace(/\/+$/, "");
}

function parseCookies(str) {
  const out = {};
  String(str || "").split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function getSession(req) {
  const header = req.headers["x-session-id"];
  const cookie = parseCookies(req.headers.cookie || "")["xc_session"];
  const querySid = req.query && req.query.sid;
  const id = header || cookie || querySid;
  if (id && sessions.has(id)) return { id, ...sessions.get(id) };

  // Header-based auth: survives container restarts and proxies that strip cookies.
  const hServer = req.headers["x-xc-server"];
  const hUser = req.headers["x-xc-username"];
  const hPass = req.headers["x-xc-password"];
  if (hServer && hUser && hPass) {
    try {
      const base = normalizeBaseUrl(String(hServer));
      const username = String(hUser);
      const password = String(hPass);
      const key = "hdr_" + crypto.createHash("sha256").update(`${base}\0${username}\0${password}`).digest("hex");
      if (!sessions.has(key)) {
        sessions.set(key, { base, username, password, allowedHosts: new Set([new URL(base).host]), createdAt: Date.now() });
      }
      return { id: key, ...sessions.get(key) };
    } catch {
      return null;
    }
  }
  return null;
}

async function fetchUpstream(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout || 20000);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "XCWebPlayer/1.0", Accept: "*/*", ...(options.headers || {}) },
      redirect: "follow",
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchUpstreamRaw(url, options = {}) {
  // Only set a timeout for receiving response headers; clear it so streaming bodies are never cut off.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout || 30000);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "XCWebPlayer/1.0", Accept: "*/*", ...(options.headers || {}) },
      redirect: "follow",
    });
  } finally {
    clearTimeout(timeout);
  }
}

function safeJsonParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function buildStreamUrl(session, type, ref, query = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    // Never leak our own routing/session parameters to the XC panel
    if (["u", "session", "sid", "type", "id", "ext"].includes(k) || Array.isArray(v)) continue;
    qs.set(k, String(v));
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const segment = encodeURIComponent(String(ref || "")).replace(/\./g, ".");
  switch (type) {
    case "live":
      return `${session.base}/live/${encodeURIComponent(session.username)}/${encodeURIComponent(session.password)}/${segment}${suffix}`;
    case "movie":
      return `${session.base}/movie/${encodeURIComponent(session.username)}/${encodeURIComponent(session.password)}/${segment}${suffix}`;
    case "series":
      return `${session.base}/series/${encodeURIComponent(session.username)}/${encodeURIComponent(session.password)}/${segment}${suffix}`;
    default:
      return null;
  }
}

const PASS_HEADERS = [
  "content-type", "content-length", "accept-ranges", "content-range",
  "cache-control", "last-modified", "etag",
];

function passResponseHeaders(upstream, res) {
  for (const h of PASS_HEADERS) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
}

const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MEDIA_PROFILES = ["browser-referer", "cdn-referer", "browser-referer-norigin", "browser-only", "xc-agent", "minimal"];

function captureCookies(headers, session) {
  let raw = [];
  try {
    raw = headers.getSetCookie ? headers.getSetCookie()
      : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
  } catch {}
  if (!raw.length) return;
  const jar = new Map((session.cdnCookies || []).map((c) => [c.split("=")[0].trim(), c]));
  for (const item of raw) {
    const pair = String(item).split(";")[0].trim();
    if (!pair) continue;
    const name = pair.split("=")[0].trim();
    if (/^expires=$/i.test(name) || !pair.includes("=")) jar.delete(name);
    else jar.set(name, pair);
  }
  session.cdnCookies = [...jar.values()];
}

function mediaRequestHeaders(req, session, profileName, withRange = true, targetUrl = "") {
  const incomingUa = (req && req.headers && req.headers["user-agent"]) || "";
  // Some proxies/clients send a non-browser UA; use a real browser UA for media fetches.
  const ua = /Mozilla\/5\.0/i.test(incomingUa) ? incomingUa : CHROME_UA;
  const base = session.base;
  let cdnOrigin = base;
  try { cdnOrigin = new URL(targetUrl).origin; } catch {}
  const cookie = (session.cdnCookies || []).join("; ");
  let headers;
  switch (profileName) {
    case "cdn-referer":
      headers = { "User-Agent": ua, Accept: "*/*", Referer: `${cdnOrigin}/` };
      break;
    case "browser-referer-norigin":
      headers = { "User-Agent": ua, Accept: "*/*", Referer: `${base}/` };
      break;
    case "browser-only":
      headers = { "User-Agent": ua, Accept: "*/*" };
      break;
    case "xc-agent":
      headers = { "User-Agent": "XCWebPlayer/1.0", Accept: "*/*", Referer: `${base}/` };
      break;
    case "minimal":
      headers = { "User-Agent": ua, Accept: "*/*", Connection: "close" };
      break;
    case "browser-referer":
    default:
      headers = { "User-Agent": ua, Accept: "*/*", Referer: `${base}/`, Origin: base };
  }
  if (cookie) headers["Cookie"] = cookie;
  if (withRange && req && req.headers && req.headers.range) headers["Range"] = req.headers.range;
  return headers;
}

// Try browser-like headers first; if the panel rejects with 401/403, rotate header
// profiles (and drop Range) and remember the first profile that worked for this session.
async function fetchMedia(url, req, session, options = {}) {
  // Once a profile works, stick to it (with two fallbacks) instead of hammering
  // the upstream with a full rotation on every segment.
  const order = session.mediaProfile
    ? [session.mediaProfile, ...MEDIA_PROFILES.filter((p) => p !== session.mediaProfile).slice(0, 2)]
    : MEDIA_PROFILES;
  const attempts = [];
  let lastStatus = 502;
  const timeout = options.timeout || 30000;
  for (const profile of order) {
    const variants = [{ profile, withRange: true }];
    if (req && req.headers && req.headers.range) variants.push({ profile: profile + "+no-range", actual: profile, withRange: false });
    for (const v of variants) {
      const headers = mediaRequestHeaders(req, session, v.actual || v.profile, v.withRange, url);
      const upstream = await fetchUpstreamRaw(url, { headers, timeout });
      captureCookies(upstream.headers, session);
      if (upstream.ok) {
        session.mediaProfile = v.actual || v.profile;
        return upstream;
      }
      lastStatus = upstream.status;
      attempts.push({ profile: v.profile, status: upstream.status, contentType: upstream.headers.get("content-type") || "" });
      try { await upstream.body?.cancel(); } catch {}
      if (upstream.status !== 401 && upstream.status !== 403) {
        const err = new Error(`Upstream media HTTP ${upstream.status}`);
        err.upstreamStatus = upstream.status;
        err.attempts = attempts;
        throw err;
      }
    }
  }
  session.mediaProfile = null; // force full profile rotation on next attempt
  const err = new Error(`Upstream media HTTP ${lastStatus}`);
  err.upstreamStatus = lastStatus;
  err.attempts = attempts;
  throw err;
}

function responseHeaderSummary(headers) {
  const names = ["server", "via", "cf-ray", "x-powered-by", "x-cache", "content-length", "content-type", "cache-control", "set-cookie", "www-authenticate"];
  const out = {};
  for (const n of names) {
    const v = headers.get(n);
    if (!v) continue;
    out[n] = n === "set-cookie"
      ? (headers.getSetCookie ? headers.getSetCookie().map((c) => c.split(";")[0].split("=")[0] + "=***") : "present")
      : v;
  }
  return out;
}

function redactUrl(url) {
  try {
    const u = new URL(url);
    // XC stream URLs embed credentials in path segments: /live/user/pass/...
    u.pathname = u.pathname.replace(/(\/(?:live|movie|series)\/)[^/]+\/[^/]+\//, "$1***:***/");
    return u.toString();
  } catch {
    return String(url);
  }
}

async function sendUpstreamBody(upstream, res) {
  if (!upstream.body) {
    const buf = Buffer.from(await upstream.arrayBuffer());
    return res.send(buf);
  }
  Readable.fromWeb(upstream.body).pipe(res);
}

// Rewrite all playlist URIs to go through /api/seg so relative/absolute segments work.
function rewriteM3u8(text, upstreamUrl, session) {
  const lines = String(text).split(/\r?\n/);
  const out = [];
  for (let line of lines) {
    if (line.startsWith("#")) {
      line = line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${toProxyUrl(uri, upstreamUrl, session)}"`);
      out.push(line);
    } else if (line.trim() === "") {
      out.push(line);
    } else {
      out.push(toProxyUrl(line.trim(), upstreamUrl, session));
    }
  }
  return out.join("\n");
}

function toProxyUrl(uri, upstreamUrl, session) {
  try {
    const abs = new URL(uri, upstreamUrl);
    if (!/^https?:$/i.test(abs.protocol)) return uri;
    if (session && session.allowedHosts) session.allowedHosts.add(abs.host);
    const sid = session && session.id ? `&sid=${encodeURIComponent(session.id)}` : "";
    return `/api/seg?u=${encodeURIComponent(abs.toString())}${sid}`;
  } catch {
    return uri;
  }
}

async function sendM3u8(upstream, upstreamUrl, session, res) {
  const text = await upstream.text();
  const rewritten = rewriteM3u8(text, upstreamUrl, session);
  res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
  res.removeHeader("Content-Length");
  res.removeHeader("Content-Range");
  return res.send(rewritten);
}

function looksLikeM3u8(chunk, contentType, ref) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("m3u8")) return true;
  const head = Buffer.isBuffer(chunk) ? chunk.subarray(0, 64).toString("utf8").replace(/^\uFEFF/, "").trim() : "";
  if (/^#EXTM3U/i.test(head)) return true;
  if (/\.m3u8(\?|$)/i.test(String(ref || "")) && ct.includes("javascript")) return false;
  return false;
}

function looksLikeTs(chunk, contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mp2t") || ct.includes("mpeg-ts") || ct.includes("mpegts")) return true;
  if (Buffer.isBuffer(chunk) && chunk.length >= 376 && chunk[0] === 0x47 && chunk[188] === 0x47) return true;
  return false;
}

// --- API routes ---

app.post("/api/login", async (req, res) => {
  try {
    const { server, username, password } = req.body || {};
    const base = normalizeBaseUrl(server);
    const user = String(username || "").trim();
    const pass = String(password || "").trim();
    if (!user || !pass) return res.status(400).json({ error: "Username and password are required." });

    const url = `${base}/player_api.php?username=${encodeURIComponent(user)}&password=${encodeURIComponent(pass)}`;
    let upstream;
    try {
      upstream = await fetchUpstream(url, { timeout: 15000 });
    } catch (e) {
      return res.status(502).json({ error: `Could not reach server: ${e.message}` });
    }
    const text = await upstream.text();
    const data = safeJsonParse(text);
    if (!data || typeof data !== "object") {
      return res.status(502).json({ error: "Server did not return a valid XC API response." });
    }
    const userInfo = data.user_info || {};
    const auth = userInfo.auth;
    const status = String(userInfo.status || "").toLowerCase();
    const isOk = auth === 1 || auth === "1" || auth === true || status === "active";
    if (!isOk) {
      return res.status(401).json({ error: "Login failed. Check your credentials." });
    }

    const sessionId = crypto.randomBytes(24).toString("hex");
    sessions.set(sessionId, { base, username: user, password: pass, allowedHosts: new Set([new URL(base).host]), createdAt: Date.now() });

    res.setHeader("Set-Cookie", `xc_session=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
    return res.json({
      ok: true,
      version: APP_VERSION,
      sessionId,
      account: {
        username: userInfo.username || user,
        status: userInfo.status || "Active",
        exp_date: userInfo.exp_date || null,
        is_trial: userInfo.is_trial || "0",
        max_connections: userInfo.max_connections || null,
        active_cons: userInfo.active_cons || null,
      },
      base,
    });
  } catch (e) {
    return res.status(400).json({ error: e.message || "Login error" });
  }
});

app.post("/api/logout", (req, res) => {
  const s = getSession(req);
  if (s) sessions.delete(s.id);
  res.setHeader("Set-Cookie", "xc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/session", (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  return res.json({ ok: true, sessionId: s.id, version: APP_VERSION, base: s.base, username: s.username });
});

app.get("/api/health", (_req, res) => res.json({ ok: true, version: APP_VERSION }));

// Unauthenticated diagnostics: reports which auth signals reach the server (no secrets).
app.get("/api/debug-auth", (req, res) => {
  const cookie = parseCookies(req.headers.cookie || "")["xc_session"];
  const s = getSession(req);
  let source = null;
  if (s) {
    if (cookie && s.id === cookie) source = "cookie";
    else if (req.headers["x-session-id"] === s.id) source = "session-header";
    else if (req.query && req.query.sid === s.id) source = "query-sid";
    else source = "credentials-headers";
  }
  res.json({
    ok: true,
    version: APP_VERSION,
    authenticated: Boolean(s),
    source,
    sees: {
      cookie: Boolean(cookie),
      sessionIdHeader: Boolean(req.headers["x-session-id"]),
      sidQuery: Boolean(req.query && req.query.sid),
      xcServerHeader: Boolean(req.headers["x-xc-server"]),
      xcUsernameHeader: Boolean(req.headers["x-xc-username"]),
      xcPasswordHeader: Boolean(req.headers["x-xc-password"]),
    },
  });
});

app.get("/api/player_api.php", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const params = new URLSearchParams(req.query);
  params.set("username", s.username);
  params.set("password", s.password);
  const url = `${s.base}/player_api.php?${params.toString()}`;
  try {
    const upstream = await fetchUpstream(url, { timeout: 30000 });
    const text = await upstream.text();
    const parsed = safeJsonParse(text);
    if (parsed === null) {
      return res.status(502).json({ error: "Upstream returned non-JSON response", snippet: text.slice(0, 300) });
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.send(text);
  } catch (e) {
    return res.status(502).json({ error: `Upstream request failed: ${e.message}` });
  }
});

app.get("/api/xmltv.php", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const params = new URLSearchParams(req.query);
  params.set("username", s.username);
  params.set("password", s.password);
  const url = `${s.base}/xmltv.php?${params.toString()}`;
  try {
    const upstream = await fetchUpstream(url, { timeout: 30000 });
    const body = await upstream.text();
    if (body.length > 5 * 1024 * 1024) {
      return res.status(413).json({ error: "EPG too large to proxy. Use the short EPG view." });
    }
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/xml");
    return res.send(body);
  } catch (e) {
    return res.status(502).json({ error: `EPG request failed: ${e.message}` });
  }
});

// Verify that the first URI in an HLS playlist is actually fetchable through our proxy.
async function checkHlsSegment(playlistUrl, req, s) {
  try {
    const upstream = await fetchMedia(playlistUrl, req, s, { timeout: 12000 });
    const text = await upstream.text();
    if (!looksLikeM3u8(Buffer.from(text.slice(0, 128)), upstream.headers.get("content-type") || "", playlistUrl)) {
      return { ok: false, reason: "Playlist response was not HLS" };
    }
    const rawUri = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (!rawUri) return { ok: true };
    let segUrl;
    try { segUrl = new URL(rawUri, playlistUrl).toString(); } catch { return { ok: false, reason: "Invalid segment URL" }; }
    const seg = await fetchMedia(segUrl, req, s, { timeout: 12000 });
    const ct = seg.headers.get("content-type") || "";
    try { await seg.body?.cancel(); } catch {}
    return { ok: seg.ok, status: seg.status, contentType: ct };
  } catch (e) {
    return { ok: false, status: e.upstreamStatus, reason: e.message };
  }
}

// Probe a stream to figure out which format the panel actually serves (HLS vs raw TS vs MP4).
app.get("/api/probe", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type = "live", id, ext } = req.query;
  const streamId = String(id || "").trim();
  if (!streamId || !["live", "movie", "series"].includes(type)) {
    return res.status(400).json({ error: "Invalid probe parameters" });
  }

  const candidates = ext
    ? [String(ext).replace(/[^a-zA-Z0-9]/g, "")]
    : type === "live" ? ["m3u8", "ts"] : ["mp4", "m3u8", "ts", "mkv"];

  const results = [];
  let chosen = null;
  const probeAll = type === "live" && !ext;
  for (const candidate of candidates) {
    const url = buildStreamUrl(s, type, `${streamId}.${candidate}`, req.query);
    try {
      let upstream;
      try {
        upstream = await fetchMedia(url, { headers: { range: "bytes=0-8191" } }, s, { timeout: 12000 });
      } catch (e) {
        if (e.upstreamStatus !== 416) throw e;
        upstream = await fetchMedia(url, {}, s, { timeout: 12000 });
      }
      let head = Buffer.alloc(0);
      if (upstream.body && upstream.body.getReader) {
        const reader = upstream.body.getReader();
        const readPromise = reader.read();
        const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve({ value: undefined, timedOut: true }), 8000));
        const { value, timedOut } = await Promise.race([readPromise, timeoutPromise]);
        if (timedOut) {
          try { await reader.cancel(); } catch {}
          results.push({ ext: candidate, error: "Timed out waiting for stream data", format: "error" });
          continue;
        }
        if (value) head = Buffer.from(value);
        try { await reader.cancel(); } catch {}
      } else {
        head = Buffer.from(await Promise.race([
          upstream.arrayBuffer(),
          new Promise((resolve) => setTimeout(() => resolve(new ArrayBuffer(0)), 8000)),
        ]));
      }
      const ct = upstream.headers.get("content-type") || "";
      const isM3u8 = looksLikeM3u8(head, ct, candidate);
      const isTs = looksLikeTs(head, ct);
      const result = {
        ext: candidate,
        status: upstream.status,
        contentType: ct,
        format: isM3u8 ? "m3u8" : isTs ? "ts" : (upstream.ok ? "binary" : "error"),
        head: head.length ? head.subarray(0, 32).toString("utf8").replace(/[^\x20-\x7E]/g, ".") : "",
      };
      if (probeAll && isM3u8) result.hlsSegment = await checkHlsSegment(url, {}, s);
      results.push(result);
      if (!probeAll && upstream.ok && (isM3u8 || isTs || ct.includes("video") || ct.includes("octet-stream"))) {
        chosen = result;
        break;
      }
    } catch (e) {
      results.push({ ext: candidate, status: e.upstreamStatus, error: e.message, format: "error" });
    }
  }
  if (probeAll) {
    const playable = results.filter((r) => r.status === 200 && ["m3u8", "ts", "binary"].includes(r.format));
    chosen =
      playable.find((r) => r.format === "m3u8" && r.hlsSegment && r.hlsSegment.ok) ||
      playable.find((r) => r.format === "ts") ||
      playable.find((r) => r.format === "m3u8") ||
      playable[0] ||
      null;
  }
  return res.json({ ok: true, version: APP_VERSION, chosen, results });
});

// Deep HLS diagnostic: inspects the playlist, the first segment URL, and header variants.
app.get("/api/diagnose-hls", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type = "live", id } = req.query;
  const streamId = String(id || "").trim();
  if (!streamId || !["live", "movie", "series"].includes(type)) {
    return res.status(400).json({ error: "Invalid parameters" });
  }
  const upstreamUrl = buildStreamUrl(s, type, `${streamId}.m3u8`, req.query);
  const out = {
    version: APP_VERSION,
    upstreamUrl: redactUrl(upstreamUrl),
    playlistStatus: null,
    playlistContentType: "",
    playlistHeaders: {},
    playlistLines: [],
    firstUri: null,
    variants: [],
    proxyCheck: null,
    segmentStatus: null,
    segmentContentType: "",
    segmentHead: "",
    segmentBytes: 0,
  };
  try {
    const upstream = await fetchMedia(upstreamUrl, req, s, { timeout: 15000 });
    out.playlistStatus = upstream.status;
    out.playlistContentType = upstream.headers.get("content-type") || "";
    out.playlistHeaders = responseHeaderSummary(upstream.headers);
    out.playlistProfile = s.mediaProfile || MEDIA_PROFILES[0];
    const text = await upstream.text();
    const rewritten = rewriteM3u8(text, upstreamUrl, s);
    out.playlistLines = rewritten.split(/\r?\n/).filter(Boolean).slice(0, 12).map(redactUrl);

    const rawUri = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    const uriLine = rewritten.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (rawUri && uriLine) {
      let segUrl;
      try { segUrl = new URL(rawUri, upstreamUrl).toString(); } catch { segUrl = rawUri; }
      out.firstUri = redactUrl(segUrl);
      out.firstUriIsAbsolute = /^https?:\/\//i.test(rawUri);

      const variants = [
        { profile: s.mediaProfile || MEDIA_PROFILES[0], range: false },
        { profile: s.mediaProfile || MEDIA_PROFILES[0], range: true },
        ...MEDIA_PROFILES.map((p) => ({ profile: p, range: false })),
      ];
      const seen = new Set();
      for (const v of variants) {
        const key = `${v.profile}|${v.range}`;
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const headers = mediaRequestHeaders(req, s, v.profile, v.range, segUrl);
          if (v.range && !headers.Range) headers.Range = "bytes=0-4095";
          const r = await fetchUpstreamRaw(segUrl, { headers, timeout: 12000 });
          captureCookies(r.headers, s);
          let buf = Buffer.alloc(0);
          if (r.body && r.body.getReader) {
            const reader = r.body.getReader();
            const res = await Promise.race([
              reader.read(),
              new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 5000)),
            ]);
            if (res.timedOut) buf = Buffer.from("TIMEOUT");
            else if (res.value) buf = Buffer.from(res.value);
            try { await reader.cancel(); } catch {}
          } else {
            buf = Buffer.from(await r.arrayBuffer());
          }
          out.variants.push({
            profile: v.profile,
            range: v.range,
            status: r.status,
            contentType: r.headers.get("content-type") || "",
            responseHeaders: responseHeaderSummary(r.headers),
            bytes: buf.length,
            head: buf.subarray(0, 48).toString("utf8").replace(/[^\x20-\x7E]/g, "."),
          });
          if (r.ok && out.segmentStatus === null) {
            out.segmentStatus = r.status;
            out.segmentContentType = r.headers.get("content-type") || "";
            out.segmentHead = buf.subarray(0, 64).toString("utf8").replace(/[^\x20-\x7E]/g, ".");
            out.segmentBytes = buf.length;
            s.mediaProfile = v.profile;
            out.recommendedProfile = v.profile;
          }
        } catch (e) {
          out.variants.push({ profile: v.profile, range: v.range, status: 0, error: e.message });
        }
      }
      if (out.segmentStatus === null && out.variants.length) {
        const v = out.variants[0];
        out.segmentStatus = v.status;
        out.segmentContentType = v.contentType || "";
        out.segmentHead = v.head || "";
        out.segmentBytes = v.bytes || 0;
      }

      // Also verify our own /api/seg proxy path end-to-end.
      try {
        const pr = await fetchUpstreamRaw(`http://127.0.0.1:${PORT}${uriLine}`, { timeout: 12000 });
        let buf = Buffer.alloc(0);
        if (pr.body && pr.body.getReader) {
          const reader = pr.body.getReader();
          const res = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 5000))]);
          if (res.timedOut) buf = Buffer.from("TIMEOUT");
          else if (res.value) buf = Buffer.from(res.value);
          try { await reader.cancel(); } catch {}
        }
        out.proxyCheck = { status: pr.status, contentType: pr.headers.get("content-type") || "", bytes: buf.length, head: buf.subarray(0, 48).toString("utf8").replace(/[^\x20-\x7E]/g, ".") };
      } catch (e) {
        out.proxyCheck = { status: 0, error: e.message };
      }
    }

    // Also check raw .ts through our own proxy (important when HLS segments are CDN-blocked).
    if (type === "live") {
      try {
        const tsUrl = `http://127.0.0.1:${PORT}/api/stream/live/${encodeURIComponent(streamId)}.ts?sid=${encodeURIComponent(s.id)}`;
        const tr = await fetchUpstreamRaw(tsUrl, { timeout: 12000 });
        let buf = Buffer.alloc(0);
        if (tr.body && tr.body.getReader) {
          const reader = tr.body.getReader();
          const rr = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 5000))]);
          if (rr.timedOut) buf = Buffer.from("TIMEOUT");
          else if (rr.value) buf = Buffer.from(rr.value);
          try { await reader.cancel(); } catch {}
        }
        out.tsProxyCheck = { status: tr.status, contentType: tr.headers.get("content-type") || "", bytes: buf.length, head: buf.subarray(0, 48).toString("utf8").replace(/[^\x20-\x7E]/g, ".") };
      } catch (e) {
        out.tsProxyCheck = { status: 0, error: e.message };
      }
    }
  } catch (e) {
    out.error = e.message;
  }
  return res.json(out);
});

// Proxy actual stream playlists / segments / media.
app.get("/api/stream/:type/:streamRef", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type, streamRef } = req.params;
  if (!["live", "movie", "series"].includes(type)) return res.status(400).json({ error: "Invalid type" });
  const safeRef = String(streamRef || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeRef) return res.status(400).json({ error: "Invalid stream ref" });

  const upstreamUrl = buildStreamUrl(s, type, safeRef, req.query);
  try {
    // For live streams, avoid forwarding browser Range to prevent upstream 403/416 quirks
    // on continuous TS/HLS feeds. VOD keeps Range for seeking.
    const mediaReq = (type === "live") ? { headers: {} } : req;
    const upstream = await fetchMedia(upstreamUrl, mediaReq, s, { timeout: 30000 });
    res.status(upstream.status);
    passResponseHeaders(upstream, res);
    res.setHeader("X-XC-Proxy", "1");
    res.setHeader("Accept-Ranges", "none");

    const ct = upstream.headers.get("content-type") || "";
    const maybePlaylist = /\.m3u8$/i.test(safeRef) || ct.toLowerCase().includes("mpegurl") || ct.toLowerCase().includes("m3u8");
    const maybeLiveBinary = type === "live" || looksLikeTs(Buffer.alloc(0), ct) || /octet-stream|video\/mp2t|mpegts/i.test(ct);

    if (upstream.ok && (maybePlaylist || maybeLiveBinary)) {
      // Never buffer an entire stream: inspect only the first chunk, then either rewrite
      // a playlist (bounded) or pipe the live binary stream straight through.
      const reader = upstream.body && upstream.body.getReader ? upstream.body.getReader() : null;
      let first = Buffer.alloc(0);
      if (reader) {
        const { value } = await reader.read();
        if (value) first = Buffer.from(value);
      } else {
        first = Buffer.from(await upstream.arrayBuffer());
      }

      if (looksLikeM3u8(first.subarray(0, 128), ct, safeRef)) {
        let rest = Buffer.alloc(0);
        if (reader) {
          // Playlists are small; cap at 2MB.
          const chunks = [];
          let total = first.length;
          while (total < 2 * 1024 * 1024) {
            const { value, done } = await reader.read();
            if (done) break;
            const b = Buffer.from(value);
            chunks.push(b);
            total += b.length;
          }
          rest = Buffer.concat(chunks);
          try { await reader.cancel(); } catch {}
        }
        return sendM3u8({ text: async () => Buffer.concat([first, rest]).toString("utf8"), headers: upstream.headers }, upstreamUrl, s, res);
      }

      // Not a playlist (e.g. panel returns raw MPEG-TS for .m3u8). Stream it without buffering.
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Range");
      res.status(200);
      res.setHeader("Content-Type", looksLikeTs(first.subarray(0, 400), ct) ? "video/mp2t" : (ct || "application/octet-stream"));
      res.setHeader("Cache-Control", "no-store");
      if (reader) {
        const combined = Readable.from((async function* () {
          if (first.length) yield first;
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            yield Buffer.from(value);
          }
        })());
        return combined.pipe(res);
      }
      return res.send(first);
    }

    return sendUpstreamBody(upstream, res);
  } catch (e) {
    if (!res.headersSent) return res.status(e.upstreamStatus || 502).json({ error: `Stream proxy failed: ${e.message}` });
    try { res.end(); } catch {}
  }
});

// Proxy playlist segments referenced by a playlist from the panel's host.
app.get("/api/seg", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const raw = String(req.query.u || "");
  if (!raw) return res.status(400).send("Missing u");
  let target;
  try { target = new URL(raw); } catch { return res.status(400).send("Bad url"); }
  if (!/^https?:$/i.test(target.protocol)) return res.status(403).send("Forbidden protocol");
  if (!s.allowedHosts.has(target.host)) {
    return res.status(403).send("Forbidden host");
  }
  try {
    const upstream = await fetchMedia(target.toString(), req, s, { timeout: 30000 });
    res.status(upstream.status);
    passResponseHeaders(upstream, res);
    const ct = upstream.headers.get("content-type") || "";
    const maybePlaylist = /\.m3u8(\?|$)/i.test(target.pathname) || ct.toLowerCase().includes("mpegurl") || ct.toLowerCase().includes("m3u8");
    if (upstream.ok && maybePlaylist) {
      const reader = upstream.body && upstream.body.getReader ? upstream.body.getReader() : null;
      let first = Buffer.alloc(0);
      if (reader) {
        const { value } = await reader.read();
        if (value) first = Buffer.from(value);
      } else {
        first = Buffer.from(await upstream.arrayBuffer());
      }
      if (looksLikeM3u8(first.subarray(0, 128), ct, target.pathname)) {
        let rest = Buffer.alloc(0);
        if (reader) {
          const chunks = [];
          let total = first.length;
          while (total < 2 * 1024 * 1024) {
            const { value, done } = await reader.read();
            if (done) break;
            const b = Buffer.from(value);
            chunks.push(b);
            total += b.length;
          }
          rest = Buffer.concat(chunks);
          try { await reader.cancel(); } catch {}
        }
        return sendM3u8({ text: async () => Buffer.concat([first, rest]).toString("utf8"), headers: upstream.headers }, target.toString(), s, res);
      }
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Range");
      res.status(200);
      res.setHeader("Content-Type", looksLikeTs(first.subarray(0, 400), ct) ? "video/mp2t" : (ct || "application/octet-stream"));
      res.setHeader("Accept-Ranges", "none");
      res.setHeader("Cache-Control", "no-store");
      if (reader) {
        return Readable.from((async function* () {
          if (first.length) yield first;
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            yield Buffer.from(value);
          }
        })()).pipe(res);
      }
      return res.send(first);
    }
    return sendUpstreamBody(upstream, res);
  } catch (e) {
    if (!res.headersSent) return res.status(e.upstreamStatus || 502).send(`Segment fetch failed: ${e.message}`);
    else try { res.end(); } catch {}
  }
});

// Serve static frontend
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  maxAge: 0, // avoid stale UI after Portainer redeploys
  index: "index.html",
}));

app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found" });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`XC Web Player running on http://0.0.0.0:${PORT}`);
});
