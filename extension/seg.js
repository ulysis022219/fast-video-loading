// Speeds up streaming players (hls.js, Video.js, Shaka, dash.js, JW Player, ...). They load
// a stream as many small files ("segments"), one at a time. This script runs in the page
// itself (MAIN world): it reads the playlists (HLS .m3u8) and manifests (DASH .mpd) the
// player loads, fetches the next segments over several parallel connections, and answers
// the player's own requests for them from memory.
// Registered by sw.js for the sites turned on (and the player frames they embed); it does
// nothing until content.js confirms the site is on ("fastvideo:on").
(() => {
  "use strict";
  if (window.__fastVideoSeg) return;
  Object.defineProperty(window, "__fastVideoSeg", { value: true });

  const MB = 1048576;
  const MAX_SEGS = 120;                  // most segments loaded ahead of a play position
  const MAX_LIST = 20000;                // most segments kept of one playlist
  const H1_CONNS = 6;                    // browsers allow 6 connections per HTTP/1.1 server
  const H2_CONNS = 8;
  const MAX_CONNS = 16;
  const MIN_PIECE = 256 * 1024;          // smallest range a segment is split into
  const SHAPE_MAX = 1000;                // ms a ready segment may be held back (see serve())
  const STALL = 15000;                   // ms without bytes before a load is given up
  const IDLE = 30000;                    // ms without player requests before stats stop
  const TUNE_MS = 4000;                  // ms of fully used connections per tuning step
  const THROTTLE = new Set([403, 429, 503]);
  const NativeXHR = window.XMLHttpRequest;
  const nativeFetch = window.fetch;
  const nativeSend = NativeXHR.prototype.send;

  // Tells content.js (and the popup) that this frame can speed up streams, and whether it does.
  const mark = (k, v) => {
    const r = document.documentElement;
    if (r) r.dataset[k] = v;
    else document.addEventListener("DOMContentLoaded", () => mark(k, v), { once: true });
  };
  mark("fvSeg", "1");

  let active = false;
  // quality: "smooth" holds back segments so the player does not pick a quality the
  // connections cannot keep up with (see serve()); "high" hands them over at once.
  // tuned: host -> connection count found best before.
  const cfg = { aheadSec: 120, memoryMB: 128, conns: 0, quality: "smooth", tuned: {} };
  const turnOn = (detail) => {
    try {
      Object.assign(cfg, JSON.parse(detail));
    } catch {}
    active = true;
    if (lists.size) mark("fvHls", "on");
  };
  document.addEventListener("fastvideo:on", (e) => turnOn(e.detail));
  // content.js ran first (a frame written by its parent).
  if (document.documentElement?.dataset.fvOn) queueMicrotask(() => turnOn(document.documentElement.dataset.fvOn));

  // ---- Playlists ----
  // Media playlist (or DASH representation) URL -> {url, group, rate, kind, segs, aux}.
  // segs: [{url, range, dur, start, map, key}]; map and key name the init segment and the
  // decryption key a segment needs (entries of aux, which are loaded like segments).
  const lists = new Map();
  const index = new Map();               // segment key -> {list, i} (i -1: an aux file, {seg})
  const groups = new Map();              // media playlist URL -> "main" | "audio" | "subtitles" (from the master playlist)
  const rates = new Map();               // media playlist URL -> bits per second (from the master playlist)
  const keyOf = (url, range) => url + "#" + (range || "");
  const normRange = (r) => {
    const m = /bytes=(\d+)-(\d*)/.exec(r || "");
    return m ? `bytes=${m[1]}-${m[2]}` : "";
  };

  function learn(url, text) {
    if (typeof text !== "string") return;
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.startsWith("#EXTM3U")) learnHls(url, text);
    else if (text.slice(0, 2000).includes("<MPD")) learnMpd(url, text);
  }
  const maybeList = (url, type) => /\.(m3u8|mpd)(\?|#|$)/i.test(url) || /mpegurl|dash\+xml/i.test(type || "");

  function addList(url, group, rate, kind, segs, aux) {
    if (!segs.length) return;
    if (segs.length > MAX_LIST) segs.length = MAX_LIST;
    for (const a of aux) a.aux = true;
    const list = { url, group, rate, kind, segs, aux };
    const old = lists.get(url);           // a live playlist is loaded again and again
    if (old) unindex(old);
    lists.delete(url);
    lists.set(url, list);
    segs.forEach((s, i) => index.set(keyOf(s.url, s.range), { list, i }));
    for (const a of aux) index.set(keyOf(a.url, a.range), { list, i: -1, seg: a });
    while (lists.size > 80) {             // forget the oldest
      const [k] = lists.keys();
      unindex(lists.get(k));
      lists.delete(k);
    }
    if (!active) return;
    mark("fvHls", "on");
    // Another quality of a stream already playing: its init segment is wanted next.
    if (T.last) prefetch(aux.filter((a) => !a.isKey).slice(0, 2).map((a) => keyOf(a.url, a.range)));
  }
  function unindex(list) {
    for (const s of list.segs.concat(list.aux)) {
      const k = keyOf(s.url, s.range);
      if (index.get(k)?.list === list) index.delete(k);
    }
  }

  // HLS: a master playlist names the media playlists; a media playlist lists segments.
  function learnHls(url, text) {
    const lines = text.split(/\r?\n/);
    if (!text.includes("#EXTINF")) {
      // Master playlist: which media playlists are video variants and which are audio or
      // subtitle tracks (those load alongside the video, each with its own position).
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].trim();
        if (l.startsWith("#EXT-X-STREAM-INF")) {
          const u = lines.slice(i + 1).find((x) => x.trim() && !x.startsWith("#"));
          if (u) try {
            const href = new URL(u.trim(), url).href;
            groups.set(href, "main");
            const bw = /[:,]BANDWIDTH=(\d+)/.exec(l);
            if (bw) rates.set(href, Number(bw[1]));
          } catch {}
        } else if (l.startsWith("#EXT-X-MEDIA:")) {
          const type = /TYPE=([A-Z-]+)/.exec(l);
          const uri = /URI="([^"]+)"/.exec(l);
          if (type && uri) try { groups.set(new URL(uri[1], url).href, type[1].toLowerCase()); } catch {}
        }
      }
      return;
    }
    const segs = [], aux = [], auxKeys = new Set();
    const addAux = (uri, range, isKey) => {
      let href;
      try { href = new URL(uri, url).href; } catch { return ""; }
      const k = keyOf(href, range);
      if (!auxKeys.has(k) && aux.length < 50) {
        auxKeys.add(k);
        aux.push({ url: href, range, dur: 0, start: 0, isKey });
      }
      return auxKeys.has(k) ? k : "";
    };
    let dur = 0, range = "", next = 0, t = 0, map = "", key = "";
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith("#EXTINF:")) dur = parseFloat(l.slice(8)) || 0;
      else if (l.startsWith("#EXT-X-BYTERANGE:")) {
        const [n, o] = l.slice(17).split("@").map(Number);
        const off = o === undefined || Number.isNaN(o) ? next : o;
        range = `bytes=${off}-${off + n - 1}`;
        next = off + n;
      } else if (l.startsWith("#EXT-X-MAP:")) {
        const u = /URI="([^"]+)"/.exec(l);
        const br = /BYTERANGE="(\d+)(?:@(\d+))?"/.exec(l);
        const off = br ? Number(br[2] || 0) : 0;
        map = u ? addAux(u[1], br ? `bytes=${off}-${off + Number(br[1]) - 1}` : "", false) : "";
      } else if (l.startsWith("#EXT-X-KEY:")) {
        const m = /METHOD=([A-Z0-9-]+)/.exec(l);
        const u = /URI="([^"]+)"/.exec(l);
        key = m && m[1] !== "NONE" && u && !/^(data|skd):/i.test(u[1]) ? addAux(u[1], "", true) : "";
      } else if (l[0] !== "#") {
        let u;
        try { u = new URL(l, url).href; } catch { continue; }
        segs.push({ url: u, range, dur, start: t, map, key });
        t += dur;
        dur = 0;
        range = "";
      }
    }
    addList(url, groups.get(url) || "main", rates.get(url) || 0, "hls", segs, aux);
  }

  // DASH: each Representation of an MPD with a SegmentTemplate (numbered or timed, with or
  // without a SegmentTimeline) or a SegmentList becomes a list. SegmentBase (one file read
  // in ranges the player picks) is left to the player.
  const kids = (el, name) => (el ? [...el.children].filter((c) => c.localName === name) : []);
  const kid = (el, name) => kids(el, name)[0] || null;
  const isoDur = (s) => {
    const m = /^P(?:([\d.]+)Y)?(?:([\d.]+)M)?(?:([\d.]+)W)?(?:([\d.]+)D)?(?:T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?)?$/.exec(String(s || "").trim());
    if (!m) return 0;
    const [y, mo, w, d, h, mi, se] = m.slice(1).map((x) => Number(x) || 0);
    return (((y * 365 + mo * 30 + w * 7 + d) * 24 + h) * 60 + mi) * 60 + se;
  };

  function learnMpd(url, doc) {
    if (typeof doc === "string") {
      try { doc = new DOMParser().parseFromString(doc, "application/xml"); } catch { return; }
    }
    const mpd = doc && doc.documentElement;
    if (!mpd || mpd.localName !== "MPD") return;
    const based = (el, b) => {
      const B = kid(el, "BaseURL");
      if (!B) return b;
      try { return new URL(B.textContent.trim(), b).href; } catch { return b; }
    };
    const live = mpd.getAttribute("type") === "dynamic";
    const total = isoDur(mpd.getAttribute("mediaPresentationDuration"));
    const root = based(mpd, url);
    const periods = kids(mpd, "Period");
    let at = 0;
    periods.forEach((P, pi) => {
      const pStart = P.hasAttribute("start") ? isoDur(P.getAttribute("start")) : at;
      const nextP = periods[pi + 1];
      const pDur = P.hasAttribute("duration") ? isoDur(P.getAttribute("duration"))
        : nextP && nextP.hasAttribute("start") ? isoDur(nextP.getAttribute("start")) - pStart
          : total ? total - pStart : 0;
      at = pStart + pDur;
      const pBase = based(P, root);
      for (const A of kids(P, "AdaptationSet")) {
        const aBase = based(A, pBase);
        for (const R of kids(A, "Representation")) {
          const kind = (R.getAttribute("mimeType") || A.getAttribute("mimeType") || A.getAttribute("contentType") || "video").split("/")[0];
          const group = kind === "audio" ? "audio" : kind === "text" || kind === "application" ? "subtitles" : "main";
          const id = R.getAttribute("id") || "";
          const bw = Number(R.getAttribute("bandwidth")) || 0;
          const r = dashSegs([P, A, R], based(R, aBase), id, bw, pStart, pDur, live);
          if (r) addList(`${url}#${id}@${pi}`, group, bw, "dash", r.segs, r.aux);
        }
      }
    });
  }

  function dashSegs(levels, base, id, bw, pStart, pDur, live) {
    const fill = (s, num, time) => s.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g, (all, name, width) => {
      if (!name) return "$";
      const v = String(name === "RepresentationID" ? id : name === "Number" ? num : name === "Time" ? time : bw);
      return width && name !== "RepresentationID" ? v.padStart(Number(width), "0") : v;
    });
    const abs = (u) => { try { return new URL(u, base).href; } catch { return ""; } };
    const rangeOf = (r) => (r ? `bytes=${r.trim()}` : "");
    // Attributes set at a lower level (Representation) override those above (Period).
    const tpl = {};
    let timeline = null, slist = null;
    for (const el of levels) {
      const T = kid(el, "SegmentTemplate");
      if (T) {
        for (const a of T.attributes) tpl[a.name] = a.value;
        timeline = kid(T, "SegmentTimeline") || timeline;
      }
      slist = kid(el, "SegmentList") || slist;
    }
    const segs = [], aux = [];
    if (tpl.media) {
      const ts = Number(tpl.timescale) || 1;
      const pto = Number(tpl.presentationTimeOffset) || 0;
      let num = tpl.startNumber !== undefined ? Number(tpl.startNumber) || 0 : 1;
      if (tpl.initialization) aux.push({ url: abs(fill(tpl.initialization, num, 0)), range: "" });
      const push = (t, d) => {
        segs.push({ url: abs(fill(tpl.media, num, t)), range: "", dur: d / ts, start: pStart + (t - pto) / ts });
        num++;
      };
      if (timeline) {
        let t = 0;
        for (const S of timeline.children) {
          if (S.localName !== "S") continue;
          if (S.hasAttribute("t")) t = Number(S.getAttribute("t"));
          const d = Number(S.getAttribute("d")) || 0;
          if (!d) break;
          let r = Number(S.getAttribute("r")) || 0;
          if (r < 0) r = pDur > 0 ? Math.ceil((pDur * ts - (t - pto)) / d) - 1 : 0;   // up to the period's end
          for (let k = 0; k <= r && segs.length < MAX_LIST; k++, t += d) push(t, d);
        }
      } else if (tpl.duration && !live && pDur > 0) {
        const d = Number(tpl.duration);
        const n = Math.min(MAX_LIST, Math.ceil((pDur * ts) / d));
        for (let k = 0; k < n; k++) push(pto + k * d, d);
      }
    } else if (slist) {
      const ts = Number(slist.getAttribute("timescale")) || 1;
      const d = (Number(slist.getAttribute("duration")) || 0) / ts;
      const I = kid(slist, "Initialization");
      if (I) aux.push({ url: abs(I.getAttribute("sourceURL") || ""), range: rangeOf(I.getAttribute("range")) });
      let t = pStart;
      for (const U of kids(slist, "SegmentURL")) {
        segs.push({ url: abs(U.getAttribute("media") || ""), range: rangeOf(U.getAttribute("mediaRange")), dur: d, start: t });
        t += d;
        if (segs.length >= MAX_LIST) break;
      }
    }
    if (!segs.length) return null;
    const map = aux[0] ? keyOf(aux[0].url, aux[0].range) : "";
    for (const s of segs) s.map = map;
    return { segs, aux };
  }

  // ---- Segments loaded ahead ----
  const entries = new Map();             // segment key -> entry
  const windows = new Map();             // group -> {list, from, to}: segments wanted
  let creds = "same-origin";             // what the player's requests send (cookies)
  let extra = {};                        // other headers the player's segment requests carry
  let proto = "";                        // HTTP version of the segment server, when the browser tells
  const T = {
    bytes: 0, served: 0, fails: 0, conn: 0, busy: 0, busySince: 0, running: 0, peak: 0, last: 0, t0: 0, samples: [],
    hits: 0, throttles: 0, cap: Infinity, pauseUntil: 0, lastThrottle: 0, sizeKnown: false,
  };
  let segBytes = 0, segCount = 0;        // average segment size so far

  // Segments served lately, kept so that seeking back does not load them again.
  const recent = new Map();              // segment key -> {buf, status, type, url}
  let recentBytes = 0;
  function remember(E) {
    const cap = Math.min(48, cfg.memoryMB / 2) * MB;
    const n = E.buf.byteLength;
    if (n > cap / 4) return;
    const old = recent.get(E.key);
    if (old) {
      recent.delete(E.key);
      recentBytes -= old.buf.byteLength;
    }
    // A copy: the player may hand its buffer to a worker, which empties it here.
    recent.set(E.key, { buf: E.buf.slice(0), status: E.status, type: E.type, url: E.seg.url });
    recentBytes += n;
    for (const [k, r] of recent) {
      if (recentBytes <= cap) break;
      recent.delete(k);
      recentBytes -= r.buf.byteLength;
    }
  }

  // Connections: the number set in Settings, else the one tuning found (tune.L); fewer for
  // a while after the server refused requests for coming too fast (T.cap).
  const limit = () => (cfg.conns > 0 ? cfg.conns : tune.L);
  const conns = () => Math.max(1, Math.min(limit(), T.cap));
  const held = () => { let n = 0; for (const E of entries.values()) n += E.buf ? E.buf.byteLength : E.got; return n; };
  const avgSeg = () => (segCount ? segBytes / segCount : 2 * MB);

  // The player asked for segment i of a list: the segments to load ahead of it; drops what
  // it will not need (pump() starts the loads).
  function want(list, i) {
    const segs = list.segs;
    let to = i, secs = 0, bytes = 0;
    const room = Math.max(4 * MB, (cfg.memoryMB * MB) / (list.group === "main" ? 1 : 4));
    while (to + 1 < segs.length && to - i < MAX_SEGS && secs < cfg.aheadSec && bytes + avgSeg() <= room) {
      to++;
      secs += segs[to].dur;
      bytes += avgSeg();
    }
    windows.set(list.group, { list, from: i, to });
    for (const E of entries.values()) {
      if (E.claimed) continue;
      const at = index.get(E.key);
      if (at && at.i < 0) continue;      // init segments and keys
      const w = at && windows.get(at.list.group);
      if (!w || w.list.url !== at.list.url || at.i < w.from || at.i > w.to) drop(E);
    }
    // Init segments and keys the next segments need (a key changes every few segments on
    // some streams).
    const near = new Set();
    for (let j = i; j <= Math.min(to, i + 3); j++) {
      if (segs[j].map) near.add(segs[j].map);
      if (segs[j].key) near.add(segs[j].key);
    }
    prefetch(near);
  }

  function prefetch(keys) {
    if (Date.now() < T.pauseUntil) return;
    for (const k of keys) {
      if (!k || entries.has(k) || recent.has(k)) continue;
      const at = index.get(k);
      if (at && at.i < 0) launch(start(at.seg, 0));
    }
  }

  function drop(E) {
    E.dropped = true;
    release(E.k);
    E.k = 0;
    if (!E.finished) {
      E.ctrl.abort();
      clearInterval(E.watch);
    }
    entries.delete(E.key);
  }

  // Connections taken (T.running); the time any is taken counts as busy.
  function take() {
    if (!T.running++) T.busySince = performance.now();
    if (!T.t0) T.t0 = Date.now();
  }
  function release(n) {
    if (!n) return;
    T.running -= n;
    if (!T.running) T.busy += performance.now() - T.busySince;
  }

  // ---- Connection count tuning ----
  // HTTP/2 and 3 servers send all requests over one connection, where more requests may
  // not add speed (or a server may slow each down). With the connections fully used for
  // TUNE_MS: try half as many; if nearly as fast, keep that; else try more, 2 at a time,
  // while each step is clearly faster. The count found is kept per server (sw.js stores it).
  const tune = { L: H1_CONNS, max: MAX_CONNS, phase: "", host: "", bestL: 0, bestS: 0, ms: 0, bytes: 0, lastT: 0, lastB: 0, sat: false, known: false };
  function tuneInit(url) {
    try { tune.host = new URL(url).hostname; } catch { tune.host = "?"; }
    const known = Number(cfg.tuned && cfg.tuned[tune.host]) || 0;
    if (cfg.conns > 0) tune.phase = "done";
    else if (known > 0) {
      tune.L = Math.min(MAX_CONNS, known);
      tune.phase = "done";
      tune.known = true;
    } else tune.phase = "wait";          // until the first segment tells the HTTP version
  }
  function tuneStart() {
    // Without the server's consent (Timing-Allow-Origin) the browser does not tell the
    // version of another server: then up to 16 are tried (more than 6 just wait in turn
    // on HTTP/1.1, so they do not add speed and tuning goes back).
    tune.max = /^http\/1/.test(proto) ? H1_CONNS : MAX_CONNS;
    tune.L = /^h[23]/.test(proto) ? H2_CONNS : H1_CONNS;
    tune.phase = "first";
    tune.ms = tune.bytes = 0;
    tune.sat = false;
  }
  function tuneTick() {
    if (tune.phase !== "first" && tune.phase !== "up") return;
    const now = performance.now();
    const sat = T.running >= tune.L && Date.now() >= T.pauseUntil;
    if (sat && tune.sat && now - tune.lastT < 3000) {
      tune.ms += now - tune.lastT;
      tune.bytes += T.bytes - tune.lastB;
    }
    tune.sat = sat;
    tune.lastT = now;
    tune.lastB = T.bytes;
    if (tune.ms < TUNE_MS) return;
    const S = (tune.bytes * 1000) / tune.ms;
    tune.ms = tune.bytes = 0;
    tune.sat = false;
    const settle = (L) => {
      tune.L = L;
      tune.phase = "done";
    };
    // Two more connections while that adds more than 10 % speed. Fewer are not tried: they
    // only cost speed, and a server that wants fewer refuses some (see throttled).
    if (tune.phase === "first") {
      tune.bestL = tune.L;
      tune.bestS = S;
      if (tune.L + 2 > tune.max) return settle(tune.L);
      tune.L += 2;
      tune.phase = "up";
    } else if (S > 1.1 * tune.bestS) {
      tune.bestL = tune.L;
      tune.bestS = S;
      if (tune.L + 2 > tune.max) return settle(tune.L);
      tune.L += 2;
    } else settle(tune.bestL);
  }

  // A server that answers 429 or 503 (too many requests, overloaded) or 403 (some refuse
  // what looks like a download tool): no more connections than the others still running
  // (at most one less each second), and none for a moment (as long as it asks, up to
  // 10 s). One more connection after each 10 s without refusals.
  let pauseTimer = 0;
  function throttled(err) {
    if (!err || !THROTTLE.has(err.status)) return false;
    const now = Date.now();
    T.throttles++;
    if (now - T.lastThrottle > 1000) T.cap = Math.max(1, Math.min(Math.min(T.cap, limit()) - 1, T.running - 1));
    T.lastThrottle = now;
    T.pauseUntil = Math.max(T.pauseUntil, now + (err.retry > 0 ? Math.min(err.retry, 10) * 1000 : 2000));
    return true;
  }

  // A segment is loaded as ranges ("pieces", about one per connection) like the files
  // sw.js speeds up. Each free connection takes the next piece of the nearest segment (in
  // playing time), so segments arrive one after another in playing order, each several
  // times sooner than over one connection, and no connection waits for a segment's last
  // piece. The size is guessed (segments loaded so far, else the playlist's bit rate) until
  // the first answer tells it; a short or refused (416) piece marks the end.
  let noRanges = false;                  // the segment server ignores ranges
  const guess = (rate, seg) => (segCount ? avgSeg() : rate ? (rate * seg.dur) / 8 : 2.5 * MB);

  function pump() {
    const now = Date.now();
    if (now < T.pauseUntil) {
      if (!pauseTimer) pauseTimer = setTimeout(() => { pauseTimer = 0; pump(); }, T.pauseUntil - now + 10);
      return;
    }
    if (T.cap < Infinity && now - T.lastThrottle > 10000) {
      T.cap++;
      T.lastThrottle = now;
      if (T.cap >= limit()) T.cap = Infinity;
    }
    const cap = cfg.memoryMB * MB;
    while (T.running < conns() && held() < cap) {
      let best = null, bestT = Infinity;
      for (const w of windows.values()) {
        const segs = w.list.segs;
        for (let j = w.from; j <= w.to && j < segs.length; j++) {
          const key = keyOf(segs[j].url, segs[j].range);
          const E = entries.get(key);
          if (E ? !needs(E) : recent.has(key)) continue;
          const dt = segs[j].start - segs[w.from].start;
          if (dt < bestT) { best = E || { seg: segs[j], rate: w.list.rate }; bestT = dt; }
          break;
        }
      }
      if (!best) return;
      launch(best.key ? best : start(best.seg, best.rate));
    }
  }

  // Does the entry want another request?
  function needs(E) {
    if (E.finished) return false;
    if (E.redo.length) return true;
    if (E.single) return !E.started;
    const stop = E.total || E.end;
    if (stop !== Infinity) return E.next < stop;
    return E.next < E.est || !E.k;       // past the guess: one piece at a time
  }

  function start(seg, rate) {
    const size = guess(rate, seg);
    const E = {
      key: keyOf(seg.url, seg.range), seg, ctrl: new AbortController(), buf: null, got: 0, status: 0, type: "",
      t0: performance.now(), t1: 0, tick: performance.now(), finished: false, claimed: false, dropped: false, stalled: false,
      single: !!seg.range || !!seg.aux || noRanges, started: false, k: 0, maxK: 0, redo: [], tries: 0,
      P: Math.max(MIN_PIECE, Math.ceil((size * 1.05) / conns())), est: size * 1.2, next: 0, total: 0, end: Infinity, parts: new Map(),
    };
    E.done = new Promise((r) => (E.resolve = r));
    // A connection that stalls (no bytes for STALL ms) fails the load: the player then
    // loads the segment itself.
    E.watch = setInterval(() => {
      if (E.k && performance.now() - E.tick > STALL) {
        E.stalled = true;
        E.ctrl.abort();
      }
    }, 2000);
    entries.set(E.key, E);
    return E;
  }

  function launch(E) {
    take();
    E.k++;
    E.maxK = Math.max(E.maxK, E.k);
    E.tick = performance.now();
    const ctrl = E.ctrl, t0 = performance.now();
    let p, off = 0;
    if (E.single) {
      E.started = true;
      p = get(E, E.seg.range, true);
    } else {
      if (E.redo.length) off = E.redo.shift();
      else {
        off = E.next;
        E.next += E.P;
      }
      p = get(E, `bytes=${off}-${off + E.P - 1}`, off === 0).then((v) => ({ ...v, off }));
    }
    const settle = () => {
      if (!E.dropped) {
        E.k--;
        release(1);
      }
      return ctrl === E.ctrl && !E.finished;  // not dropped, given up or answered meanwhile
    };
    p.then((v) => {
      T.conn += performance.now() - t0;
      if (settle()) got(E, v);
      else pump();
    }, (err) => {
      const slow = throttled(err);
      if (!settle()) return pump();
      // Too fast for the server: the same request again after the pause (the server is up;
      // the player waiting a little longer beats an error).
      if (slow && err.status !== 403 && ++E.tries <= 8) {
        if (E.single) E.started = false;
        else E.redo.push(off);
        return pump();
      }
      failed(E);
    });
  }

  // One request; its body is counted as it arrives. A 200 answer to a range request (the
  // server ignores ranges) is read only if keepWhole.
  async function get(E, range, keepWhole) {
    const h = new Headers(extra);
    if (range) h.set("Range", range);
    const r = await nativeFetch.call(window, E.seg.url, { headers: h, credentials: creds, signal: E.ctrl.signal });
    E.tick = performance.now();
    if (range && r.status === 416) return { end: true };
    if (!r.ok) {
      const err = new Error("HTTP " + r.status);
      err.status = r.status;
      // Readable only if the server exposes it (CORS).
      const ra = (r.headers.get("retry-after") || "").trim();
      if (ra) err.retry = /^\d+$/.test(ra) ? Number(ra) : Math.max(0, (Date.parse(ra) - Date.now()) / 1000) || 0;
      r.body?.cancel().catch(() => {});
      throw err;
    }
    const whole = !!range && r.status === 200;
    if (whole && !keepWhole) {
      r.body.cancel().catch(() => {});
      return { whole };
    }
    if (!E.single && r.status === 206) {
      const t = /\/(\d+)/.exec(r.headers.get("content-range") || "");
      if (t) {                           // readable if the server exposes it (CORS)
        E.total = Number(t[1]);
        T.sizeKnown = true;
      }
    }
    const parts = [];
    let n = 0;
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      n += value.length;
      E.tick = performance.now();
      E.got += value.length;
      T.bytes += value.length;
    }
    return { whole, status: r.status, type: r.headers.get("content-type") || "", bytes: concat(parts, n) };
  }
  function concat(parts, n) {
    if (parts.length === 1) return parts[0];
    const buf = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { buf.set(p, o); o += p.length; }
    return buf;
  }

  function got(E, v) {
    if (E.single) {
      if (E.seg.range && v.status !== 206) return failed(E);
      return finish(E, v.bytes, v.status, v.type);
    }
    if (v.whole) {                       // the server ignores ranges
      noRanges = true;
      if (v.bytes) return finish(E, v.bytes, 200, v.type);
      return E.parts.has(0) ? fallback(E) : pump();   // else the first piece brings it all
    }
    if (v.end) E.end = Math.min(E.end, v.off);
    else {
      E.parts.set(v.off, v.bytes);
      if (v.off === 0) E.type = v.type;
      if (v.bytes.length < E.P) E.end = Math.min(E.end, v.off + v.bytes.length);
    }
    const stop = E.total || E.end;
    if (stop === Infinity) return pump();
    const list = [];
    let n = 0;
    for (let o = 0; o < stop; o += E.P) {
      const b = E.parts.get(o);
      if (!b) return pump();
      list.push(b);
      n += b.length;
    }
    finish(E, concat(list, n), 200, E.type);
  }

  function failed(E) {
    if (!E.single && !E.stalled) return fallback(E);
    T.fails++;
    end(E, false);
  }

  // Ranges did not work for this segment: one request for all of it.
  function fallback(E) {
    const old = E.ctrl;
    E.ctrl = new AbortController();
    old.abort();
    Object.assign(E, { single: true, started: false, got: 0, redo: [] });
    E.parts.clear();
    pump();
  }

  function finish(E, bytes, status, type) {
    E.buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
    E.status = status;
    E.type = type;
    if (!E.seg.aux) {
      segBytes += E.buf.byteLength;
      segCount++;
    }
    if (!proto) proto = performance.getEntriesByName(E.seg.url).pop()?.nextHopProtocol || "";
    if (tune.phase === "wait") tuneStart();
    end(E, true);
  }

  function end(E, ok) {
    E.finished = true;
    E.t1 = performance.now();
    E.parts.clear();
    clearInterval(E.watch);
    if (!ok && (!E.claimed || E.stalled)) entries.delete(E.key);
    // An init segment or key loaded ahead waits with the segments served lately.
    if (ok && E.seg.aux && !E.claimed) {
      entries.delete(E.key);
      remember(E);
    }
    E.resolve(ok);
    pump();
  }

  // A player request for a known segment: the entry that answers it (started now if
  // needed), or one served lately again from memory.
  function claim(url, range, withCreds, headers) {
    if (!active) return null;
    const key = keyOf(url, normRange(range));
    const at = index.get(key);
    if (!at) return null;
    if (withCreds) creds = "include";
    if (headers) extra = headers;
    T.last = Date.now();
    if (!tune.phase) tuneInit(url);
    if (at.i >= 0) want(at.list, at.i);
    let E = entries.get(key);
    if (!E) {
      const r = recent.get(key);
      if (r) {
        recent.delete(key);              // most recently used last
        recent.set(key, r);
        T.hits++;
        pump();
        return {
          key, hit: true, seg: { url: r.url }, buf: r.buf.slice(0), status: r.status, type: r.type,
          finished: true, claimed: true, done: Promise.resolve(true), t0: 0, t1: 0, maxK: 0,
        };
      }
      E = at.i >= 0 ? start(at.list.segs[at.i], at.list.rate) : start(at.seg, 0);
      if (at.i < 0) launch(E);
    }
    E.claimed = true;
    pump();                              // nearest first: this one
    return E;
  }

  // Hand a finished entry to the player. The player's bandwidth estimate (which picks the
  // quality) would read an instant answer as a very fast network and pick a quality the
  // connections cannot keep up with: a segment is held back until about the time the
  // parallel loading really took per segment, unless the player is short of data (or
  // Settings ask for the highest quality).
  async function serve(E, since) {
    T.served++;
    if (E.hit) return;
    entries.delete(E.key);
    remember(E);
    if (cfg.quality !== "high" && !E.seg.aux) {
      const per = ((E.t1 - E.t0) * E.maxK) / conns();
      const wait = Math.min(SHAPE_MAX, per - (performance.now() - since));
      if (wait > 20 && bufferAhead() > 6) await new Promise((r) => setTimeout(r, wait));
    }
    pump();
  }

  // ---- The player's requests ----
  const playlistSniff = function () {
    if (this.status >= 300) return;
    const url = this.responseURL || this.__fv.url;
    const rt = this.responseType;
    try {
      if (rt === "" || rt === "text") learn(url, this.responseText);
      else if (rt === "arraybuffer" && this.response && maybeList(url, this.getResponseHeader("content-type"))) {
        learn(url, new TextDecoder().decode(this.response));
      } else if (rt === "document" && this.responseXML) learnMpd(url, this.responseXML);
    } catch {}
  };

  const FAKE = ["readyState", "status", "statusText", "response", "responseText", "responseURL", "getResponseHeader", "getAllResponseHeaders"];
  const XMLHttpRequest = class XMLHttpRequest extends NativeXHR {
    open(method, url, ...rest) {
      for (const k of FAKE) delete this[k];
      this.__fvServe = null;
      let abs = "";
      try { abs = new URL(url, location.href).href; } catch {}
      this.__fv = { method: String(method).toUpperCase(), url: abs, headers: {} };
      return super.open(method, url, ...rest);
    }
    setRequestHeader(k, v) {
      if (this.__fv) this.__fv.headers[String(k).toLowerCase()] = String(v);
      return super.setRequestHeader(k, v);
    }
    send(body) {
      const f = this.__fv;
      if (f && f.method === "GET") {
        const { range, ...rest } = f.headers;
        const E = claim(f.url, range, this.withCredentials, rest);
        if (E) return answerXHR(this, E);
        this.addEventListener("load", playlistSniff, { once: true });
      }
      return super.send(body);
    }
    abort() {
      if (this.__fvServe) return this.__fvServe();
      return super.abort();
    }
  };
  window.XMLHttpRequest = XMLHttpRequest;

  function answerXHR(x, E) {
    let rs = 1, aborted = false;
    const since = performance.now();
    const fire = (type, n = 0) => x.dispatchEvent(type === "readystatechange" ? new Event(type)
      : new ProgressEvent(type, { lengthComputable: n > 0, loaded: n, total: n }));
    x.__fvServe = () => {
      if (aborted || rs === 4) return;
      aborted = true;
      E.claimed = false;
      if (E.finished && !E.buf) entries.delete(E.key);
      rs = 4;
      fire("readystatechange");
      fire("abort");
      fire("loadend");
      rs = 0;
    };
    queueMicrotask(() => { if (!aborted) fire("loadstart"); });
    E.done.then(async (ok) => {
      if (aborted) return;
      if (!ok) {                         // load it the normal way
        entries.delete(E.key);
        x.__fvServe = null;
        nativeSend.call(x);
        return;
      }
      await serve(E, since);
      if (aborted) return;
      const buf = E.buf, n = buf.byteLength, type = x.responseType;
      let body = buf;
      if (type === "blob") body = new Blob([buf], { type: E.type });
      else if (type === "" || type === "text") body = new TextDecoder().decode(buf);
      const head = { "content-type": E.type, "content-length": String(n) };
      const get = (fn) => ({ get: fn, configurable: true });
      Object.defineProperties(x, {
        readyState: get(() => rs),
        status: get(() => (rs >= 2 ? E.status : 0)),
        statusText: get(() => (rs >= 2 ? (E.status === 206 ? "Partial Content" : "OK") : "")),
        responseURL: get(() => E.seg.url),
        response: get(() => (rs === 4 ? body : type === "" || type === "text" ? "" : null)),
        responseText: get(() => (rs === 4 && typeof body === "string" ? body : "")),
        getResponseHeader: { value: (k) => head[String(k).toLowerCase()] ?? null, configurable: true },
        getAllResponseHeaders: { value: () => Object.entries(head).map(([k, v]) => `${k}: ${v}\r\n`).join(""), configurable: true },
      });
      rs = 2; fire("readystatechange");
      rs = 3; fire("readystatechange"); fire("progress", n);
      rs = 4; fire("readystatechange"); fire("load", n); fire("loadend", n);
      x.__fvServe = null;
    });
  }

  window.fetch = function fetch(input, init) {
    let url = "", method = "GET", range = "", signal = null, headers = {}, withCreds = false;
    try {
      const req = input instanceof Request ? input : null;
      url = new URL(req ? req.url : String(input), location.href).href;
      method = String((init && init.method) || (req && req.method) || "GET").toUpperCase();
      const h = new Headers((init && init.headers) || (req && req.headers) || undefined);
      range = h.get("range") || "";
      h.delete("range");
      headers = Object.fromEntries(h);
      signal = (init && init.signal) || (req && req.signal) || null;
      withCreds = ((init && init.credentials) || (req && req.credentials)) === "include";
    } catch {
      return nativeFetch.apply(this, arguments);
    }
    const E = method === "GET" ? claim(url, range, withCreds, headers) : null;
    if (!E) {
      const p = nativeFetch.apply(this, arguments);
      if (method === "GET") {
        p.then((r) => {
          if (r.ok && maybeList(url, r.headers.get("content-type"))) r.clone().text().then((t) => learn(r.url || url, t), () => {});
        }, () => {});
      }
      return p;
    }
    const since = performance.now();
    return new Promise((resolve, reject) => {
      const abort = () => {
        E.claimed = false;
        reject(signal.reason instanceof Error || signal.reason instanceof DOMException ? signal.reason : new DOMException("The user aborted a request.", "AbortError"));
      };
      if (signal) {
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
      }
      E.done.then(async (ok) => {
        if (signal && signal.aborted) return;
        if (!ok) {
          entries.delete(E.key);
          resolve(nativeFetch.call(window, input, init));
          return;
        }
        await serve(E, since);
        const r = new Response(E.buf, {
          status: E.status, statusText: E.status === 206 ? "Partial Content" : "OK",
          headers: { "Content-Type": E.type || "application/octet-stream", "Content-Length": String(E.buf.byteLength) },
        });
        Object.defineProperty(r, "url", { value: E.seg.url });
        resolve(r);
      });
    });
  };

  // ---- Stats for the popup and the toolbar badge (through content.js) ----
  // Every second while the popup is open ("fastvideo:watch", sent by sw.js every 2 s) or
  // while loading; otherwise every 10 s, and not at all 30 s after the player's last request.
  function player() {
    let best = null;
    for (const v of document.querySelectorAll("video")) if (!best || (v.duration || 0) > (best.duration || 0)) best = v;
    return best;
  }
  function bufferAhead() {
    const v = player();
    if (!v) return Infinity;
    const now = v.currentTime;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= now + 0.5 && v.buffered.end(i) > now) return v.buffered.end(i) - now;
    }
    return 0;
  }

  let watchUntil = 0, lastSent = 0, sentSpeed = 0;
  document.addEventListener("fastvideo:watch", () => { watchUntil = Date.now() + 3500; });

  setInterval(() => {
    if (!active || !T.last) return;
    tuneTick();
    const now = Date.now();
    T.samples.push([now, T.bytes]);
    while (T.samples.length > 2 && now - T.samples[0][0] > 3000) T.samples.shift();
    const [a, b] = [T.samples[0], T.samples[T.samples.length - 1]];
    const speed = b[0] > a[0] ? ((b[1] - a[1]) * 1000) / (b[0] - a[0]) : 0;
    T.peak = Math.max(T.peak, speed);
    const loading = [...entries.values()].filter((E) => !E.finished);
    const watching = now < watchUntil;
    if (!watching) {
      if (now - T.last > IDLE && !loading.length) return;
      if (!loading.length && !speed && !sentSpeed && now - lastSent < 10000) return;
    }
    lastSent = now;
    sentSpeed = speed;
    const w = windows.get("main") || [...windows.values()][0];
    // Ready ahead of the player: finished segments right after the one it asked for last.
    let aheadBytes = 0, aheadSecs = 0;
    if (w) {
      for (let j = w.from + 1; j <= w.to; j++) {
        const s = w.list.segs[j], key = keyOf(s.url, s.range);
        const n = entries.get(key)?.buf?.byteLength || recent.get(key)?.buf.byteLength;
        if (!n) break;
        aheadBytes += n;
        aheadSecs += s.dur;
      }
    }
    const v = player();
    let pstate = null;
    if (v) {
      pstate = {
        t: v.currentTime, d: v.duration || 0, ahead: bufferAhead(),
        state: v.error ? "error" : v.ended ? "ended" : v.paused ? "paused" : v.readyState < 3 ? "waiting" : "playing",
      };
    }
    const busy = T.busy + (T.running ? performance.now() - T.busySince : 0);
    const stats = {
      stream: w ? w.list.url : "",
      kind: w ? w.list.kind : "",
      name: w ? decodeURIComponent(new URL(w.list.url).pathname.split("/").pop() || "") : "",
      host: w ? new URL(w.list.segs[0].url).hostname : "",
      proto,
      status: loading.length ? (aheadSecs > 0 ? "prefetching" : "loading") : w && w.to > w.from ? "buffered" : "idle",
      speed, peak: T.peak,
      average: T.bytes / Math.max(1, (now - T.t0) / 1000),
      fetched: T.bytes,
      conns: loading.flatMap((E) => Array(E.k).fill({ speed: (E.got * 1000) / E.k / Math.max(1, performance.now() - E.t0), seg: index.get(E.key)?.i ?? -1 })),
      maxConns: conns(),
      ahead: aheadBytes, aheadSecs, aheadMax: cfg.memoryMB * MB, aheadSecMax: cfg.aheadSec,
      cached: held() + recentBytes,
      segs: w ? w.list.segs.length : 0, head: w ? w.from : 0,
      served: T.served, fails: T.fails, hits: T.hits,
      saved: Math.max(0, (T.conn - busy) / 1000),
      player: pstate,
      // How the server takes it: whether ranges work and their total size can be read
      // (CORS), refusals for coming too fast, and the connection count tuning found.
      sizeKnown: T.sizeKnown, noRanges, throttles: T.throttles,
      paused: now < T.pauseUntil, capped: T.cap < Infinity ? T.cap : 0,
      tuning: tune.phase,
      tuned: tune.phase === "done" && !(cfg.conns > 0) && !tune.known && tune.host ? { host: tune.host, conns: tune.L } : null,
      quality: cfg.quality,
    };
    document.dispatchEvent(new CustomEvent("fastvideo:hls", { detail: JSON.stringify(stats) }));
  }, 1000);
})();
