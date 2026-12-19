/**
 * CineFreak addon for StreamBD
 * ---------------------------------------------------------------------------
 * Site     : https://cinefreak.net (rotates between several mirrors)
 * Search   : /search-api.php  (POST st=1 -> key, then GET q=... with X-CF-ST)
 * Player   : each post embeds PLAY_API + dataset
 *            POST op=play&ep=<ep>&tsfb=none -> player URL
 *            - https://vidzer.me/w/<token>  -> /q/<token> (AES-GCM payload)
 *              -> direct 480p / 720p / 1080p MKV URLs (need the vgs cookie)
 *            - hub.vidzer.me / streambox.one -> studio player (no direct URL)
 * Fallback : CineCloud /f/<code> unlock -> redirect target (skips the
 *            "does not play in this app" placeholder clip)
 *
 * Contract:
 *   module.exports = async function (type, tmdbId, season, episode)
 *   returns [{ url, quality, provider, type, headers }]
 *
 * Domain rotation:
 *   Mirrors are discovered from the hub player CSP, the public Telegram
 *   channel and a seed list, then validated against the live site. The
 *   list is cached on globalThis so it survives repeated addon calls.
 *   Play API keys are opaque and parsed from each mirror's post page.
 */

var __CF_ADDON__ = (function () {
  "use strict";

  var TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
  var UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  var PROVIDER = "CineFreak";
  var CACHE_KEY = "__cinefreak_addon_cache_v2";
  var BASE_TTL = 20 * 60 * 1000;
  var POST_TTL = 10 * 60 * 1000;

  var SEED_BASES = [
    "https://cinefreak.co",
    "https://cinefreak.net",
    "https://cinefreak.ca",
    "https://cinefreak.ch",
    "https://cinefreak.top",
    "https://cinefreak.app",
    "https://new1.cinefreak.link",
    "https://new2.cinefreak.link",
    "https://new3.cinefreak.link",
    "https://new4.cinefreak.link",
    "https://new5.cinefreak.link",
    "https://cinefreak.link",
    "https://cinefreak.mryaga.top",
    "https://cinefreak.site",
    "https://cinefreak.xyz",
    "https://cinefreak.online",
    "https://cinefreak.live",
    "https://cinefreak.pro",
    "https://cinefreak.club",
    "https://cinefreak.vip",
    "https://cinefreak.icu",
    "https://cinefreak.cc",
    "https://cinefreak.to",
    "https://cinefreak.me"
  ];

  // ------------------------------------------------------------------ state

  function getCache() {
    var g = typeof globalThis !== "undefined" ? globalThis : global;
    if (!g[CACHE_KEY]) {
      g[CACHE_KEY] = { bases: [], basesAt: 0, keys: {}, posts: {}, results: {}, seen: {} };
    }
    return g[CACHE_KEY];
  }

  function getCryptoJS() {
    if (typeof CryptoJS !== "undefined" && CryptoJS) return CryptoJS;
    if (typeof globalThis !== "undefined" && globalThis.CryptoJS) return globalThis.CryptoJS;
    return null;
  }

  // ------------------------------------------------------------------ utils

  function enc(s) {
    return encodeURIComponent(String(s == null ? "" : s));
  }

  function norm(s) {
    return String(s == null ? "" : s)
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[\u2010-\u2015]/g, "-")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function tokensOf(s) {
    var t = norm(s).split(" ");
    var out = [];
    for (var i = 0; i < t.length; i++) {
      if (t[i] && t[i].length > 1 && t[i] !== "the" && t[i] !== "and") out.push(t[i]);
    }
    return out;
  }

  function uniq(arr) {
    var seen = {};
    var out = [];
    for (var i = 0; i < arr.length; i++) {
      if (!arr[i] || seen[arr[i]]) continue;
      seen[arr[i]] = 1;
      out.push(arr[i]);
    }
    return out;
  }

  function pad2(n) {
    n = parseInt(n, 10) || 0;
    return n < 10 ? "0" + n : String(n);
  }

  function decodeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&#0*38;|&amp;/gi, "&")
      .replace(/&#0*39;|&#x27;|&apos;/gi, "'")
      .replace(/&quot;|&#0*34;/gi, '"')
      .replace(/&#0*60;|&lt;/gi, "<")
      .replace(/&#0*62;|&gt;/gi, ">")
      .replace(/&nbsp;/gi, " ")
      .replace(/&#(\d+);/g, function (_, n) {
        try { return String.fromCharCode(parseInt(n, 10)); } catch (e) { return " "; }
      })
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripTags(s) {
    return decodeHtml(String(s || "").replace(/<[^>]*>/g, " "));
  }

  function originOf(url) {
    var m = String(url || "").match(/^(https?:\/\/[^\/]+)/i);
    return m ? m[1] : "";
  }

  function hostOf(url) {
    var m = String(url || "").match(/^https?:\/\/([^\/]+)/i);
    return m ? m[1].toLowerCase() : "";
  }

  function absoluteUrl(rel, base) {
    rel = String(rel || "").trim();
    if (/^https?:\/\//i.test(rel)) return rel;
    if (rel.indexOf("//") === 0) {
      var bm = String(base).match(/^(https?:)/i);
      return (bm ? bm[1] : "https:") + rel;
    }
    var om = String(base).match(/^(https?:\/\/[^\/]+)/i);
    var origin = om ? om[1] : "";
    if (rel.charAt(0) === "/") return origin + rel;
    return String(base).replace(/[^\/]*$/, "") + rel;
  }

  function unescapeJsUrl(s) {
    return String(s || "")
      .replace(/\\u0026/gi, "&")
      .replace(/&amp;/g, "&")
      .split("\\/")
      .join("/");
  }

  function parseJsonLoose(s) {
    if (s == null) return null;
    if (typeof s === "object") return s;
    var text = String(s).replace(/^\uFEFF/, "").trim();
    try {
      return JSON.parse(text);
    } catch (e) {
      try {
        return JSON.parse(
          text
            .replace(/!0/g, "true")
            .replace(/!1/g, "false")
            .replace(/:\s*undefined/g, ":null")
        );
      } catch (e2) {
        return null;
      }
    }
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    options = options || {};
    var headers = {
      "User-Agent": UA,
      "Accept-Language": "en-US,en;q=0.9"
    };
    if (options.headers) {
      for (var k in options.headers) {
        if (Object.prototype.hasOwnProperty.call(options.headers, k)) headers[k] = options.headers[k];
      }
    }
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 15000) : null;
    try {
      var req = {
        method: options.method || "GET",
        headers: headers,
        redirect: options.redirect || "follow"
      };
      if (options.body !== undefined) req.body = options.body;
      if (ctrl) req.signal = ctrl.signal;
      return await fetch(url, req);
    } catch (e) {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function fetchText(url, options, timeoutMs) {
    var r = await fetchWithTimeout(url, options, timeoutMs);
    if (!r) return { ok: false, status: 0, text: "", url: url, headers: null, res: null };
    var text = "";
    try { text = await r.text(); } catch (e) {}
    return { ok: r.ok, status: r.status, text: text, url: r.url || url, headers: r.headers, res: r };
  }

  function collectSetCookies(res) {
    var out = {};
    if (!res || !res.headers) return out;
    var raw = null;
    try { raw = res.headers.get("set-cookie"); } catch (e) {}
    if (!raw) { try { raw = res.headers.get("Set-Cookie"); } catch (e) {} }
    if (!raw) return out;
    var parts = String(raw).split(/,(?=\s*[A-Za-z0-9_\-]+=)/);
    for (var i = 0; i < parts.length; i++) {
      var first = parts[i].split(";")[0];
      var eq = first.indexOf("=");
      if (eq > 0) {
        var name = first.slice(0, eq).trim();
        var val = first.slice(eq + 1).trim();
        if (name) out[name] = val;
      }
    }
    return out;
  }

  function cookieHeader(jar) {
    var parts = [];
    for (var k in jar) {
      if (Object.prototype.hasOwnProperty.call(jar, k) && jar[k] !== undefined && jar[k] !== null) {
        parts.push(k + "=" + jar[k]);
      }
    }
    return parts.join("; ");
  }

  // Extract a balanced {...} block starting at/after startIdx (string-aware).
  function extractBalanced(text, startIdx, open, close) {
    if (!text) return null;
    var start = text.indexOf(open, startIdx);
    if (start < 0) return null;
    var depth = 0;
    var quote = "";
    var esc = false;
    for (var i = start; i < text.length; i++) {
      var ch = text.charAt(i);
      if (quote) {
        if (esc) { esc = false; continue; }
        if (ch === "\\") { esc = true; continue; }
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) return text.slice(start, i + 1);
      }
    }
    return null;
  }

  // ------------------------------------------------------- base64url + AES-GCM

  function b64urlToBytes(s) {
    s = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var out = [];
    var buffer = 0;
    var bits = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (c === "=") break;
      var v = chars.indexOf(c);
      if (v < 0) continue;
      buffer = (buffer << 6) | v;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buffer >> bits) & 255);
      }
    }
    return new Uint8Array(out);
  }

  function waFromBytes(CJS, u8) {
    var words = [];
    for (var i = 0; i < u8.length; i++) {
      words[i >>> 2] = (words[i >>> 2] || 0) | (u8[i] << (24 - (i % 4) * 8));
    }
    return CJS.lib.WordArray.create(words, u8.length);
  }

  function bytesFromWA(wa) {
    var n = wa.sigBytes;
    var words = wa.words;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 255;
    return out;
  }

  function aesBlockEncrypt(CJS, keyWA, block) {
    var ct = CJS.AES.encrypt(waFromBytes(CJS, block), keyWA, {
      mode: CJS.mode.ECB,
      padding: CJS.pad.NoPadding
    }).ciphertext;
    return bytesFromWA(ct);
  }

  function gfMul(X, Y) {
    var Z = new Uint8Array(16);
    var V = new Uint8Array(Y);
    for (var i = 0; i < 128; i++) {
      if ((X[i >> 3] >> (7 - (i & 7))) & 1) {
        for (var j = 0; j < 16; j++) Z[j] ^= V[j];
      }
      var lsb = V[15] & 1;
      for (var k = 15; k > 0; k--) V[k] = ((V[k] >> 1) | ((V[k - 1] & 1) << 7)) & 255;
      V[0] >>= 1;
      if (lsb) V[0] ^= 0xE1;
    }
    return Z;
  }

  function ghash(H, data) {
    var Y = new Uint8Array(16);
    for (var off = 0; off < data.length; off += 16) {
      var block = new Uint8Array(16);
      for (var i = 0; i < 16 && off + i < data.length; i++) block[i] = data[off + i];
      for (var j = 0; j < 16; j++) Y[j] ^= block[j];
      Y = gfMul(Y, H);
    }
    return Y;
  }

  function aesGcmDecryptCryptoJS(key, iv, ctAndTag) {
    var CJS = getCryptoJS();
    if (!CJS) throw new Error("CryptoJS is not available");
    var keyWA = waFromBytes(CJS, key);
    var H = aesBlockEncrypt(CJS, keyWA, new Uint8Array(16));
    var ctLen = ctAndTag.length - 16;
    if (ctLen < 0) throw new Error("ciphertext too short");
    var ct = ctAndTag.subarray(0, ctLen);
    var tag = ctAndTag.subarray(ctLen);

    var j0 = new Uint8Array(16);
    j0.set(iv, 0);
    j0[15] = 1;

    var ctr = new Uint8Array(16);
    ctr.set(j0, 0);
    var carry = 1;
    for (var i = 15; i >= 12 && carry; i--) {
      var v = ctr[i] + carry;
      ctr[i] = v & 255;
      carry = v >> 8;
    }

    var dec = CJS.AES.decrypt(
      { ciphertext: waFromBytes(CJS, ct) },
      keyWA,
      { mode: CJS.mode.CTR, iv: waFromBytes(CJS, ctr), padding: CJS.pad.NoPadding }
    );
    var pt = bytesFromWA(dec);

    var paddedLen = Math.ceil(ct.length / 16) * 16;
    var data = new Uint8Array(paddedLen + 16);
    data.set(ct, 0);
    var bits = ct.length * 8;
    var hi = Math.floor(bits / 0x100000000);
    var lo = bits >>> 0;
    data[paddedLen + 8] = (hi >>> 24) & 255;
    data[paddedLen + 9] = (hi >>> 16) & 255;
    data[paddedLen + 10] = (hi >>> 8) & 255;
    data[paddedLen + 11] = hi & 255;
    data[paddedLen + 12] = (lo >>> 24) & 255;
    data[paddedLen + 13] = (lo >>> 16) & 255;
    data[paddedLen + 14] = (lo >>> 8) & 255;
    data[paddedLen + 15] = lo & 255;

    var S = ghash(H, data);
    var eJ0 = aesBlockEncrypt(CJS, keyWA, j0);
    var expect = new Uint8Array(16);
    for (var t = 0; t < 16; t++) expect[t] = S[t] ^ eJ0[t];
    var diff = 0;
    for (var u = 0; u < 16; u++) diff |= expect[u] ^ tag[u];
    if (diff !== 0) throw new Error("AES-GCM tag mismatch");

    return CJS.enc.Utf8.stringify(waFromBytes(CJS, pt));
  }

  async function decryptGcmPayload(payloadB64, qk) {
    var key = b64urlToBytes(String(qk || "").split("").reverse().join(""));
    var raw = b64urlToBytes(payloadB64);
    if (raw.length < 28) throw new Error("payload too short");
    var iv = raw.subarray(0, 12);
    var data = raw.subarray(12);

    // WebCrypto path (Node / web runtimes)
    try {
      if (typeof crypto !== "undefined" && crypto && crypto.subtle && crypto.subtle.importKey) {
        var ck = await crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, ["decrypt"]);
        var pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, ck, data);
        if (typeof TextDecoder !== "undefined") return new TextDecoder("utf-8").decode(new Uint8Array(pt));
        var CJS = getCryptoJS();
        if (CJS) return CJS.enc.Utf8.stringify(waFromBytes(CJS, new Uint8Array(pt)));
      }
    } catch (e) {
      // fall through to the pure-JS implementation
    }

    return aesGcmDecryptCryptoJS(key, iv, data);
  }

  // -------------------------------------------------------------- discovery

  function addBaseCandidate(list, seen, u) {
    u = String(u || "").trim().replace(/\/+$/, "");
    if (!u) return;
    if (!/^https?:\/\//i.test(u)) u = "https://" + u;
    var host = hostOf(u);
    if (!host) return;
    host = host.replace(/^www\./, "");
    if (!/cinefreak\./i.test(host)) return;
    var origin = "https://" + host;
    if (seen[origin]) return;
    seen[origin] = 1;
    list.push(origin);
  }

  async function validateBase(base) {
    try {
      var r = await fetchWithTimeout(base + "/", { headers: { "Accept": "text/html,application/xhtml+xml" } }, 9000);
      if (!r || !r.ok) return null;
      var html = "";
      try { html = await r.text(); } catch (e) {}
      if (!/CineFreak|search-api\.php|cf-player|wp-json\/cf\/v1\/pl/i.test(html)) return null;
      var finalOrigin = originOf(r.url || base) || base;
      return finalOrigin.replace(/\/+$/, "");
    } catch (e) {
      return null;
    }
  }

  function sortBases(list) {
    var order = { "cinefreak.co": 1, "cinefreak.net": 2, "cinefreak.ca": 3, "cinefreak.ch": 4 };
    return list.slice().sort(function (a, b) {
      var ha = hostOf(a), hb = hostOf(b);
      var oa = order[ha] || (/^new\d+\./i.test(ha) ? 6 : 9);
      var ob = order[hb] || (/^new\d+\./i.test(hb) ? 6 : 9);
      if (oa !== ob) return oa - ob;
      return ha < hb ? -1 : ha > hb ? 1 : 0;
    });
  }

  async function discoverBases() {
    var cache = getCache();
    if (cache.bases && cache.bases.length && Date.now() - cache.basesAt < BASE_TTL) {
      return cache.bases.slice();
    }

    var candidates = [];
    var seen = {};
    for (var i = 0; i < SEED_BASES.length; i++) addBaseCandidate(candidates, seen, SEED_BASES[i]);

    // 1) The stable hub player's CSP lists every domain allowed to embed it.
    // 2) Public Telegram preview often carries the newest domain.
    // Fetch both in parallel so discovery stays quick.
    var discovered = await Promise.all([
      (async function () {
        try {
          var hr = await fetchWithTimeout("https://hub.vidzer.me/player/e.html?m=57&src=cf", {
            headers: { "Accept": "text/html" }
          }, 7000);
          if (!hr) return;
          var csp = "";
          try { csp = hr.headers.get("content-security-policy") || ""; } catch (e) {}
          var re = /https:\/\/(?:\*\.)?([a-z0-9.-]*cinefreak\.[a-z0-9.-]+)/gi;
          var m;
          while ((m = re.exec(csp)) !== null) addBaseCandidate(candidates, seen, "https://" + m[1]);
        } catch (e) {}
      })(),
      (async function () {
        try {
          var tr = await fetchText("https://t.me/s/cinefreaktop", { headers: { "Accept": "text/html" } }, 7000);
          if (!tr.ok || !tr.text) return;
          var re2 = /https?:\/\/(?:www\.)?((?:[a-z0-9-]+\.)*cinefreak\.[a-z]{2,12})/gi;
          var m2;
          while ((m2 = re2.exec(tr.text)) !== null) addBaseCandidate(candidates, seen, "https://" + m2[1]);
        } catch (e) {}
      })()
    ]);

    // Validate the highest-priority candidates in parallel.
    var ordered = sortBases(candidates).slice(0, 12);
    var results = await Promise.all(ordered.map(function (b) {
      return validateBase(b).catch(function () { return null; });
    }));

    var valid = [];
    var validSeen = {};
    for (var j = 0; j < results.length; j++) {
      var v = results[j];
      if (!v) continue;
      v = v.replace(/\/+$/, "");
      if (validSeen[v]) continue;
      validSeen[v] = 1;
      valid.push(v);
    }

    if (!valid.length) {
      // Network hiccup: keep a small set of likely hosts so search can retry later.
      valid = ["https://cinefreak.co", "https://cinefreak.net", "https://cinefreak.ca"];
    }

    valid = sortBases(valid);
    cache.bases = valid;
    cache.basesAt = Date.now();
    return valid.slice();
  }

  // ----------------------------------------------------------------- search

  async function getSearchToken(base) {
    var cache = getCache();
    var cached = cache.keys[base];
    if (cached && Date.now() - cached.at < 4 * 3600 * 1000) return cached.k;

    var headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "*/*",
      "Origin": base,
      "Referer": base + "/fast-search/"
    };
    var r = await fetchText(base + "/search-api.php", { method: "POST", headers: headers, body: "st=1" }, 10000);
    var j = parseJsonLoose(r.text);
    if (j && j.k) {
      cache.keys[base] = { k: j.k, at: Date.now() };
      return j.k;
    }
    return "";
  }

  async function searchOnBase(base, query) {
    for (var attempt = 0; attempt < 2; attempt++) {
      var key = await getSearchToken(base);
      if (!key) return [];
      var url = base + "/search-api.php?q=" + enc(query) + "&pg=1";
      var r = await fetchText(url, {
        headers: {
          "Accept": "application/json, text/plain, */*",
          "X-CF-ST": key,
          "Referer": base + "/fast-search/?q=" + enc(query)
        }
      }, 10000);
      if (!r.ok) continue;
      var j = parseJsonLoose(r.text);
      if (j && (j.renew || j.error === "renew")) {
        delete getCache().keys[base];
        continue;
      }
      if (j && Array.isArray(j.results)) return j.results;
      return [];
    }
    return [];
  }

  async function searchWpFallback(base, query) {
    try {
      var r = await fetchText(
        base + "/wp-json/wp/v2/search?search=" + enc(query) + "&per_page=10",
        { headers: { "Accept": "application/json" } },
        8000
      );
      if (!r.ok) return [];
      var arr = parseJsonLoose(r.text);
      if (!Array.isArray(arr)) return [];
      return arr.map(function (x) {
        var url = x && x.url ? String(x.url) : "";
        var slug = url.replace(/\/+$/, "").split("/").pop() || "";
        return { t: stripTags(x && x.title), l: slug, c: "", q: "" };
      });
    } catch (e) {
      return [];
    }
  }

  async function searchAll(bases, query) {
    var list = bases && bases.length ? bases : ["https://cinefreak.co", "https://cinefreak.net"];
    var batches = [list.slice(0, 4), list.slice(4, 10)];
    var collected = [];
    var seen = {};
    function merge(items) {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (!it || !it.l) continue;
        var key = String(it.l).toLowerCase();
        if (seen[key]) continue;
        seen[key] = 1;
        collected.push(it);
      }
    }
    for (var b = 0; b < batches.length && collected.length === 0; b++) {
      if (!batches[b].length) continue;
      var results = await Promise.all(batches[b].map(function (base) {
        return searchOnBase(base, query).catch(function () { return []; });
      }));
      for (var i = 0; i < results.length; i++) merge(results[i]);
    }
    if (!collected.length) {
      var wp = await Promise.all(list.slice(0, 2).map(function (base) {
        return searchWpFallback(base, query).catch(function () { return []; });
      }));
      for (var j = 0; j < wp.length; j++) merge(wp[j]);
    }
    return collected;
  }

  // ---------------------------------------------------------------- matching

  function titleRelevance(title, original, result) {
    var hay = norm((result.t || "") + " " + (result.l || ""));
    var t1 = tokensOf(title);
    var t2 = original && norm(original) !== norm(title) ? tokensOf(original) : [];
    function score(toks) {
      if (!toks.length) return 0;
      var hit = 0;
      for (var i = 0; i < toks.length; i++) {
        if (hay.indexOf(toks[i]) >= 0) hit++;
      }
      return hit / toks.length;
    }
    return Math.max(score(t1), t2.length ? score(t2) : 0);
  }

  function yearIn(s) {
    var m = String(s || "").match(/\b(19|20)\d{2}\b/);
    return m ? parseInt(m[0], 10) : 0;
  }

  function matchResults(results, type, title, original, year, season) {
    var scored = [];
    for (var i = 0; i < results.length; i++) {
      var r = results[i];
      if (!r || !r.l) continue;
      var resTitle = decodeHtml(r.t || "");
      var slug = String(r.l || "");
      var hay = resTitle + " " + slug;
      var rel = titleRelevance(title, original, r);
      if (rel < 0.5) continue;

      var s = rel * 70;
      var ry = yearIn(resTitle) || yearIn(slug);
      if (year) {
        if (ry === year) s += 25;
        else if (ry && Math.abs(ry - year) <= 1) s += 8;
        else if (ry) s -= 18;
      }

      var cats = String(r.c || "");
      var isSeries = /web[\s-]?series|season\s*\d|full series|tv[\s-]?show|series/i.test(hay) || /WEB-Series/i.test(cats);
      if (type === "tv") {
        if (isSeries) s += 15;
        else s -= 25;
        if (season) {
          var sPad = pad2(season);
          var seasonRe = new RegExp("season\\s*0?" + season + "\\b|s" + sPad + "\\b", "i");
          if (seasonRe.test(hay)) s += 20;
          else if (/season\s*\d/i.test(hay)) s -= 15;
        }
      } else {
        if (isSeries) s -= 25;
        else s += 10;
        if (ry && year && Math.abs(ry - year) > 1) s -= 20;
      }

      if (/4k|2160p/i.test(resTitle + " " + (r.q || ""))) s += 3;
      else if (/1080p/i.test(resTitle + " " + (r.q || ""))) s += 2;
      else if (/720p/i.test(resTitle + " " + (r.q || ""))) s += 1;

      if (rel < 0.66 && tokensOf(title).length >= 2) continue;
      scored.push({ r: r, score: s, rel: rel, year: ry, isSeries: isSeries });
    }

    scored.sort(function (a, b) { return b.score - a.score; });

    // Keep strong matches, and allow several language versions of the same title.
    var top = [];
    var minScore = type === "tv" ? 55 : 50;
    for (var j = 0; j < scored.length && top.length < 6; j++) {
      if (scored[j].score < minScore) continue;
      top.push(scored[j]);
    }
    if (!top.length && scored.length && scored[0].rel >= 0.8) top.push(scored[0]);
    return top;
  }

  // ------------------------------------------------------------ post parsing

  function parsePostConfig(html, pageUrl) {
    if (!html) return null;
    var apiRaw = "";
    var m = html.match(/const\s+PLAY_API\s*=\s*"([^"]+)"/);
    if (m) apiRaw = m[1];
    if (!apiRaw) {
      m = html.match(/PLAY_API\s*[:=]\s*["']([^"']+)["']/);
      if (m) apiRaw = m[1];
    }
    var api = unescapeJsUrl(apiRaw);

    var ds = null;
    var dsStart = html.indexOf("const dataset");
    if (dsStart < 0) dsStart = html.indexOf("dataset =");
    if (dsStart >= 0) {
      var eq = html.indexOf("=", dsStart);
      if (eq >= 0) {
        var objText = extractBalanced(html, eq + 1, "{", "}");
        if (objText) ds = parseJsonLoose(objText);
      }
    }

    var canonical = "";
    var cm = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i);
    if (cm) canonical = cm[1];

    return {
      api: api,
      dataset: ds,
      pageUrl: pageUrl,
      canonical: canonical
    };
  }

  async function getPostConfig(base, slug) {
    var cache = getCache();
    var key = base + "|" + slug;
    var cached = cache.posts[key];
    if (cached && Date.now() - cached.at < POST_TTL) return cached;

    var pageUrl = base + "/" + String(slug).replace(/^\/+|\/+$/g, "") + "/";
    var r = await fetchText(pageUrl, { headers: { "Accept": "text/html,application/xhtml+xml" } }, 15000);
    if (!r.ok || !r.text) return null;

    var cfg = parsePostConfig(r.text, r.url || pageUrl);
    if (!cfg) return null;
    cfg.base = originOf(r.url || pageUrl) || base;
    cfg.html = r.text;
    cfg.at = Date.now();

    // Keep cache bounded.
    var keys = Object.keys(cache.posts);
    if (keys.length > 40) {
      for (var i = 0; i < keys.length - 30; i++) delete cache.posts[keys[i]];
    }
    cache.posts[key] = cfg;
    return cfg;
  }

  function getEpisodeSources(dataset, type, season, episode) {
    if (!dataset) return [];
    if (type !== "tv") {
      var ep = typeof dataset.sources === "string" && dataset.sources ? dataset.sources : "m";
      return [{ ep: ep, label: "Movie" }];
    }

    var seasons = Array.isArray(dataset.seasons) ? dataset.seasons : [];
    if (!seasons.length) return [];

    var s = null;
    var sIdx = -1;
    var targetSeason = parseInt(season, 10) || 1;
    var sPad = pad2(targetSeason);
    var seasonRe = new RegExp("season\\s*0?" + targetSeason + "\\b|s" + sPad + "\\b", "i");
    for (var i = 0; i < seasons.length; i++) {
      var si = seasons[i];
      if (parseInt(si.season_number, 10) === targetSeason) { s = si; sIdx = i; break; }
      var name = (si.season_name || "") + " " + (si.season_title || "");
      if (seasonRe.test(name)) { s = si; sIdx = i; break; }
    }
    if (!s) {
      sIdx = targetSeason - 1;
      if (sIdx >= 0 && sIdx < seasons.length) s = seasons[sIdx];
    }
    if (!s && seasons.length) { s = seasons[0]; sIdx = 0; }

    var episodes = s && Array.isArray(s.episodes) ? s.episodes : [];
    if (!episodes.length) return [];

    var targetEp = parseInt(episode, 10) || 1;
    var ePad = pad2(targetEp);
    var epObj = null;
    for (var j = 0; j < episodes.length; j++) {
      var eo = episodes[j];
      var num = parseInt(eo.ep_num, 10);
      var hay = (eo.ep_num || "") + " " + (eo.ep_title || "");
      if (num === targetEp || new RegExp("(^|[^0-9])0?" + targetEp + "([^0-9]|$)", "i").test(hay)) {
        epObj = eo;
        break;
      }
    }
    if (!epObj) epObj = episodes[targetEp - 1] || episodes[0];
    if (!epObj) return [];

    var src = epObj.sources;
    if (Array.isArray(src)) {
      return src.map(function (x, idx) {
        return { ep: String(x), label: "S" + sPad + "E" + ePad + (src.length > 1 ? " #" + (idx + 1) : "") };
      });
    }
    if (typeof src !== "string" || !src) {
      // Some older layouts store episode id in `k` or a source map.
      if (typeof epObj.k === "string" && /^[a-z0-9_]+$/i.test(epObj.k)) src = epObj.k;
      else src = "";
    }
    if (!src) return [];
    return [{ ep: src, label: "S" + sPad + "E" + ePad }];
  }

  // --------------------------------------------------------------- playback

  async function playOnBase(base, cfg, ep) {
    if (!cfg || !cfg.api) return null;
    var pageUrl = cfg.pageUrl || (base + "/");
    var origin = originOf(pageUrl) || base;
    var headers = {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json, text/plain, */*",
      "Origin": origin,
      "Referer": pageUrl
    };
    var body = "op=play&ep=" + enc(ep) + "&tsfb=none";
    var r = await fetchText(cfg.api, { method: "POST", headers: headers, body: body }, 15000);
    if (!r.ok) {
      // Try the explicit fallback flag too (some mirrors only accept this form).
      if (r.status === 401 || r.status === 403) {
        var r2 = await fetchText(cfg.api, {
          method: "POST",
          headers: headers,
          body: "op=play&ep=" + enc(ep) + "&tsfb=1"
        }, 12000);
        if (!r2.ok) return null;
        r = r2;
      } else {
        return null;
      }
    }
    var j = parseJsonLoose(r.text);
    if (!j) return null;
    if (j.state === "ready" && j.url) {
      return { url: unescapeJsUrl(j.url), player: j.player || "", base: base, pageUrl: pageUrl, origin: origin };
    }
    return null;
  }

  async function tryPlayAcrossMirrors(primaryBase, primaryCfg, slug, ep, bases) {
    var attempts = [{ base: primaryBase, cfg: primaryCfg }];
    var seen = {};
    seen[primaryBase] = 1;

    // Alternate mirrors can have a different opaque Play API key and their
    // own fallback configuration, so try a few if the first one wants Turnstile.
    var order = (bases || []).slice();
    var pref = ["https://cinefreak.co", "https://cinefreak.net"];
    for (var p = pref.length - 1; p >= 0; p--) {
      var idx = order.indexOf(pref[p]);
      if (idx > 0) { order.splice(idx, 1); order.unshift(pref[p]); }
    }
    var altBases = [];
    for (var i = 0; i < order.length && altBases.length < 3; i++) {
      var b = order[i];
      if (!b || seen[b]) continue;
      seen[b] = 1;
      altBases.push(b);
    }
    var altConfigs = await Promise.all(altBases.map(function (b) {
      return getPostConfig(b, slug).catch(function () { return null; });
    }));
    for (var j = 0; j < altConfigs.length; j++) {
      var cfg = altConfigs[j];
      if (cfg && cfg.api) attempts.push({ base: cfg.base || altBases[j], cfg: cfg });
    }

    var firstStudio = null;
    for (var a = 0; a < attempts.length; a++) {
      try {
        var out = await playOnBase(attempts[a].base, attempts[a].cfg, ep);
        if (!out) continue;
        // Prefer a mirror that exposes the StreamHub (direct MKV) or a direct media URL.
        if (/^https?:\/\/vidzer\.me\/w\//i.test(out.url) || /\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(out.url)) {
          return out;
        }
        if (!firstStudio) firstStudio = out;
      } catch (e) {}
    }
    return firstStudio;
  }

  function qualityRank(q) {
    q = String(q || "").toLowerCase();
    if (/2160|4k|uhd/.test(q)) return 4;
    if (/1080/.test(q)) return 3;
    if (/720/.test(q)) return 2;
    if (/480|360|sd/.test(q)) return 1;
    return 0;
  }

  async function resolveStreamHub(playerUrl, refererBase) {
    var playerOrigin = originOf(playerUrl);
    var pr = await fetchText(playerUrl, {
      headers: {
        "Accept": "text/html,application/xhtml+xml",
        "Referer": (refererBase || playerOrigin) + "/"
      }
    }, 15000);
    if (!pr.ok || !pr.text) return [];

    var qkM = pr.text.match(/qk:\s*"([^"]+)"/);
    var apiM = pr.text.match(/apiUrl:\s*"([^"]+)"/);
    if (!qkM || !apiM) return [];
    var qk = qkM[1];
    var apiUrl = absoluteUrl(unescapeJsUrl(apiM[1]), playerUrl);

    var ar = await fetchWithTimeout(apiUrl, {
      headers: {
        "Accept": "application/json, text/plain, */*",
        "Referer": playerUrl,
        "Origin": playerOrigin
      }
    }, 15000);
    if (!ar || !ar.ok) return [];

    var cookies = collectSetCookies(ar);
    var vgs = cookies.vgs || "";
    if (!vgs) {
      // Some runtimes only expose the raw header through get("Set-Cookie").
      try {
        var rawCookie = ar.headers.get("set-cookie") || ar.headers.get("Set-Cookie") || "";
        var vm = String(rawCookie).match(/(?:^|[;,\s])vgs=([^;,\s]+)/i);
        if (vm) vgs = vm[1];
      } catch (e) {}
    }

    var body = "";
    try { body = (await ar.text()).trim(); } catch (e) {}
    if (!body) return [];

    var payload = null;
    try {
      if (body.charAt(0) === "{") {
        payload = parseJsonLoose(body);
      } else {
        var dot = body.lastIndexOf(".");
        var cipher = dot >= 0 ? body.slice(dot + 1) : body;
        var plain = await decryptGcmPayload(cipher, qk);
        payload = parseJsonLoose(plain);
      }
    } catch (e) {
      console.log("[CineFreak] source payload decrypt error: " + (e && e.message ? e.message : e));
      return [];
    }
    if (!payload) return [];

    var headers = {
      "Referer": playerOrigin + "/",
      "Origin": playerOrigin,
      "User-Agent": UA
    };
    if (vgs) headers["Cookie"] = "vgs=" + vgs;

    var streams = [];
    var seenUrls = {};
    function push(url, quality) {
      url = String(url || "");
      if (!/^https?:\/\//i.test(url) || seenUrls[url]) return;
      seenUrls[url] = 1;
      streams.push({
        url: url,
        quality: String(quality || "Auto"),
        provider: PROVIDER,
        type: "Direct",
        headers: headers
      });
    }

    if (Array.isArray(payload.resolutions)) {
      for (var i = 0; i < payload.resolutions.length; i++) {
        var res = payload.resolutions[i] || {};
        push(res.url || res.file || res.link, res.quality || res.label || "Auto");
      }
    }
    if (payload.videoUrl) {
      // Find a matching resolution label for the default URL.
      var q = "Auto";
      if (Array.isArray(payload.resolutions)) {
        for (var j = 0; j < payload.resolutions.length; j++) {
          if (payload.resolutions[j] && payload.resolutions[j].url === payload.videoUrl) {
            q = payload.resolutions[j].quality || q;
            break;
          }
        }
      }
      push(payload.videoUrl, q);
    }
    if (payload.video && typeof payload.video === "object" && payload.video.url) {
      push(payload.video.url, payload.video.quality || "Auto");
    }

    streams.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
    return streams;
  }

  // --------------------------------------------------------- CineCloud fallback

  function isPlaceholder(url) {
    return /CINEFREAK\.NET(%20|\s)+-%20Watch%20Online|CINEFREAK\.NET\s+-\s+Watch Online|Watch%20Online%20%28HD%29\.mp4/i.test(String(url || ""));
  }

  function extractCineCloudLinks(html, type, season, episode) {
    var out = [];
    var seen = {};
    if (!html) return out;

    function addLink(url, quality) {
      url = String(url || "").replace(/&amp;/g, "&");
      if (!/^https?:\/\//i.test(url)) return;
      if (!/\/f\/[A-Za-z0-9_\-]+/.test(url)) return;
      if (seen[url]) return;
      seen[url] = 1;
      out.push({ url: url, quality: quality || "Auto" });
    }

    if (type === "tv") {
      var sPad = pad2(season);
      var ePad = pad2(episode);
      var blocks = html.split(/class=["'][^"']*cft-it[^"']*["']/i);
      for (var b = 1; b < blocks.length; b++) {
        var block = blocks[b];
        var km = block.match(/data-k=["']es(\d+)e(\d+)["']/i);
        if (!km) continue;
        if (parseInt(km[1], 10) !== (parseInt(season, 10) || 1)) continue;
        if (parseInt(km[2], 10) !== (parseInt(episode, 10) || 1)) continue;
        var re = /<a[^>]+href=["'](https?:\/\/[^"']*\/f\/[A-Za-z0-9_\-]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
        var m;
        while ((m = re.exec(block)) !== null) {
          var label = stripTags(m[2]);
          var qm = label.match(/(2160p|4K|1080p|720p|480p)/i);
          addLink(m[1], qm ? qm[1] : "Auto");
        }
      }
      if (out.length) return out.slice(0, 6);
    }

    // Movie layout: a quality heading followed by its buttons.
    var h4s = [];
    var reH = /<h4[^>]*class=["'][^"']*movie-title[^"']*["'][^>]*>([\s\S]*?)<\/h4>/gi;
    var hm;
    while ((hm = reH.exec(html)) !== null) h4s.push({ idx: hm.index, end: reH.lastIndex, text: stripTags(hm[1]) });
    for (var i = 0; i < h4s.length; i++) {
      var start = h4s[i].end;
      var end = i + 1 < h4s.length ? h4s[i + 1].idx : Math.min(html.length, start + 5000);
      var chunk = html.slice(start, end);
      var qm2 = h4s[i].text.match(/(2160p|4K|1080p|720p|480p)/i);
      var quality = qm2 ? qm2[1] : "Auto";
      var reA = /<a[^>]+href=["'](https?:\/\/[^"']*\/f\/[A-Za-z0-9_\-]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      var am;
      while ((am = reA.exec(chunk)) !== null) {
        if (/dlbtn-watch|cfs-watch/i.test(am[0])) continue; // prefer download targets
        addLink(am[1], quality);
      }
    }
    if (!out.length) {
      // Generic fallback: any CineCloud link on the page.
      var reG = /https?:\/\/[^"'\s<>]*cinecloud[^"'\s<>]*\/f\/[A-Za-z0-9_\-]+/gi;
      var gm;
      while ((gm = reG.exec(html)) !== null) addLink(gm[0], "Auto");
    }
    return out.slice(0, 6);
  }

  async function resolveOneCineCloud(item, pageReferer) {
    var linkUrl = item.url;
    var origin = originOf(linkUrl);
    var cm = String(linkUrl).match(/\/f\/([^\/?#]+)/);
    if (!origin || !cm) return null;
    var code = cm[1];
    var jar = {};
    var baseHeaders = {
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Referer": pageReferer
    };

    try {
      var pr = await fetchWithTimeout(linkUrl, { headers: baseHeaders }, 8000);
      if (pr) {
        var pc = collectSetCookies(pr);
        for (var k in pc) jar[k] = pc[k];
      }
      var ch = cookieHeader(jar);
      var h2 = { "Accept": "*/*", "Referer": linkUrl };
      if (ch) h2["Cookie"] = ch;

      var nr = await fetchText(origin + "/f/" + code + "/n", { headers: h2 }, 7000);
      var nj = parseJsonLoose(nr.text);
      if (!nj || !nj.n) return null;

      var unlockHeaders = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json, text/plain, */*",
        "Origin": origin,
        "Referer": linkUrl
      };
      if (ch) unlockHeaders["Cookie"] = ch;
      var ur = await fetchText(origin + "/f/" + code + "/unlock", {
        method: "POST",
        headers: unlockHeaders,
        body: "ts=&bc=" + enc(nj.n)
      }, 8000);
      var uj = parseJsonLoose(ur.text);
      if (!uj || !uj.ok || !uj.html) return null;

      // 1) Direct storage links that may already be present in the unlocked HTML.
      var directRe = /https?:\/\/[^\s"'<>]+(?:r2\.dev|cloudflarestorage\.com|googleusercontent\.com)[^\s"'<>]*/gi;
      var dm;
      while ((dm = directRe.exec(uj.html)) !== null) {
        var du = dm[0].replace(/["'>]+$/, "");
        if (!isPlaceholder(du) && !/accounts\.google\.com|oauth|localhost/i.test(du)) {
          return { url: du, quality: item.quality || "Auto", headers: { "Referer": linkUrl, "User-Agent": UA } };
        }
      }

      // 2) Follow the real (visible) server buttons.
      var anchors = [];
      var reA = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      var am;
      while ((am = reA.exec(uj.html)) !== null) {
        var cls = (am[0].match(/class=["']([^"']+)["']/) || [])[1] || "";
        if (/dl-sm|dl-s-primary|dl-s-dark|dl-v2|dl-fsl/i.test(cls)) {
          anchors.push({ href: am[1], cls: cls });
        }
      }
      // Prefer the non-hidden visible buttons at the end of the list.
      anchors = anchors.slice(-4);
      for (var a = 0; a < anchors.length; a++) {
        var target = absoluteUrl(anchors[a].href, origin);
        var rh = { "Accept": "text/html,application/xhtml+xml,*/*;q=0.8", "Referer": linkUrl };
        if (ch) rh["Cookie"] = ch;
        var rr = await fetchWithTimeout(target, { headers: rh, redirect: "manual" }, 7000);
        if (!rr) continue;
        var loc = "";
        try { loc = rr.headers.get("location") || rr.headers.get("Location") || ""; } catch (e) {}
        if (loc) {
          loc = absoluteUrl(loc, origin);
          if (!isPlaceholder(loc)) {
            return { url: loc, quality: item.quality || "Auto", headers: { "Referer": linkUrl, "User-Agent": UA } };
          }
        } else {
          // Some fetch implementations hide Location on manual redirects.
          // Follow the request and inspect the final URL/content type instead.
          var rf = await fetchWithTimeout(target, { headers: rh, redirect: "follow" }, 7000);
          if (rf) {
            var finalUrl = rf.url || "";
            var ct = "";
            try { ct = rf.headers.get("content-type") || ""; } catch (e) {}
            try { if (rf.body && rf.body.cancel) rf.body.cancel(); } catch (e) {}
            if (finalUrl && !isPlaceholder(finalUrl) && /video\/|octet-stream|matroska|mp4/i.test(ct)) {
              return { url: finalUrl, quality: item.quality || "Auto", headers: { "Referer": linkUrl, "User-Agent": UA } };
            }
          }
        }
      }

      // If the unlock endpoint refused, the page itself may still redirect.
      var dr = await fetchWithTimeout(linkUrl, { headers: { "Accept": "*/*", "Referer": pageReferer }, redirect: "manual" }, 6000);
      if (dr) {
        var dloc = "";
        try { dloc = dr.headers.get("location") || dr.headers.get("Location") || ""; } catch (e) {}
        if (dloc && !isPlaceholder(dloc)) {
          return { url: absoluteUrl(dloc, origin), quality: item.quality || "Auto", headers: { "Referer": linkUrl, "User-Agent": UA } };
        }
      }
    } catch (e) {}
    return null;
  }

  async function resolveCineCloudFallback(html, type, season, episode, pageUrl) {
    var items = extractCineCloudLinks(html, type, season, episode);
    if (!items.length) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < items.length && i < 2; i++) {
      var res = await resolveOneCineCloud(items[i], pageUrl);
      if (res && res.url && !seen[res.url]) {
        seen[res.url] = 1;
        out.push({
          url: res.url,
          quality: res.quality || "Auto",
          provider: PROVIDER,
          type: "Direct",
          headers: res.headers || { "Referer": pageUrl, "User-Agent": UA }
        });
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ TMDB

  async function tmdbMeta(type, tmdbId) {
    var kind = String(type).toLowerCase() === "movie" ? "movie" : "tv";
    var url = "https://api.themoviedb.org/3/" + kind + "/" + enc(tmdbId) + "?api_key=" + TMDB_KEY + "&language=en-US";
    var r = await fetchText(url, { headers: { "Accept": "application/json" } }, 10000);
    if (!r.ok) return null;
    var j = parseJsonLoose(r.text);
    if (!j) return null;
    var title = kind === "movie" ? (j.title || j.original_title || "") : (j.name || j.original_name || "");
    var original = kind === "movie" ? (j.original_title || "") : (j.original_name || "");
    var date = kind === "movie" ? (j.release_date || "") : (j.first_air_date || "");
    if (!title) return null;
    return {
      kind: kind,
      title: title,
      original: original,
      year: date ? parseInt(String(date).slice(0, 4), 10) : 0
    };
  }

  // ------------------------------------------------------------------ main

  async function resolve(type, tmdbId, season, episode) {
    var kind = String(type).toLowerCase() === "movie" ? "movie" : "tv";
    var seasonNum = parseInt(season, 10) || 1;
    var episodeNum = parseInt(episode, 10) || 1;

    try {
      var metaTask = tmdbMeta(kind, tmdbId).catch(function () { return null; });
      var basesTask = discoverBases().catch(function () {
        return ["https://cinefreak.co", "https://cinefreak.net"];
      });
      var meta = await metaTask;
      var bases = await basesTask;
      if (!meta) return [];

      // Search by title (and original title if different).
      var queries = [meta.title];
      if (meta.original && norm(meta.original) !== norm(meta.title)) queries.push(meta.original);
      var results = [];
      for (var q = 0; q < queries.length && !results.length; q++) {
        results = await searchAll(bases, queries[q]);
        if (!results.length && kind === "tv" && seasonNum) {
          results = await searchAll(bases, queries[q] + " Season " + seasonNum);
        }
      }
      if (!results.length) return [];

      var matched = matchResults(results, kind, meta.title, meta.original, meta.year, kind === "tv" ? seasonNum : 0);
      if (!matched.length) return [];

      var allStreams = [];
      var seenUrls = {};
      var studioFallback = null;

      // Try the strongest matches. Different language posts often have
      // different player configurations; one may not require Turnstile.
      for (var m = 0; m < matched.length && m < 4; m++) {
        var slug = matched[m].r.l;
        if (!slug) continue;

        var primaryBase = bases[0] || "https://cinefreak.co";
        var primaryCfg = null;
        // Prefer a base where the post page exists; fall back to others.
        for (var b = 0; b < bases.length && b < 4; b++) {
          try {
            var cfgTry = await getPostConfig(bases[b], slug);
            if (cfgTry && cfgTry.api) { primaryBase = cfgTry.base || bases[b]; primaryCfg = cfgTry; break; }
          } catch (e) {}
        }
        if (!primaryCfg) continue;

        var epSources = getEpisodeSources(primaryCfg.dataset, kind, seasonNum, episodeNum);
        if (!epSources.length) continue;

        for (var e = 0; e < epSources.length && e < 2; e++) {
          var epSrc = epSources[e];
          var played = await tryPlayAcrossMirrors(primaryBase, primaryCfg, slug, epSrc.ep, bases);
          if (!played) continue;

          var streams = [];
          if (/^https?:\/\/vidzer\.me\/w\//i.test(played.url)) {
            streams = await resolveStreamHub(played.url, played.origin || primaryBase);
          } else if (/\.(m3u8|mp4|mkv|webm)(\?|$)/i.test(played.url)) {
            streams = [{
              url: played.url,
              quality: "Auto",
              provider: PROVIDER,
              type: /\.m3u8(\?|$)/i.test(played.url) ? "hls" : "Direct",
              headers: {
                "Referer": (played.origin || primaryBase) + "/",
                "User-Agent": UA
              }
            }];
          } else {
            // hub.vidzer.me / streambox.one: studio player with no exposed
            // direct URL. Try the download host as a fallback below.
            streams = [];
            if (/^https?:\/\/(?:hub\.vidzer\.me|streambox\.one)\//i.test(played.url)) {
              studioFallback = {
                url: played.url,
                quality: "Auto",
                provider: PROVIDER + " (Web Player)",
                type: "web",
                headers: {
                  "Referer": (played.origin || primaryBase) + "/",
                  "User-Agent": UA
                }
              };
              if (kind === "tv" && epSrc.label) studioFallback.quality += " (" + epSrc.label + ")";
            }
          }

          // If the studio player returned nothing, try CineCloud links on
          // the primary post page (works when the download host is reachable).
          if (!streams.length && primaryCfg.html) {
            streams = await resolveCineCloudFallback(primaryCfg.html, kind, seasonNum, episodeNum, primaryCfg.pageUrl);
          }

          for (var s = 0; s < streams.length; s++) {
            var st = streams[s];
            if (!st || !st.url || seenUrls[st.url]) continue;
            seenUrls[st.url] = 1;
            if (kind === "tv" && epSrc.label) {
              st.provider = PROVIDER;
              st.quality = (st.quality || "Auto") + " (" + epSrc.label + ")";
            }
            allStreams.push(st);
          }

          // If we already have a solid set from this post, stop early.
          if (allStreams.length >= 3) break;
        }
        if (allStreams.length >= 3) break;
      }

      if (!allStreams.length && studioFallback) return [studioFallback];
      return allStreams;
    } catch (e) {
      console.log("[CineFreak] resolve error: " + (e && e.message ? e.message : e));
      return [];
    }
  }

  var addon = async function (type, tmdbId, season, episode) {
    var kind = String(type).toLowerCase() === "movie" ? "movie" : "tv";
    var cache = getCache();
    if (!cache.results) cache.results = {};
    var key = kind + "|" + tmdbId + "|" + (season || 1) + "|" + (episode || 1);
    var hit = cache.results[key];
    if (hit && Date.now() - hit.at < 45 * 60 * 1000) return hit.streams.slice();

    try {
      var out = await resolve(type, tmdbId, season, episode);
      if (out && out.length) {
        cache.results[key] = { streams: out.slice(), at: Date.now() };
        var keys = Object.keys(cache.results);
        if (keys.length > 40) {
          for (var i = 0; i < keys.length - 30; i++) delete cache.results[keys[i]];
        }
      }
      return out || [];
    } catch (e) {
      console.log("[CineFreak] fatal: " + (e && e.message ? e.message : e));
      return [];
    }
  };

  return addon;
})();

if (typeof module !== "undefined" && module.exports) module.exports = __CF_ADDON__;
return __CF_ADDON__;
