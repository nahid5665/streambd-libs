/*
 * BAS PLAY VOD addon for StreamBD IPTV / Eentertainment
 * Source: http://10.20.30.40/ (ISP LAN only)
 *
 * Contract (same as other StreamBD addons):
 *   module.exports = async function(type, tmdbId, season, episode)
 *   returns [{url, quality, provider, headers}]
 *
 * Site layout:
 *   - Live search API: POST /api/search_suggest.php (form: q, kind=movie|tv|all)
 *   - Fallback search: GET /search.php?q=...
 *   - Movie player:    GET /player.php?id=<id> -> <source src="/Data/..."> (fallback: /download.php?id=<id>)
 *   - TV series page:  GET /tview.php?series=<name>&season=<N> -> .ep-item[data-epnum][data-src]
 *
 * Strategy: TMDB -> title/year/poster -> search_suggest (+ search.php fallback)
 *           -> exact TMDB poster/ID or fuzzy title+year match -> extract direct playable URLs.
 */

module.exports = async function (type, tmdbId, season, episode) {
  try {
    var BASE = "http://10.20.30.40";
    var TMDB_KEY = "b911e74a3d17f8b87b908346ee2881ab";
    var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    var PROVIDER = "BAS PLAY";
    var VIDEO_RE = /\.(mkv|mp4|avi|ts|webm|mov|wmv|flv|mpg|mpeg|m3u8)(\?|$)/i;

    // ---------------------------------------------------------------- helpers

    function httpGet(url) {
      return fetch(url, { headers: { "User-Agent": UA } }).then(function (r) {
        if (!r || !r.ok) throw new Error("HTTP " + (r && r.status ? r.status : "?"));
        return r.text();
      });
    }

    function searchSuggest(query, kind) {
      var body = "q=" + encodeURIComponent(query) + "&kind=" + encodeURIComponent(kind);
      return fetch(BASE + "/api/search_suggest.php", {
        method: "POST",
        headers: {
          "User-Agent": UA,
          "Content-Type": "application/x-www-form-urlencoded",
          "Referer": BASE + "/index.php"
        },
        body: body
      }).then(function (r) {
        if (!r || !r.ok) return [];
        return r.json();
      }).then(function (data) {
        return Array.isArray(data) ? data : [];
      }).catch(function () {
        return [];
      });
    }

    function decodeHtml(s) {
      if (!s) return "";
      return String(s)
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#0*39;|&apos;/g, "'");
    }

    function encodePathSegment(seg) {
      var out = "";
      for (var i = 0; i < seg.length; i++) {
        if (seg.charAt(i) === "%" && /^[0-9A-Fa-f]{2}$/.test(seg.substring(i + 1, i + 3))) {
          out += seg.substring(i, i + 3);
          i += 2;
        } else {
          var ch = seg.charAt(i);
          if (/^[A-Za-z0-9._~-]$/.test(ch)) out += ch;
          else out += encodeURIComponent(ch);
        }
      }
      return out;
    }

    function toAbsoluteMediaUrl(rawPath) {
      var p = decodeHtml(rawPath).trim();
      if (!p) return "";
      var origin = BASE;
      var pathPart = p;
      var m = p.match(/^(https?:\/\/[^\/]+)(\/.*)?$/i);
      if (m) {
        origin = m[1];
        pathPart = m[2] || "/";
      } else if (pathPart.charAt(0) !== "/") {
        pathPart = "/" + pathPart;
      }
      var qIdx = pathPart.indexOf("?");
      var query = "";
      if (qIdx !== -1) {
        query = pathPart.substring(qIdx);
        pathPart = pathPart.substring(0, qIdx);
      }
      var segs = pathPart.split("/");
      for (var i = 0; i < segs.length; i++) {
        if (segs[i]) segs[i] = encodePathSegment(segs[i]);
      }
      return origin + segs.join("/") + query;
    }

    function norm(s) {
      if (!s) return "";
      return String(s)
        .toLowerCase()
        .replace(/&/g, " and ")
        .replace(/[\u2010-\u2015]/g, "-")
        .replace(/[\u2018\u2019\u02bc]/g, "'")
        .replace(/[^a-z0-9' ]+/g, " ")
        .replace(/'/g, "")
        .replace(/\s+/g, " ")
        .trim();
    }

    function tokens(s) {
      var t = norm(s).split(" ");
      var out = [];
      for (var i = 0; i < t.length; i++) if (t[i] !== "") out.push(t[i]);
      return out;
    }

    function escRe(s) {
      return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function tokensAllIn(candidate, titleTokens) {
      var cn = norm(candidate);
      if (!cn || titleTokens.length === 0) return false;
      for (var i = 0; i < titleTokens.length; i++) {
        var re = new RegExp("(^|[^a-z0-9])" + escRe(titleTokens[i]) + "([^a-z0-9]|$)");
        if (!re.test(cn)) return false;
      }
      return true;
    }

    function tokenOverlap(candidate, titleTokens) {
      var cn = norm(candidate);
      if (!cn || titleTokens.length === 0) return 0;
      var hit = 0;
      for (var i = 0; i < titleTokens.length; i++) {
        var re = new RegExp("(^|[^a-z0-9])" + escRe(titleTokens[i]) + "([^a-z0-9]|$)");
        if (re.test(cn)) hit++;
      }
      var ratio = hit / titleTokens.length;
      // prefer closer length so "Breaking Bad" beats "El Camino A Breaking Bad Movie"
      var cToks = tokens(candidate);
      var extra = Math.max(0, cToks.length - titleTokens.length);
      return ratio - Math.min(0.25, extra * 0.04);
    }

    function posterFilename(p) {
      if (!p) return "";
      var s = String(p).split("?")[0];
      var idx = s.lastIndexOf("/");
      return (idx !== -1 ? s.substring(idx + 1) : s).toLowerCase();
    }

    function qualityOf(text) {
      var t = text || "";
      if (/2160p|\b4k\b|uhd/i.test(t)) return "4K";
      if (/1080[pi]/i.test(t)) return "1080p";
      if (/720[pi]/i.test(t)) return "720p";
      if (/480p|360p|sd\b/i.test(t)) return "480p";
      return "HD";
    }

    function qualityRank(q) {
      return q === "4K" ? 4 : q === "1080p" ? 3 : q === "720p" ? 2 : 1;
    }

    function result(url, quality, referer) {
      var h = {};
      if (referer) h["Referer"] = referer;
      return { url: url, quality: quality, provider: PROVIDER, headers: h };
    }

    function buildQueries(primaryTitle, origTitle) {
      var raw = [];
      if (primaryTitle) raw.push(primaryTitle);
      if (primaryTitle) {
        var cleaned = primaryTitle.replace(/[:\-–—.,!?'"()]+/g, " ").replace(/\s+/g, " ").trim();
        if (cleaned) raw.push(cleaned);
        var colonIdx = primaryTitle.indexOf(":");
        if (colonIdx > 2) raw.push(primaryTitle.substring(0, colonIdx).trim());
      }
      if (origTitle && origTitle !== primaryTitle && /[a-zA-Z0-9]{2,}/.test(origTitle)) {
        raw.push(origTitle);
        var origClean = origTitle.replace(/[:\-–—.,!?'"()]+/g, " ").replace(/\s+/g, " ").trim();
        if (origClean) raw.push(origClean);
      }
      var out = [];
      var seen = {};
      for (var i = 0; i < raw.length; i++) {
        var q = raw[i].trim();
        var k = q.toLowerCase();
        if (q.length >= 2 && !seen[k]) {
          seen[k] = true;
          out.push(q);
        }
      }
      return out;
    }

    // ---------------------------------------------------------------- TMDB

    var t = String(type || "").toLowerCase();
    if (t !== "movie" && t !== "tv") return [];
    season = parseInt(season, 10) || 1;
    episode = parseInt(episode, 10) || 0;

    var meta = null;
    try {
      var res = await fetch(
        "https://api.themoviedb.org/3/" + t + "/" + tmdbId +
        "?api_key=" + TMDB_KEY + "&language=en-US",
        { headers: { "User-Agent": UA } }
      );
      if (res && res.ok) meta = await res.json();
    } catch (e) { meta = null; }
    if (!meta) return [];

    var title = t === "movie" ? (meta.title || meta.original_title) : (meta.name || meta.original_name);
    var origTitle = t === "movie" ? meta.original_title : meta.original_name;
    var date = t === "movie" ? meta.release_date : meta.first_air_date;
    var year = date ? parseInt(String(date).substring(0, 4), 10) : 0;
    var tmdbPosterFile = posterFilename(meta.poster_path);
    if (!title) return [];

    var tt = tokens(title);
    var queries = buildQueries(title, origTitle);
    if (queries.length === 0) return [];

    var results = [];
    var seenUrls = {};

    function pushResult(item) {
      if (!item || !item.url) return;
      if (!seenUrls[item.url]) {
        seenUrls[item.url] = true;
        results.push(item);
      }
    }

    // ---------------------------------------------------------------- movies

    if (t === "movie") {
      var movieMap = {};
      var movieList = [];

      function addMovieCand(c) {
        if (!c || !c.id) return;
        var key = String(c.id);
        if (!movieMap[key]) {
          movieMap[key] = c;
          movieList.push(c);
        }
      }

      function parseSearchPageMovies(html) {
        var found = [];
        var re = /<a[^>]+href="view\.php\?id=(\d+)"[^>]*>([\s\S]*?)<\/a>/gi;
        var m;
        while ((m = re.exec(html)) !== null) {
          var id = parseInt(m[1], 10);
          var inner = m[2];
          var tm = inner.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i) || inner.match(/alt="([^"]+)"/i);
          var ym = inner.match(/<p[^>]*>\s*((?:19|20)\d{2})\s*<\/p>/i);
          var pm = inner.match(/<img[^>]+src="([^"]+)"/i);
          found.push({
            id: id,
            title: tm ? decodeHtml(tm[1].replace(/<[^>]+>/g, "")).trim() : "",
            year: ym ? parseInt(ym[1], 10) : 0,
            poster: pm ? pm[1] : "",
            url: "view.php?id=" + id
          });
        }
        return found;
      }

      function scoreMovie(c) {
        var score = 0;
        var cPoster = posterFilename(c.poster);
        var exactPoster = tmdbPosterFile && cPoster && cPoster === tmdbPosterFile;
        if (exactPoster) score += 3.0;

        var overlap = tokenOverlap(c.title, tt);
        var allIn = tokensAllIn(c.title, tt);
        var exactNorm = norm(c.title) === norm(title);
        if (exactNorm) score += 1.5;
        else if (allIn) score += 1.0;
        score += overlap;

        var cy = parseInt(c.year, 10) || 0;
        if (year && cy) {
          if (cy === year) score += 0.6;
          else if (Math.abs(cy - year) <= 1) score += 0.25;
          else if (!exactPoster) score -= 0.8;
        }
        return { score: score, exactPoster: exactPoster, allIn: allIn, exactNorm: exactNorm };
      }

      // 1) Try fast JSON suggest endpoint
      for (var qi = 0; qi < queries.length; qi++) {
        var items = await searchSuggest(queries[qi], "movie");
        for (var ii = 0; ii < items.length; ii++) {
          if (items[ii] && items[ii].id && (!items[ii].url || items[ii].url.indexOf("view.php") !== -1)) {
            addMovieCand(items[ii]);
          }
        }
        // Stop early if we already have an exact poster or exact title+year match
        var hasStrong = false;
        for (var ci = 0; ci < movieList.length; ci++) {
          var sc = scoreMovie(movieList[ci]);
          if (sc.exactPoster || (sc.exactNorm && (!year || parseInt(movieList[ci].year, 10) === year))) {
            hasStrong = true;
            break;
          }
        }
        if (hasStrong) break;
      }

      // 2) Fallback to search.php HTML if suggest didn't find a strong match
      var bestSuggestScore = 0;
      for (var bi = 0; bi < movieList.length; bi++) {
        var bsc = scoreMovie(movieList[bi]).score;
        if (bsc > bestSuggestScore) bestSuggestScore = bsc;
      }
      if (bestSuggestScore < 1.8) {
        try {
          var sHtml = await httpGet(BASE + "/search.php?q=" + encodeURIComponent(queries[0]));
          var sCards = parseSearchPageMovies(sHtml);
          for (var si = 0; si < sCards.length; si++) addMovieCand(sCards[si]);
        } catch (e) { /* ignore */ }
      }

      var scored = [];
      for (var k = 0; k < movieList.length; k++) {
        var info = scoreMovie(movieList[k]);
        if (info.exactPoster || (info.allIn && info.score >= 1.5) || info.score >= 1.9) {
          scored.push({ item: movieList[k], score: info.score });
        }
      }
      scored.sort(function (a, b) { return b.score - a.score; });

      var topMovies = scored.slice(0, 4);
      for (var mi = 0; mi < topMovies.length; mi++) {
        var mId = topMovies[mi].item.id;
        var playerUrl = BASE + "/player.php?id=" + mId;
        try {
          var pHtml = await httpGet(playerUrl);
          var srcRe = /<source[^>]+src="([^"]+)"[^>]*>/gi;
          var sm;
          var foundSource = false;
          while ((sm = srcRe.exec(pHtml)) !== null) {
            var rawSrc = decodeHtml(sm[1]);
            if (!rawSrc || /\.(vtt|srt|ass)(\?|$)/i.test(rawSrc)) continue;
            if (VIDEO_RE.test(rawSrc) || rawSrc.indexOf("/Data/") !== -1) {
              var fullUrl = toAbsoluteMediaUrl(rawSrc);
              pushResult(result(fullUrl, qualityOf(rawSrc), playerUrl));
              foundSource = true;
            }
          }
          if (!foundSource) {
            var dataRe = /(\/Data\/[^"'<>\s]+\.(?:mkv|mp4|avi|ts|webm|mov|m3u8))/gi;
            var dm;
            while ((dm = dataRe.exec(pHtml)) !== null) {
              var dUrl = toAbsoluteMediaUrl(dm[1]);
              pushResult(result(dUrl, qualityOf(dm[1]), playerUrl));
              foundSource = true;
            }
          }
          if (!foundSource) {
            pushResult(result(BASE + "/download.php?id=" + mId, "HD", BASE + "/view.php?id=" + mId));
          }
        } catch (e) { /* try next candidate */ }
      }

      results.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
      return results.slice(0, 12);
    }

    // ---------------------------------------------------------------- tv

    var tvMap = {};
    var tvList = [];

    function addTvCand(c) {
      if (!c || !c.url || c.url.indexOf("tview.php") === -1) return;
      var key = c.url;
      if (!tvMap[key]) {
        tvMap[key] = c;
        tvList.push(c);
      }
    }

    function scoreTv(c) {
      var score = 0;
      var exactId = false;
      if (c.poster) {
        var pm = String(c.poster).match(/tv_(\d+)\./i);
        if (pm && String(pm[1]) === String(tmdbId)) {
          score += 5.0;
          exactId = true;
        }
      }
      var exactNorm = norm(c.title) === norm(title);
      var allIn = tokensAllIn(c.title, tt);
      var overlap = tokenOverlap(c.title, tt);
      if (exactNorm) score += 2.0;
      else if (allIn) score += 1.0;
      score += overlap;
      return { score: score, exactId: exactId, allIn: allIn, exactNorm: exactNorm };
    }

    for (var tq = 0; tq < queries.length; tq++) {
      var tvItems = await searchSuggest(queries[tq], "tv");
      for (var ti = 0; ti < tvItems.length; ti++) addTvCand(tvItems[ti]);
      var foundExactTv = false;
      for (var tc = 0; tc < tvList.length; tc++) {
        var ts = scoreTv(tvList[tc]);
        if (ts.exactId || ts.exactNorm) { foundExactTv = true; break; }
      }
      if (foundExactTv) break;
    }

    var tvScored = [];
    for (var k2 = 0; k2 < tvList.length; k2++) {
      var tInfo = scoreTv(tvList[k2]);
      if (tInfo.exactId || tInfo.exactNorm || (tInfo.allIn && tInfo.score >= 1.5)) {
        tvScored.push({ item: tvList[k2], score: tInfo.score });
      }
    }
    tvScored.sort(function (a, b) { return b.score - a.score; });

    function matchEpisodeName(fname, s, e) {
      var m = fname.match(/[sS](\d{1,2})[\s._-]*[eE](\d{1,3})/);
      if (m) return parseInt(m[1], 10) === s && parseInt(m[2], 10) === e;
      var m2 = fname.match(/\b(?:ep?|episode)[\s._-]*0*(\d{1,3})\b/i);
      if (m2) return parseInt(m2[1], 10) === e;
      return false;
    }

    var topTv = tvScored.slice(0, 2);
    for (var si2 = 0; si2 < topTv.length && results.length < 8; si2++) {
      var seriesRel = decodeHtml(topTv[si2].item.url);
      var sep = seriesRel.indexOf("?") !== -1 ? "&" : "?";
      var seasonUrl = BASE + "/" + seriesRel.replace(/^\/+/, "") + sep + "season=" + season;
      try {
        var sHtml2 = await httpGet(seasonUrl);
        var epTagRe = /<a\b[^>]*class="[^"]*\bep-item\b[^"]*"[^>]*>/gi;
        var em;
        var epCands = [];
        while ((em = epTagRe.exec(sHtml2)) !== null) {
          var tag = em[0];
          var numM = tag.match(/data-epnum="(\d+)"/i);
          var srcM = tag.match(/data-src="([^"]+)"/i);
          if (!srcM) continue;
          var epNum = numM ? parseInt(numM[1], 10) : 0;
          var rawEpSrc = decodeHtml(srcM[1]);
          epCands.push({ epNum: epNum, src: rawEpSrc });
        }

        // 1) Exact data-epnum match
        var matchedEp = false;
        for (var ei = 0; ei < epCands.length; ei++) {
          if (episode > 0 && epCands[ei].epNum === episode) {
            var epUrl = toAbsoluteMediaUrl(epCands[ei].src);
            pushResult(result(epUrl, qualityOf(epCands[ei].src), seasonUrl));
            matchedEp = true;
          }
        }

        // 2) Fallback: match SxxEyy in filename
        if (!matchedEp && episode > 0) {
          for (var ej = 0; ej < epCands.length; ej++) {
            if (matchEpisodeName(epCands[ej].src, season, episode)) {
              var epUrl2 = toAbsoluteMediaUrl(epCands[ej].src);
              pushResult(result(epUrl2, qualityOf(epCands[ej].src), seasonUrl));
              matchedEp = true;
            }
          }
        }
      } catch (e2) { /* try next series match */ }
    }

    results.sort(function (a, b) { return qualityRank(b.quality) - qualityRank(a.quality); });
    return results.slice(0, 8);
  } catch (err) {
    return [];
  }
};
