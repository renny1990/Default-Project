const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");

const app = express();
const PORT = process.env.PORT || 3000;
const APP_VERSION = "2026-12-31.4";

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

function forwardRequestHeaders(req, extra = {}) {
  const headers = { "User-Agent": "XCWebPlayer/1.0", Accept: "*/*", ...extra };
  if (req.headers.range) headers["Range"] = req.headers.range;
  return headers;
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
  for (const candidate of candidates) {
    const url = buildStreamUrl(s, type, `${streamId}.${candidate}`, req.query);
    try {
      let upstream = await fetchUpstreamRaw(url, { headers: { Range: "bytes=0-8191" }, timeout: 12000 });
      if (upstream.status === 416) {
        try { await upstream.body?.cancel(); } catch {}
        upstream = await fetchUpstreamRaw(url, { timeout: 12000 });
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
      results.push(result);
      if (upstream.ok && (isM3u8 || isTs || ct.includes("video") || ct.includes("octet-stream"))) {
        chosen = result;
        break;
      }
    } catch (e) {
      results.push({ ext: candidate, error: e.message, format: "error" });
    }
  }
  return res.json({ ok: true, version: APP_VERSION, chosen, results });
});

// Deep HLS diagnostic: inspects the playlist and the first referenced URI through our proxy.
app.get("/api/diagnose-hls", async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: "Not authenticated" });
  const { type = "live", id } = req.query;
  const streamId = String(id || "").trim();
  if (!streamId || !["live", "movie", "series"].includes(type)) {
    return res.status(400).json({ error: "Invalid parameters" });
  }
  const upstreamUrl = buildStreamUrl(s, type, `${streamId}.m3u8`, req.query);
  const out = { version: APP_VERSION, upstreamUrl, playlistStatus: null, playlistLines: [], firstUri: null, segmentStatus: null, segmentContentType: null, segmentHead: "" };
  try {
    const upstream = await fetchUpstreamRaw(upstreamUrl, { timeout: 15000 });
    out.playlistStatus = upstream.status;
    out.playlistContentType = upstream.headers.get("content-type") || "";
    const text = await upstream.text();
    const rewritten = rewriteM3u8(text, upstreamUrl, s);
    out.playlistLines = rewritten.split(/\r?\n/).filter(Boolean).slice(0, 12);
    const uriLine = rewritten.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
    if (uriLine) {
      out.firstUri = uriLine;
      const segRes = await fetchUpstreamRaw(`http://127.0.0.1:${PORT}${uriLine}`, { headers: { Range: "bytes=0-4095" }, timeout: 15000 });
      out.segmentStatus = segRes.status;
      out.segmentContentType = segRes.headers.get("content-type") || "";
      const buf = Buffer.from(await segRes.arrayBuffer());
      out.segmentHead = buf.subarray(0, 64).toString("utf8").replace(/[^\x20-\x7E]/g, ".");
      out.segmentBytes = buf.length;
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
    const upstream = await fetchUpstreamRaw(upstreamUrl, { headers: forwardRequestHeaders(req), timeout: 30000 });
    res.status(upstream.status);
    passResponseHeaders(upstream, res);
    res.setHeader("X-XC-Proxy", "1");

    const ct = upstream.headers.get("content-type") || "";
    const maybePlaylist = /\.m3u8$/i.test(safeRef) || ct.toLowerCase().includes("mpegurl") || ct.toLowerCase().includes("m3u8");

    if (upstream.ok && maybePlaylist) {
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
      res.setHeader("Content-Type", looksLikeTs(first.subarray(0, 400), ct) ? "video/mp2t" : (ct || "application/octet-stream"));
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
    if (!res.headersSent) return res.status(502).json({ error: `Stream proxy failed: ${e.message}` });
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
    const upstream = await fetchUpstreamRaw(target.toString(), { headers: forwardRequestHeaders(req), timeout: 30000 });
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
      res.setHeader("Content-Type", looksLikeTs(first.subarray(0, 400), ct) ? "video/mp2t" : (ct || "application/octet-stream"));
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
    if (!res.headersSent) return res.status(502).send("Segment fetch failed");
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
