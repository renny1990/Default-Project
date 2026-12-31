/**
 * XC Web Player - Frontend
 * Uses the local /api proxy (server.js) to talk to an Xtream Codes panel.
 */
(() => {
  "use strict";

  // ---------- State ----------
  const state = {
    session: null, // { username, base }
    activeTab: "tv",
    live: {
      categories: [],
      streams: [],        // all streams
      byCategory: new Map(),
      selectedCategory: "all",
      selectedStream: null,
      search: "",
      loaded: false,
    },
    vod: {
      categories: [],
      streams: [],
      byCategory: new Map(),
      selectedCategory: "all",
      selectedStream: null,
      search: "",
      loaded: false,
    },
    series: {
      categories: [],
      items: [],
      byCategory: new Map(),
      selectedCategory: "all",
      selectedSeries: null,
      seriesInfo: null,
      search: "",
      loaded: false,
    },
  };

  // ---------- DOM helpers ----------
  const $ = (id) => document.getElementById(id);
  const q = (sel, ctx = document) => ctx.querySelector(sel);
  const qa = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "html") node.innerHTML = v; // use only for trusted/static strings
      else if (k === "style") node.setAttribute("style", v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (v !== null && v !== undefined) node.setAttribute(k, v);
    }
    for (const child of [].concat(children)) {
      if (child == null) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function show(node) { node.classList.remove("hidden"); }
  function hide(node) { node.classList.add("hidden"); }

  function escText(s) { return String(s ?? ""); }

  function fmtDate(ts) {
    if (!ts) return "-";
    // XC often gives unix timestamp in seconds as string
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "-";
    const d = new Date(n * 1000);
    if (isNaN(d.getTime())) return "-";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function fmtTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return "";
    const d = new Date(n * 1000);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function fmtClock(date) {
    return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }

  function safeImg(url) {
    const u = String(url || "").trim();
    if (!u || u === "null" || u === "undefined") return "";
    // Some panels return http images; browser may block mixed content on https pages.
    // We just return as-is; the onerror handler will hide it.
    return u;
  }

  function debounce(fn, ms) {
    let t;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  // ---------- API ----------
  const CRED_KEY = "xc_player_creds";
  const APP_VERSION = "2026-12-31.6";
  let serverVersion = "";

  function credStore() {
    try { sessionStorage.setItem(CRED_KEY, "1"); sessionStorage.removeItem(CRED_KEY); return sessionStorage; } catch {}
    try { localStorage.setItem(CRED_KEY, "1"); localStorage.removeItem(CRED_KEY); return localStorage; } catch {}
    return null;
  }

  function getCreds() {
    try {
      const store = credStore();
      const raw = store && store.getItem(CRED_KEY);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (c && c.server && c.username && c.password) return c;
    } catch {}
    return null;
  }

  function saveCreds(c) {
    try { const store = credStore(); if (store) store.setItem(CRED_KEY, JSON.stringify(c)); } catch {}
  }

  function clearCreds() {
    try { const store = credStore(); if (store) store.removeItem(CRED_KEY); } catch {}
  }

  function authHeaders() {
    const c = getCreds();
    if (!c) return {};
    return {
      "X-XC-Server": c.server,
      "X-XC-Username": c.username,
      "X-XC-Password": c.password,
    };
  }

  function withSid(path) {
    const sid = state.session && state.session.id;
    if (!sid) return path;
    return `${path}${path.includes("?") ? "&" : "?"}sid=${encodeURIComponent(sid)}`;
  }

  async function api(path, options = {}) {
    const res = await fetch(withSid(path), {
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(),
        ...(options.headers || {}),
      },
      credentials: "same-origin",
      ...options,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const msg = (data && data.error) || `Request failed (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      // Session lost (e.g. container restarted): silently re-authenticate if we still have creds,
      // then retry once. Otherwise send user back to login cleanly.
      if (res.status === 401 && path !== "/api/login") {
        const c = getCreds();
        if (c && !options._retried) {
          try {
            const relogin = await apiPost("/api/login", c);
            if (relogin && relogin.ok) {
              serverVersion = relogin.version || serverVersion;
              return api(path, { ...options, _retried: true });
            }
          } catch {}
        }
        clearCreds();
        showLogin();
        setLoginError("Session expired or credentials were rejected. Please sign in again.");
      }
      throw err;
    }
    return data;
  }

  async function apiGet(path) { return api(path, { method: "GET" }); }
  async function apiPost(path, body) {
    return api(path, { method: "POST", body: JSON.stringify(body || {}) });
  }

  // ---------- Session / Login ----------
  const loginView = $("loginView");
  const mainView = $("mainView");
  const loginForm = $("loginForm");
  const loginBtn = $("loginBtn");
  const loginError = $("loginError");

  function setLoginError(msg) {
    if (!msg) {
      loginError.textContent = "";
      loginError.classList.remove("show");
      return;
    }
    loginError.textContent = msg;
    loginError.classList.add("show");
  }

  function setLoading(btn, loading) {
    btn.disabled = loading;
    btn.classList.toggle("loading", loading);
  }

  function showMain(session) {
    state.session = session;
    $("userNameLabel").textContent = session.username || "User";
    $("userPill").title = `${session.base || ""} · Server v${serverVersion || APP_VERSION}`;
    hide(loginView);
    show(mainView);
    // Load active tab
    loadTabData("tv");
  }

  function showLogin() {
    state.session = null;
    show(loginView);
    hide(mainView);
  }

  async function restoreSession() {
    try {
      const data = await apiGet("/api/session");
      if (data && data.ok) {
        serverVersion = data.version || "";
        showMain({ id: data.sessionId, username: data.username, base: data.base });
        return;
      }
    } catch (_) {
      // not logged in
    }
    showLogin();
  }

  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    setLoginError("");
    const server = $("serverInput").value.trim();
    const username = $("usernameInput").value.trim();
    const password = $("passwordInput").value;
    if (!server || !username || !password) {
      setLoginError("Please fill in all fields.");
      return;
    }
    setLoading(loginBtn, true);
    try {
      const data = await apiPost("/api/login", { server, username, password });
      if (data && data.ok) {
        saveCreds({ server, username, password });
        serverVersion = data.version || "";
        showMain({ id: data.sessionId, username: data.account?.username || username, base: data.base || server });
      } else {
        setLoginError((data && data.error) || "Login failed.");
      }
    } catch (err) {
      setLoginError(err.message || "Login failed.");
    } finally {
      setLoading(loginBtn, false);
    }
  });

  $("logoutBtn").addEventListener("click", async () => {
    setLoginError("");
    try { await apiPost("/api/logout", {}); } catch {}
    clearCreds();
    // Stop any playing media
    Object.values(players).forEach((ctx) => {
      ctx.token++;
      ctx.last = null;
      stopVideo(ctx.video);
      setPlayerStatus(ctx.prefix, "");
    });
    // Reset state
    state.live = { categories: [], streams: [], byCategory: new Map(), selectedCategory: "all", selectedStream: null, search: "", loaded: false };
    state.vod = { categories: [], streams: [], byCategory: new Map(), selectedCategory: "all", selectedStream: null, search: "", loaded: false };
    state.series = { categories: [], items: [], byCategory: new Map(), selectedCategory: "all", selectedSeries: null, seriesInfo: null, search: "", loaded: false };
    $("liveCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("vodCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("seriesCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("liveChannelList").innerHTML = '<div class="empty-state">Select a category to browse channels.</div>';
    $("vodGrid").innerHTML = '<div class="empty-state">Select a category to browse movies.</div>';
    $("seriesGrid").innerHTML = '<div class="empty-state">Select a category to browse series.</div>';
    $("epgList").innerHTML = '<div class="empty-state small">Select a channel to load EPG.</div>';
    $("vodDetail").innerHTML = '<div class="detail-empty muted">Movie details will appear here.</div>';
    $("seriesDetail").innerHTML = '<div class="detail-empty muted">Select a series to see episodes.</div>';
    $("liveNowTitle").textContent = "Nothing playing";
    $("liveNowSub").textContent = "-";
    $("vodNowTitle").textContent = "Nothing playing";
    $("vodNowSub").textContent = "-";
    $("seriesNowTitle").textContent = "Nothing playing";
    $("seriesNowSub").textContent = "-";
    showLogin();
  });
  // ---------- Tabs ----------
  qa(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (!tab || tab === state.activeTab) return;
      switchTab(tab);
    });
  });

  function switchTab(tab) {
    state.activeTab = tab;
    qa(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    qa(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
    loadTabData(tab);
  }

  async function loadTabData(tab) {
    try {
      if (tab === "tv" && !state.live.loaded) {
        await loadLive();
      } else if (tab === "movies" && !state.vod.loaded) {
        await loadVod();
      } else if (tab === "series" && !state.series.loaded) {
        await loadSeries();
      }
    } catch (err) {
      console.error("Load tab error", tab, err);
      const container = tab === "tv" ? $("liveCategories") : tab === "movies" ? $("vodCategories") : $("seriesCategories");
      container.innerHTML = `<div class="error-inline">Failed to load: ${escapeHtml(err.message)}</div>`;
    }
  }

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  }

  // ---------- Player engine: HLS (hls.js / native) + MPEG-TS (mpegts.js) + native video ----------
  const players = {
    live:   { video: $("liveVideo"),   overlay: $("livePlayerOverlay"),   prefix: "live",   token: 0, last: null },
    vod:    { video: $("vodVideo"),    overlay: $("vodPlayerOverlay"),    prefix: "vod",    token: 0, last: null },
    series: { video: $("seriesVideo"), overlay: $("seriesPlayerOverlay"), prefix: "series", token: 0, last: null },
  };

  function setPlayerStatus(prefix, msg, kind = "") {
    const node = $(prefix + "PlayerStatus");
    if (!node) return;
    if (!msg) {
      node.classList.add("hidden");
      node.textContent = "";
      return;
    }
    node.textContent = msg;
    node.className = "player-status" + (kind ? " " + kind : "");
    node.classList.remove("hidden");
  }

  function stopVideo(video) {
    if (!video) return;
    if (video._hls) {
      try { video._hls.destroy(); } catch {}
      video._hls = null;
    }
    if (video._mpegts) {
      try { video._mpegts.destroy(); } catch {}
      video._mpegts = null;
    }
    video.onerror = null;
    video.pause();
    video.removeAttribute("src");
    try { video.load(); } catch {}
  }

  function tryPlayVideo(video) {
    return video.play().catch(() => { /* autoplay blocked; user can press play */ });
  }

  function attachVideoErrorHandler(ctx, label) {
    ctx.video.onerror = () => {
      const code = ctx.video.error ? ctx.video.error.code : "?";
      const msg = ctx.video.error ? ctx.video.error.message : "Media decode error";
      setPlayerStatus(ctx.prefix, `${label} playback failed (media error ${code}: ${msg}). The browser may not support this codec/container.`, "error");
      setNowPlaying(ctx.prefix, $("" + ctx.prefix + "NowTitle").textContent, "Playback error");
    };
  }

  function playHls(ctx, url, token, onFatal) {
    const { video, prefix } = ctx;
    stopVideo(video);
    ctx.overlay.classList.add("hidden");
    attachVideoErrorHandler(ctx, "HLS");

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: false, // safer behind reverse proxies / restrictive browser contexts
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 30,
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 1,
        fragLoadingMaxRetry: 2,
      });
      video._hls = hls;
      let netRetries = 0;
      let mediaRetries = 0;

      hls.attachMedia(video);
      hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (token !== ctx.token) return;
        tryPlayVideo(video);
      });
      hls.on(window.Hls.Events.ERROR, (_evt, data) => {
        if (token !== ctx.token || !data || !data.fatal) return;
        const detail = data.details || data.type || "Unknown HLS error";
        const respCode = data.response && data.response.code ? ` (HTTP ${data.response.code})` : "";
        console.warn("[HLS]", detail, data);
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && netRetries < 2) {
          netRetries++;
          setPlayerStatus(prefix, `HLS network hiccup (${detail}${respCode}), retrying ${netRetries}/2...`);
          hls.startLoad();
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 1) {
          mediaRetries++;
          setPlayerStatus(prefix, `HLS media error (${detail}), recovering...`);
          hls.recoverMediaError();
          return;
        }
        try { hls.destroy(); } catch {}
        video._hls = null;
        setPlayerStatus(prefix, `HLS failed: ${detail}${respCode}. Click Diagnose for details.`, "error");
        setNowPlaying(prefix, $(prefix + "NowTitle").textContent, "HLS error");
        if (onFatal) onFatal(`${detail}${respCode}`);
      });
      return;
    }

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = url;
      video.load();
      tryPlayVideo(video);
      return;
    }

    setPlayerStatus(prefix, "HLS is not supported by this browser and hls.js failed to load.", "error");
    if (onFatal) onFatal("HLS not supported");
  }

  function playTs(ctx, url, token, isLive = true) {
    const { video, prefix } = ctx;
    stopVideo(video);
    ctx.overlay.classList.add("hidden");

    if (!window.mpegts || !window.mpegts.isSupported || !window.mpegts.isSupported()) {
      setPlayerStatus(prefix, "MPEG-TS stream detected, but mpegts.js is not supported in this browser.", "error");
      return;
    }

    const player = window.mpegts.createPlayer(
      { type: "mpegts", isLive, url },
      { enableWorker: true, liveSyncDurationCount: 3, lazyLoadMaxDuration: 30 }
    );
    video._mpegts = player;
    player.attachMediaElement(video);
    player.on(window.mpegts.Events.ERROR, (errType, errDetail) => {
      if (token !== ctx.token) return;
      console.warn("[MPEG-TS]", errType, errDetail);
      setPlayerStatus(prefix, `MPEG-TS error: ${errType} / ${errDetail}. Click Diagnose for details.`, "error");
      setNowPlaying(prefix, $(prefix + "NowTitle").textContent, "TS error");
    });
    player.load();
    try { video.play().catch(() => {}); } catch {}
  }

  function playDirect(ctx, url, ext, label) {
    const { video, prefix } = ctx;
    stopVideo(video);
    ctx.overlay.classList.add("hidden");
    attachVideoErrorHandler(ctx, label || ext.toUpperCase());
    video.src = url;
    video.load();
    tryPlayVideo(video);
  }

  async function playSource(ctx, { type, id, ext, title, sub, statusLabel }) {
    const token = ++ctx.token;
    ctx.last = { type, id, ext };
    setNowPlaying(ctx.prefix, title, "Detecting stream format...");
    setPlayerStatus(ctx.prefix, "Detecting stream format...");

    let probe;
    try {
      const qs = new URLSearchParams({ type, id: String(id) });
      if (ext) qs.set("ext", ext);
      probe = await apiGet(`/api/probe?${qs.toString()}`);
    } catch (e) {
      setPlayerStatus(ctx.prefix, `Stream probe failed: ${e.message}`, "error");
      setNowPlaying(ctx.prefix, title, "Stream error");
      return;
    }
    if (token !== ctx.token) return;

    const chosen = probe && probe.chosen;
    if (!chosen) {
      const summary = (probe.results || [])
        .map((r) => `${r.ext}: ${r.status || ""} ${r.contentType || r.error || ""}`.trim())
        .join(" | ");
      setPlayerStatus(ctx.prefix, `Panel did not return a playable stream. ${summary || "No response"}`, "error");
      setNowPlaying(ctx.prefix, title, "No playable stream");
      return;
    }

    const url = streamUrl(type, id, chosen.ext);
    const fmt = chosen.format;
    const desc = statusLabel || title;

    if (fmt === "m3u8") {
      setPlayerStatus(ctx.prefix, `Playing HLS (.m3u8) — ${desc}`, "ok");
      setNowPlaying(ctx.prefix, title, sub || "HLS");
      playHls(ctx, url, token, (hlsDetail) => {
        if (token !== ctx.token) return;
        const hasTs = (probe.results || []).some((r) => r.ext === "ts" && r.status === 200 && r.format === "ts");
        if (type === "live" && hasTs) {
          setPlayerStatus(ctx.prefix, `HLS failed (${hlsDetail}); trying raw MPEG-TS fallback...`, "error");
          playTs(ctx, streamUrl("live", id, "ts"), token, true);
        } else {
          setPlayerStatus(ctx.prefix, `HLS failed: ${hlsDetail}. Click Diagnose for playlist/segment details.`, "error");
        }
      });
    } else if (fmt === "ts") {
      setPlayerStatus(ctx.prefix, `Playing MPEG-TS (.ts) — ${desc}`, "ok");
      setNowPlaying(ctx.prefix, title, sub || "MPEG-TS");
      playTs(ctx, url, token, type === "live");
    } else {
      setPlayerStatus(ctx.prefix, `Playing ${chosen.ext.toUpperCase()} (${chosen.contentType || "binary"}) — ${desc}`, "ok");
      setNowPlaying(ctx.prefix, title, sub || chosen.ext.toUpperCase());
      playDirect(ctx, url, chosen.ext, chosen.ext.toUpperCase());
    }
  }

  async function showDiagnostics(ctx) {
    if (!ctx.last) {
      setPlayerStatus(ctx.prefix, "Select a channel, movie, or episode first.");
      return;
    }
    const { type, id, ext } = ctx.last;
    setPlayerStatus(ctx.prefix, "Running stream diagnostics...");
    try {
      const qs = new URLSearchParams({ type, id: String(id) });
      if (ext) qs.set("ext", ext);
      const probe = await apiGet(`/api/probe?${qs.toString()}`);
      const lines = (probe.results || []).map((r) => {
        const bits = [`.${r.ext}`, `HTTP ${r.status ?? "-"}`, r.format || "-", r.contentType || "", r.head ? `head="${r.head}"` : "", r.error || ""];
        if (r.hlsSegment) bits.push(`segment=${r.hlsSegment.ok ? "OK" : "HTTP " + (r.hlsSegment.status ?? "?") + " " + (r.hlsSegment.reason || r.hlsSegment.contentType || "")}`);
        return bits.filter(Boolean).join(" | ");
      });
      let hlsInfo = "";
      try {
        const h = await apiGet(`/api/diagnose-hls?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
        const pl = (h.playlistLines || []).slice(0, 7).join("\n    ");
        hlsInfo = `\nHLS: playlist HTTP ${h.playlistStatus ?? "-"} (${h.playlistContentType || ""})`;
        if (h.playlistHeaders && Object.keys(h.playlistHeaders).length) hlsInfo += `\n    headers: ${JSON.stringify(h.playlistHeaders)}`;
        hlsInfo += `\n    ${pl}`;
        if (h.firstUri) hlsInfo += `\n    first URI: ${h.firstUri}`;
        if ((h.variants || []).length) {
          hlsInfo += `\n    header tests:`;
          for (const v of h.variants) {
            const rh = v.responseHeaders && (v.responseHeaders.server || v.responseHeaders["cf-ray"] || v.responseHeaders.via);
            hlsInfo += `\n      ${v.profile}${v.range ? "+range" : ""} -> HTTP ${v.status ?? "-"} ${v.contentType || v.error || ""} (${v.bytes ?? 0} bytes)${rh ? " [" + rh + "]" : ""}`;
          }
        }
        if (h.proxyCheck) {
          hlsInfo += `\n    via /api/seg -> HTTP ${h.proxyCheck.status ?? "-"} ${h.proxyCheck.contentType || h.proxyCheck.error || ""} (${h.proxyCheck.bytes ?? 0} bytes)`;
        }
        if (h.tsProxyCheck) {
          hlsInfo += `\n    raw TS proxy -> HTTP ${h.tsProxyCheck.status ?? "-"} ${h.tsProxyCheck.contentType || h.tsProxyCheck.error || ""} (${h.tsProxyCheck.bytes ?? 0} bytes)`;
        }
        if (h.recommendedProfile) hlsInfo += `\n    working profile: ${h.recommendedProfile}`;
        if (h.error) hlsInfo += `\n    error: ${h.error}`;
      } catch (he) {
        hlsInfo = `\nHLS check failed: ${he.message}`;
      }
      setPlayerStatus(ctx.prefix, `Diagnostics (${type} #${id}, server v${probe.version || serverVersion || APP_VERSION}, chosen=.${probe.chosen?.ext || "none"}):\n` + (lines.join("\n") || "No probe results") + hlsInfo, probe.chosen ? "ok" : "error");
    } catch (e) {
      let debugLine = "";
      try {
        const d = await apiGet("/api/debug-auth");
        debugLine = `\nAuth check: server v${d.version}, authenticated=${d.authenticated}, source=${d.source || "none"}, sees=${JSON.stringify(d.sees)}`;
        serverVersion = d.version || serverVersion;
      } catch (de) {
        debugLine = `\nAuth check failed: ${de.message}`;
      }
      setPlayerStatus(ctx.prefix, `Diagnostics failed: ${e.message} (UI v${APP_VERSION}, server v${serverVersion || "unknown"}).${debugLine}`, "error");
    }
  }

  function streamUrl(type, id, ext) {
    const sid = state.session && state.session.id ? `?sid=${encodeURIComponent(state.session.id)}` : "";
    return `/api/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.${encodeURIComponent(ext)}${sid}`;
  }

  function setNowPlaying(prefix, title, sub) {
    $(prefix + "NowTitle").textContent = title || "Nothing playing";
    $(prefix + "NowSub").textContent = sub || "-";
  }
  // ---------- LIVE TV ----------
  async function loadLive() {
    $("liveCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("liveChannelList").innerHTML = '<div class="empty-state">Loading channels...</div>';

    const [catsRaw, streamsRaw] = await Promise.all([
      apiGet("/api/player_api.php?action=get_live_categories"),
      apiGet("/api/player_api.php?action=get_live_streams"),
    ]);

    const categories = Array.isArray(catsRaw) ? catsRaw : [];
    const streams = Array.isArray(streamsRaw) ? streamsRaw : [];

    // Build map by category_id
    const byCategory = new Map();
    byCategory.set("all", streams);
    for (const s of streams) {
      const cid = String(s.category_id ?? "uncategorized");
      if (!byCategory.has(cid)) byCategory.set(cid, []);
      byCategory.get(cid).push(s);
    }

    state.live.categories = categories;
    state.live.streams = streams;
    state.live.byCategory = byCategory;
    state.live.loaded = true;

    $("liveCount").textContent = String(streams.length);
    renderLiveCategories();
    renderLiveChannels();
  }

  function renderLiveCategories() {
    const container = $("liveCategories");
    container.innerHTML = "";
    const cats = state.live.categories;
    const byCat = state.live.byCategory;
    const q = state.live.search.trim().toLowerCase();

    const makeItem = (id, name, count) => {
      const item = el("div", { class: "category-item" + (state.live.selectedCategory === id ? " active" : ""), dataset: { id } }, [
        el("span", { class: "category-name", text: name, title: name }),
        el("span", { class: "category-count", text: String(count) }),
      ]);
      item.addEventListener("click", () => {
        state.live.selectedCategory = id;
        renderLiveCategories();
        renderLiveChannels();
      });
      return item;
    };

    // "All" always visible (unless search filters everything; but we keep it)
    container.appendChild(makeItem("all", "All channels", state.live.streams.length));

    for (const cat of cats) {
      const id = String(cat.category_id);
      const name = String(cat.category_name || "Unnamed");
      const count = (byCat.get(id) || []).length;
      if (q && !name.toLowerCase().includes(q)) continue;
      container.appendChild(makeItem(id, name, count));
    }

    if (container.children.length === 0) {
      container.innerHTML = '<div class="loading-inline">No categories match.</div>';
    }
  }

  function renderLiveChannels() {
    const container = $("liveChannelList");
    const catId = state.live.selectedCategory;
    const byCat = state.live.byCategory;
    const q = state.live.search.trim().toLowerCase();
    let list = byCat.get(catId) || [];
    if (q) {
      list = list.filter((s) => String(s.name || "").toLowerCase().includes(q));
    }

    // Update header
    const catName = catId === "all"
      ? "All channels"
      : (state.live.categories.find((c) => String(c.category_id) === String(catId))?.category_name || "Category");
    $("liveCategoryTitle").textContent = catName;
    $("liveCategoryMeta").textContent = `${list.length} channel${list.length === 1 ? "" : "s"}`;

    container.innerHTML = "";
    if (list.length === 0) {
      container.innerHTML = '<div class="empty-state">No channels found.</div>';
      return;
    }

    // Render in chunks to avoid locking UI on huge lists
    const frag = document.createDocumentFragment();
    const limit = Math.min(list.length, 800); // safety cap for DOM
    for (let i = 0; i < limit; i++) {
      frag.appendChild(buildLiveItem(list[i], i + 1));
    }
    container.appendChild(frag);
    if (list.length > limit) {
      container.appendChild(el("div", { class: "loading-inline", text: `Showing first ${limit} of ${list.length} channels. Use search to narrow.` }));
    }
  }

  function buildLiveItem(stream, index) {
    const id = String(stream.stream_id);
    const name = String(stream.name || "Unnamed channel");
    const logo = safeImg(stream.stream_icon);
    const num = stream.num != null ? String(stream.num) : String(index);
    const epgId = stream.epg_channel_id ? String(stream.epg_channel_id) : "";
    const isActive = state.live.selectedStream && String(state.live.selectedStream.stream_id) === id;

    const item = el("div", { class: "channel-item" + (isActive ? " active" : ""), dataset: { id } });

    item.appendChild(el("div", { class: "channel-num", text: num }));

    if (logo) {
      const img = el("img", { class: "channel-logo", src: logo, alt: "", loading: "lazy" });
      img.onerror = () => {
        const ph = el("div", { class: "channel-logo placeholder", text: name.slice(0, 1).toUpperCase() });
        img.replaceWith(ph);
      };
      item.appendChild(img);
    } else {
      item.appendChild(el("div", { class: "channel-logo placeholder", text: name.slice(0, 1).toUpperCase() }));
    }

    const info = el("div", { class: "channel-info" }, [
      el("div", { class: "channel-name", text: name, title: name }),
      el("div", { class: "channel-meta", text: epgId ? `EPG: ${epgId}` : "Live stream" }),
    ]);
    item.appendChild(info);

    item.appendChild(el("div", { class: "channel-play-icon", html: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.4"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>' }));

    item.addEventListener("click", () => selectLiveStream(stream));
    return item;
  }

  async function selectLiveStream(stream) {
    state.live.selectedStream = stream;
    // update active class
    qa(".channel-item", $("liveChannelList")).forEach((n) => {
      n.classList.toggle("active", n.dataset.id === String(stream.stream_id));
    });

    const name = String(stream.name || "Channel");
    $("epgSubtitle").textContent = `EPG for ${name}`;

    // Probe both HLS (.m3u8) and raw MPEG-TS (.ts), then play whichever the panel serves.
    playSource(players.live, {
      type: "live",
      id: String(stream.stream_id),
      title: name,
      sub: "Live",
    });

    // Load EPG
    loadEpgForStream(stream).catch((err) => {
      console.warn("EPG load failed", err);
      renderEpg([], "unavailable");
    });
  }

  $("liveReloadBtn").addEventListener("click", () => {
    if (state.live.selectedStream) selectLiveStream(state.live.selectedStream);
  });
  $("liveDiagBtn").addEventListener("click", () => showDiagnostics(players.live));

  $("liveSearch").addEventListener("input", debounce((e) => {
    state.live.search = e.target.value || "";
    renderLiveCategories();
    renderLiveChannels();
  }, 200));
  // ---------- EPG ----------
  function normalizeEpgList(data) {
    // XC short EPG response: { epg_listings: [ { title, start, end, start_timestamp, stop_timestamp, description, ... } ] }
    if (!data) return [];
    let list = [];
    if (Array.isArray(data)) list = data;
    else if (Array.isArray(data.epg_listings)) list = data.epg_listings;
    else if (Array.isArray(data.epg_listing)) list = data.epg_listing;
    else return [];

    return list.map((item) => {
      const startTs = toTs(item.start_timestamp || item.start || item.start_time);
      const endTs = toTs(item.stop_timestamp || item.end || item.stop_time);
      const title = decodeMaybeBase64(item.title) || "Untitled programme";
      const desc = decodeMaybeBase64(item.description) || "";
      return { startTs, endTs, title, desc };
    }).filter((x) => x.startTs || x.endTs || x.title);
  }

  function toTs(v) {
    if (v == null || v === "") return 0;
    const n = Number(v);
    if (Number.isFinite(n) && n > 1000000000) {
      // seconds or ms
      return n > 1000000000000 ? n : n * 1000;
    }
    // Try parse date string (e.g. "2026-04-11 12:30:00")
    const s = String(v).trim();
    const d = new Date(s.replace(" ", "T") + "Z");
    if (!isNaN(d.getTime())) return d.getTime();
    const d2 = new Date(s);
    if (!isNaN(d2.getTime())) return d2.getTime();
    return 0;
  }

  function decodeMaybeBase64(str) {
    if (str == null) return "";
    const s = String(str);
    // XC sometimes base64-encodes epg titles/descriptions
    // Heuristic: looks like base64 and decodes to readable text
    if (!s) return "";
    if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length >= 8 && (s.length % 4 === 0)) {
      try {
        const decoded = atob(s.replace(/\s/g, ""));
        // check if mostly printable
        let printable = 0;
        for (let i = 0; i < decoded.length; i++) {
          const code = decoded.charCodeAt(i);
          if (code >= 32 || code === 10 || code === 13 || code === 9) printable++;
        }
        if (decoded.length > 0 && printable / decoded.length > 0.85) {
          // Decode UTF-8 properly
          try {
            const bytes = Uint8Array.from(decoded, c => c.charCodeAt(0));
            return new TextDecoder("utf-8", { fatal: false }).decode(bytes).trim();
          } catch {
            return decoded.trim();
          }
        }
      } catch {}
    }
    return s;
  }

  async function loadEpgForStream(stream) {
    const container = $("epgList");
    container.innerHTML = '<div class="loading-inline">Loading EPG...</div>';
    $("epgBadge").textContent = "EPG";
    $("epgBadge").className = "epg-badge";

    const streamId = String(stream.stream_id);
    const limit = 20;
    const url = `/api/player_api.php?action=get_short_epg&stream_id=${encodeURIComponent(streamId)}&limit=${limit}`;
    let data;
    try {
      data = await apiGet(url);
    } catch (e) {
      renderEpg([], "unavailable");
      return;
    }
    const items = normalizeEpgList(data);
    // Sort by start time
    items.sort((a, b) => (a.startTs || 0) - (b.startTs || 0));
    renderEpg(items, items.length ? "ok" : "empty");
  }

  function renderEpg(items, status) {
    const container = $("epgList");
    const badge = $("epgBadge");
    container.innerHTML = "";

    if (status === "unavailable") {
      badge.textContent = "Unavailable";
      badge.className = "epg-badge empty";
      container.innerHTML = '<div class="empty-state small">EPG is not available for this channel.</div>';
      return;
    }
    if (!items || items.length === 0) {
      badge.textContent = "No data";
      badge.className = "epg-badge empty";
      container.innerHTML = '<div class="empty-state small">No programme information returned for this channel.</div>';
      return;
    }

    const now = Date.now();
    let currentIndex = -1;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.startTs && it.endTs && now >= it.startTs && now < it.endTs) {
        currentIndex = i;
        break;
      }
    }
    // If none marked current but times look like they straddle now
    if (currentIndex === -1) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.startTs && !it.endTs && now >= it.startTs) currentIndex = i;
      }
    }

    badge.textContent = currentIndex >= 0 ? "Live" : "EPG";
    badge.className = "epg-badge" + (currentIndex >= 0 ? " live" : "");

    const frag = document.createDocumentFragment();
    items.forEach((it, idx) => {
      const isCurrent = idx === currentIndex;
      const isPast = it.endTs ? it.endTs < now : (it.startTs && it.startTs < now && !isCurrent);
      const row = el("div", { class: "epg-item" + (isCurrent ? " current" : "") + (isPast ? " past" : "") });

      const timeStr = (it.startTs ? fmtClock(new Date(it.startTs)) : "--:--") +
                      (it.endTs ? " - " + fmtClock(new Date(it.endTs)) : "");
      row.appendChild(el("div", { class: "epg-time", text: timeStr }));

      const body = el("div", { class: "epg-body" });
      body.appendChild(el("div", { class: "epg-title", text: it.title || "Untitled" }));
      if (it.desc) {
        body.appendChild(el("div", { class: "epg-desc", text: it.desc, title: it.desc }));
      }
      if (isCurrent && it.startTs && it.endTs && it.endTs > it.startTs) {
        const pct = Math.max(0, Math.min(100, ((now - it.startTs) / (it.endTs - it.startTs)) * 100));
        const prog = el("div", { class: "epg-progress" });
        prog.appendChild(el("div", { class: "epg-progress-bar", style: `width:${pct.toFixed(1)}%` }));
        body.appendChild(prog);
      }
      row.appendChild(body);
      frag.appendChild(row);
    });
    container.appendChild(frag);

    // Scroll current into view
    const currentEl = container.querySelector(".epg-item.current");
    if (currentEl) {
      currentEl.scrollIntoView({ block: "nearest" });
    }
  }
  // ---------- MOVIES (VOD) ----------
  async function loadVod() {
    $("vodCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("vodGrid").innerHTML = '<div class="empty-state">Loading movies...</div>';

    const [catsRaw, streamsRaw] = await Promise.all([
      apiGet("/api/player_api.php?action=get_vod_categories"),
      apiGet("/api/player_api.php?action=get_vod_streams"),
    ]);

    const categories = Array.isArray(catsRaw) ? catsRaw : [];
    const streams = Array.isArray(streamsRaw) ? streamsRaw : [];
    const byCategory = new Map();
    byCategory.set("all", streams);
    for (const s of streams) {
      const cid = String(s.category_id ?? "uncategorized");
      if (!byCategory.has(cid)) byCategory.set(cid, []);
      byCategory.get(cid).push(s);
    }

    state.vod.categories = categories;
    state.vod.streams = streams;
    state.vod.byCategory = byCategory;
    state.vod.loaded = true;

    $("vodCount").textContent = String(streams.length);
    renderVodCategories();
    renderVodGrid();
  }

  function renderVodCategories() {
    const container = $("vodCategories");
    container.innerHTML = "";
    const byCat = state.vod.byCategory;
    const q = state.vod.search.trim().toLowerCase();

    const makeItem = (id, name, count) => {
      const item = el("div", { class: "category-item" + (state.vod.selectedCategory === id ? " active" : ""), dataset: { id } }, [
        el("span", { class: "category-name", text: name, title: name }),
        el("span", { class: "category-count", text: String(count) }),
      ]);
      item.addEventListener("click", () => {
        state.vod.selectedCategory = id;
        renderVodCategories();
        renderVodGrid();
      });
      return item;
    };

    container.appendChild(makeItem("all", "All movies", state.vod.streams.length));
    for (const cat of state.vod.categories) {
      const id = String(cat.category_id);
      const name = String(cat.category_name || "Unnamed");
      const count = (byCat.get(id) || []).length;
      if (q && !name.toLowerCase().includes(q)) continue;
      container.appendChild(makeItem(id, name, count));
    }
    if (container.children.length === 0) container.innerHTML = '<div class="loading-inline">No categories match.</div>';
  }

  function renderVodGrid() {
    const container = $("vodGrid");
    const catId = state.vod.selectedCategory;
    const q = state.vod.search.trim().toLowerCase();
    let list = state.vod.byCategory.get(catId) || [];
    if (q) list = list.filter((s) => String(s.name || "").toLowerCase().includes(q));

    const catName = catId === "all"
      ? "All movies"
      : (state.vod.categories.find((c) => String(c.category_id) === String(catId))?.category_name || "Category");
    $("vodCategoryTitle").textContent = catName;
    $("vodCategoryMeta").textContent = `${list.length} movie${list.length === 1 ? "" : "s"}`;

    container.innerHTML = "";
    if (list.length === 0) {
      container.innerHTML = '<div class="empty-state">No movies found.</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    const limit = Math.min(list.length, 500);
    for (let i = 0; i < limit; i++) frag.appendChild(buildVodCard(list[i]));
    container.appendChild(frag);
    if (list.length > limit) {
      container.appendChild(el("div", { class: "loading-inline", style: "grid-column:1/-1;", text: `Showing first ${limit} of ${list.length}. Use search to narrow.` }));
    }
  }

  function buildVodCard(item) {
    const id = String(item.stream_id);
    const name = String(item.name || "Untitled");
    const poster = safeImg(item.stream_icon || item.cover);
    const rating = item.rating || item.rating_5based || "";
    const year = item.year || (item.releaseDate ? String(item.releaseDate).slice(0, 4) : "");
    const isActive = state.vod.selectedStream && String(state.vod.selectedStream.stream_id) === id;

    const card = el("div", { class: "media-card" + (isActive ? " active" : ""), dataset: { id } });

    if (poster) {
      const img = el("img", { class: "media-poster", src: poster, alt: "", loading: "lazy" });
      img.onerror = () => {
        const ph = el("div", { class: "media-poster placeholder", html: '<svg width="36" height="36" viewBox="0 0 24 24" fill="none"><path d="M4 6h16v12H4z" stroke="currentColor" stroke-width="1.4"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>' });
        img.replaceWith(ph);
      };
      card.appendChild(img);
    } else {
      card.appendChild(el("div", { class: "media-poster placeholder", html: '<svg width="36" height="36" viewBox="0 0 24 24" fill="none"><path d="M4 6h16v12H4z" stroke="currentColor" stroke-width="1.4"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>' }));
    }

    const body = el("div", { class: "media-card-body" });
    body.appendChild(el("div", { class: "media-title", text: name, title: name }));
    const meta = el("div", { class: "media-meta" });
    if (rating) meta.appendChild(el("span", { class: "rating-badge", text: `★ ${rating}` }));
    if (year) meta.appendChild(el("span", { text: String(year) }));
    if (!rating && !year) meta.appendChild(el("span", { text: "Movie" }));
    body.appendChild(meta);
    card.appendChild(body);

    card.addEventListener("click", () => selectVod(item));
    return card;
  }

  async function selectVod(item) {
    state.vod.selectedStream = item;
    qa(".media-card", $("vodGrid")).forEach((n) => n.classList.toggle("active", n.dataset.id === String(item.stream_id)));

    const name = String(item.name || "Movie");
    $("vodNowTitle").textContent = name;
    $("vodNowSub").textContent = "Selected";

    // Render basic details immediately, then enrich with info
    renderVodDetail(item, null);

    try {
      const info = await apiGet(`/api/player_api.php?action=get_vod_info&vod_id=${encodeURIComponent(item.stream_id)}`);
      renderVodDetail(item, info);
    } catch (e) {
      // keep basic details
      console.warn("VOD info failed", e);
    }
  }

  function renderVodDetail(item, info) {
    const container = $("vodDetail");
    container.innerHTML = "";

    const movieData = info && info.info ? info.info : {};
    const name = String(movieData.name || movieData.movie_name || item.name || "Untitled");
    const poster = safeImg(movieData.cover_big || movieData.movie_image || movieData.cover || item.stream_icon);
    const plot = String(movieData.plot || movieData.description || movieData.desc || "").trim();
    const genre = String(movieData.genre || "").trim();
    const director = String(movieData.director || "").trim();
    const cast = String(movieData.cast || movieData.actors || "").trim();
    const rating = movieData.rating || item.rating || "";
    const duration = movieData.duration || movieData.duration_secs ? formatDuration(movieData.duration, movieData.duration_secs) : "";
    const year = movieData.releasedate ? String(movieData.releasedate).slice(0, 4) : (movieData.releaseDate ? String(movieData.releaseDate).slice(0,4) : (item.year || ""));
    const ext = (info && info.movie_data && info.movie_data.container_extension) ? info.movie_data.container_extension : (item.container_extension || "mp4");
    const streamId = (info && info.movie_data && info.movie_data.stream_id) ? info.movie_data.stream_id : item.stream_id;

    const card = el("div", { class: "detail-card" });

    if (poster) {
      const img = el("img", { class: "detail-poster", src: poster, alt: "" });
      img.onerror = () => { img.style.display = "none"; };
      card.appendChild(img);
    }

    const body = el("div", { class: "detail-body" });
    body.appendChild(el("h3", { class: "detail-title", text: name }));

    const meta = el("div", { class: "detail-meta-line" });
    if (year) meta.appendChild(el("span", { text: String(year) }));
    if (rating) meta.appendChild(el("span", { class: "rating-badge", text: `★ ${rating}` }));
    if (duration) meta.appendChild(el("span", { text: duration }));
    if (genre) meta.appendChild(el("span", { text: genre }));
    body.appendChild(meta);

    if (plot) body.appendChild(el("p", { class: "detail-plot", text: plot }));

    const extra = [];
    if (director) extra.push(`Director: ${director}`);
    if (cast) extra.push(`Cast: ${cast}`);
    if (extra.length) {
      body.appendChild(el("p", { class: "detail-plot", style: "max-height:60px; color:#9aa3b6; margin-bottom:12px;", text: extra.join(" • ") }));
    }

    const actions = el("div", { class: "detail-actions" });
    const playBtn = el("button", { class: "btn-play" }, [
      el("span", { html: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 6l10 6-10 6V6z" fill="currentColor"/></svg>' }),
      el("span", { text: "Play movie" }),
    ]);
    playBtn.addEventListener("click", () => playVod(streamId, ext, name));
    actions.appendChild(playBtn);
    body.appendChild(actions);

    card.appendChild(body);
    container.appendChild(card);
  }

  function formatDuration(durStr, durSecs) {
    if (durSecs) {
      const s = Number(durSecs);
      if (Number.isFinite(s) && s > 0) {
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        return h > 0 ? `${h}h ${m}m` : `${m}m`;
      }
    }
    if (durStr) {
      const s = String(durStr).trim();
      // sometimes "01:45:00" or "105 min"
      if (/^\d+:\d+/.test(s)) {
        const parts = s.split(":").map(Number);
        if (parts.length >= 2) {
          const h = parts[0], m = parts[1];
          return h > 0 ? `${h}h ${m}m` : `${m}m`;
        }
      }
      return s;
    }
    return "";
  }

  async function playVod(streamId, ext, name) {
    const safeExt = String(ext || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4";
    playSource(players.vod, {
      type: "movie",
      id: String(streamId),
      ext: safeExt,
      title: name,
      sub: safeExt.toUpperCase(),
    });
  }

  $("vodDiagBtn").addEventListener("click", () => showDiagnostics(players.vod));

  $("vodSearch").addEventListener("input", debounce((e) => {
    state.vod.search = e.target.value || "";
    renderVodCategories();
    renderVodGrid();
  }, 200));
  // ---------- SERIES ----------
  async function loadSeries() {
    $("seriesCategories").innerHTML = '<div class="loading-inline">Loading categories...</div>';
    $("seriesGrid").innerHTML = '<div class="empty-state">Loading series...</div>';

    const [catsRaw, seriesRaw] = await Promise.all([
      apiGet("/api/player_api.php?action=get_series_categories"),
      apiGet("/api/player_api.php?action=get_series"),
    ]);

    const categories = Array.isArray(catsRaw) ? catsRaw : [];
    const items = Array.isArray(seriesRaw) ? seriesRaw : [];
    const byCategory = new Map();
    byCategory.set("all", items);
    for (const s of items) {
      const cid = String(s.category_id ?? "uncategorized");
      if (!byCategory.has(cid)) byCategory.set(cid, []);
      byCategory.get(cid).push(s);
    }

    state.series.categories = categories;
    state.series.items = items;
    state.series.byCategory = byCategory;
    state.series.loaded = true;

    $("seriesCount").textContent = String(items.length);
    renderSeriesCategories();
    renderSeriesGrid();
  }

  function renderSeriesCategories() {
    const container = $("seriesCategories");
    container.innerHTML = "";
    const byCat = state.series.byCategory;
    const q = state.series.search.trim().toLowerCase();

    const makeItem = (id, name, count) => {
      const item = el("div", { class: "category-item" + (state.series.selectedCategory === id ? " active" : ""), dataset: { id } }, [
        el("span", { class: "category-name", text: name, title: name }),
        el("span", { class: "category-count", text: String(count) }),
      ]);
      item.addEventListener("click", () => {
        state.series.selectedCategory = id;
        renderSeriesCategories();
        renderSeriesGrid();
      });
      return item;
    };

    container.appendChild(makeItem("all", "All series", state.series.items.length));
    for (const cat of state.series.categories) {
      const id = String(cat.category_id);
      const name = String(cat.category_name || "Unnamed");
      const count = (byCat.get(id) || []).length;
      if (q && !name.toLowerCase().includes(q)) continue;
      container.appendChild(makeItem(id, name, count));
    }
    if (container.children.length === 0) container.innerHTML = '<div class="loading-inline">No categories match.</div>';
  }

  function renderSeriesGrid() {
    const container = $("seriesGrid");
    const catId = state.series.selectedCategory;
    const q = state.series.search.trim().toLowerCase();
    let list = state.series.byCategory.get(catId) || [];
    if (q) list = list.filter((s) => String(s.name || "").toLowerCase().includes(q));

    const catName = catId === "all"
      ? "All series"
      : (state.series.categories.find((c) => String(c.category_id) === String(catId))?.category_name || "Category");
    $("seriesCategoryTitle").textContent = catName;
    $("seriesCategoryMeta").textContent = `${list.length} series`;

    container.innerHTML = "";
    if (list.length === 0) {
      container.innerHTML = '<div class="empty-state">No series found.</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    const limit = Math.min(list.length, 500);
    for (let i = 0; i < limit; i++) frag.appendChild(buildSeriesCard(list[i]));
    container.appendChild(frag);
    if (list.length > limit) {
      container.appendChild(el("div", { class: "loading-inline", style: "grid-column:1/-1;", text: `Showing first ${limit} of ${list.length}. Use search to narrow.` }));
    }
  }

  function buildSeriesCard(item) {
    const id = String(item.series_id);
    const name = String(item.name || "Untitled");
    const poster = safeImg(item.cover);
    const rating = item.rating || "";
    const year = item.releaseDate ? String(item.releaseDate).slice(0, 4) : (item.year || "");
    const isActive = state.series.selectedSeries && String(state.series.selectedSeries.series_id) === id;

    const card = el("div", { class: "media-card" + (isActive ? " active" : ""), dataset: { id } });

    if (poster) {
      const img = el("img", { class: "media-poster", src: poster, alt: "", loading: "lazy" });
      img.onerror = () => {
        const ph = el("div", { class: "media-poster placeholder", html: '<svg width="36" height="36" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="12" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>' });
        img.replaceWith(ph);
      };
      card.appendChild(img);
    } else {
      card.appendChild(el("div", { class: "media-poster placeholder", html: '<svg width="36" height="36" viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="12" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M10 9l5 3-5 3V9z" fill="currentColor"/></svg>' }));
    }

    const body = el("div", { class: "media-card-body" });
    body.appendChild(el("div", { class: "media-title", text: name, title: name }));
    const meta = el("div", { class: "media-meta" });
    if (rating) meta.appendChild(el("span", { class: "rating-badge", text: `★ ${rating}` }));
    if (year) meta.appendChild(el("span", { text: String(year) }));
    if (!rating && !year) meta.appendChild(el("span", { text: "Series" }));
    body.appendChild(meta);
    card.appendChild(body);

    card.addEventListener("click", () => selectSeries(item));
    return card;
  }

  async function selectSeries(item) {
    state.series.selectedSeries = item;
    state.series.seriesInfo = null;
    qa(".media-card", $("seriesGrid")).forEach((n) => n.classList.toggle("active", n.dataset.id === String(item.series_id)));

    $("seriesNowTitle").textContent = String(item.name || "Series");
    $("seriesNowSub").textContent = "Select an episode";

    const container = $("seriesDetail");
    container.innerHTML = '<div class="loading-inline">Loading series info...</div>';

    try {
      const info = await apiGet(`/api/player_api.php?action=get_series_info&series_id=${encodeURIComponent(item.series_id)}`);
      state.series.seriesInfo = info;
      renderSeriesDetail(item, info);
    } catch (e) {
      container.innerHTML = `<div class="error-inline">Failed to load series info: ${escapeHtml(e.message)}</div>`;
    }
  }

  function renderSeriesDetail(item, info) {
    const container = $("seriesDetail");
    container.innerHTML = "";

    const meta = (info && info.info) ? info.info : {};
    const name = String(meta.name || item.name || "Series");
    const poster = safeImg(meta.cover || item.cover);
    const plot = String(meta.plot || item.plot || "").trim();
    const genre = String(meta.genre || "").trim();
    const rating = meta.rating || item.rating || "";
    const year = meta.releaseDate ? String(meta.releaseDate).slice(0, 4) : (item.releaseDate ? String(item.releaseDate).slice(0,4) : "");

    const header = el("div", { class: "series-header" });
    if (poster) {
      const img = el("img", { class: "detail-poster", src: poster, alt: "" });
      img.onerror = () => { img.style.display = "none"; };
      header.appendChild(img);
    }
    const body = el("div", { class: "detail-body" });
    body.appendChild(el("h3", { class: "detail-title", text: name }));
    const metaLine = el("div", { class: "detail-meta-line" });
    if (year) metaLine.appendChild(el("span", { text: String(year) }));
    if (rating) metaLine.appendChild(el("span", { class: "rating-badge", text: `★ ${rating}` }));
    if (genre) metaLine.appendChild(el("span", { text: genre }));
    body.appendChild(metaLine);
    if (plot) body.appendChild(el("p", { class: "detail-plot", text: plot }));
    header.appendChild(body);
    container.appendChild(header);

    // Episodes: XC returns episodes as object keyed by season number, or sometimes arrays
    const episodes = info && info.episodes ? info.episodes : {};
    const seasonKeys = Object.keys(episodes).sort((a, b) => Number(a) - Number(b));

    if (seasonKeys.length === 0) {
      container.appendChild(el("div", { class: "empty-state small", text: "No episodes found for this series." }));
      return;
    }

    for (const seasonKey of seasonKeys) {
      const seasonBlock = el("div", { class: "season-block" });
      seasonBlock.appendChild(el("div", { class: "season-title", text: `Season ${seasonKey}` }));
      const list = el("div", { class: "episode-list" });
      const eps = Array.isArray(episodes[seasonKey]) ? episodes[seasonKey] : [];
      eps.sort((a, b) => Number(a.episode_num) - Number(b.episode_num));
      for (const ep of eps) {
        list.appendChild(buildEpisodeItem(ep, seasonKey, name));
      }
      if (eps.length === 0) {
        list.appendChild(el("div", { class: "muted small", style: "padding:8px 4px;", text: "No episodes in this season." }));
      }
      seasonBlock.appendChild(list);
      container.appendChild(seasonBlock);
    }
  }

  function buildEpisodeItem(ep, seasonKey, seriesName) {
    const epNum = ep.episode_num != null ? String(ep.episode_num) : "?";
    const title = String(ep.title || ep.name || `Episode ${epNum}`);
    const epId = String(ep.id || "");
    const ext = String(ep.container_extension || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4";
    const duration = (ep.info && ep.info.duration) ? String(ep.info.duration) : (ep.info && ep.info.duration_secs ? formatDuration(null, ep.info.duration_secs) : "");

    const item = el("div", { class: "episode-item", dataset: { id: epId } });
    item.appendChild(el("div", { class: "episode-num", text: epNum }));
    item.appendChild(el("div", { class: "episode-name", text: title, title }));
    if (duration) item.appendChild(el("div", { class: "episode-dur", text: duration }));

    item.addEventListener("click", () => {
      qa(".episode-item", $("seriesDetail")).forEach((n) => n.classList.toggle("active", n.dataset.id === epId));
      playEpisode(epId, ext, seriesName, seasonKey, epNum, title);
    });
    return item;
  }

  async function playEpisode(epId, ext, seriesName, seasonKey, epNum, title) {
    if (!epId) return;
    const safeExt = String(ext || "mp4").replace(/[^a-zA-Z0-9]/g, "") || "mp4";
    const fullTitle = `${seriesName} - S${seasonKey}E${epNum}`;
    playSource(players.series, {
      type: "series",
      id: String(epId),
      ext: safeExt,
      title: fullTitle,
      sub: title,
    });
  }

  $("seriesDiagBtn").addEventListener("click", () => showDiagnostics(players.series));

  $("seriesSearch").addEventListener("input", debounce((e) => {
    state.series.search = e.target.value || "";
    renderSeriesCategories();
    renderSeriesGrid();
  }, 200));

  // ---------- Init ----------
  const loginNote = document.querySelector(".login-note");
  if (loginNote) loginNote.textContent += ` · UI v${APP_VERSION}`;
  fetch("/api/health").then((r) => r.json()).then((d) => { serverVersion = d.version || ""; }).catch(() => {});
  restoreSession();
})();
