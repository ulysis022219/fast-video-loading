// Service worker: answers the player's range requests for "stream?u=<url>" from a chunk
// cache that is filled over several parallel connections, nearest-to-playhead first.
// Servers like Streamtape throttle each connection, so parallel connections add up.
//
// Each connection downloads a run of chunks with one range request ("stream"). Runs are
// short right at the play position (so the first chunks arrive in parallel) and long
// further ahead (fewer requests). Chunks are readable while they download.
//
// How many connections a server gets depends on its protocol: 6 on HTTP/1.1 (the browser's
// limit), and on HTTP/2 and 3 (one multiplexed connection) as many as keep raising the
// total speed. How far ahead to load is set in seconds of video (from its bitrate). Finished
// chunks are also kept on disk, so seeking back and reopening a video costs nothing.
// With the optional helper app (stproxy.py) running, HTTP/1.1 servers are fetched through it,
// which is not held to 6 connections.
//
// Also: turns the extension on for the sites the user picks in the toolbar popup, the
// keyboard shortcut or the context menu, and counts per site what was loaded.

const CHUNK = 512 * 1024;          // bytes per chunk
const MB = 1048576;
const H1_CONNS = 6;                // browsers allow 6 connections per HTTP/1.1 server
const H2_START = 8;                // HTTP/2 and 3 servers: connections to start with,
const H2_MAX = 16;                 // at most,
const H2_STEP = 4;                 // added at a time while the total speed keeps rising
const DEFAULT_AHEAD = 64;          // chunks to prefetch before the video's bitrate is known (~32 MB)
const MIN_AHEAD = 16;              // fewest chunks prefetched (~8 MB)
const SPAN_DEFAULT = 16;           // most chunks one request asks for, before speeds are known (~8 MB)
const SPAN_MIN = 8;                // ... once known: about RUN_SECS of data per request, within
const SPAN_MAX = 64;               //     these bounds (4 to 32 MB)
const RUN_SECS = 10;               // seconds a request should run (at least 30x its wait for data)
const URGENT = 2;                  // chunks this close to a play position may stop a far prefetch
const STALL = 12000;               // ms without data before a request is given up
const MAX_FAILS = 12;              // failed requests in a row before the video is given up
const KEEP_VIDEOS = 2;             // videos kept (cache + workers) when nothing plays them
const GHOST_FOR = 60000;           // ms to keep prefetching after the player closes a response
const INDEX_CHUNKS = 16;           // chunks fetched early for an index (moov) at the end of the file
const INDEX_FOR = 30000;           // ms to keep them wanted, if the player has not asked yet
const SKIP = 64 * 1024;            // a read this far into a chunk downloads from there, not the chunk start
const BLOCK = 32 * 1024;           // Chrome's media reads start at multiples of this
const SPLIT_MIN = 192 * 1024;      // a chunk at a play position with this much left loads over 2 connections
const WARM_CHUNKS = 2;             // chunks loaded for a page video before it is taken over,
const WARM_FOR = 6000;             // for at most this many ms (see warm())
const PREEMPT_GAP = 500;           // ms between stops of far prefetches for urgent chunks
const SLOW = 0.3;                  // a request this much slower than the others' median is restarted,
const SLOW_AFTER = 6000;           // once it has run this long (ms),
const PRUNE_GAP = 5000;            // at most one every this many ms per video
const LOCAL = "127.0.0.1:8765";
const HELPER = `http://${LOCAL}`;          // stproxy.py
const NATIVE = "com.fastvideo.helper";      // native messaging host that starts it
// Always on for Streamtape only in the full version (its manifest injects content.js there);
// the store version (build-store.py) treats it like any other site.
const ALWAYS = (chrome.runtime.getManifest().content_scripts || []).length > 0;
const STREAMTAPE = /(^|\.)(streamtape\.(com|to|net|xyz|cc|site)|strtape\.(cloud|tech)|streamta\.pe|strcloud\.link|scloud\.online|stape\.fun|shavetape\.cash)$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const videos = new Map();          // key -> Video
const BOOT = String(Date.now());   // tells the player when this worker was restarted (state lost)

// ---- Settings (options page) ----
const DEFAULTS = {
  cutoff: 30,                      // s: shorter videos on other sites are left alone (ads)
  conns: 0,                        // connections per server; 0 = automatic
  aheadSec: 120,                   // s of video to prefetch ahead of the play position
  memoryMB: 128,                   // MB of chunks kept in memory per video
  diskMB: 1024,                    // MB of chunks kept on disk; 0 = off
  helper: false,                   // fetch through stproxy.py when it runs
  quality: "smooth",               // streams (seg.js): "high" serves segments at once
};
let S = { ...DEFAULTS };
const settingsReady = chrome.storage.local.get("settings").then(({ settings }) => { S = { ...DEFAULTS, ...settings }; });

// ---- Servers: protocol and how many connections they get ----
class Host {
  constructor(name) {
    this.name = name;
    this.proto = "";               // "http/1.1", "h2", "h3" (from resource timing)
    this.reset();
  }

  get multi() {
    return /^h[23]/.test(this.proto);
  }

  // Starting point for the connection count, after the protocol is found or the settings change.
  reset() {
    const cap = this.multi ? H2_MAX : H1_CONNS;
    if (S.conns > 0) {
      this.max = this.limit = Math.min(S.conns, cap);
      this.phase = "hold";
    } else {
      this.max = cap;
      this.limit = this.multi ? H2_START : H1_CONNS;
      this.phase = this.limit < this.max ? "measure" : "hold";
    }
    this.samples = [];
    this.base = 0;
    this.pauseUntil = 0;
    this.lastThrottle = 0;
    this.calm = 0;                 // limit before the server refused requests (0: never did)
    this.throttles = 0;
  }

  // The server answered 429 or 503 (too many requests, overloaded): no more connections
  // than the others still running (at most one less each second), and none for as long as
  // it asks (2 s if it does not say, at most 10 s). One more again after each 10 s without
  // refusals (tune()).
  throttle(retry) {
    const now = Date.now();
    this.throttles++;
    if (now - this.lastThrottle > 1000) {
      this.calm = Math.max(this.calm, this.limit);
      this.limit = Math.max(1, Math.min(this.limit - 1, this.active() - 1));
    }
    this.lastThrottle = now;
    this.phase = "hold";
    this.pauseUntil = Math.max(this.pauseUntil, now + (retry > 0 ? Math.min(retry, 10) * 1000 : 2000));
  }

  // Requests running on this server, over all videos.
  active() {
    let n = 0;
    for (const v of videos.values()) for (const s of v.streams) if (s.host === this) n++;
    return n;
  }

  // Every second. While the videos on this server want more connections than they get:
  // measure the total speed for 12 s, add H2_STEP connections, measure again; keep them if
  // the speed rose by 10%, else go back and stay there.
  tune() {
    if (this.calm && Date.now() - this.lastThrottle > 10000) {
      this.limit++;
      this.lastThrottle = Date.now();
      if (this.limit >= this.calm) this.calm = 0;
    }
    if (this.phase === "hold") return;
    let speed = 0;
    let wanting = false;
    for (const v of videos.values()) {
      if (v.closed || !v.cdn || v.host() !== this) continue;
      speed += v.speed;
      if (v.blocked) wanting = true;
    }
    if (!wanting) {
      this.samples = [];
      return;
    }
    this.samples.push(speed);
    if (this.samples.length < 12) return;
    const avg = this.samples.slice(4).reduce((a, b) => a + b, 0) / (this.samples.length - 4);   // speeds are 4 s averages
    this.samples = [];
    if (this.phase === "measure" || avg > this.base * 1.1) {
      this.base = avg;
      if (this.limit < this.max) {
        this.limit = Math.min(this.max, this.limit + H2_STEP);
        this.phase = "trial";
      } else {
        this.phase = "hold";
      }
    } else {
      this.limit = Math.max(H2_START, this.limit - H2_STEP);
      this.phase = "hold";
    }
  }
}

const hosts = new Map();           // host:port -> Host (browsers count connections per host and port)
function hostFor(name) {
  let h = hosts.get(name);
  if (!h) hosts.set(name, (h = new Host(name)));
  return h;
}

// Protocols of finished requests, from the worker's resource timing entries.
performance.setResourceTimingBufferSize?.(1000);
// Only the entries added since the last scan are read.
let scanned = 0;
function scanProtocols() {
  const es = performance.getEntriesByType("resource");
  if (es.length < scanned) scanned = 0;
  for (let i = scanned; i < es.length; i++) learnProtocol(es[i]);
  scanned = es.length;
  if (es.length > 100) {
    performance.clearResourceTimings();
    scanned = 0;
  }
}
function learnProtocol(e) {
  if (!e || !e.nextHopProtocol) return;
  let h;
  try {
    h = hosts.get(new URL(e.name).host);
  } catch {
    return;
  }
  if (!h || h.proto === e.nextHopProtocol) return;
  const was = h.multi;
  h.proto = e.nextHopProtocol;
  if (h.multi !== was) h.reset();
}

class Video {
  constructor(key, src, ref) {
    this.key = key;
    this.src = src;
    this.ref = ref;                // Referer the page would send (for hotlink checks)
    this.cache = new Map();        // idx -> Uint8Array, complete chunks (Map order = LRU order)
    this.loading = new Map();      // idx -> {buf, lo, got, stream, f}: partly downloaded chunks,
                                   // bytes lo..got-1 present (lo > 0 after a read far into it,
                                   // or a split); f = {lo, got, stream}: a fill running before lo
    this.disk = new Set();         // chunks saved in the disk cache
    this.putting = new Set();      // chunks being saved
    this.streams = new Set();      // running range requests
    this.heads = new Set();        // {pos, off, ghost} per response the player has open
                                   // ({pos, off, index} for the file's index, see findIndex)
    this.indexChecked = false;     // chunk 0 looked at for an index at the end of the file
    this.whole = null;             // head that loads the whole video ("Load whole video")
    this.complete = false;         // the whole video is on disk
    this.waiters = new Map();      // idx -> [{resolve, reject}], woken when idx gets data
    this.wakers = [];
    this.closed = false;
    this.error = null;
    this.fails = 0;
    this.idle = 0;                 // workers waiting for something to fetch
    this.blocked = 0;              // workers waiting for a free connection
    this.lastPreempt = 0;
    this.lastPrune = 0;
    this.pruned = 0;               // slow requests restarted
    this.diskReads = 0;            // chunks loaded from the disk cache
    this.lastUsed = Date.now();
    this.duration = 0;             // s, from the player (gives the bitrate)
    this.ttfb = 0;                 // ms to the first byte of a request (running average)
    this.fetched = 0;              // bytes downloaded (for /stats)
    this.counted = 0;              // bytes added to the site's totals
    this.site = "";                // site of the page that plays it (for the totals)
    this.hist = [];                // [time, fetched] over the last seconds (speed shown in the popup)
    this.speed = 0;                // bytes/s over the last seconds
    this.peak = 0;
    this.t0 = Date.now();
    this.ready = Promise.all([settingsReady, diskReady, totalsReady]).then(() => this.resolve()).then(async () => {
      this.n = Math.ceil(this.size / CHUNK);
      await diskOpen(this);
      helperCheck();
      for (let i = 0; i < H2_MAX; i++) this.worker();
      this.timer = setInterval(() => {
        this.sample();
        this.supervise();
      }, 500);
    });
  }

  // Finds the final URL (e.g. Streamtape's get_video link redirects to its CDN), size and
  // type. Concurrent callers share one request.
  resolve() {
    if (!this.resolving) {
      this.resolving = (async () => {
        await this.setHeaders([new URL(this.src).hostname]);
        const r = await this.fetch(this.src, "bytes=0-0");
        const cr = r.headers.get("Content-Range");
        if (r.status !== 206 || !cr) {
          r.body && r.body.cancel().catch(() => {});
          throw new Error("server does not support range requests: HTTP " + r.status);
        }
        await r.arrayBuffer().catch(() => {});   // one byte; finishes the timing entry (protocol)
        const size = Number(cr.split("/")[1]);
        if (!(size > 0)) throw new Error("unknown video size");
        if (this.size && size !== this.size) throw new Error("video changed size");
        const type = (r.headers.get("Content-Type") || "").toLowerCase();
        if (/mpegurl|dash|text\/|json|xml/.test(type)) throw new Error("not a video file: " + type);
        this.size = size;
        this.url = r.url;
        this.cdn = new URL(r.url).host;     // with the port, if any
        this.type = /^(video|audio)\//.test(type) ? type : "video/mp4";
        hostFor(this.cdn);
        for (const e of performance.getEntriesByType("resource")) if (e.name === this.src || e.name === this.url) learnProtocol(e);
        await this.setHeaders([new URL(this.src).hostname, new URL(r.url).hostname]);
      })().finally(() => { this.resolving = null; });
    }
    return this.resolving;
  }

  fetch(url, range, signal) {
    // no-store: Chrome's HTTP cache lets only one request at a time write to a URL, which
    // would make the parallel requests wait for each other.
    return fetch(url, { headers: { Range: range }, signal, credentials: "include", cache: "no-store" });
  }

  // Our requests carry the page's Referer and no Origin, like the page's own video request
  // would. Some servers refuse requests without them.
  async setHeaders(hosts) {
    if (!this.ref || !chrome.declarativeNetRequest) return;
    this.ruleId ??= 1 + Math.floor(Math.random() * 2e9);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [this.ruleId],
      addRules: [{
        id: this.ruleId,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "referer", operation: "set", value: this.ref },
            { header: "origin", operation: "remove" },
          ],
        },
        condition: {
          initiatorDomains: [chrome.runtime.id],
          requestDomains: [...new Set(hosts)],
          resourceTypes: ["xmlhttprequest", "other"],
        },
      }],
    }).catch(() => {});
  }

  // HTTP/1.1 servers go through the helper app when it runs (it is not held to 6 connections).
  viaHelper() {
    return S.helper && helper.up && !hostFor(this.cdn).multi;
  }

  // Server whose connections new requests use.
  host() {
    return hostFor(this.viaHelper() ? LOCAL : this.cdn);
  }

  chunkLen(idx) {
    return Math.min(CHUNK, this.size - idx * CHUNK);
  }

  // Chunks kept in memory.
  maxCache() {
    return Math.max(32, Math.floor((S.memoryMB * MB) / CHUNK));
  }

  // Chunks to prefetch ahead of a play position: the set number of seconds at the video's
  // bitrate (size / duration), within what memory holds.
  get ahead() {
    const cap = Math.max(MIN_AHEAD, this.maxCache() - 16);
    if (!(this.duration > 0) || !this.size) return Math.min(DEFAULT_AHEAD, cap);
    const want = Math.ceil((S.aheadSec * this.size) / this.duration / CHUNK);
    return Math.max(MIN_AHEAD, Math.min(cap, want));
  }

  // Chunks a head prefetches: the whole video for "Load whole video", up to INDEX_CHUNKS
  // for the index at the end of the file.
  window(h) {
    return h.whole ? this.n : h.index ? Math.min(INDEX_CHUNKS, this.n - h.pos) : h.warm ? WARM_CHUNKS : this.ahead;
  }

  // MP4 files written with the index (moov) after the data (mdat): the player reads the
  // start, then asks for the end. Fetching the index as soon as the first bytes show where
  // it is saves that round trip.
  checkIndex(buf, got) {
    const at = findIndex(buf, got, this.size);
    if (at === undefined && got < buf.length) return;
    this.indexChecked = true;
    if (!(at > CHUNK)) return;
    this.indexAt = at;
    // From where the player's request will start (a block boundary), so that the bytes it
    // reads first are not a separate request.
    const a = at - (at % BLOCK);
    this.heads.add({ pos: Math.floor(a / CHUNK), off: a % CHUNK, index: Date.now() + INDEX_FOR });
    this.notify();
    // The player needs the index before it can start: stop the farthest prefetches now
    // rather than one per second.
    this.supervise(true);
  }

  // Chunks per request: about RUN_SECS of data at the speed of one connection (the median of
  // the running ones), longer when the server is slow to answer.
  span() {
    const sp = [...this.streams].map((s) => s.speed || 0).filter((x) => x > 0).sort((a, b) => a - b);
    if (!sp.length) return SPAN_DEFAULT;
    const secs = Math.max(RUN_SECS, (this.ttfb * 30) / 1000);
    return Math.max(SPAN_MIN, Math.min(SPAN_MAX, Math.round((sp[sp.length >> 1] * secs) / CHUNK)));
  }

  have(idx) {
    return this.cache.has(idx) || this.disk.has(idx);
  }

  // What to download of chunk idx for a reader that needs it from byte ns on: null (nothing:
  // it is there or being downloaded), "new", "tail" (resume a partial chunk), "fill" (the
  // part before what is downloaded or downloading; runs alongside the tail's request) or
  // "disk" (read it from the disk cache).
  todo(idx, ns = 0) {
    if (this.cache.has(idx)) return null;
    const c = this.loading.get(idx);
    if (!c) return this.disk.has(idx) ? "disk" : "new";
    if (c.lo > ns && !c.f) return "fill";
    if (c.stream) return null;
    return c.got < c.buf.length ? "tail" : null;
  }

  // Not cached and no download data or connection: a run can continue into it.
  blank(idx) {
    return !this.have(idx) && !this.loading.has(idx);
  }

  notify() {
    const w = this.wakers;
    this.wakers = [];
    w.forEach((f) => f());
  }

  sleep(ms) {
    return new Promise((r) => {
      this.wakers.push(r);
      setTimeout(r, ms);
    });
  }

  wake(idx) {
    const ws = this.waiters.get(idx);
    if (!ws) return;
    this.waiters.delete(idx);
    ws.forEach((w) => w.resolve());
  }

  // Play positions first, then the whole-video download, then closed responses (ghosts).
  kind(h) {
    return h.whole ? "whole" : h.ghost ? "ghost" : "live";
  }

  // Next chunk to fetch, as {d, idx, head, ns, what}: the chunk nearest to any play position
  // that needs downloading. Ghost heads (responses the player closed) come last.
  pick() {
    const now = Date.now();
    for (const h of this.heads) {
      if (h.ghost && now > h.ghost) this.heads.delete(h);
      // the index head is done once its chunks are here (or it waited long enough)
      if (h.index && (now > h.index || !this.todoIn(h))) this.heads.delete(h);
      if (h.warm && now > h.warm) {                // not taken over (a short clip): stop
        this.heads.delete(h);
        if (!this.served) for (const o of this.heads) if (o.index) this.heads.delete(o);
      }
    }
    const w = this.whole;
    if (w) {
      while (w.pos < this.n && this.have(w.pos)) w.pos++;
      if (w.pos >= this.n) {
        this.heads.delete(w);
        this.whole = null;
      }
    }
    for (const kind of ["live", "whole", "ghost"]) {
      if (kind !== "live" && this.yields()) break;
      let best = null;
      for (const h of this.heads) {
        if (this.kind(h) !== kind) continue;
        const stop = Math.min(h.pos + this.window(h), this.n);
        for (let i = h.pos; i < stop && (!best || i - h.pos < best.d); i++) {
          const ns = i === h.pos ? h.off : 0;
          const what = this.todo(i, ns);
          if (what) {
            best = { d: i - h.pos, idx: i, head: h, ns, what };
            break;
          }
        }
      }
      if (best) return best;
    }
    return null;
  }

  todoIn(h) {
    for (let i = h.pos, stop = Math.min(h.pos + this.window(h), this.n); i < stop; i++) if (this.todo(i, i === h.pos ? h.off : 0)) return true;
    return false;
  }

  // True when only closed responses (ghosts) or a whole-video download are left and another
  // video is playing: they must not take connections from it (same host: 6 in all).
  yields() {
    for (const h of this.heads) if (this.kind(h) === "live") return false;
    for (const o of videos.values()) {
      if (o !== this && !o.closed) for (const h of o.heads) if (o.kind(h) === "live") return true;
    }
    return false;
  }

  wanted(idx) {
    if (this.closed || this.have(idx)) return false;
    for (const h of this.heads) if (idx >= h.pos && idx < h.pos + this.window(h)) return true;
    return false;
  }

  // Download speed over the last 4 s, for the whole video and for each request. Also adds
  // what was downloaded to the site's totals, with the time it saved: one connection would
  // have needed (bytes / its speed) for what took 0.5 s.
  sample() {
    const now = Date.now();
    const keep = (h, bytes) => {
      h.push([now, bytes]);
      while (h.length > 2 && now - h[0][0] > 4000) h.shift();
      return rate(h);
    };
    this.speed = keep(this.hist, this.fetched);
    if (this.speed > this.peak) this.peak = this.speed;
    for (const s of this.streams) s.speed = keep((s.hist ||= []), s.bytes);
    const d = this.fetched - this.counted;
    if (d > 0 && (this.site || now - this.t0 > 5000)) {
      this.counted = this.fetched;
      const sp = [...this.streams].map((s) => s.speed || 0).filter((x) => x > 0).sort((a, b) => a - b);
      const one = sp.length ? sp[sp.length >> 1] : 0;
      addTotal(this.siteName(), d, one > 0 ? Math.max(0, d / one - 0.5) : 0);
    }
  }

  siteName() {
    if (this.site) return this.site;
    try {
      return new URL(this.ref).hostname;
    } catch {
      return this.cdn || "";
    }
  }

  // What the popup shows as the video's state.
  status() {
    if (this.error) return "failed";
    if (this.size === undefined) return "connecting";
    const live = [...this.heads].some((h) => this.kind(h) === "live" && !h.index && !h.warm);
    if (this.streams.size) return live ? "loading" : this.whole ? "saving" : "prefetching";
    return live ? "buffered" : "idle";
  }

  // Every 500 ms, and when the player has to wait:
  // - give up requests that stopped sending data;
  // - restart a request much slower than the others (it may get a faster connection);
  // - if a chunk right at a play position has no connection (after a seek, or when the
  //   player reads the end of the file for the index) and all are busy, stop as many
  //   prefetches as they need, the farthest ahead of every play position first. Their
  //   finished chunks are kept. force: also within PREEMPT_GAP of the last stop.
  supervise(force = false) {
    if (this.closed) return;
    const now = Date.now();
    for (const s of this.streams) {
      if (now - s.seen > STALL && !s.ctrl.signal.aborted) {
        s.stalled = true;
        s.ctrl.abort();
      }
    }
    if (now - this.lastPrune > PRUNE_GAP) {
      const old = [...this.streams].filter((s) => !s.ctrl.signal.aborted && now - s.t > SLOW_AFTER && s.hist && s.hist.length > 4);
      if (old.length >= 3) {
        const sp = old.map((s) => s.speed).sort((a, b) => a - b);
        const median = sp[sp.length >> 1];
        const worst = old.reduce((a, b) => (a.speed <= b.speed ? a : b));
        if (worst.speed < median * SLOW) {
          worst.slow = true;
          worst.ctrl.abort();
          this.lastPrune = now;
          this.pruned++;
        }
      }
    }
    const host = this.cdn && this.host();
    if (!host || (!force && now - this.lastPreempt < PREEMPT_GAP)) return;
    // Requests the chunks right at the play positions need, beyond the free connections.
    let need = 0;
    const seen = new Set();
    for (const h of this.heads) {
      if (this.kind(h) !== "live") continue;
      for (let i = h.pos; i < Math.min(h.pos + URGENT, this.n); i++) {
        const ns = i === h.pos ? h.off : 0;
        const t = this.todo(i, ns);
        if (!t || t === "disk" || seen.has(i + ":" + t)) continue;
        seen.add(i + ":" + t);
        need += t === "new" && this.splits(i, ns, h, i - h.pos) ? 2 : 1;
      }
    }
    if (!need) return;
    let busy = 0;
    for (const v of videos.values()) for (const s of v.streams) if (s.host === host && !s.ctrl.signal.aborted) busy++;
    need -= Math.max(0, host.limit - busy);
    if (need <= 0) return;
    // Distance ahead of the nearest live play position; prefetches for closed responses
    // (ghosts) and the whole-video download count as farther than any, the ones farthest
    // from their head first.
    const dist = (s) => {
      let d = Infinity;
      for (const h of this.heads) if (this.kind(h) === "live" && s.idx >= h.pos) d = Math.min(d, s.idx - h.pos);
      if (d < Infinity) return d;
      d = 1e6;
      for (const h of this.heads) if (this.kind(h) !== "live" && s.idx >= h.pos) d = Math.min(d, s.idx - h.pos);
      return this.ahead + d;
    };
    const victims = [...this.streams]
      .filter((s) => !s.ctrl.signal.aborted && !s.fill)
      .map((s) => [dist(s), s])
      .filter(([d]) => d >= URGENT)
      .sort((a, b) => b[0] - a[0])
      .slice(0, need);
    if (!victims.length) return;
    this.lastPreempt = now;
    for (const [, s] of victims) s.ctrl.abort();
  }

  // A new chunk right at a live play position, with much left to read from ns, loads over two
  // connections: from ns the first third (a fill), the rest from there (the main request).
  // The player reads faster than one slow connection sends.
  splits(idx, ns, head, d) {
    return d === 0 && this.kind(head) === "live" && this.chunkLen(idx) - ns >= SPLIT_MIN;
  }

  async worker() {
    while (!this.closed) {
      const p = this.pick();
      if (!p) {
        this.idle++;
        await this.sleep(1000);
        this.idle--;
        continue;
      }
      if (p.what === "disk") {
        await this.fromDisk(p.idx);
        continue;
      }
      const via = this.viaHelper();
      const host = hostFor(via ? LOCAL : this.cdn);
      if (host.active() >= host.limit || Date.now() < host.pauseUntil) {   // all of the server's connections are in use
        this.blocked++;
        await this.sleep(1000);
        this.blocked--;
        continue;
      }
      // First chunk: a read far into it starts there (e.g. the index at the end of the file);
      // a partial chunk is resumed unless that would download much that nobody reads yet.
      const at = p.ns > SKIP ? p.ns : 0;
      let c = this.loading.get(p.idx);
      let split = false;
      if (p.what === "new" || (p.what === "tail" && ((c.lo > p.ns && !c.f) || p.ns - c.got > SKIP))) {
        const len = this.chunkLen(p.idx);
        let lo = at;
        if (p.what === "new" && this.splits(p.idx, p.ns, p.head, p.d)) {
          lo = Math.min(len, at + Math.ceil((len - at) / 3 / BLOCK) * BLOCK);   // the fill takes at..lo
          split = true;
        }
        c = { buf: new Uint8Array(len), lo, got: lo, stream: null, f: null };
        this.loading.set(p.idx, c);
      }
      // Then a run of untouched chunks: none in the 3 chunks at the play position, then half the
      // distance, at most span(). The player reaches the run's last chunk later than one slow
      // connection, sending chunk after chunk, would; each near chunk gets its own connection.
      // Filling in the start of a chunk is a request of its own.
      const limit = Math.min(p.head.pos + this.window(p.head), this.n) - 1;
      const span = this.span();
      let last = p.idx;
      if (p.what !== "fill") {
        while (last - p.idx + 1 < Math.min(span, Math.ceil(p.d / 2) || 1) && last < limit && this.blank(last + 1)) last++;
      }
      const s = { first: p.idx, idx: p.idx, last, fill: p.what === "fill", from: at, ctrl: new AbortController(), t: Date.now(), seen: Date.now(), bytes: 0, host, helper: via };
      if (s.fill) c.f = { lo: at, got: at, stream: s };
      else c.stream = s;
      for (let j = p.idx + 1; j <= last; j++) {
        this.loading.set(j, { buf: new Uint8Array(this.chunkLen(j)), lo: 0, got: 0, stream: s, f: null });
      }
      this.streams.add(s);
      if (split) {                                // a worker for the fill, now
        this.notify();
        this.supervise(true);
      }
      let failed = false;
      try {
        await this.fetchRun(s);
      } catch (e) {
        failed = (!s.ctrl.signal.aborted || !!s.stalled) && !e.throttled;   // a refusal is waited out, not counted
        if (via && e instanceof TypeError && !s.ctrl.signal.aborted) helper.up = false;   // helper gone
      }
      this.streams.delete(s);
      for (let j = s.idx; j <= s.last; j++) {          // hand back what was not finished
        const c = this.loading.get(j);
        if (!c) continue;
        if (c.f && c.f.stream === s) c.f = null;    // an unfinished fill's bytes are dropped
        else if (c.stream === s) c.stream = null;
        else continue;
        if (!c.stream && !c.f && (c.got === c.lo || !this.wanted(j))) this.loading.delete(j);
      }
      flog.push(`${((s.t - this.t0) / 1000).toFixed(1)}s #${s.first}-${s.last}${via ? " helper" : ""} ttfb ${s.ttfb ?? "-"}ms ${s.bytes >> 10}k in ${Date.now() - s.t}ms${failed ? " FAILED" : s.slow ? " slow" : s.idx <= s.last ? " stopped" : ""}`);
      if (flog.length > 60) flog.shift();
      if (this.closed) break;
      if (failed) {
        if (++this.fails >= MAX_FAILS) this.fail(new Error("video stopped loading"));
        else await this.sleep(300 * Math.min(this.fails, 6));
      }
      this.notify();
      for (const o of videos.values()) if (o !== this) o.notify();   // a connection is free
    }
  }

  // Downloads chunks s.idx..s.last with one range request, advancing s.idx as chunks
  // complete. Returns early (aborted) when the next chunk is no longer needed. Throws on
  // failure.
  async fetchRun(s) {
    let c = this.loading.get(s.idx);
    let off = s.fill ? s.from : c.got;
    let stop = s.fill ? c.lo : c.buf.length;   // where this request's data for chunk s.idx ends
    const from = s.idx * CHUNK + off;
    const to = s.fill ? s.idx * CHUNK + stop - 1 : Math.min((s.last + 1) * CHUNK, this.size) - 1;
    const range = `bytes=${from}-${to}`;
    const r = s.helper
      ? await fetch(`${HELPER}/p?${new URLSearchParams({ u: this.url, r: this.ref || "" })}`, { headers: { Range: range }, signal: s.ctrl.signal, cache: "no-store" })
      : await this.fetch(this.url, range, s.ctrl.signal);
    if (r.status === 403 || r.status === 404 || r.status === 410) {
      r.body && r.body.cancel().catch(() => {});
      await this.resolve();                    // link expired: get a fresh one
      throw new Error("expired");
    }
    if (r.status === 429 || r.status === 503) {
      const ra = (r.headers.get("Retry-After") || "").trim();
      r.body && r.body.cancel().catch(() => {});
      s.host.throttle(/^\d+$/.test(ra) ? Number(ra) : ra ? (Date.parse(ra) - Date.now()) / 1000 : 0);
      throw Object.assign(new Error("HTTP " + r.status), { throttled: true });
    }
    if (r.status !== 206 || r.headers.get("Content-Range") !== `bytes ${from}-${to}/${this.size}`) {
      r.body && r.body.cancel().catch(() => {});
      throw new Error("bad response: HTTP " + r.status);
    }
    s.ttfb = Date.now() - s.t;
    this.ttfb = this.ttfb ? this.ttfb * 0.7 + s.ttfb * 0.3 : s.ttfb;
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (s.ctrl.signal.aborted) return;
      s.seen = Date.now();
      let v = value;
      while (v.length) {
        if (s.idx > s.last) throw new Error("too much data");
        c = this.loading.get(s.idx);
        if (!c || (s.fill ? c.f && c.f.stream : c.stream) !== s) {   // video closed, or chunk dropped
          s.ctrl.abort();
          return;
        }
        const n = Math.min(v.length, stop - off);
        c.buf.set(n === v.length ? v : v.subarray(0, n), off);
        off += n;
        if (s.fill) c.f.got = off;
        else if (off > c.got) c.got = off;
        const done = off === stop;
        if (done && s.fill) {                    // the fill reached the rest: one range again
          c.lo = c.f.lo;
          c.f = null;
        }
        if (s.idx === 0 && !this.indexChecked) {
          const start = c.f && c.f.lo === 0 ? c.f.got : c.lo === 0 ? c.got : 0;   // bytes from the file start
          if (start) this.checkIndex(c.buf, start);
        }
        v = v.subarray(n);
        this.fetched += n;
        s.bytes += n;
        if (done) {
          if (!s.fill) c.stream = null;
          this.fails = 0;
          if (c.lo === 0 && c.got === c.buf.length) {
            this.loading.delete(s.idx);
            this.cache.set(s.idx, c.buf);
            diskPut(this, s.idx, c.buf);
            this.evict();
          }                                    // else: the start (or, after a fill, the end) still missing
          this.wake(s.idx);
          s.idx++;
          off = 0;
          stop = s.idx <= s.last ? this.chunkLen(s.idx) : 0;
        } else {
          this.wake(s.idx);
        }
      }
      if (s.idx > s.last) break;
      if (!this.wanted(s.idx) || this.yields()) {   // seeked away, played past or tab closed: free the connection
        s.ctrl.abort();
        return;
      }
    }
    if (s.idx <= s.last) throw new Error("short read");
  }

  // Loads chunk idx from the disk cache into memory. If it is gone (the browser may clear
  // storage), it is forgotten and downloaded again.
  async fromDisk(idx) {
    const c = { buf: new Uint8Array(0), lo: 0, got: 0, stream: "disk" };
    this.loading.set(idx, c);
    const data = await diskGet(this.key, idx).catch(() => null);
    if (this.loading.get(idx) === c) this.loading.delete(idx);
    if (this.closed) return;
    if (data && data.length === this.chunkLen(idx)) {
      this.cache.set(idx, data);
      this.diskReads++;
      if (idx === 0 && !this.indexChecked) this.checkIndex(data, data.length);
      this.evict();
      this.wake(idx);
    } else {
      this.disk.delete(idx);
      this.complete = false;
      diskForget(this.key, idx);
    }
    this.notify();
  }

  evict() {
    const max = this.maxCache();
    if (this.cache.size <= max) return;
    const keep = new Set();
    for (const h of this.heads) if (!h.whole) for (let i = h.pos; i < h.pos + this.ahead; i++) keep.add(i);
    for (const idx of this.cache.keys()) {
      if (this.cache.size <= max) break;
      if (!keep.has(idx)) this.cache.delete(idx);
    }
  }

  // Bytes of chunk idx from offset off on (at least one), as soon as they are downloaded.
  async read(idx, off, head) {
    this.lastUsed = Date.now();
    head.off = off;
    if (head.pos !== idx) {
      head.pos = idx;
      this.notify();
    }
    for (;;) {
      if (this.error) throw this.error;
      const data = this.cache.get(idx);
      if (data) {
        this.cache.delete(idx);                // move to the end (most recently used)
        this.cache.set(idx, data);
        return data.subarray(off);
      }
      const c = this.loading.get(idx);
      if (c && c.lo <= off && c.got > off) return c.buf.subarray(off, c.got);
      if (c && c.f && c.f.lo <= off && c.f.got > off) return c.buf.subarray(off, c.f.got);
      await new Promise((resolve, reject) => {
        if (!this.waiters.has(idx)) this.waiters.set(idx, []);
        this.waiters.get(idx).push({ resolve, reject });
        this.notify();
        this.supervise();
      });
    }
  }

  // "Load whole video": downloads every chunk to the disk cache, after what the player needs.
  loadWhole(on) {
    if (on && !this.whole && !this.complete) {
      this.whole = { pos: 0, off: 0, whole: true };
      this.heads.add(this.whole);
    } else if (!on && this.whole) {
      this.heads.delete(this.whole);
      this.whole = null;
    }
    this.lastUsed = Date.now();
    this.notify();
  }

  // Gives up on the video: open responses error out, and the player falls back.
  fail(err) {
    this.error = err;
    for (const ws of this.waiters.values()) ws.forEach((w) => w.reject(err));
    this.waiters.clear();
    this.close();
    if (videos.get(this.key) === this) videos.delete(this.key);
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.cache.clear();
    for (const s of this.streams) s.ctrl.abort();
    this.loading.clear();
    this.notify();
    if (this.ruleId) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [this.ruleId] }).catch(() => {});
  }
}

// Streamtape makes a new get_video link (new token) for each page view of the same video.
function keyOf(src) {
  const m = /\/get_video\?/.test(src) && src.match(/[?&]id=([^&#]+)/);
  return m ? m[1] : src;
}

function getVideo(src, ref) {
  const key = keyOf(src);
  let v = videos.get(key);
  if (v && (v.src !== src || v.ref !== ref) && v.heads.size === 0) {
    v.close();                                 // newer link for the same video
    v = null;
  }
  if (!v) {
    v = new Video(key, src, ref);
    videos.set(key, v);
    const idle = [...videos.values()].filter((o) => o !== v && o.heads.size === 0)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const o of idle.slice(0, Math.max(0, videos.size - KEEP_VIDEOS))) {
      o.close();
      videos.delete(o.key);
    }
  }
  return v;
}

// A page's video started playing and may be taken over once its player knows the length
// (content.js): load its first chunks, and its index if that is at the end of the file, so
// that our player starts without waiting for them.
function warm(src, ref) {
  const v = getVideo(src, ref);
  if (v.served || v.heads.size) return;
  v.heads.add({ pos: 0, off: 0, warm: Date.now() + WARM_FOR });
  v.ready.then(() => v.notify(), () => {
    if (videos.get(v.key) === v) videos.delete(v.key);
    v.close();
  });
}

async function serve(request, src, ref) {
  const v = getVideo(src, ref);
  try {
    await v.ready;
  } catch (e) {
    if (videos.get(v.key) === v) videos.delete(v.key);
    v.close();
    return new Response(String(e), { status: 502 });
  }
  const size = v.size;
  const range = request.headers.get("Range");
  let start = 0;
  let end = size - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2])) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), size - 1);
    } else {
      start = Math.max(size - Number(m[2]), 0);      // bytes=-N: the last N bytes
    }
    if (start >= size || end < start) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    }
  }
  // Always answer the full requested range: for non-HTTP URLs Chromium takes the file length
  // to be start + Content-Length, so a shorter answer makes it think the video ends there.
  reqlog.push(`${((Date.now() - v.t0) / 1000).toFixed(1)}s ${range} -> ${start}-${end}`);
  if (reqlog.length > 40) reqlog.shift();

  const head = { pos: Math.floor(start / CHUNK), off: start % CHUNK };
  v.served = true;
  for (const h of v.heads) if (h.warm) v.heads.delete(h);
  // The player moved on: keep prefetching only for the most recently closed response (it
  // may be the start of the file, closed to read the index at the end).
  const ghosts = [...v.heads].filter((h) => h.ghost).sort((a, b) => a.ghost - b.ghost);
  for (const h of ghosts.slice(0, -1)) v.heads.delete(h);
  v.heads.add(head);
  v.lastUsed = Date.now();
  v.notify();
  v.supervise();
  let pos = start;
  const done = (ghost) => {
    if (ghost === true) head.ghost = Date.now() + GHOST_FOR;
    else v.heads.delete(head);
    v.notify();
  };
  const body = new ReadableStream({
    async pull(ctrl) {
      if (pos > end) {
        done();
        ctrl.close();
        return;
      }
      const idx = Math.floor(pos / CHUNK);
      let piece;
      try {
        piece = await v.read(idx, pos - idx * CHUNK, head);
      } catch (e) {
        done();
        ctrl.error(e);
        return;
      }
      if (piece.length > end - pos + 1) piece = piece.subarray(0, end - pos + 1);
      ctrl.enqueue(piece);
      pos += piece.length;
    },
    cancel: () => done(true),
  }, { highWaterMark: 0 });
  return new Response(body, {
    status: range ? 206 : 200,
    headers: {
      "Content-Type": v.type,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === "/ping") {              // keeps this worker alive while a video plays
    e.respondWith(new Response(BOOT));
    return;
  }
  if (url.pathname === "/stats") {
    e.respondWith(new Response(JSON.stringify({ videos: stats(), hosts: hostStats(), helper, requests: reqlog, fetches: flog }), { headers: { "Content-Type": "application/json" } }));
    return;
  }
  if (url.pathname !== "/stream") return;
  const src = url.searchParams.get("u");
  if (src && /^https?:\/\//.test(src)) e.respondWith(serve(e.request, src, url.searchParams.get("r") || ""));
});

// GET <extension>/stats: download stats and recent player requests (for debugging).
const reqlog = [];
const flog = [];
const stats = () => [...videos.values()].map((v) => ({
  video: v.key.slice(0, 80),
  mbps: +(v.fetched / ((Date.now() - v.t0) / 1000) / MB).toFixed(2),
  fetchedMB: +(v.fetched / MB).toFixed(1),
  cachedMB: +((v.cache.size * CHUNK) / MB).toFixed(1),
  diskMB: +((v.disk.size * CHUNK) / MB).toFixed(1),
  diskReads: v.diskReads,
  ahead: v.ahead,
  span: v.span(),
  helper: !!v.cdn && v.viaHelper(),
  playheads: [...v.heads].map((h) => +((h.pos * CHUNK) / MB).toFixed(1) + "MB" + (h.ghost ? " (closed)" : h.whole ? " (whole)" : h.index ? " (index)" : h.warm ? " (warm)" : "")),
  loading: v.loading.size,
  fetches: v.streams.size,
  streams: [...v.streams].map((s) => `${s.idx}-${s.last}`),
  // MB cached contiguously ahead of each play position
  aheadMB: [...v.heads].map((h) => { let i = h.pos; while (v.have(i)) i++; return +(((i - h.pos) * CHUNK) / MB).toFixed(1); }),
  fails: v.fails,
  pruned: v.pruned,
  indexAt: v.indexAt || 0,
  error: v.error && String(v.error),
}));
const hostStats = () => [...hosts.values()].map((h) => ({ host: h.name, proto: h.proto, limit: h.limit, max: h.max, phase: h.phase, active: h.active() }));

// Where an MP4's index (moov) starts when it comes after the data (mdat), from the top-level
// boxes in buf[0..got): a byte offset, null (index first, not an MP4, or not found) or
// undefined (more bytes needed).
function findIndex(buf, got, size) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const type = (at) => String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3]);
  let pos = 0;
  while (pos + 16 <= got) {
    let len = dv.getUint32(pos);
    const t = type(pos + 4);
    if (pos === 0 && t !== "ftyp") return null;
    if (len === 1) len = dv.getUint32(pos + 8) * 2 ** 32 + dv.getUint32(pos + 12);
    else if (len === 0) len = size - pos;
    if (len < 8) return null;
    if (t === "moov") return null;
    if (t === "mdat") return pos + len < size ? pos + len : null;
    pos += len;
    if (pos >= buf.length) return null;     // some other box larger than the chunk
  }
  return undefined;
}

const rate = (h) => (h.length < 2 ? 0 : ((h[h.length - 1][1] - h[0][1]) * 1000) / Math.max(1, h[h.length - 1][0] - h[0][0]));

// For the popup: what the video in a tab (or each video) is doing.
function info(v) {
  const live = [...v.heads].filter((h) => v.kind(h) === "live" && !h.index && !h.warm);
  // Cached ahead of each play position. A player that has buffered to the end has closed
  // its response: then the cache tells what is ready.
  const cached = [...v.cache.values()].reduce((a, b) => a + b.length, 0);
  const ahead = live.map((h) => {
    let i = h.pos;
    while (i < v.n && v.have(i)) i++;
    return Math.min(i * CHUNK, v.size || Infinity) - h.pos * CHUNK;
  });
  const aheadMax = Math.min(v.ahead * CHUNK, v.size || v.ahead * CHUNK);
  let name = "";
  try {
    const u = new URL(v.src);
    name = /\/get_video\?/.test(v.src) ? "Streamtape " + v.key : decodeURIComponent(u.pathname.split("/").pop() || u.hostname);
  } catch {}
  const host = v.cdn ? v.host() : null;
  const onDisk = Math.min(v.disk.size * CHUNK, v.size || 0);
  return {
    key: v.key,
    name,
    host: (() => { try { return new URL(v.url || v.src).hostname; } catch { return ""; } })(),
    status: v.status(),
    error: v.error ? String(v.error.message || v.error) : "",
    size: v.size || 0,
    speed: v.speed,
    peak: v.peak,
    average: v.fetched / Math.max(1, (Date.now() - v.t0) / 1000),
    conns: [...v.streams].filter((s) => !s.ctrl.signal.aborted).map((s) => ({ speed: s.speed || 0, from: s.idx * CHUNK, to: Math.min((s.last + 1) * CHUNK, v.size) })),
    maxConns: host ? host.limit : H1_CONNS,
    proto: v.cdn ? hostFor(v.cdn).proto : "",
    helper: !!host && host.name === LOCAL,
    ahead: Math.max(0, ahead.length ? Math.min(...ahead) : Math.min(cached, aheadMax)),
    aheadMax,
    fetched: v.fetched,
    cached,
    onDisk,
    whole: !!v.whole,
    complete: v.complete,
    diskOK: S.diskMB * MB >= (v.size || Infinity),
    players: live.length,
    fails: v.fails,
    pruned: v.pruned,
  };
}

// Tab -> {key, player, at}: the video its player plays and how playback goes (sent by
// player.js every 2 s), for the popup and the toolbar badge (download speed in MB/s).
const tabVideo = new Map();
const badgeText = new Map();
function badge(tabId, text, color) {
  if (badgeText.get(tabId) === text) return;
  badgeText.set(tabId, text);
  chrome.action.setBadgeText({ tabId, text }).catch(() => tabVideo.delete(tabId));
  chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
}
// Tab -> HLS player state from seg.js: {id (frame), stream, fetched, saved, at, info (as info())}.
const tabHls = new Map();
function hlsStats(tab, frameId, s) {
  const id = tab.id + ":" + frameId;
  let h = tabHls.get(tab.id);
  // Another frame of the tab sends too (e.g. an ad player): keep the busier one.
  if (h && h.id !== id && Date.now() - h.at < 3000 && h.info.fetched > s.fetched) return;
  if (!h || h.id !== id || h.stream !== s.stream) {
    h = { id, stream: s.stream, fetched: 0, saved: 0, at: 0, info: null, counted: false };
    tabHls.set(tab.id, h);
  }
  const site = bare(hostOf(tab.url));
  if (site) {
    addTotal(site, Math.max(0, s.fetched - h.fetched), Math.max(0, s.saved - h.saved), h.counted ? 0 : 1);
    h.counted = true;
  }
  h.fetched = s.fetched;
  h.saved = s.saved;
  h.at = Date.now();
  if (s.tuned && s.tuned.host) saveTuned(s.tuned.host, s.tuned.conns);
  tick();
  h.info = {
    ...s,
    key: "hls:" + id + ":" + s.stream,
    hls: true,
    size: 0,
    conns: (s.conns || []).map((c) => ({ speed: c.speed, seg: c.seg })),
    onDisk: 0, whole: false, complete: false, diskOK: false, helper: false,
    players: 1, pruned: 0, error: "",
  };
}

// A player host seen in a frame of a site turned on: seg.js will run there after a reload.
async function addPlayer(host) {
  host = bare(String(host || "").toLowerCase());
  if (!/^[a-z0-9.-]+$/.test(host)) return false;
  const { players = [] } = await chrome.storage.local.get("players");
  if (players.includes(host)) return false;
  players.push(host);
  await chrome.storage.local.set({ players: players.slice(-50) });
  await syncScripts();
  return true;
}

// Connection counts seg.js found best per stream server; content.js hands them to seg.js,
// which then skips tuning.
let tunedHosts = null;
async function saveTuned(host, conns) {
  if (!tunedHosts) tunedHosts = (await chrome.storage.local.get("tuned")).tuned || {};
  conns = Math.round(Number(conns));
  if (!(conns >= 1 && conns <= 16) || tunedHosts[host] === conns) return;
  delete tunedHosts[host];                     // newest last; the oldest go first
  tunedHosts[host] = conns;
  const keys = Object.keys(tunedHosts);
  for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete tunedHosts[k];
  chrome.storage.local.set({ tuned: tunedHosts });
}

// What the popup shows for a tab: its video (or stream), the others loading, the site's totals.
function statsFor(tabId, host) {
  const t = tabVideo.get(tabId);
  const all = [...videos.values()].map(info);
  const fresh = t && Date.now() - t.at < 15000;  // the tab may have left the video
  let tab = (fresh && all.find((x) => x.key === t.key)) || null;
  if (tab) tab.player = t.player;
  const now = Date.now();
  // seg.js reports every 10 s when idle, every second once asked (pokeStats).
  const hls = [...tabHls.entries()].filter(([, h]) => now - h.at < 12000);
  if (!tab) tab = hls.find(([id]) => id === tabId)?.[1].info || null;
  return {
    tab,
    others: all.filter((x) => x !== tab && (x.players > 0 || x.whole))
      .concat(hls.filter(([id]) => id !== tabId).map(([, h]) => h.info)),
    totals: host ? totals[bare(host)] || null : null,
  };
}

// Tells seg.js in the tab (through content.js) that the popup is open: it then reports every
// second for a few seconds.
const poked = new Map();
function pokeStats(tabId) {
  if (!(tabId >= 0) || Date.now() - (poked.get(tabId) || 0) < 1500) return;
  poked.set(tabId, Date.now());
  chrome.tabs.sendMessage(tabId, { fvWatch: 1 }).catch(() => {});
}

// Open popups (a port each): their tab's stats are pushed every second.
const watchers = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "popup") return;
  const w = { port, tabId: -1, host: "" };
  port.onMessage.addListener((m) => {
    w.tabId = m.tabId;
    w.host = m.host || "";
    watchers.add(w);
    pokeStats(w.tabId);
    port.postMessage(statsFor(w.tabId, w.host));
    tick();
  });
  port.onDisconnect.addListener(() => watchers.delete(w));
});

// One timer, every second, only while there is something to show: popups to update and
// toolbar badges (download speed in MB/s) of tabs with a video or stream.
let ticker = 0;
function tick() {
  if (!ticker) ticker = setInterval(onTick, 1000);
}
function onTick() {
  if (!watchers.size && !tabVideo.size && !tabHls.size) {
    clearInterval(ticker);
    ticker = 0;
    return;
  }
  for (const w of watchers) {
    pokeStats(w.tabId);
    try {
      w.port.postMessage(statsFor(w.tabId, w.host));
    } catch {
      watchers.delete(w);
    }
  }
  const now = Date.now();
  for (const [tabId, h] of tabHls) {
    if (now - h.at > 60000) tabHls.delete(tabId);
    else if (!tabVideo.has(tabId)) {
      const mb = now - h.at > 5000 ? 0 : h.info.speed / MB;
      badge(tabId, mb < 0.05 ? "ON" : mb < 10 ? mb.toFixed(1) : String(Math.round(mb)), "#1a7f37");
    }
  }
  for (const [tabId, { key, at }] of tabVideo) {
    const v = videos.get(key);
    if (now - at > 60000) {                    // player.js reports every 2 s: the tab left it
      tabVideo.delete(tabId);
      badge(tabId, "ON", "#1a7f37");
    } else if (!v) badge(tabId, "ON", "#1a7f37");
    else if (v.error) badge(tabId, "ERR", "#c62828");
    else {
      const mb = v.speed / MB;
      badge(tabId, mb < 0.05 ? "ON" : mb < 10 ? mb.toFixed(1) : String(Math.round(mb)), "#1a7f37");
    }
  }
}
chrome.tabs.onRemoved.addListener((tabId) => {
  tabVideo.delete(tabId);
  tabHls.delete(tabId);
  badgeText.delete(tabId);
  poked.delete(tabId);
});

// Every second: server protocols, connection counts, and whether the helper still runs.
setInterval(() => {
  if (!videos.size) return;                    // nothing to tune when no video is open
  scanProtocols();
  for (const h of hosts.values()) h.tune();
  if (S.helper && [...videos.values()].some((v) => v.streams.size || v.heads.size)) helperCheck();
}, 1000);

// ---- Disk cache: finished chunks, kept when the worker restarts (Cache API, one cache per
// video). The least recently used videos are dropped to stay within the set size. ----
const diskIndex = {};              // video key -> {size, used, chunks: Set}
let diskPending = 0;               // bytes being written
const diskReady = chrome.storage.local.get("disk").then(async ({ disk = {} }) => {
  for (const [k, e] of Object.entries(disk)) diskIndex[k] = { size: e.size, used: e.used, chunks: new Set(e.chunks) };
  // Caches the index lost (the worker stopped before saving it).
  for (const name of await caches.keys().catch(() => [])) {
    if (name.startsWith("fv:") && !diskIndex[name.slice(3)]) caches.delete(name).catch(() => {});
  }
}).catch(() => {});
let diskTimer = 0;
function diskSave() {
  if (diskTimer) return;
  diskTimer = setTimeout(() => {
    diskTimer = 0;
    const out = {};
    for (const [k, e] of Object.entries(diskIndex)) out[k] = { size: e.size, used: e.used, chunks: [...e.chunks] };
    chrome.storage.local.set({ disk: out });
  }, 2000);
}
const cacheName = (key) => "fv:" + key;
const chunkUrl = (idx) => "https://chunks.invalid/" + idx;
const diskBytes = () => Object.values(diskIndex).reduce((a, e) => a + Math.min(e.chunks.size * CHUNK, e.size), 0);

// A video starts: what of it is on disk (dropped if the file changed).
async function diskOpen(v) {
  const e = diskIndex[v.key];
  if (!e) return;
  if (e.size !== v.size) {
    await diskDrop(v.key);
    return;
  }
  e.used = Date.now();
  v.disk = new Set(e.chunks);
  v.complete = v.disk.size >= v.n;
  diskSave();
}

async function diskGet(key, idx) {
  const r = await (await caches.open(cacheName(key))).match(chunkUrl(idx));
  return r ? new Uint8Array(await r.arrayBuffer()) : null;
}

function diskPut(v, idx, buf) {
  if (!(S.diskMB > 0) || v.closed || v.disk.has(idx) || v.putting.has(idx)) return;
  if (!diskRoom(buf.length, v.key)) return;
  const e = (diskIndex[v.key] ||= { size: v.size, used: Date.now(), chunks: new Set() });
  v.putting.add(idx);
  diskPending += buf.length;
  caches.open(cacheName(v.key))
    .then((c) => c.put(chunkUrl(idx), new Response(buf)))
    .then(() => {
      if (diskIndex[v.key] !== e) return;     // dropped meanwhile
      e.chunks.add(idx);
      e.used = Date.now();
      const cur = videos.get(v.key) || v;
      cur.disk.add(idx);
      if (cur.disk.size >= cur.n) cur.complete = true;
      diskSave();
    })
    .catch(() => {})
    .finally(() => {
      v.putting.delete(idx);
      diskPending -= buf.length;
    });
}

function diskForget(key, idx) {
  const e = diskIndex[key];
  if (e && e.chunks.delete(idx)) diskSave();
}

async function diskDrop(key) {
  delete diskIndex[key];
  const v = videos.get(key);
  if (v) {
    v.disk.clear();
    v.complete = false;
    if (v.whole) v.loadWhole(false);
  }
  diskSave();
  await caches.delete(cacheName(key)).catch(() => {});
}

// Room for `need` more bytes: drops the least recently used videos, except `keep` and videos
// being played. False if that is not enough.
function diskRoom(need, keep) {
  const limit = S.diskMB * MB;
  let used = diskBytes() + diskPending;
  if (used + need <= limit) return true;
  const busy = new Set([keep]);
  for (const v of videos.values()) if ([...v.heads].some((h) => v.kind(h) === "live")) busy.add(v.key);
  for (const [k, e] of Object.entries(diskIndex).sort((a, b) => a[1].used - b[1].used)) {
    if (busy.has(k)) continue;
    used -= Math.min(e.chunks.size * CHUNK, e.size);
    diskDrop(k);
    if (used + need <= limit) return true;
  }
  return false;
}

async function diskClear() {
  await Promise.all(Object.keys(diskIndex).map(diskDrop));
  for (const name of await caches.keys().catch(() => [])) if (name.startsWith("fv:")) await caches.delete(name).catch(() => {});
}

// ---- Totals per site (data loaded, time saved), shown in the popup and options page ----
let totals = {};                   // site -> {bytes, saved (s), videos, last}
const totalsReady = chrome.storage.local.get("totals").then(({ totals: t }) => { totals = t || {}; });
let totalsTimer = 0;
function addTotal(site, bytes, saved, count = 0) {
  if (!site) return;
  site = site.replace(/^www\./, "");
  const t = (totals[site] ||= { bytes: 0, saved: 0, videos: 0, last: 0 });
  t.bytes += bytes;
  t.saved += saved;
  t.videos += count;
  t.last = Date.now();
  if (!totalsTimer) {
    totalsTimer = setTimeout(() => {
      totalsTimer = 0;
      chrome.storage.local.set({ totals });
    }, 5000);
  }
}

// ---- Helper app (stproxy.py): fetches over more connections than the browser allows. A
// native messaging host starts it when it is not running. ----
const helper = { up: false, checked: 0, error: "" };
let helperStarting = null;
async function helperPing() {
  try {
    const r = await fetch(HELPER + "/ping", { cache: "no-store", signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.text()).startsWith("stproxy");
  } catch {
    return false;
  }
}
function helperCheck(force) {
  if (!S.helper) {
    helper.up = false;
    return Promise.resolve(false);
  }
  if (helperStarting) return helperStarting;
  if (!force && Date.now() - helper.checked < 15000) return Promise.resolve(helper.up);
  helper.checked = Date.now();
  helperStarting = (async () => {
    if (await helperPing()) {
      helper.error = "";
      return (helper.up = true);
    }
    helper.up = false;
    if (!chrome.runtime.sendNativeMessage) {
      helper.error = "The extension may not start the helper yet (turn the option on in Settings).";
      return false;
    }
    try {
      const r = await chrome.runtime.sendNativeMessage(NATIVE, { start: true });
      if (!r || !r.ok) throw new Error((r && r.error) || "the helper did not start");
      for (let i = 0; i < 15 && !(await helperPing()); i++) await new Promise((res) => setTimeout(res, 300));
      helper.up = await helperPing();
      helper.error = helper.up ? "" : "The helper started but does not answer.";
    } catch (e) {
      helper.error = String(e.message || e);
    }
    return helper.up;
  })().finally(() => { helperStarting = null; });
  return helperStarting;
}

// ---- Settings changes ----
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== "local") return;
  if (ch.settings) {
    const was = S;
    S = { ...DEFAULTS, ...ch.settings.newValue };
    if (S.conns !== was.conns) for (const h of hosts.values()) h.reset();
    if (S.helper && !was.helper) helperCheck(true);
    if (!S.helper) helper.up = false;
    if (!(S.diskMB > 0)) diskClear();
    else if (S.diskMB < was.diskMB) diskRoom(0, "");
    for (const v of videos.values()) v.notify();
  }
  // Reset from the options page (the worker's own saves only add).
  if (ch.totals && !Object.keys(ch.totals.newValue || {}).length) totals = {};
  if (ch.sites) updateMenu();
});

// ---- Sites the user turned on in the toolbar popup ----
// content.js runs on every page once any site is on (it has to: a site's video player is
// often an iframe from another domain), and checks the list itself before doing anything.

// seg.js (HLS players) runs in the page itself and changes how its requests work, so it is
// only registered for the sites turned on and the player hosts they were seen to embed
// ("players", reported by content.js), not for every page.
let syncing = Promise.resolve();
const syncScripts = () => (syncing = syncing.then(syncNow, syncNow));
async function syncNow() {
  let { sites = [], players = [] } = await chrome.storage.local.get(["sites", "players"]);
  if (!sites.length && players.length) {
    players = [];
    await chrome.storage.local.set({ players });
  }
  const allowed = await chrome.permissions.contains({ origins: ["<all_urls>"] });
  const regs = await chrome.scripting.getRegisteredContentScripts({ ids: ["sites", "seg"] });
  const has = (id) => regs.find((r) => r.id === id);
  const want = allowed && sites.length > 0;
  const add = async (script) => {
    await chrome.scripting.registerContentScripts([script]).catch(() => {
      delete script.matchOriginAsFallback;     // older browsers
      return chrome.scripting.registerContentScripts([script]);
    });
  };
  if (!want) {
    const ids = regs.map((r) => r.id);
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
    return;
  }
  // Also in about:blank / srcdoc frames, which many players are built in.
  if (!has("sites")) await add({ id: "sites", js: ["content.js"], matches: ["<all_urls>"], allFrames: true, runAt: "document_idle", matchOriginAsFallback: true });
  else if (!has("sites").matchOriginAsFallback) await chrome.scripting.updateContentScripts([{ id: "sites", matchOriginAsFallback: true }]).catch(() => {});
  const matches = [...new Set([...sites, ...players].map(bare).filter((h) => /^[a-z0-9.-]+$/i.test(h)))].flatMap((h) => [`*://${h}/*`, `*://*.${h}/*`]);
  const seg = { id: "seg", js: ["seg.js"], matches, allFrames: true, runAt: "document_start", world: "MAIN", matchOriginAsFallback: true };
  if (!has("seg")) await add(seg).catch(() => {});
  else if (String(has("seg").matches) !== String(matches)) await chrome.scripting.updateContentScripts([{ id: "seg", matches }]).catch(() => {});
}

// A site covers its subdomains and "www." does not matter (as in content.js).
const bare = (h) => h.replace(/^www\./, "");

async function setSite(host, on, tabId) {
  const { sites = [] } = await chrome.storage.local.get("sites");
  host = bare(host);
  const next = sites.filter((s) => bare(s) !== host && !(on ? false : host.endsWith("." + bare(s))));
  if (on) next.push(host);
  await chrome.storage.local.set({ sites: next, pending: null });
  await syncScripts();
  if (tabId) chrome.tabs.reload(tabId).catch(() => {});
}

async function siteIsOn(host) {
  const { sites = [] } = await chrome.storage.local.get("sites");
  return sites.some((s) => bare(s) === bare(host) || host.endsWith("." + bare(s)));
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.enable || msg.disable) {
    setSite(msg.enable || msg.disable, !!msg.enable, msg.tabId).then(() => reply(true), (e) => reply(String(e)));
    return true;
  }
  if (msg.warm && sender.tab && /^https?:\/\//.test(msg.warm)) warm(msg.warm, typeof msg.r === "string" ? msg.r : "");
  if (msg.active && sender.tab) {              // a video on this tab was taken over
    badgeText.delete(sender.tab.id);
    badge(sender.tab.id, "ON", "#1a7f37");
  }
  if (msg.watch && sender.tab) {               // from player.js
    const key = keyOf(msg.watch);
    tabVideo.set(sender.tab.id, { key, player: msg.player || null, at: Date.now() });
    tick();
    const v = videos.get(key);
    if (v) {
      const d = msg.player && msg.player.d;
      if (d > 0 && d !== Infinity) v.duration = d;
      const site = hostOf(sender.tab.url);
      if (!v.site && site) {
        v.site = bare(site);
        addTotal(v.site, 0, 0, 1);
      }
    }
  }
  if (msg.hls && sender.tab) {                 // seg.js (through content.js), every second
    hlsStats(sender.tab, sender.frameId || 0, msg.hls);
  }
  if (msg.player && sender.tab) {              // content.js: an HLS/MSE player frame seg.js is not in yet
    addPlayer(msg.player).then((added) => reply(added), () => reply(false));
    return true;
  }
  if (msg.stats) {                             // the popup's first look (then its port), tests
    pokeStats(msg.tabId);
    reply(statsFor(msg.tabId, msg.host));
  }
  if (msg.whole) {                             // popup: "Load whole video" / stop
    const v = videos.get(msg.whole);
    if (!v || !v.size) reply("The video is not loaded any more.");
    else if (msg.on && !(S.diskMB * MB >= v.size)) reply(`The video (${Math.round(v.size / MB)} MB) is larger than the disk cache (${S.diskMB} MB). Raise it in Settings.`);
    else {
      v.loadWhole(!!msg.on);
      reply(true);
    }
  }
  if (msg.diskInfo) {                          // options page
    reply({ bytes: diskBytes(), videos: Object.keys(diskIndex).length, limit: S.diskMB * MB });
  }
  if (msg.clearDisk) {
    diskClear().then(() => reply(true));
    return true;
  }
  if (msg.helperCheck) {
    helperCheck(true).then((up) => reply({ up, error: helper.error }));
    return true;
  }
});

// The popup closes when the permission prompt opens on some systems; finish its request here.
chrome.permissions.onAdded.addListener(async () => {
  const { pending } = await chrome.storage.local.get("pending");
  let host = pending && pending.host;
  // The popup could not see the tab's address (no access yet): it can be read now.
  if (pending && !host && pending.tabId) host = await hostOfTab(pending.tabId);
  if (host) await setSite(host, true, pending.tabId);
  else await syncScripts();
});

// Host name of a web page's address, or "".
function hostOf(url) {
  try {
    const u = new URL(url || "");
    return /^https?:$/.test(u.protocol) ? u.hostname : "";
  } catch {
    return "";
  }
}

// Host name of a tab's web page, or "".
async function hostOfTab(tabId) {
  try {
    return hostOf((await chrome.tabs.get(tabId)).url);
  } catch {
    return "";
  }
}
chrome.permissions.onRemoved.addListener(() => syncScripts());
chrome.runtime.onInstalled.addListener(() => syncScripts());

// ---- Keyboard shortcut and context menu: turn the current site on or off ----
// Turning a site on needs access to all sites, which only a click in the popup can grant:
// without it, the popup opens.
async function toggleTab(tab, want) {
  const host = hostOf(tab && tab.url);
  if (host && ALWAYS && STREAMTAPE.test(host)) return;
  if (!host || !(await chrome.permissions.contains({ origins: ["<all_urls>"] }))) {
    await chrome.action.openPopup().catch(() => {});
    updateMenu();
    return;
  }
  await setSite(host, want ?? !(await siteIsOn(host)), tab.id);
}

chrome.commands?.onCommand.addListener(async (cmd, tab) => {
  if (cmd !== "toggle-site") return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  toggleTab(tab);
});

// The menu item's check mark follows the active tab's site.
async function updateMenu(tab) {
  if (!chrome.contextMenus) return;
  try {
    if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const host = hostOf(tab && tab.url);
    const st = !!host && ALWAYS && STREAMTAPE.test(host);
    await chrome.contextMenus.update("site", { checked: st || (!!host && (await siteIsOn(host))), enabled: !st });
  } catch {}
}
if (chrome.contextMenus) {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "site", type: "checkbox", title: "Fast video loading on this site", contexts: ["page", "frame", "video", "action"] }, () => {
      void chrome.runtime.lastError;
      updateMenu();
    });
  });
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "site") toggleTab(tab, info.checked);
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then(updateMenu, () => {}));
  chrome.tabs.onUpdated.addListener((id, ch, tab) => { if (ch.url && tab.active) updateMenu(tab); });
  chrome.windows.onFocusChanged.addListener(() => updateMenu());
}
