const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: "1mb" }));

// In-memory session store: sessionId -> { base, username, password }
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

function getSession(req) {
  const header = req.headers["x-session-id"];
  const cookie = parseCookies(req.headers.cookie || "")["xc_session"];
  const id = header || cookie;
  if (!id || !sessions.has(id)) return null;
  return { id, ...sessions.get(id) };
}

function parseCookies(str) {
  const out = {};
  str.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

async function fetchUpstream(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout || 20000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "XCWebPlayer/1.0",
        "Accept": "*/*",
      },
    });
    return res;
  } finally {
    clearTimeout(timeout);
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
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
      return res.status(401).json({ error: "Login failed. Check your credentials.", details: { auth, status } });
    }

    const sessionId = crypto.randomBytes(24).toString("hex");
    sessions.set(sessionId, { base, username: user, password: pass, createdAt: Date.now() });

    res.setHeader("Set-Cookie", `xc_session=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
    return res.json({
      ok: true,
      sessionId,
      account: {
        username: userInfo.username || user,
        status: userInfo.status || "Active",
        exp_date: userInfo.exp_date || null,
        is_trial: userInfo.is_trial || "0",
        max_connections: userInfo.max_connections || null,
        active_cons: userInfo.active_cons || null,
        created_at: userInfo.created_at || null,
      },
      server_info: {
        url: data.server_info?.url || new URL(base).hostname,
        port: data.server_info?.port || null,
        https_port: data.server_info?.https_port || null,
        server_protocol: data.server_info?.server_protocol || null,
        timezone: data.server_info?.timezone || null,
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
  return res.json({ ok: true, base: s.base, username: s.username });
});

// Generic proxy for player_api.php actions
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
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    // Validate it's JSON; if not, wrap error
    const parsed = safeJsonParse(text);
    if (parsed === null) {
      return res.status(502).json({ error: "Upstream returned non-JSON response", snippet: text.slice(0, 300) });
    }
    return res.send(text);
  } catch (e) {
    return res.status(502).json({ error: `Upstream request failed: ${e.message}` });
  }
});

// EPG proxy (xmltv can be large; we support short_epg via player_api but also full xmltv)
app.get("/api/xmltv.php", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const params = new URLSearchParams(req.query);
  params.set("username", s.username);
  params.set("password", s.password);
  const url = `${s.base}/xmltv.php?${params.toString()}`;
  try {
    const upstream = await fetchUpstream(url, { timeout: 30000 });
    const contentType = upstream.headers.get("content-type") || "application/xml";
    res.setHeader("Content-Type", contentType);
    const body = await upstream.text();
    // Limit size to avoid blowing up memory (5MB)
    if (body.length > 5 * 1024 * 1024) {
      return res.status(413).json({ error: "EPG too large to proxy. Use the short EPG view." });
    }
    return res.send(body);
  } catch (e) {
    return res.status(502).json({ error: `EPG request failed: ${e.message}` });
  }
});

// Stream URL builder (returns the URL to use; client will point video/hls at /api/stream/...)
app.get("/api/stream-info", (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type, id, ext } = req.query;
  const streamId = String(id || "").trim();
  if (!streamId) return res.status(400).json({ error: "Missing stream id" });
  const safeExt = String(ext || "").replace(/[^a-zA-Z0-9]/g, "") || "m3u8";
  let direct;
  if (type === "live") {
    // Prefer m3u8 for browser playback
    direct = `${s.base}/live/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${encodeURIComponent(streamId)}.${safeExt}`;
  } else if (type === "movie") {
    direct = `${s.base}/movie/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${encodeURIComponent(streamId)}.${safeExt}`;
  } else if (type === "series") {
    direct = `${s.base}/series/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${encodeURIComponent(streamId)}.${safeExt}`;
  } else {
    return res.status(400).json({ error: "Invalid stream type" });
  }
  // Also provide a proxied URL so the browser only talks to our origin (helps with CORS/mixed content)
  const proxied = `/api/stream/${encodeURIComponent(type)}/${encodeURIComponent(streamId)}.${safeExt}`;
  return res.json({ url: proxied, direct });
});

// Proxy the actual stream segments/playlists. This is important for CORS.
// We pipe the response through.
app.get("/api/stream/:type/:streamRef", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type, streamRef } = req.params;
  const safeRef = String(streamRef || "").replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safeRef) return res.status(400).json({ error: "Invalid stream ref" });

  let upstreamUrl;
  if (type === "live") {
    upstreamUrl = `${s.base}/live/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${safeRef}`;
  } else if (type === "movie") {
    upstreamUrl = `${s.base}/movie/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${safeRef}`;
  } else if (type === "series") {
    upstreamUrl = `${s.base}/series/${encodeURIComponent(s.username)}/${encodeURIComponent(s.password)}/${safeRef}`;
  } else {
    return res.status(400).json({ error: "Invalid type" });
  }

  // Forward range requests for seeking
  const headers = { "User-Agent": "XCWebPlayer/1.0", "Accept": "*/*" };
  if (req.headers.range) headers["Range"] = req.headers.range;

  try {
    const upstream = await fetchUpstreamRaw(upstreamUrl, { headers, timeout: 30000 });
    // Pass through status and relevant headers
    res.status(upstream.status);
    const passHeaders = [
      "content-type", "content-length", "accept-ranges", "content-range",
      "cache-control", "last-modified", "etag"
    ];
    for (const h of passHeaders) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }

    // If it's an m3u8 playlist, we need to rewrite URIs inside so sub-requests come through our proxy
    const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
    const isM3u8 = safeRef.endsWith(".m3u8") || contentType.includes("mpegurl") || contentType.includes("m3u8");
    if (isM3u8) {
      const text = await upstream.text();
      const rewritten = rewriteM3u8(text, s, type);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.removeHeader("Content-Length");
      return res.send(rewritten);
    }

    // Stream binary body
    if (!upstream.body) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.send(buf);
    }
    // Node 18+ fetch returns a web ReadableStream; convert to node stream
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) {
      return res.status(502).json({ error: `Stream proxy failed: ${e.message}` });
    }
    try { res.end(); } catch {}
  }
});

// Some HLS playlists reference absolute/relative segment URLs on the same host.
// We also catch generic /api/stream-seg proxy for rewritten segments.
app.get("/api/seg", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const raw = String(req.query.u || "");
  if (!raw) return res.status(400).send("Missing u");
  let target;
  try {
    target = new URL(raw);
  } catch {
    return res.status(400).send("Bad url");
  }
  // Security: only allow proxying to the same host as the logged-in panel
  const baseHost = new URL(s.base).host;
  if (target.host !== baseHost) {
    return res.status(403).send("Forbidden host");
  }
  const headers = { "User-Agent": "XCWebPlayer/1.0", "Accept": "*/*" };
  if (req.headers.range) headers["Range"] = req.headers.range;
  try {
    const upstream = await fetchUpstreamRaw(target.toString(), { headers, timeout: 30000 });
    res.status(upstream.status);
    const passHeaders = ["content-type", "content-length", "accept-ranges", "content-range", "cache-control"];
    for (const h of passHeaders) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!upstream.body) {
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.send(buf);
    }
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (e) {
    if (!res.headersSent) res.status(502).send("Segment fetch failed");
    else try { res.end(); } catch {}
  }
});

async function fetchUpstreamRaw(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeout || 20000);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: options.headers || { "User-Agent": "XCWebPlayer/1.0" },
      redirect: "follow",
    });
  } finally {
    clearTimeout(timeout);
  }
}

function rewriteM3u8(text, session, type) {
  // Rewrite URI lines and URI="..." attributes so they go through our proxy.
  // This handles both absolute URLs and relative paths.
  const base = session.base;
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let line of lines) {
    if (line.startsWith("#")) {
      // Rewrite URI="..." inside tags like #EXT-X-KEY, #EXT-X-MAP
      line = line.replace(/URI="([^"]+)"/g, (m, uri) => {
        return `URI="${rewriteUri(uri, base, type)}"`;
      });
      out.push(line);
    } else if (line.trim() === "") {
      out.push(line);
    } else {
      out.push(rewriteUri(line.trim(), base, type));
    }
  }
  return out.join("\n");
}

function rewriteUri(uri, base, type) {
  try {
    let abs;
    if (/^https?:\/\//i.test(uri)) {
      abs = uri;
    } else if (uri.startsWith("/")) {
      abs = base.replace(/\/$/, "") + uri;
    } else {
      // relative to type path; fall back to base
      abs = base.replace(/\/$/, "") + "/" + uri;
    }
    // Only proxy if same host
    const absUrl = new URL(abs);
    const baseUrl = new URL(base);
    if (absUrl.host !== baseUrl.host) return uri;
    // If it looks like a stream playlist path we can route through /api/stream
    // Otherwise go through generic /api/seg?u=
    const path = absUrl.pathname;
    const liveMatch = path.match(/\/(live|movie|series)\/[^/]+\/[^/]+\/(.+)$/);
    if (liveMatch) {
      const t = liveMatch[1];
      const ref = liveMatch[2];
      // keep any query string
      const qs = absUrl.search || "";
      return `/api/stream/${encodeURIComponent(t)}/${encodeURIComponent(ref)}${qs}`;
    }
    return `/api/seg?u=${encodeURIComponent(abs)}`;
  } catch {
    return uri;
  }
}

// Health check
app.get("/api/health", (_req, res) => res.json({ ok: true }));

// Serve static frontend
app.use(express.static(path.join(__dirname, "public"), {
  etag: true,
  maxAge: "1h",
  index: "index.html",
}));

// SPA fallback
app.get("*", (req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found" });
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`XC Web Player running on http://0.0.0.0:${PORT}`);
});
