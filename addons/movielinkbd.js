/**
 * MovieLinkBD addon for StreamBD
 * ---------------------------------------------------------------------------
 * Site        : https://movielinkbd.com  (official hub; links to the current
 *               rotating mirror, e.g. https://<random>.movielinkbd.cx)
 * Player      : /p/<token>  ->  window.__PD2 = { master, episodes[], ... }
 * Media       : HLS master on  https://mlbd-hls.edge-s2k9v7.workers.dev/m/<tok>
 *               direct MP4 on   https://fsl-cdn.movielinkbdcdn1.workers.dev/p/<tok>
 *
 * Flow: TMDB -> title/year -> site search -> detail page -> player iframe
 *       -> __PD2 config -> pick season/episode -> HLS master + direct MP4.
 *
 * Contract:
 *   module.exports = async function (type, tmdbId, season, episode)
 *   returns [{ url, quality, provider, type, headers }]
 *
 * Notes:
 *  - The worker URLs are token-signed and work without cookies; they do not
 *    need a Referer, but we send one anyway for parity with the site.
 *  - The site host rotates. We re-discover it from the movielinkbd.com hub on
 *    every cold start (cached for the process lifetime).
 *  - HLS is fMP4 with byte-range segments served as image/jpeg by design.
 *    Any normal HLS player (hls.js / ExoPlayer / VLC) handles it.
 */

(function () {
  "use strict";

  const TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
  const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  const HUB = "https://movielinkbd.com/";
  const PROVIDER = "MovieLinkBD";

  // Last-resort hosts if the hub is unreachable. The .cx host is discovered
  // dynamically in normal operation; these are only a safety net.
  const FALLBACK_BASES = [
    "https://movielinkbd.tv",
    "https://movielinkbd.one",
    "https://ynvvwh.movielinkbd.cx", // last known mirror; rotates over time
  ];

  let _baseCache = null;
  let _baseCacheAt = 0;
  const BASE_TTL_MS = 30 * 60 * 1000; // re-discover the rotating mirror every 30 min

  // ------------------------------------------------------------------ utils

  async function fetchText(url, referer, extraHeaders) {
    const headers = {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    };
    if (referer) headers.Referer = referer;
    if (extraHeaders) Object.assign(headers, extraHeaders);

    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 20000) : null;
    try {
      const res = await fetch(url, {
        headers: headers,
        redirect: "follow",
        signal: ctrl ? ctrl.signal : undefined,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text: text, url: res.url || url, headers: res.headers };
    } finally {
      if (timer) clearTimeout(timer);
    }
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

  async function listTvBases() {
    const seen = new Set();
    const out = [];
    function add(u) {
      if (!u) return;
      u = u.replace(/\/+$/, "");
      if (seen.has(u)) return;
      seen.add(u);
      out.push(u);
    }
    try {
      const hub = await fetchText(HUB);
      if (hub.ok && hub.text) {
        const re = /https?:\/\/[a-z0-9-]+\.movielinkbd\.(?:cx|at|tv|de|work|shop|app)\b/gi;
        let m;
        while ((m = re.exec(hub.text)) !== null) {
          if (!/^https?:\/\/www\./i.test(m[0])) add(m[0]);
        }
      }
    } catch (_) {}
    if (typeof process !== "undefined" && process.env && process.env.MLBD_BASE) {
      add(process.env.MLBD_BASE);
    }
    for (const b of FALLBACK_BASES) add(b);
    return out;
  }

  async function resolveBase(force) {
    if (!force && _baseCache && Date.now() - _baseCacheAt < BASE_TTL_MS) return _baseCache;

    const candidates = await listTvBases();
    for (const base of candidates) {
      try {
        const probe = await fetchText(base + "/search?q=the", base + "/");
        if (
          probe.ok &&
          probe.text &&
          (/movie-card/i.test(probe.text) || /class\s*=\s*["'][^"']*\btitle\b/i.test(probe.text))
        ) {
          _baseCache = base;
          _baseCacheAt = Date.now();
          return base;
        }
      } catch (_) {}
    }
    // Nothing verified; try the first candidate anyway (may still work).
    _baseCache = candidates[0] || FALLBACK_BASES[0];
    _baseCacheAt = Date.now();
    return _baseCache;
  }

  // ------------------------------------------------------------------ TMDB

  async function tmdbMeta(type, tmdbId) {
    const kind = String(type).toLowerCase() === "movie" ? "movie" : "tv";
    const url =
      "https://api.themoviedb.org/3/" + kind + "/" + encodeURIComponent(tmdbId) +
      "?api_key=" + TMDB_KEY + "&language=en-US";
    try {
      const r = await fetchText(url);
      if (!r.ok) return null;
      const j = JSON.parse(r.text);
      const title = j.title || j.name || j.original_title || j.original_name || "";
      const original = j.original_title || j.original_name || "";
      const date = j.release_date || j.first_air_date || "";
      return {
        kind: kind,
        title: title,
        original: original,
        year: date ? parseInt(String(date).slice(0, 4), 10) : 0,
      };
    } catch (_) {
      return null;
    }
  }

  // ------------------------------------------------------------------ search

  function parseCards(html) {
    const cards = [];
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      const attrs = m[1];
      if (!/class\s*=\s*["'][^"']*\btitle\b/i.test(attrs)) continue;
      const hrefM = attrs.match(/href\s*=\s*["']([^"']+)["']/i);
      if (!hrefM) continue;
      const href = hrefM[1];
      if (!/^\/(movie|series|drama|anime|tv|show)\//i.test(href)) continue;
      const text = m[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      if (!text) continue;
      cards.push({ href: href, title: text });
    }
    return cards;
  }

  function isSeriesHref(href) {
    return /^\/(series|drama|anime|tv|show)\//i.test(href);
  }

  function relevanceOf(cardTitle, want) {
    const wantTokens = norm(want).split(" ").filter(Boolean);
    if (!wantTokens.length) return 0;
    const have = new Set(norm(cardTitle).split(" ").filter(Boolean));
    let hit = 0;
    for (const w of wantTokens) if (have.has(w)) hit++;
    return hit / wantTokens.length;
  }

  function scoreCard(card, want, type, year, season) {
    const t = norm(card.title);
    const w = norm(want);
    let score = 0;

    const series = isSeriesHref(card.href);
    if (String(type).toLowerCase() === "movie") {
      score += series ? -60 : 40;
    } else {
      score += series ? 40 : -60;
    }

    if (t === w) score += 120;
    else if (w && (t.indexOf(w) !== -1 || w.indexOf(t) !== -1)) score += 55;
    else {
      score += Math.round(relevanceOf(card.title, want) * 45);
    }

    if (year) {
      const y = card.year || yearOf(card.title);
      if (y === year) score += 40;
      else if (y && Math.abs(y - year) === 1) score += 10;
      else if (y && Math.abs(y - year) >= 3) score -= 50;
    }

    if (String(type).toLowerCase() !== "movie" && season) {
      const s = toInt(season, 1);
      const reS = new RegExp("(?:s0?" + s + "\\b|season\\s*0?" + s + "\\b)", "i");
      const reOther = /s0?([0-9]{1,2})\b/i;
      if (reS.test(card.title)) score += 45;
      else {
        const om = card.title.match(reOther);
        if (om && toInt(om[1], 0) && toInt(om[1], 0) !== s) score -= 35;
      }
    }
    return score;
  }

  async function searchSite(base, query) {
    const urls = [
      base + "/search?q=" + encodeURIComponent(query),
      base + "/?s=" + encodeURIComponent(query),
    ];
    let all = [];
    for (const u of urls) {
      try {
        const r = await fetchText(u, base + "/");
        if (r.ok && r.text) {
          const cards = parseCards(r.text);
          if (cards.length) {
            all = all.concat(cards);
          }
        }
      } catch (_) {}
      if (all.length) break;
    }
    return all;
  }

  // The site's own autocomplete uses this shard key: the first two letters of
  // the last word (>=2 chars) of the normalized query.
  function shardKey(query) {
    const n = norm(query);
    if (n.length < 2) return "";
    const parts = n.split(" ").filter(Boolean);
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].length >= 2) return parts[i].slice(0, 2);
    }
    return n.replace(/ /g, "").slice(0, 2);
  }

  // JSON catalogue API: [title, slug, poster, type, year, flag].
  // Independent of search-page markup, so it survives HTML redesigns.
  async function suggestSearch(base, query) {
    const k = shardKey(query);
    if (!k) return [];
    try {
      const r = await fetchText(
        base + "/api/search-suggest-live.php?k=" + encodeURIComponent(k),
        base + "/",
        { Accept: "application/json" }
      );
      if (!r.ok || !r.text) return [];
      const rows = JSON.parse(r.text);
      if (!Array.isArray(rows)) return [];
      const out = [];
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        const slug = String(row[1] || "").trim();
        let kind = String(row[3] || "movie").trim().toLowerCase();
        if (!/^(movie|series|drama|anime|download18plus)$/.test(kind)) kind = "movie";
        if (!slug) continue;
        out.push({
          href: "/" + kind + "/" + slug,
          title: String(row[0] || "").trim(),
          year: parseInt(row[4], 10) || 0,
        });
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  // Prefer the JSON API; fall back to scraping search pages only if it yields
  // nothing useful. Returns a de-duplicated candidate list.
  async function gatherCandidates(base, query, type, year, season, wantTitle) {
    let list = await suggestSearch(base, query);

    function bestOf(arr) {
      let b = null;
      let bs = -Infinity;
      for (const c of arr) {
        const s = scoreCard(c, wantTitle, type, year, season);
        if (s > bs) {
          bs = s;
          b = c;
        }
      }
      return { best: b, score: bs };
    }

    if (list.length) {
      const j = bestOf(list);
      if (j.best && j.score >= 60 && relevanceOf(j.best.title, wantTitle) >= 0.6) {
        return list;
      }
    }

    const html = await searchSite(base, query);
    list = list.concat(html);

    const seen = new Set();
    return list.filter(function (c) {
      if (!c.href || seen.has(c.href)) return false;
      seen.add(c.href);
      return true;
    });
  }

  // ------------------------------------------------------------------ player

  function extractPlayerPath(html) {
    let m =
      html.match(/<iframe[^>]*\bid\s*=\s*["']mlbdHdFrame["'][^>]*\bsrc\s*=\s*["']([^"']+)["']/i) ||
      html.match(/<iframe[^>]*\bsrc\s*=\s*["']([^"']*\/p\/[^"']+)["']/i);
    if (m && m[1]) return m[1];
    m = html.match(/["'](\/p\/[A-Za-z0-9_-]{12,})["']/);
    return m ? m[1] : null;
  }

  function parsePd2(html) {
    const m = html.match(/window\.__PD2\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]);
    } catch (_) {
      return null;
    }
  }

  function episodeLabelSeason(ep) {
    const s = ep.season != null ? ep.season : ep.s;
    if (s != null && s !== "") return toInt(s, 0) || null;
    const m = String(ep.label || "").match(/\bS(\d{1,2})/i);
    return m ? toInt(m[1], 0) || null : null;
  }

  function episodeNumber(ep) {
    const n = ep.number != null ? ep.number : ep.ep != null ? ep.ep : ep.episode;
    if (n != null && n !== "") return toInt(n, 0) || null;
    const m = String(ep.label || "").match(/\bE(\d{1,3})\b/i);
    return m ? toInt(m[1], 0) || null : null;
  }

  function pickEpisode(eps, season, episode) {
    if (!Array.isArray(eps) || !eps.length) return null;
    const wantS = toInt(season, 1);
    const wantE = toInt(episode, 1);

    let hit = eps.find(function (e) {
      return episodeNumber(e) === wantE && episodeLabelSeason(e) === wantS;
    });
    if (hit) return hit;

    // Configs are usually scoped to one season already.
    hit = eps.find(function (e) { return episodeNumber(e) === wantE; });
    if (hit) return hit;

    const idx = wantE - 1;
    if (idx >= 0 && idx < eps.length) return eps[idx];
    return eps[0];
  }

  // A token can point at a deleted file; the gateway then answers 403 with an
  // HTML "FILE DELETED!" page. HLS may still work in that case, so only the
  // direct MP4 gets a cheap range probe.
  async function probeMp4(url) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 8000) : null;
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "*/*", Range: "bytes=0-0" },
        redirect: "follow",
        signal: ctrl ? ctrl.signal : undefined,
      });
      const ct = String(r.headers.get("content-type") || "").toLowerCase();
      return (r.status === 200 || r.status === 206) && ct.indexOf("text/html") === -1;
    } catch (_) {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Some titles have a valid master but every variant answers
  // "502 #EXT-X-ERROR:head 404" because the upstream file is gone. A player
  // then plays ~1s and stops. Verify the whole ladder before offering HLS.
  async function probeHls(masterUrl) {
    try {
      const r = await fetchText(masterUrl);
      if (!r.ok || !/#EXTM3U/i.test(r.text)) return { ok: false, quality: "" };

      const lines = r.text.split(/\r?\n/);
      if (!lines.some(function (l) { return l.indexOf("#EXT-X-STREAM-INF") === 0; })) {
        // Already a media playlist.
        const segs = lines.filter(function (l) { return l.indexOf("#EXTINF") === 0; }).length;
        const err = /#EXT-X-ERROR/i.test(r.text);
        return { ok: segs > 0 && !err, quality: "" };
      }

      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue;
        let j = i + 1;
        while (j < lines.length && (lines[j].indexOf("#") === 0 || !lines[j].trim())) j++;
        if (!lines[j]) continue;
        const hm = lines[i].match(/RESOLUTION=(\d+)x(\d+)/i);
        variants.push({
          url: new URL(lines[j], masterUrl).href,
          height: hm ? parseInt(hm[2], 10) : 0,
        });
      }
      if (!variants.length) return { ok: false, quality: "" };

      let allHealthy = true;
      let best = 0;
      for (const v of variants) {
        try {
          const vr = await fetchText(v.url);
          const healthy = vr.ok && /#EXTINF/i.test(vr.text) && !/#EXT-X-ERROR/i.test(vr.text);
          if (!healthy) allHealthy = false;
          else if (v.height > best) best = v.height;
        } catch (_) {
          allHealthy = false;
        }
      }

      let q = "";
      if (best >= 2160) q = "2160p";
      else if (best >= 1440) q = "1440p";
      else if (best >= 1080) q = "1080p";
      else if (best >= 720) q = "720p";
      else if (best >= 480) q = "480p";

      return { ok: allHealthy, quality: q, variants: variants.length };
    } catch (_) {
      return { ok: false, quality: "" };
    }
  }

  // ------------------------------------------------------------------ main

  module.exports = async function (type, tmdbId, season, episode, _retry) {
    const isMovie = String(type).toLowerCase() === "movie";
    try {
      console.log("[" + PROVIDER + "] resolving " + type + " tmdb=" + tmdbId + " S=" + season + " E=" + episode);

      const meta = await tmdbMeta(type, tmdbId);
      if (!meta || !meta.title) {
        console.log("[" + PROVIDER + "] TMDB metadata unavailable, aborting");
        return [];
      }
      const title = meta.title;
      const year = meta.year;
      console.log("[" + PROVIDER + "] title: " + title + " (" + year + ")");

      const base = await resolveBase();
      console.log("[" + PROVIDER + "] base: " + base);

      // Search by title, then original title if needed.
      const queries = [];
      const t1 = title.replace(/[:\u2013\u2014]/g, " ").replace(/\s+/g, " ").trim();
      if (t1) queries.push(t1);
      if (meta && meta.original && norm(meta.original) !== norm(title)) queries.push(meta.original);

      let candidates = [];
      for (const q of queries) {
        candidates = await gatherCandidates(base, q, type, year, season, title);
        if (candidates.length) break;
      }
      console.log("[" + PROVIDER + "] candidates: " + candidates.length);
      if (!candidates.length) {
        // A rotated/dead mirror is the most likely cause; refresh once.
        if (!_retry) {
          _baseCache = null;
          return module.exports(type, tmdbId, season, episode, true);
        }
        return [];
      }

      // De-duplicate by href.
      const seen = new Set();
      candidates = candidates.filter(function (c) {
        if (seen.has(c.href)) return false;
        seen.add(c.href);
        return true;
      });

      let best = null;
      let bestScore = -Infinity;
      for (const c of candidates) {
        const s = scoreCard(c, title, type, year, season);
        if (s > bestScore) {
          bestScore = s;
          best = c;
        }
      }
      if (!best) return [];

      // Guard against "no results" pages that echo the whole catalogue: the
      // winning card must actually share most of the requested title words.
      const relevance = relevanceOf(best.title, title);
      if (bestScore < 40 || relevance < 0.5) {
        console.log("[" + PROVIDER + "] no relevant match (relevance=" + relevance.toFixed(2) + ")");
        return [];
      }

      console.log("[" + PROVIDER + "] best: " + best.title + " " + best.href + " score=" + bestScore);

      // Detail page.
      const itemUrl = /^https?:/i.test(best.href) ? best.href : base + best.href;
      const item = await fetchText(itemUrl, base + "/");
      if (!item.ok || !item.text) {
        console.log("[" + PROVIDER + "] detail fetch failed: " + item.status);
        if (!_retry) {
          _baseCache = null;
          return module.exports(type, tmdbId, season, episode, true);
        }
        return [];
      }

      // Player iframe.
      const playerPath = extractPlayerPath(item.text);
      if (!playerPath) {
        console.log("[" + PROVIDER + "] no player iframe found");
        if (!_retry) {
          _baseCache = null;
          return module.exports(type, tmdbId, season, episode, true);
        }
        return [];
      }
      const playerUrl = /^https?:/i.test(playerPath) ? playerPath : base + playerPath;
      const origin = (function () {
        try { return new URL(base).origin; } catch (_) { return base; }
      })();

      const player = await fetchText(playerUrl, item.url || itemUrl);
      if (!player.ok || !player.text) {
        console.log("[" + PROVIDER + "] player fetch failed: " + player.status);
        if (!_retry) {
          _baseCache = null;
          return module.exports(type, tmdbId, season, episode, true);
        }
        return [];
      }

      const cfg = parsePd2(player.text);
      if (!cfg) {
        console.log("[" + PROVIDER + "] __PD2 config not found");
        return [];
      }
      if (cfg.notready) {
        console.log("[" + PROVIDER + "] content marked not ready");
        return [];
      }

      const streams = [];
      const seenUrls = new Set();
      function push(url, quality, label, kind) {
        if (!url || seenUrls.has(url)) return;
        seenUrls.add(url);
        streams.push({
          url: url,
          quality: quality,
          provider: PROVIDER + " (" + label + ")",
          type: kind,
          headers: {
            "User-Agent": UA,
            Referer: playerUrl,
            Origin: origin,
          },
        });
      }

      let chosen = null;
      const eps = Array.isArray(cfg.episodes) ? cfg.episodes : [];

      if (isMovie) {
        chosen = eps[0] || null;
      } else {
        chosen = pickEpisode(eps, season, episode);
        if (chosen) {
          const n = episodeNumber(chosen);
          const s = episodeLabelSeason(chosen);
          console.log("[" + PROVIDER + "] episode: " + (chosen.label || "") + " S=" + s + " E=" + n);
        }
      }

      const master = (chosen && chosen.master) || cfg.master || "";
      const mp4 = (chosen && chosen.mp4) || cfg.mp4 || "";

      // Probe both arms in parallel: HLS must play end-to-end, MP4 must exist.
      const hls = master ? await probeHls(master) : { ok: false, quality: "" };
      const mp4Alive = mp4 ? await probeMp4(mp4) : false;

      const q = hls.quality;
      const hlsQuality = q ? q + " HLS" : "Auto HLS";
      const mp4Quality = q ? q + " MP4" : "Direct MP4";

      // MP4 first: it is one progressive file (full duration, seekable) and is
      // far more forgiving than the tokenised fMP4 HLS when the backend flaps.
      if (mp4Alive) {
        push(mp4, mp4Quality, isMovie ? "Direct MP4" : "Episode MP4", "direct");
      } else if (mp4) {
        console.log("[" + PROVIDER + "] direct MP4 is dead, skipped");
      }

      if (master && hls.ok) {
        push(master, hlsQuality, isMovie ? "HLS" : "Episode HLS", "hls");
      } else if (master) {
        console.log("[" + PROVIDER + "] HLS broken (variant 404/502), skipped");
      }

      if (!streams.length) {
        console.log("[" + PROVIDER + "] no playable source for this title (upstream files deleted)");
      }

      console.log("[" + PROVIDER + "] streams: " + streams.length);
      return streams;
    } catch (e) {
      console.log("[" + PROVIDER + "] fatal: " + (e && e.message ? e.message : e));
      return [];
    }
  };
})();
