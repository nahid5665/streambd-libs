/**
 * CineFreak addon for StreamBD
 * ---------------------------------------------------------------------------
 * Site      : https://cinefreak.net  (mirror: https://cinefreak.ca)
 * Search    : /search-api.php?q=<title>&pg=1  -> [{ t, l, c, q, ... }]
 * Post page : https://cinefreak.net/<slug>/
 *
 * The post page exposes three ways to play a title:
 *
 *  1) DIRECT map (no challenge, instant):
 *       const DIRECT = { "m": "https://streambox.one/e/<id>" }        (movie)
 *       const DIRECT = { "e0_0": "https://streambox.one/e/<id>" }     (episode)
 *     The embed page points at a "studio-hub.vidzer.me" gateway. Flow:
 *       POST <gw>/c                      -> { c: challenge, b: bits }
 *       PoW: solve(c + "|" + server + "|ok", bits) with the small WASM
 *            shipped in the player page (embedded below, 1.2 KB)
 *       POST <gw>/t  m,c,p,s=ok,n=1      -> { u: master.m3u8, i: meta, k, e }
 *     `u` is a normal multi-audio HLS master playlist (no cookies needed).
 *
 *  2) CineFreak play API (wp-json/cf/v1/pl/<key>):
 *       POST op=play&ep=<m|e0_0>&ts=<turnstile token>
 *       -> { state:"ready", url:"https://hub.vidzer.me/player/<ticket>" }
 *     The ticket page has the same data-gw/data-default attributes, so it is
 *     resolved with the same gateway flow. Needs a Cloudflare Turnstile token.
 *
 *  3) CineCloud download links (https://cinecloud.top/f/<token>):
 *       GET /f/<tok>  ->  GET /f/<tok>/n  ->  POST /f/<tok>/unlock { ts, bc }
 *       -> server buttons -> 307 to a direct file URL.
 *     Also gated by Cloudflare Turnstile (sitekey below). WITHOUT a valid
 *     token CineCloud answers with hidden decoy buttons and a "does not play
 *     in this app" promo MP4; those are detected and discarded.
 *
 * Because of (2)/(3), if no Turnstile token / solver key is configured the
 * addon still returns every instant DIRECT stream it can find, plus a
 * type:"embed" source for the post page (StreamBD opens it in a WebView
 * where the site's own player + Turnstile work normally).
 *
 * Turnstile tokens are short-lived (~5 min, single use) and bound to a
 * sitekey, so they can only be obtained from a browser/solver at call time.
 * Optional configuration (edit below or set the matching env var):
 *   CINEFREAK_CAPSOLVER_KEY   Capsolver key   (AntiTurnstileTaskProxyLess)
 *   CINEFREAK_2CAPTCHA_KEY    2Captcha key    (method=turnstile)
 *   CINEFREAK_PLAY_TS         paste a fresh token for the CineFreak player
 *   CINEFREAK_CLOUD_TS        paste a fresh token for CineCloud
 *
 * Contract:
 *   module.exports = async function (type, tmdbId, season, episode)
 *   returns [{ url, quality, provider, type, headers }]
 */

(function () {
  "use strict";

  // ---------------------------------------------------------------- config

  const CONFIG = {
    // Optional paid Turnstile solver keys (leave blank to disable).
    capsolverKey: "",
    twoCaptchaKey: "",
    // Optional manual Turnstile tokens (valid ~5 minutes, single-use).
    playToken: "",
    cloudToken: "",
  };

  const TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
  const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  const SITE = "https://cinefreak.net";
  // Live mirrors (the domain rotates; primary is tried first, then these).
  const MIRRORS = [
    "https://cinefreak.net",
    "https://cinefreak.co",
    "https://cinefreak.ca",
    "https://cinefreak.ch",
    "https://new1.cinefreak.link",
    "https://cinefreak.mryaga.top",
  ];
  const PROVIDER = "CineFreak";

  // Cloudflare Turnstile site keys (per-site, tokens are not interchangeable).
  const PLAY_TS_SITEKEY = "0x4AAAAAAFUUpvP7IaTI_12V";
  const CLOUD_TS_SITEKEY = "0x4AAAAAAFUBbDesHlySPLsN";

  // The tiny PoW WASM from streambox/hub player.js (exports: buf, seedOf,
  // open, solve, memory). Only `buf` + `solve` are used by the addon.
  const POW_WASM_B64 =
    "AGFzbQEAAAABGQRgAX8Bf2ACf38Bf2ADf39/AGADf39/AX8DBQQAAQIDBQMBAAAGGgV/" +
    "AUEAC38BQQALfwFBAAt/AUEAC38BQQALBygFA2J1ZgAABnNlZWRPZgABBG9wZW4AAgVz" +
    "b2x2ZQADBm1lbW9yeQIACvoIBCMBAX8gAEH/hwRqQRB2IgA/ACIBSgRAIAAgAWtAABoL" +
    "QYAIC14BAn9BxbvyiHghAgNAIAEgA0oEQCACIAAgA2otAABzQZODgAhsIQIgA0EBaiED" +
    "DAELCyACQZXTx94FcyIAIABBD3ZzQe347OACbCIAIABBDHZzIgBBufPd8XkgABsL3wQB" +
    "BX8gAkEddiEGIAFBAnYhBSACJAADQCADIAVJBEAgBkEDRiAGQQFGcgRAIwBBjczlAGxB" +
    "3+a74wNqJAAFIAZBBkYEQCMAQbWc6QpsQQFqJAAFIAZBBEYEQCMAIwBBBXRzJAAjACMA" +
    "QRF2cyQAIwAjAEENdHMkAAUgBkEHRgRAIwAjAEEGdHMkACMAIwBBFXZzJAAjACMAQQd0" +
    "cyQABSMAIwBBDXRzJAAjACMAQRF2cyQAIwAjAEEFdHMkAAsLCwsgACADQQJ0aiICAn8g" +
    "AigCACEHIwAhAgJAAkACQAJAAkACQAJAAkAgBg4HAAECAwQFBgcLIAIgB3MMBwsgByAC" +
    "awwGCyACIAcgAkEbdiICQQEgAht4cwwFCyACIAdzIgJBgP6DeHFBCHcgAkH/gfwHcUEI" +
    "eHIMBAsgByACQbHz3fF5bHMMAwsgByADQeuUr694bGsgAnMMAgsgAiAHc0F/cwwBCyAC" +
    "IAdzQQd4CzYCACADQQFqIQMMAQsLIAFBA3EEQCAGQQNGIAZBAUZyBEAjAEGNzOUAbEHf" +
    "5rvjA2okAAUgBkEGRgRAIwBBtZzpCmxBAWokAAUgBkEERgRAIwAjAEEFdHMkACMAIwBB" +
    "EXZzJAAjACMAQQ10cyQABSAGQQdGBEAjACMAQQZ0cyQAIwAjAEEVdnMkACMAIwBBB3Rz" +
    "JAAFIwAjAEENdHMkACMAIwBBEXZzJAAjACMAQQV0cyQACwsLCyMAIQIDQCAEIAFBA3FJ" +
    "BEAgACAFQQJ0IARqaiIDIAMtAAAgAiAEQQN0dnM6AAAgBEEBaiEEDAELCwsLkwMBA38D" +
    "QEGWpY7PeyQBQeuUr694JAJBhJOTp30kA0Gv1tO+AiQEQQAhAwNAIAEgA0oEQCAAIANq" +
    "LQAAIgUjAXNBk4OACGwkASMCIAVqQeuUr694bCMBQQ12cyQCIAVBr9bTvgJsIwMjAnNB" +
    "BXdqJAMjASMEIwNzQbHP2bIBbGokBCADQQFqIQMMAQsLQQAhAwNAIANBBEkEQCAEIANB" +
    "A3R2Qf8BcSIFIwFzQZODgAhsJAEjAiAFakHrlK+veGwjAUENdnMkAiAFQa/W074CbCMD" +
    "IwJzQQV3aiQDIwEjBCMDc0Gxz9myAWxqJAQgA0EBaiEDDAELC0EAIQMDQCADQQRJBEAj" +
    "ASMEQQt3cyQBIwEjAUEQdnNB65Svr3hsJAEjASMDIwJBB3ZzcyQBIwEgA3NBk4OACGwk" +
    "ASMCIANqQeuUr694bCMBQQ12cyQCIANBr9bTvgJsIwMjAnNBBXdqJAMjASMEIwNzQbHP" +
    "2bIBbGokBCADQQFqIQMMAQsLIwFBICACa3YEQCAEQQFqIQQMAQsLIAQL";

  // ------------------------------------------------------------------ utils

  function log(msg) {
    try {
      if (typeof console !== "undefined" && console.log) console.log("[" + PROVIDER + "] " + msg);
    } catch (_) {}
  }

  function sleep(ms) {
    return new Promise(function (res) {
      setTimeout(res, ms);
    });
  }

  function envGet(name) {
    try {
      if (typeof process !== "undefined" && process && process.env && process.env[name]) {
        return String(process.env[name]).trim();
      }
    } catch (_) {}
    return "";
  }

  function safeJson(text) {
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }

  function cleanText(s) {
    return String(s || "")
      .replace(/<[^>]*>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&#0?38;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;|&#8217;|&#x27;/gi, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function norm(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[\u2010-\u2015]/g, "-")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function yearOf(s) {
    const m = String(s || "").match(/\b(19|20)\d{2}\b/);
    return m ? parseInt(m[0], 10) : 0;
  }

  function toInt(v, d) {
    const n = parseInt(String(v), 10);
    return isFinite(n) && n > 0 ? n : d;
  }

  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch (_) {
      return "";
    }
  }

  function rand24() {
    const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
    let s = "";
    for (let i = 0; i < 24; i++) s += abc.charAt(Math.floor(Math.random() * abc.length));
    return s;
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function extractAttr(html, name) {
    const re = new RegExp("\\b" + name + "\\s*=\\s*[\"']([^\"']*)[\"']", "i");
    const m = re.exec(html);
    return m ? cleanText(m[1]) : "";
  }

  function fetchText(url, opts) {
    opts = opts || {};
    const headers = {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    };
    if (opts.referer) headers.Referer = opts.referer;
    if (opts.origin) headers.Origin = opts.origin;
    if (opts.headers) {
      for (const k in opts.headers) headers[k] = opts.headers[k];
    }
    const init = { method: opts.method || "GET", headers: headers, redirect: "follow" };
    if (opts.body != null) init.body = opts.body;
    return fetch(url, init)
      .then(function (res) {
        return res.text().then(function (text) {
          const ok = res.ok !== undefined ? !!res.ok : res.status >= 200 && res.status < 300;
          return { ok: ok, status: res.status, text: text, url: res.url || url, headers: res.headers };
        });
      })
      .catch(function (e) {
        return { ok: false, status: 0, text: "", url: url, headers: null, error: String((e && e.message) || e) };
      });
  }

  function fetchJson(url, opts) {
    return fetchText(url, opts).then(function (r) {
      return { ok: r.ok, status: r.status, json: safeJson(r.text), text: r.text, url: r.url };
    });
  }

  // Remove the anti-bot decoy containers (off-screen links marked aria-hidden).
  function stripHidden(html) {
    let out = String(html || "");
    const classes = ["c52ab8e", "c1b949f"];
    for (let ci = 0; ci < classes.length; ci++) {
      for (let guard = 0; guard < 8; guard++) {
        const re = new RegExp("<div[^>]*class=[\"'][^\"']*\\b" + classes[ci] + "\\b[^\"']*[\"'][^>]*>", "i");
        const m = re.exec(out);
        if (!m) break;
        const div = readDivAt(out, m.index);
        if (!div) break;
        out = out.slice(0, m.index) + out.slice(div.end);
      }
    }
    return out;
  }

  // Given the index of an opening <div ...>, return inner HTML and end offset.
  function readDivAt(html, start) {
    const openEnd = html.indexOf(">", start);
    if (openEnd < 0) return null;
    let depth = 1;
    const re = /<\/?div\b[^>]*>/gi;
    re.lastIndex = openEnd + 1;
    let m;
    while ((m = re.exec(html)) !== null) {
      if (m[0].charAt(1) === "/") depth--;
      else depth++;
      if (depth === 0) {
        return { inner: html.slice(openEnd + 1, m.index), end: re.lastIndex };
      }
    }
    return { inner: html.slice(openEnd + 1), end: html.length };
  }

  // ------------------------------------------------------------------ PoW

  let _powExports = null;

  function powExports() {
    if (_powExports) return _powExports;
    if (typeof WebAssembly === "undefined") throw new Error("WebAssembly unavailable");
    const mod = new WebAssembly.Module(b64ToBytes(POW_WASM_B64));
    const inst = new WebAssembly.Instance(mod, {});
    _powExports = inst.exports;
    return _powExports;
  }

  // Proof for studio-hub: challenge data = "<c>|<server>|ok", solve -> uint32
  function powSolve(seedStr, bits) {
    const ex = powExports();
    const bytes = new TextEncoder().encode(seedStr);
    const off = ex.buf(bytes.length);
    new Uint8Array(ex.memory.buffer).set(bytes, off);
    return ex.solve(off, bytes.length, bits) >>> 0;
  }

  // ------------------------------------------------------- studio-hub gateway

  // Width-based label (widescreen films report e.g. 1920x800, which is 1080p).
  function resolutionLabel(width, height) {
    if (width >= 3200 || height >= 2160) return "2160p";
    if (width >= 2200 || height >= 1440) return "1440p";
    if (width >= 1700 || height >= 1080) return "1080p";
    if (width >= 1100 || height >= 720) return "720p";
    if (width >= 700 || height >= 480) return "480p";
    if (width > 0) return width + "p";
    return "";
  }

  function parseMasterHeight(m3u8) {
    let height = 0;
    let width = 0;
    let variants = 0;
    const re = /#EXT-X-STREAM-INF:[^\r\n]*RESOLUTION=(\d+)x(\d+)/gi;
    let m;
    while ((m = re.exec(m3u8)) !== null) {
      variants++;
      const w = parseInt(m[1], 10);
      const h = parseInt(m[2], 10);
      if (h > height) height = h;
      if (w > width) width = w;
    }
    if (!variants) {
      if (/#EXTINF/i.test(m3u8) && !/#EXT-X-ERROR/i.test(m3u8)) return { ok: true, height: 0, width: 0 };
      return { ok: false, height: 0, width: 0 };
    }
    return { ok: true, height: height, width: width };
  }

  function mediaHeaders(pageUrl) {
    const origin = originOf(pageUrl);
    const h = { "User-Agent": UA };
    if (origin) {
      h.Referer = origin + "/";
      h.Origin = origin;
    }
    return h;
  }

  async function probeMaster(url, referer) {
    const r = await fetchText(url, {
      referer: referer,
      headers: { Accept: "application/vnd.apple.mpegurl,*/*" },
    });
    if (!r.ok || r.text.indexOf("#EXTM3U") === -1) return { ok: false, height: 0 };
    return parseMasterHeight(r.text);
  }

  // POST <gw>/c -> PoW -> POST <gw>/t -> verify master playlist -> stream entry.
  async function gatewayResolve(gwBase, serverId, pageUrl) {
    gwBase = String(gwBase || "").replace(/\/+$/, "");
    serverId = String(serverId || "").trim();
    if (!gwBase || !serverId) return null;
    const origin = originOf(pageUrl);
    const headers = {
      "User-Agent": UA,
      Accept: "*/*",
      Origin: origin,
      Referer: pageUrl,
      "Content-Type": "text/plain;charset=UTF-8",
    };

    // 1) challenge
    const cRes = await fetchText(gwBase + "/c", { method: "POST", headers: headers, body: "" });
    const cj = safeJson(cRes.text);
    if (!cj || !cj.c) {
      log("gateway /c failed: " + cRes.status);
      return null;
    }

    // 2) proof of work
    let proof;
    try {
      proof = String(powSolve(cj.c + "|" + serverId + "|ok", cj.b || 15));
    } catch (e) {
      log("gateway PoW failed: " + ((e && e.message) || e));
      return null;
    }

    // 3) ticket
    const body =
      "m=" + encodeURIComponent(serverId) +
      "&c=" + encodeURIComponent(cj.c) +
      "&p=" + encodeURIComponent(proof) +
      "&s=ok&n=1";
    const tRes = await fetchText(gwBase + "/t", { method: "POST", headers: headers, body: body });
    const tj = safeJson(tRes.text);
    if (!tj || !tj.u) {
      log("gateway /t failed: " + tRes.status + " " + String(tRes.text || "").slice(0, 60));
      return null;
    }

    // 4) verify and label from the master playlist
    const info = await probeMaster(tj.u, pageUrl);
    if (!info.ok) {
      log("gateway master playlist invalid");
      return null;
    }
    const q = resolutionLabel(info.width, info.height);
    return {
      url: tj.u,
      quality: (q ? q + " " : "") + "Auto HLS",
      label: "StreamBox HLS",
      type: "hls",
      headers: mediaHeaders(pageUrl),
    };
  }

  // A player/embed URL -> direct HLS stream (if resolvable). Works for
  // streambox.one/e/<id> and hub.vidzer.me/player/<ticket> (same player.js).
  async function resolvePlayerUrl(playerUrl, referer) {
    const out = [];
    const u = String(playerUrl || "").trim();
    if (!u) return out;

    // direct media URL
    if (/\.m3u8(\?|#|$)/i.test(u)) {
      const info = await probeMaster(u, referer);
      if (info.ok) {
        const q = resolutionLabel(info.width, info.height);
        out.push({ url: u, quality: (q ? q + " " : "") + "Auto HLS", label: "Direct HLS", type: "hls", headers: mediaHeaders(referer) });
      }
      return out;
    }
    if (/\.(mp4|mkv|webm)(\?|#|$)/i.test(u)) {
      out.push({ url: u, quality: "Auto", label: "Direct", type: "direct", headers: { "User-Agent": UA } });
      return out;
    }

    // streambox / vidzer player page
    const page = await fetchText(u, { referer: referer });
    if (page.ok && page.text) {
      const gateway = extractAttr(page.text, "data-gw");
      const serverId = extractAttr(page.text, "data-default");
      if (gateway && serverId) {
        const s = await gatewayResolve(gateway, serverId, u);
        if (s) out.push(s);
      } else {
        log("player page has no gateway attributes");
      }
    } else {
      log("player page fetch failed: " + page.status);
    }
    return out;
  }

  // --------------------------------------------------------------- Turnstile

  async function solveWithCapsolver(key, sitekey, pageUrl) {
    const create = await fetchJson("https://api.capsolver.com/createTask", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientKey: key,
        task: { type: "AntiTurnstileTaskProxyLess", websiteURL: pageUrl, websiteKey: sitekey },
      }),
    });
    const cj = create.json;
    if (!cj || cj.errorId || !cj.taskId) {
      log("capsolver createTask failed: " + String(create.text || "").slice(0, 80));
      return "";
    }
    for (let i = 0; i < 8; i++) {
      await sleep(1500);
      const res = await fetchJson("https://api.capsolver.com/getTaskResult", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ clientKey: key, taskId: cj.taskId }),
      });
      const rj = res.json;
      if (!rj) continue;
      if (rj.status === "ready" && rj.solution && rj.solution.token) return rj.solution.token;
      if (rj.errorId) {
        log("capsolver error: " + String(rj.errorDescription || rj.errorCode || "").slice(0, 80));
        return "";
      }
    }
    return "";
  }

  async function solveWith2Captcha(key, sitekey, pageUrl) {
    const inRes = await fetchText("https://2captcha.com/in.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body:
        "key=" + encodeURIComponent(key) +
        "&method=turnstile&sitekey=" + encodeURIComponent(sitekey) +
        "&pageurl=" + encodeURIComponent(pageUrl) + "&json=1",
    });
    const ij = safeJson(inRes.text);
    if (!ij || String(ij.status) !== "1" || !ij.request) {
      log("2captcha in.php failed: " + String(inRes.text || "").slice(0, 80));
      return "";
    }
    for (let i = 0; i < 4; i++) {
      await sleep(3000);
      const res = await fetchText(
        "https://2captcha.com/res.php?key=" + encodeURIComponent(key) +
          "&action=get&id=" + encodeURIComponent(ij.request) + "&json=1",
        { headers: { Accept: "application/json" } }
      );
      const rj = safeJson(res.text);
      if (!rj) continue;
      if (String(rj.status) === "1" && rj.request) return String(rj.request);
      if (rj.request && String(rj.request).indexOf("CAPCHA_NOT_READY") === -1) {
        log("2captcha error: " + String(rj.request).slice(0, 80));
        return "";
      }
    }
    return "";
  }

  // kind: "play" (CineFreak player) | "cloud" (CineCloud unlock)
  async function getTurnstileToken(kind, cloudUrl, postUrl, sitekey) {
    const manual =
      (kind === "play" ? CONFIG.playToken || envGet("CINEFREAK_PLAY_TS") : CONFIG.cloudToken || envGet("CINEFREAK_CLOUD_TS"));
    if (manual) {
      log("using manual Turnstile token (" + kind + ")");
      return manual;
    }
    const pageUrl = kind === "cloud" ? cloudUrl : postUrl;
    const capKey = CONFIG.capsolverKey || envGet("CINEFREAK_CAPSOLVER_KEY");
    if (capKey) {
      log("solving Turnstile with Capsolver (" + kind + ")");
      const t = await solveWithCapsolver(capKey, sitekey, pageUrl);
      if (t) return t;
    }
    const twoKey = CONFIG.twoCaptchaKey || envGet("CINEFREAK_2CAPTCHA_KEY");
    if (twoKey) {
      log("solving Turnstile with 2Captcha (" + kind + ")");
      const t = await solveWith2Captcha(twoKey, sitekey, pageUrl);
      if (t) return t;
    }
    return "";
  }

  // --------------------------------------------------------------- CineCloud

  function isPromoUrl(u) {
    let s = String(u || "");
    try {
      s = decodeURIComponent(s);
    } catch (_) {}
    return /watch\s*online\s*\(hd\)\.mp4/i.test(s) || /CINEFREAK\.NET\s*-\s*Watch\s+Online/i.test(s);
  }

  function mediaKind(url) {
    return /\.m3u8(\?|#|$)/i.test(url) ? "hls" : "direct";
  }

  // Unlock one CineCloud /f/<token> page and follow its real server buttons.
  // Returns { streams: [...], rejected: true } when the token was refused.
  async function resolveCloudLink(cloudUrl, quality, token, postUrl) {
    const out = [];
    const result = { streams: out, rejected: false };
    const origin = originOf(cloudUrl);

    // 1) load page + cookies
    await fetchText(cloudUrl, { referer: postUrl });

    // 2) browser-presence nonce
    const nRes = await fetchText(cloudUrl + "/n", {
      referer: cloudUrl,
      origin: origin,
      headers: { Accept: "application/json" },
    });
    const nj = safeJson(nRes.text);
    const nonce = (nj && nj.n) || "";

    // 3) unlock (ts = Turnstile token)
    const body = "ts=" + encodeURIComponent(token || "") + "&bc=" + encodeURIComponent(nonce);
    const uRes = await fetchText(cloudUrl + "/unlock", {
      method: "POST",
      referer: cloudUrl,
      origin: origin,
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "*/*" },
      body: body,
    });
    const uj = safeJson(uRes.text);
    if (!uj || !uj.ok || !uj.html) {
      log("cloud unlock failed: " + uRes.status + " " + String(uRes.text || "").slice(0, 60));
      result.rejected = true;
      return result;
    }

    // 4) visible server buttons only (hidden decoy container removed)
    const html = stripHidden(uj.html);
    const links = [];
    const are = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let am;
    while ((am = are.exec(html)) !== null) {
      const hm = /href="(\/f\/[A-Za-z0-9_-]+)"/i.exec(am[1]);
      if (!hm) continue;
      const abs = origin + hm[1];
      if (links.indexOf(abs) === -1) links.push(abs);
    }
    if (!links.length) {
      log("cloud unlock returned no server buttons");
      result.rejected = true;
      return result;
    }

    // 5) follow up to 3 buttons. GET + Range:0-0 (the native bridge turns
    //    HEAD into GET; Range keeps the body to 1 byte) -> res.url = file.
    let tried = 0;
    for (const link of links) {
      if (tried >= 3) break;
      tried++;
      const p = await fetchText(link, {
        referer: cloudUrl,
        origin: origin,
        headers: {
          "User-Agent": UA,
          Cookie: "cf_dl=" + rand24(),
          Range: "bytes=0-0",
          Accept: "*/*",
        },
      });
      const finalUrl = p.url || "";
      if (!finalUrl) continue;
      if (isPromoUrl(finalUrl)) {
        // Every button on this page points at the promo clip when the
        // Turnstile token was not accepted: no point trying more.
        log("cloud: promo fallback (Turnstile token rejected)");
        result.rejected = true;
        break;
      }
      if (!/\.(mp4|mkv|m3u8|webm)(\?|#|$)/i.test(finalUrl)) continue;
      out.push({
        url: finalUrl,
        quality: quality || "HD",
        label: "Cloud",
        type: mediaKind(finalUrl),
        headers: mediaHeaders(postUrl),
      });
      break;
    }
    return result;
  }

  // --------------------------------------------------------- post HTML parsing

  function parseJsObject(html, name) {
    const re = new RegExp("(?:const|let|var)\\s+" + name + "\\s*=\\s*(\\{[\\s\\S]*?\\})\\s*;");
    const m = re.exec(html);
    if (!m) return null;
    return safeJson(m[1]);
  }

  function parseJsString(html, name) {
    const re = new RegExp("(?:const|let|var)\\s+" + name + "\\s*=\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
    const m = re.exec(html);
    if (!m) return "";
    return safeJson("\"" + m[1] + "\"") || m[1];
  }

  function parseEpRange(v) {
    const s = String(v == null ? "" : v);
    let m = /(\d+)\s*[-\u2013\u2014]\s*(\d+)/.exec(s);
    if (m) return { start: parseInt(m[1], 10), end: parseInt(m[2], 10) };
    m = /(\d+)/.exec(s);
    if (m) return { start: parseInt(m[1], 10), end: parseInt(m[1], 10) };
    return null;
  }

  function seasonNumberOf(obj) {
    if (!obj) return 0;
    if (obj.season_number != null) return toInt(obj.season_number, 0);
    const m = /(\d+)/.exec(String(obj.season_name || obj.name || ""));
    return m ? parseInt(m[1], 10) : 0;
  }

  // dataset -> play entries for this episode, most specific first.
  // Single-episode entries ("01", k:"e") come before combo packs ("01-05",
  // k:"p"): on combo season pages the single entries carry the DIRECT keys
  // (e.g. "ssb-78" -> streambox.one/e/...), while packs use "e0_0" keys.
  function episodeEntries(dataset, isMovie, season, episode) {
    if (!dataset) return [];
    if (isMovie) return [{ sources: typeof dataset.sources === "string" ? dataset.sources : "m", label: "Movie" }];
    const seasons = Array.isArray(dataset.seasons) ? dataset.seasons : [];
    if (!seasons.length) return [];
    const wantS = toInt(season, 1);
    const wantE = toInt(episode, 1);
    let seasonObj = null;
    for (const s of seasons) {
      if (seasonNumberOf(s) === wantS) {
        seasonObj = s;
        break;
      }
    }
    if (!seasonObj) seasonObj = seasons[wantS - 1] || seasons[0];
    const eps = Array.isArray(seasonObj.episodes) ? seasonObj.episodes : [];
    if (!eps.length) return [];
    const out = [];
    function push(e) {
      if (e && out.indexOf(e) === -1) out.push(e);
    }
    // 1) exact single-episode entry (ep_num is a plain number, not a range)
    for (const e of eps) {
      const raw = String(e.ep_num != null ? e.ep_num : e.label || "");
      if (!/[-\u2013\u2014]/.test(raw)) {
        const r = parseEpRange(raw);
        if (r && r.start === wantE) push(e);
      }
    }
    // 2) combo pack covering the episode
    for (const e of eps) {
      const raw = String(e.ep_num != null ? e.ep_num : e.label || "");
      if (/[-\u2013\u2014]/.test(raw)) {
        const r = parseEpRange(raw);
        if (r && wantE >= r.start && wantE <= r.end) push(e);
      }
    }
    // 3) any entry whose number starts at the episode, then the nearest previous one
    for (const e of eps) {
      const r = parseEpRange(e.ep_num != null ? e.ep_num : e.label);
      if (r && r.start === wantE) push(e);
    }
    if (!out.length) {
      let k = 0;
      for (const e of eps) {
        const r = parseEpRange(e.ep_num != null ? e.ep_num : e.label);
        if (r && r.start > wantE) break;
        k++;
      }
      push(eps[Math.min(Math.max(k - 1, 0), eps.length - 1)] || eps[0]);
    }
    return out;
  }

  function pickEpisodeEntry(dataset, isMovie, season, episode) {
    const list = episodeEntries(dataset, isMovie, season, episode);
    return list.length ? list[0] : null;
  }

  function qualityFromLabel(s) {
    s = String(s || "");
    const parts = [];
    if (/\b4k\b|2160p/i.test(s)) parts.push("2160p");
    else if (/1080p/i.test(s)) parts.push("1080p");
    else if (/720p/i.test(s)) parts.push("720p");
    else if (/480p/i.test(s)) parts.push("480p");
    else if (/\bSD\b/i.test(s)) parts.push("SD");
    if (/HEVC/i.test(s)) parts.push("HEVC");
    else if (/\bHQ\b/i.test(s)) parts.push("HQ");
    return parts.join(" ").trim() || "HD";
  }

  // Movie layout: <h4 class="movie-title">... 480p ...</h4> <div class="dlbtn-container"> ... </div>
  function parseMovieLinks(html) {
    const out = [];
    const re =
      /<h4[^>]*class="[^"]*movie-title[^"]*"[^>]*>([\s\S]*?)<\/h4>\s*<div[^>]*class="[^"]*dlbtn-container[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const label = cleanText(m[1]);
      const body = m[2];
      const are = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let am;
      while ((am = are.exec(body)) !== null) {
        const attrs = am[1];
        if (!/dlbtn-(?:download|watch)/i.test(attrs)) continue;
        const hm = /href="(https?:\/\/[^"]*\/f\/[A-Za-z0-9_-]+)"/i.exec(attrs);
        if (!hm) continue;
        out.push({ quality: qualityFromLabel(label), url: hm[1], label: label });
      }
    }
    return out;
  }

  // Modern series layout: cft-it (single episode) / cft-pack (combo) with data-k
  function parseSeriesLinks(html, season, episode) {
    const wantS = toInt(season, 1);
    const wantE = toInt(episode, 1);
    const blocks = [];
    const dre = /<div\b[^>]*\bdata-k="((?:es|ps)[^"]+)"[^>]*>/gi;
    let m;
    while ((m = dre.exec(html)) !== null) {
      const k = m[1];
      const div = readDivAt(html, m.index);
      if (!div) continue;
      let s = 0, a = 0, b = 0, kind = "";
      let km = /^es(\d+)e(\d+)$/i.exec(k);
      if (km) {
        s = parseInt(km[1], 10);
        a = b = parseInt(km[2], 10);
        kind = "single";
      } else if ((km = /^ps(\d+)e(\d+)-(\d+)$/i.exec(k))) {
        s = parseInt(km[1], 10);
        a = parseInt(km[2], 10);
        b = parseInt(km[3], 10);
        kind = "pack";
      }
      if (!s) continue;
      const links = [];
      const are = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let am;
      while ((am = are.exec(div.inner)) !== null) {
        const attrs = am[1];
        if (!/cfs-dl/i.test(attrs)) continue;
        const hm = /href="(https?:\/\/[^"]*\/f\/[A-Za-z0-9_-]+)"/i.exec(attrs);
        if (!hm) continue;
        let q = "";
        const al = /aria-label="Download\s+([^"]+)"/i.exec(attrs);
        if (al) q = al[1].trim();
        if (!q) {
          const qm = /cft-ql[^>]*>\s*(?:<b>)?([^<]+)/i.exec(am[2]);
          if (qm) q = qm[1].trim();
        }
        links.push({ quality: q || "HD", url: hm[1] });
      }
      if (!links.length) continue;
      blocks.push({ kind: kind, season: s, start: a, end: b, key: k, links: links });
    }
    let hit = blocks.find(function (b) {
      return b.kind === "single" && b.season === wantS && b.start === wantE;
    });
    if (!hit) {
      hit = blocks.find(function (b) {
        return b.kind === "pack" && b.season === wantS && wantE >= b.start && wantE <= b.end;
      });
    }
    if (!hit) {
      hit = blocks.find(function (b) {
        return b.season === wantS && wantE >= b.start && wantE <= b.end;
      });
    }
    if (!hit) {
      hit = blocks.find(function (b) {
        return b.season === wantS;
      });
    }
    return hit ? hit.links : [];
  }

  // Legacy series layout: ep-card / episode-badge + quality-box#dlN
  function parseLegacySeriesLinks(html, season, episode) {
    const out = [];
    const wantS = toInt(season, 1);
    const wantE = toInt(episode, 1);
    const re = /<div[^>]*class="[^"]*ep-card[^"]*"[^>]*>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const div = readDivAt(html, m.index);
      if (!div) continue;
      const inner = div.inner;
      const em = /Episode\s*0*(\d+)/i.exec(inner);
      if (!em || parseInt(em[1], 10) !== wantE) continue;
      const sm = /Season\s*0*(\d+)/i.exec(inner);
      if (sm && parseInt(sm[1], 10) !== wantS) continue;
      const are = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let am;
      while ((am = are.exec(inner)) !== null) {
        const hm = /href="(https?:\/\/[^"]*\/f\/[A-Za-z0-9_-]+)"/i.exec(am[1]);
        if (!hm) continue;
        const before = inner.slice(0, am.index);
        const lastDl = before.lastIndexOf('id="dl');
        const lastWatch = before.lastIndexOf('id="watch');
        if (lastWatch > lastDl) continue; // skip Watch Online box
        const q = qualityFromLabel(cleanText(am[2]) || "HD");
        out.push({ quality: q, url: hm[1] });
      }
      if (out.length) break;
    }
    return out;
  }

  // ------------------------------------------------------------ TMDB + search

  async function tmdbMeta(type, tmdbId) {
    const kind = String(type).toLowerCase() === "movie" ? "movie" : "tv";
    const url =
      "https://api.themoviedb.org/3/" + kind + "/" + encodeURIComponent(tmdbId) +
      "?api_key=" + TMDB_KEY + "&language=en-US";
    const r = await fetchText(url, { headers: { Accept: "application/json" } });
    if (!r.ok) return null;
    const j = safeJson(r.text);
    if (!j) return null;
    const title = j.title || j.name || j.original_title || j.original_name || "";
    const original = j.original_title || j.original_name || "";
    const date = j.release_date || j.first_air_date || "";
    return {
      kind: kind,
      title: title,
      original: original,
      year: date ? parseInt(String(date).slice(0, 4), 10) : 0,
    };
  }

  async function searchSite(base, query) {
    const url =
      base + "/search-api.php?q=" + encodeURIComponent(query) + "&pg=1&_t=" + Date.now();
    const r = await fetchText(url, {
      referer: base + "/",
      headers: { Accept: "application/json, text/plain, */*" },
    });
    if (!r.ok) return [];
    const j = safeJson(r.text);
    const rows = j && Array.isArray(j.results) ? j.results : [];
    const out = [];
    for (const row of rows) {
      if (!row || !row.l) continue;
      const slug = String(row.l).replace(/^\/+/, "");
      out.push({
        href: "/" + slug + "/",
        slug: slug,
        title: String(row.t || ""),
        cats: String(row.c || ""),
        quality: String(row.q || ""),
        year: yearOf(row.t || slug),
      });
    }
    return out;
  }

  function isSeriesResult(c) {
    if (/\bweb[-\s]?series\b/i.test(c.cats)) return true;
    if (/full-series/i.test(c.slug || "")) return true;
    if (/(?:^|[-/])season[-\s]?\d+/i.test(c.slug || "")) return true;
    if (/\bseason\s*\d+\b/i.test(c.title || "")) return true;
    return false;
  }

  function relevanceOf(cardTitle, want) {
    const wt = norm(want).split(" ").filter(Boolean);
    if (!wt.length) return 0;
    const have = {};
    const hs = norm(cardTitle).split(" ").filter(Boolean);
    for (const h of hs) have[h] = 1;
    let hit = 0;
    for (const w of wt) if (have[w]) hit++;
    return hit / wt.length;
  }

  function scoreCard(c, want, type, year, season) {
    const t = norm(c.title);
    const w = norm(want);
    let score = 0;
    const series = isSeriesResult(c);
    if (String(type).toLowerCase() === "movie") score += series ? -60 : 40;
    else score += series ? 40 : -60;

    const rel = relevanceOf(c.title, want);
    if (t === w) score += 120;
    else if (w && (t.indexOf(w) !== -1 || w.indexOf(t) !== -1)) score += 55;
    score += Math.round(rel * 45);

    if (year) {
      const y = c.year || yearOf(c.title);
      if (y === year) score += 45;
      else if (y && Math.abs(y - year) === 1) score += 10;
      else if (y && Math.abs(y - year) >= 3) score -= 50;
    }

    if (String(type).toLowerCase() !== "movie" && season) {
      const s = toInt(season, 1);
      const reS = new RegExp("(?:season[\\s-]*0?" + s + "\\b|\\bs0?" + s + "\\b)", "i");
      if (reS.test(c.title + " " + c.slug)) score += 45;
    }
    return score;
  }

  async function findPost(meta, type, season) {
    const queries = [];
    const q1 = String(meta.title || "")
      .replace(/[:\u2013\u2014]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (q1) queries.push(q1);
    if (meta.original && norm(meta.original) !== norm(meta.title)) queries.push(meta.original);

    // primary domain first, then mirrors
    const bases = [SITE];
    for (const m of MIRRORS) if (bases.indexOf(m) === -1) bases.push(m);

    for (const base of bases) {
      for (const q of queries) {
        const list = await searchSite(base, q);
        if (!list.length) continue;
        let best = null;
        let bestScore = -Infinity;
        for (const c of list) {
          const s = scoreCard(c, meta.title, type, meta.year, season);
          if (s > bestScore) {
            bestScore = s;
            best = c;
          }
        }
        if (best && bestScore >= 40 && relevanceOf(best.title, meta.title) >= 0.5) {
          return { title: best.title, url: base + best.href, score: bestScore };
        }
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ main

  module.exports = async function (type, tmdbId, season, episode) {
    const isMovie = String(type).toLowerCase() === "movie";
    try {
      log("resolving " + type + " tmdb=" + tmdbId + " S=" + season + " E=" + episode);

      const meta = await tmdbMeta(type, tmdbId);
      if (!meta || !meta.title) {
        log("TMDB metadata unavailable, aborting");
        return [];
      }
      log("title: " + meta.title + " (" + meta.year + ")");

      const found = await findPost(meta, type, season);
      if (!found) {
        log("no matching post");
        return [];
      }
      log("post: " + found.title + " -> " + found.url + " (score " + found.score + ")");

      const post = await fetchText(found.url, { referer: SITE + "/" });
      if (!post.ok || !post.text) {
        log("post fetch failed: " + post.status);
        return [];
      }
      const html = post.text;
      const postUrl = post.url || found.url;

      const dataset = parseJsObject(html, "dataset");
      const direct = parseJsObject(html, "DIRECT") || {};
      const playApi = parseJsString(html, "PLAY_API");
      const playSiteKey = parseJsString(html, "TS_SITE_KEY") || PLAY_TS_SITEKEY;

      const entries = episodeEntries(dataset, isMovie, season, episode);
      const keys = [];
      for (const e of entries) {
        if (e && typeof e.sources === "string" && e.sources && keys.indexOf(e.sources) === -1) keys.push(e.sources);
      }
      if (!keys.length) keys.push(isMovie ? "m" : "");
      const epKey = keys[0] || "";
      // DIRECT keys can be the single-episode "ssb-*" keys (StreamBox) or the
      // pack "e0_0" keys: pick whichever candidate is present in DIRECT.
      let directKey = "";
      for (const k of keys) {
        if (k && Object.prototype.hasOwnProperty.call(direct, k) && direct[k]) {
          directKey = k;
          break;
        }
      }
      // play API convention: "m" for movies, "e<season>_<episode>" style keys.
      let playKey = "";
      for (const k of keys) {
        if (k === "m" || /^e\d+_\d+$/i.test(k)) {
          playKey = k;
          break;
        }
      }
      if (!playKey) playKey = epKey;
      if (keys.length) {
        log("episode key(s): " + keys.join(", ") + (entries[0] && entries[0].ep_num ? " (" + entries[0].ep_num + ")" : ""));
      }

      const streams = [];
      const seen = {};
      function add(s) {
        if (!s || !s.url || seen[s.url]) return;
        seen[s.url] = 1;
        streams.push({
          url: s.url,
          quality: s.quality,
          provider: PROVIDER + " (" + s.label + ")",
          type: s.type,
          headers: s.headers || {},
        });
      }

      // 1) DIRECT map (StreamBox / hub share link) - no Turnstile needed.
      if (directKey) {
        log("DIRECT source [" + directKey + "]: " + String(direct[directKey]).slice(0, 80));
        try {
          const list = await resolvePlayerUrl(direct[directKey], postUrl);
          for (const s of list) add(s);
        } catch (e) {
          log("DIRECT resolve error: " + ((e && e.message) || e));
        }
      }

      // 2) CineFreak play API (needs a Turnstile token for its sitekey).
      if (!streams.length && playApi && playKey) {
        const token = await getTurnstileToken("play", "", postUrl, playSiteKey);
        if (token) {
          const origin = originOf(postUrl);
          const pj = await fetchJson(playApi, {
            method: "POST",
            referer: postUrl,
            origin: origin,
            headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            body:
              "op=play&ep=" + encodeURIComponent(playKey) +
              "&ts=" + encodeURIComponent(token),
          });
          if (pj.json && pj.json.state === "ready" && pj.json.url) {
            log("play API ready: " + String(pj.json.url).slice(0, 80));
            const before = streams.length;
            try {
              const list = await resolvePlayerUrl(pj.json.url, postUrl);
              for (const s of list) add(s);
            } catch (e) {
              log("play URL resolve error: " + ((e && e.message) || e));
            }
            if (streams.length === before) {
              // Could not extract the HLS URL: hand the player page to the
              // StreamBD WebView player instead (it is a normal web player).
              let embedUrl = String(pj.json.url);
              embedUrl += (embedUrl.indexOf("?") === -1 ? "?" : "&") + "autoplay=1&title=" + encodeURIComponent(meta.title);
              add({ url: embedUrl, quality: "Auto", label: "Web Player (Hub)", type: "embed", headers: {} });
            }
          } else if (pj.json && pj.json.need === "ts") {
            log("play API rejected the Turnstile token");
          } else {
            log("play API no stream: " + String(pj.text || "").slice(0, 80));
          }
        } else {
          log("play API skipped (no Turnstile token / solver key)");
        }
      }

      // 3) CineCloud download links (needs a Turnstile token for its sitekey).
      if (!streams.length) {
        const visible = stripHidden(html);
        let links = isMovie
          ? parseMovieLinks(visible)
          : parseSeriesLinks(visible, season, episode).concat(parseLegacySeriesLinks(visible, season, episode));
        if (links.length) {
          // de-dup by url
          const uu = {};
          links = links.filter(function (l) {
            if (!l.url || uu[l.url]) return false;
            uu[l.url] = 1;
            return true;
          });
          log("CineCloud links: " + links.length);
          const token = await getTurnstileToken("cloud", links[0].url, postUrl, CLOUD_TS_SITEKEY);
          if (token) {
            for (const l of links) {
              if (streams.length >= 3) break;
              try {
                const r = await resolveCloudLink(l.url, l.quality, token, postUrl);
                for (const s of r.streams) add(s);
                if (r.rejected && !r.streams.length) break; // token refused: stop early
              } catch (e) {
                log("cloud resolve error: " + ((e && e.message) || e));
              }
            }
            if (!streams.length) log("CineCloud unlock returned no real file (token rejected)");
          } else {
            log("CineCloud skipped (no Turnstile token / solver key)");
          }
        }
      }

      // 4) Web player fallback: the post page itself (StreamBD opens it in a
      //    WebView where the site's player + Turnstile work normally).
      add({
        url: postUrl,
        quality: "Auto",
        label: "Web Player",
        type: "embed",
        headers: {},
      });

      log("streams: " + streams.length);
      return streams;
    } catch (e) {
      log("fatal: " + ((e && e.message) || e));
      return [];
    }
  };
})();
