// Toolbar popup: turns fast loading on or off for the current tab's site, and shows live
// loading stats (speed, connections, buffer) of the video in the tab.
// Always on for Streamtape only in the full version (its manifest injects content.js there).
const ALWAYS = (chrome.runtime.getManifest().content_scripts || []).length > 0;
const STREAMTAPE = /(^|\.)(streamtape\.(com|to|net|xyz|cc|site)|strtape\.(cloud|tech)|streamta\.pe|strcloud\.link|scloud\.online|stape\.fun|shavetape\.cash)$/;
const $ = (id) => document.getElementById(id);

// Inline icons (24x24 stroke paths).
const ICONS = {
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  check: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  conns: '<path d="M3 7h13M3 12h18M3 17h13"/><path d="m13 4 3 3-3 3M18 9l3 3-3 3M13 14l3 3-3 3"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  down: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
  ahead: '<path d="m13 19 9-7-9-7zM2 19l9-7-9-7z"/>',
  play: '<path d="m6 4 14 8-14 8z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  wait: '<path d="M21 12a9 9 0 1 1-6.2-8.6"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  server: '<rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><path d="M6 7h.01M6 17h.01"/>',
  chip: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 9h6v6H9zM9 1v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3"/>',
  disk: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5M3 12c0 1.7 4 3 9 3s9-1.3 9-3"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
  save: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/>',
  film: '<rect x="2" y="2" width="20" height="20" rx="2.5"/><path d="M7 2v20M17 2v20M2 12h20M2 7h5M2 17h5M17 17h5M17 7h5"/>',
};
const icon = (name) => `<svg class="i" viewBox="0 0 24 24">${ICONS[name]}</svg>`;

// Line under the site name: info (default), "check" (on) or "alert" (problem).
function note(text, kind = "info") {
  const n = $("note");
  n.className = kind === "alert" ? "warn" : kind === "check" ? "ok" : "";
  n.innerHTML = icon(kind) + "<span></span>";
  n.lastChild.textContent = text;
}

// ---- Live stats of the video playing in this tab (or other tabs), refreshed every second ----
const MB = (b) => (b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0);
const rate = (b) => (b / 1048576).toFixed(2);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const clock = (t) => {
  t = Math.floor(t || 0);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};
// status -> [label, color, pulsing dot]
const STATES = {
  connecting: ["Connecting", "--amber", true],
  loading: ["Loading", "--blue", true],
  buffering: ["Buffering", "--amber", true],
  buffered: ["Buffered", "--green", false],
  prefetching: ["Prefetching", "--cyan", true],
  saving: ["Saving to disk", "--indigo", true],
  idle: ["Idle", "--gray", false],
  failed: ["Failed", "--red", false],
};
const PLAYER = {
  playing: ["play", "Playing"],
  waiting: ["wait", "Waiting for data"],
  paused: ["pause", "Paused"],
  ended: ["stop", "Ended"],
  error: ["alert", "Player error"],
};

// Download speed of the last 60 s (one sample a second) per video, drawn as a sparkline.
const history = new Map();
function sparkline(key, speed) {
  const h = history.get(key) || [];
  h.push(speed);
  if (h.length > 60) h.shift();
  history.set(key, h);
  const W = 296, H = 44, step = W / 59, top = Math.max(...h, 0.2 * 1048576) * 1.25;
  const pts = h.map((v, i) => [W - (h.length - 1 - i) * step, H - 3 - (v / top) * (H - 8)]);
  if (pts.length === 1) pts.unshift([pts[0][0] - step, pts[0][1]]);
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <defs>
      <linearGradient id="fill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#06b6d4" stop-opacity=".35"/><stop offset="1" stop-color="#06b6d4" stop-opacity="0"/></linearGradient>
      <linearGradient id="stroke" x1="0" x2="1"><stop offset="0" stop-color="#6366f1"/><stop offset="1" stop-color="#06b6d4"/></linearGradient>
    </defs>
    <line x1="0" x2="${W}" y1="${H - 0.5}" y2="${H - 0.5}" stroke="var(--line)" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>
    <polygon points="${pts[0][0].toFixed(1)},${H} ${line} ${W},${H}" fill="url(#fill)"/>
    <polyline points="${line}" fill="none" stroke="url(#stroke)" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

function card(v) {
  const p = v.player;
  const status = p && p.state === "waiting" && v.status !== "failed" ? "buffering" : v.status;
  const [label, color, pulse] = STATES[status] || [status, "--gray", false];
  const top = Math.max(...v.conns.map((c) => c.speed), 1);
  const bars = Array.from({ length: v.maxConns }, (_, i) => {
    const c = v.conns[i];
    return c
      ? `<div title="${rate(c.speed)} MB/s, ${v.hls ? "part " + (c.seg + 1) : `bytes ${c.from}-${c.to - 1}`}" style="height:${Math.max(18, (c.speed / top) * 100)}%"></div>`
      : `<div class="free" title="not in use"></div>`;
  }).join("");
  // HLS: the stream is many parts; progress is the part playing, prefetch is in seconds.
  const done = v.hls ? (v.segs ? Math.min(100, ((v.head + 1) / v.segs) * 100) : 0) : v.size ? Math.min(100, (v.fetched / v.size) * 100) : 0;
  const ahead = Math.min(100, v.hls ? (v.aheadSecs / v.aheadSecMax) * 100 : (v.ahead / v.aheadMax) * 100);
  const saved = v.size ? Math.min(100, (v.onDisk / v.size) * 100) : 0;
  const proto = { "http/1.1": "HTTP/1.1", h2: "HTTP/2", h3: "HTTP/3" }[v.proto] || v.proto;
  // "Load whole video": downloads the rest to the disk cache, so it plays without waiting.
  const whole = v.hls ? "" : v.complete
    ? `<div class="whole done">${icon("check")}<span>Whole video on disk</span></div>`
    : v.whole
      ? `<div class="whole">${icon("save")}<span>Loading whole video… ${saved.toFixed(0)}%</span><button data-whole="${esc(v.key)}" data-on="0">Stop</button></div>`
      : `<div class="whole"><button data-whole="${esc(v.key)}" data-on="1"${v.diskOK ? "" : ` disabled title="Larger than the disk cache (Settings)"`}>${icon("save")}Load whole video</button>${saved ? `<span class="sub">${saved.toFixed(0)}% on disk</span>` : ""}</div>`;
  const [pIcon, pText] = p ? PLAYER[p.state] || ["play", p.state] : [];
  return `<section class="card">
    <div class="head">
      <span class="pill${pulse ? " pulse" : ""}" style="--c: var(${color})">${label}</span>
      <span class="name" title="${esc(v.name)}">${esc(v.name)}</span>
    </div>
    <div class="speed"><b>${rate(v.speed)}</b><span>MB/s</span></div>
    <div class="sub">peak ${rate(v.peak)} · average ${rate(v.average)} MB/s</div>
    ${sparkline(v.key, v.speed)}
    <div class="tiles">
      <div class="tile" style="--tc: var(--blue)">
        <div class="k">${icon("conns")}Parallel</div>
        <div class="val">${v.conns.length} <small>/ ${v.maxConns} connections</small></div>
        <div class="conns">${bars}</div>
      </div>
      <div class="tile" style="--tc: var(--green)">
        <div class="k">${icon("clock")}Ready to play</div>
        <div class="val">${p ? `${Math.floor(p.ahead)} <small>s</small>` : "–"}</div>
        <div class="bar"><div style="width:${p ? Math.min(100, (p.ahead / aheadSec) * 100) : 0}%"></div></div>
      </div>
      <div class="tile" style="--tc: var(--indigo)">
        <div class="k">${icon("down")}Downloaded</div>
        <div class="val">${MB(v.fetched)} <small>${v.hls ? `MB · part ${v.head + 1} / ${v.segs}` : `/ ${v.size ? MB(v.size) : "?"} MB`}</small></div>
        <div class="bar"><div style="width:${done}%"></div></div>
      </div>
      <div class="tile" style="--tc: var(--cyan)">
        <div class="k">${icon("ahead")}Prefetched</div>
        <div class="val">${v.hls ? `${Math.floor(v.aheadSecs)} <small>s · ${MB(v.ahead)} MB</small>` : `${MB(v.ahead)} <small>/ ${MB(v.aheadMax)} MB</small>`}</div>
        <div class="bar"><div style="width:${ahead}%"></div></div>
      </div>
    </div>
    ${whole}
    ${p ? `<div class="play">${icon(pIcon)}<span>${pText}</span><span class="sub">${clock(p.t)}${p.d ? " / " + clock(p.d) : ""}</span></div>` : ""}
    <div class="foot">
      <span title="Video server">${icon("server")}${esc(v.host)}${proto ? " · " + esc(proto) : ""}</span>
      ${v.helper ? `<span title="Fetched through the helper app">${icon("bolt")}helper</span>` : ""}
      <span title="Cached in the extension">${icon("chip")}${MB(v.cached)} MB in memory</span>
      ${v.onDisk ? `<span title="Kept on disk">${icon("disk")}${MB(v.onDisk)} MB on disk</span>` : ""}
      ${v.pruned ? `<span title="Slow connections restarted">${v.pruned} slow restarted</span>` : ""}
      ${v.fails ? `<span class="bad">${icon("alert")}${v.fails} failed requests</span>` : ""}
    </div>
    ${v.error ? `<div class="err">${icon("alert")}<span>${esc(v.error)}</span></div>` : ""}
  </section>`;
}

// ---- Videos found on the page (in every frame), and why one is not sped up ----
// Runs in the page. Must not use anything from this file.
// deep: also look into the frames this one can reach (same origin, about:blank, srcdoc),
// for when the frames cannot be asked one by one.
function findVideos(deep) {
  const out = [];
  const shadow = (el) => (chrome.dom?.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : el.shadowRoot);
  const walk = (root) => {
    root.querySelectorAll("video").forEach((v) => out.push(v));
    for (const el of root.querySelectorAll("*")) {
      let sr = null;
      try { sr = shadow(el); } catch {}
      if (sr) walk(sr);
      if (deep && el.localName === "iframe") {
        let doc = null;
        try { doc = el.contentDocument; } catch {}
        if (doc) walk(doc);
      }
    }
  };
  walk(document);
  const res = performance.getEntriesByType("resource").map((e) => e.name);
  const hls = res.some((n) => /\.m3u8(\?|$)/i.test(n) || /\.ts(\?|$)/i.test(n));
  const dash = res.some((n) => /\.mpd(\?|$)/i.test(n) || /\.m4s(\?|$)/i.test(n));
  // seg.js (HLS speed-up) is in this frame, and is working on a stream.
  const seg = !!document.documentElement.dataset.fvSeg;
  const segOn = document.documentElement.dataset.fvHls === "on";
  return out.map((v) => {
    // currentSrc keeps the old URL after a player removed the source.
    const src = v.networkState === 0 && v.dataset.fastVideo !== "1" ? "" : v.currentSrc || v.getAttribute("src") || v.querySelector("source[src]")?.src || "";
    const r = v.getBoundingClientRect();
    let kind = "none";
    if (v.dataset.fastVideo === "1") kind = "taken";
    else if (v.dataset.fastVideo === "failed") kind = "failed";
    else if (/^(blob|mediasource):/.test(src) || v.srcObject) kind = hls || segOn ? "hls" : dash ? "dash" : "mse";
    else if (/\.m3u8(\?|$)/i.test(src)) kind = "hls";
    else if (/\.mpd(\?|$)/i.test(src)) kind = "dash";
    else if (/^https?:/.test(src)) kind = "file";
    return {
      kind, src: kind === "file" ? src : "", frame: location.hostname || "embedded frame",
      w: Math.round(r.width), h: Math.round(r.height), duration: v.duration || 0,
      paused: v.paused, ready: v.readyState, loop: v.loop && v.muted, seg, segOn,
    };
  });
}

// A call that does not answer in time counts as failed.
const timeout = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), ms))]);
// Asking every frame never answers in some browsers (Brave, on a page holding our player
// frame): after one such call, ask only the top frame, which also looks into the frames it
// can reach.
let allFramesHang = false;
async function scanPage(tabId) {
  const run = (allFrames) => timeout(chrome.scripting.executeScript({ target: { tabId, allFrames }, func: findVideos, args: [!allFrames] }), 1500);
  let res;
  try {
    if (allFramesHang) throw new Error("skip");
    res = await run(true);
  } catch (e) {
    if (e.message === "timeout") allFramesHang = true;
    try { res = await run(false); } catch { return null; }   // no access to some frames
  }
  return res.flatMap((r) => r.result || []);
}

// Why a video file is (not) sped up.
function verdict(v, siteOn) {
  if (v.kind === "taken") return ["check", "Sped up"];
  if (v.kind === "failed") return ["alert", "Server refused parallel loading: page player kept"];
  // HLS (many small files): seg.js loads the next ones in parallel. It runs in the sites
  // turned on and in player frames found there, from the page load after they were found.
  if (v.kind === "hls") {
    if (v.segOn) return ["check", "HLS stream: next parts load in parallel"];
    if (!siteOn) return ["info", "HLS stream: turn the switch on to speed it up"];
    if (!v.seg) return ["info", "HLS stream: reload the page once to speed it up"];
    return ["info", "HLS stream: press play (reload the page if this stays)"];
  }
  if (v.kind === "dash") return ["alert", "DASH stream: cannot be sped up"];
  if (v.kind === "mse") {
    if (!siteOn) return ["info", "Streamed by the page's script: turn the switch on to try (HLS players can be sped up)"];
    if (!v.seg) return ["info", "Streamed by the page's script: reload the page once to check it"];
    return ["alert", "Streamed by the page's script, not as HLS: cannot be sped up"];
  }
  if (v.kind === "none") return ["info", "No source yet: press play"];
  if (!siteOn) return ["info", "Video file: turn the switch on to speed it up"];
  if (v.loop) return ["info", "Muted looping clip: skipped"];
  if (v.w < 160 || v.h < 90) return ["info", "Too small: skipped"];
  if (v.ready >= 1 && v.duration <= cutoff) return ["info", `${cutoff} seconds or shorter (ad or preview): skipped`];
  if (v.paused) return ["info", "Video file: speeds up when it plays"];
  return ["info", "Video file: taking over…"];
}

let cutoff = 30;                  // settings (options page)
let aheadSec = 120;
let found = null;                 // last scanPage() result
let scanned = false;              // a scan has finished
let siteOn = false;
function detected() {
  if (!scanned) return `<section class="card empty">${icon("film")}<div>Looking for videos…</div></section>`;
  if (!found || !found.length) {
    return `<section class="card empty">${icon("film")}<div>No video found on this page</div>`
      + `<div class="sub">Start the video, then open this again.</div></section>`;
  }
  const rows = found.slice(0, 5).map((v) => {
    const [ic, text] = verdict(v, siteOn);
    const what = v.kind === "file" ? decodeURIComponent(v.src.split("?")[0].split("/").pop() || v.src) : "";
    return `<div class="found ${ic}">${icon(ic)}<div><div>${esc(text)}</div>`
      + `<div class="sub">${esc(what ? what + " · " : "")}${v.w}×${v.h}${v.duration && v.duration !== Infinity ? " · " + clock(v.duration) : ""} · ${esc(v.frame)}</div></div></div>`;
  }).join("");
  return `<section class="card"><div class="head"><span class="pill" style="--c: var(--indigo)">Found ${found.length} video${found.length > 1 ? "s" : ""}</span></div>${rows}</section>`;
}

// One line for a video playing in another tab.
const mini = (v) => `<section class="card mini">${icon("film")}<span class="name" title="${esc(v.name)}">${esc(v.name || v.host)}</span>`
  + `<b>${rate(v.speed)} MB/s</b><span class="sub">${v.conns.length}/${v.maxConns}</span></section>`;

// Data loaded and time saved on this site so far.
function totalsLine(t) {
  const el = $("totals");
  if (!t || !(t.bytes > 0)) {
    el.hidden = true;
    return;
  }
  const mins = t.saved / 60;
  const saved = mins >= 90 ? (mins / 60).toFixed(1) + " h" : mins >= 1 ? Math.round(mins) + " min" : Math.round(t.saved) + " s";
  el.hidden = false;
  el.textContent = `${t.videos} video${t.videos === 1 ? "" : "s"} · ${(t.bytes / 1073741824 >= 1 ? (t.bytes / 1073741824).toFixed(1) + " GB" : MB(t.bytes) + " MB")} loaded · about ${saved} of waiting saved`;
}

// Updates `from` in place to match `to`: only what changed is touched, so the browser
// redraws little, and bars keep their elements (their CSS transitions play).
function morph(from, to) {
  const olds = [...from.childNodes], news = [...to.childNodes];
  news.forEach((n, i) => {
    const o = olds[i];
    if (!o) from.append(n);
    else if (o.nodeType !== n.nodeType || o.nodeName !== n.nodeName) o.replaceWith(n);
    else if (n.nodeType !== 1) {
      if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue;
    } else if (!o.isEqualNode(n)) {
      for (const a of [...o.attributes]) if (!n.hasAttribute(a.name)) o.removeAttribute(a.name);
      for (const a of n.attributes) if (o.getAttribute(a.name) !== a.value) o.setAttribute(a.name, a.value);
      morph(o, n);
    }
  });
  for (let i = news.length; i < olds.length; i++) olds[i].remove();
}

let pressed = false;              // a button is held: re-rendering would lose the click
let pageHost = "";
let watchHost = () => {};          // tells sw.js the page's host once known
let shown = "";                   // HTML last drawn
let hasCard = false;              // the tab's video is shown (no page scan needed)
async function showStats(tabId) {
  if (pressed) return;
  let r;
  try {
    r = await chrome.runtime.sendMessage({ stats: true, tabId, host: pageHost });
  } catch {
    return;
  }
  render(r);
}

// Draws the stats sent by sw.js (asked for, or pushed every second over the port).
function render(r) {
  if (!r || pressed) return;
  totalsLine(r.totals);
  hasCard = !!r.tab;
  const html = (r.tab ? card(r.tab) : detected())
    + (r.others.length ? `<h4>Other tabs</h4>` + r.others.map(mini).join("") : "");
  if (html === shown) return;
  shown = html;
  const t = document.createElement("template");
  t.innerHTML = html;
  morph($("stats"), t.content);
}

(async () => {
  $("ver").textContent = `v${chrome.runtime.getManifest().version} · parallel range loading`;
  $("gear").onclick = () => chrome.runtime.openOptionsPage();
  const { settings } = await chrome.storage.local.get("settings");
  if (settings && settings.cutoff >= 0) cutoff = Number(settings.cutoff);
  if (settings && settings.aheadSec > 0) aheadSec = Number(settings.aheadSec);
  const box = $("stats");
  box.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) pressed = true; });
  addEventListener("pointerup", () => setTimeout(() => { pressed = false; }, 50));
  box.addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-whole]");
    if (!b) return;
    b.disabled = true;
    const r = await chrome.runtime.sendMessage({ whole: b.dataset.whole, on: b.dataset.on === "1" }).catch((err) => String(err));
    pressed = false;
    if (r !== true) note(String(r), "alert");
    showStats(tab.id);
  });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    $("site").textContent = "This page";
    note("No tab to work on.");
    return;
  }
  // The site and its switch come first: scanning the page can be slow.
  let scanning = false;
  const rescan = async () => {
    if (scanning || hasCard) return;
    scanning = true;
    found = await scanPage(tab.id);
    scanned = true;
    scanning = false;
  };
  rescan().then(() => showStats(tab.id));
  // sw.js pushes the stats every second while this port is open. If the worker restarts,
  // the port closes: connect again (and ask once meanwhile).
  let port = null;
  const connect = () => {
    try {
      port = chrome.runtime.connect({ name: "popup" });
    } catch {
      port = null;
      return;
    }
    port.onMessage.addListener(render);
    port.onDisconnect.addListener(() => { port = null; });
    port.postMessage({ tabId: tab.id, host: pageHost });
  };
  connect();
  watchHost = () => port && port.postMessage({ tabId: tab.id, host: pageHost });
  setInterval(() => {
    if (port) return;
    showStats(tab.id);
    connect();
  }, 1000);
  setInterval(rescan, 2000);
  const hostOf = (url) => {
    try {
      const u = new URL(url || "");
      return /^https?:$/.test(u.protocol) ? u.hostname : "";
    } catch {
      return "";
    }
  };
  let host = hostOf(tab.url);
  pageHost = host;
  watchHost();
  // No address: the browser did not give this popup access to the tab (it does when the
  // toolbar button is clicked, not always when the popup is opened another way). With
  // access to all sites the address is always there, so then it is not a web page.
  const unknown = !tab.url && !(await chrome.permissions.contains({ origins: ["<all_urls>"] }));
  $("site").textContent = host || (unknown ? "This site" : "This page");
  if (!host && !unknown) {
    note("Only works on web pages.");
    return;
  }
  const sw = $("toggle");
  $("switchBox").hidden = false;
  if (ALWAYS && STREAMTAPE.test(host)) {
    siteOn = true;
    sw.checked = true;
    sw.disabled = true;
    note("Always on for Streamtape.", "check");
    return;
  }
  const { sites = [] } = await chrome.storage.local.get("sites");
  const bare = (h) => h.replace(/^www\./, "");
  const on = !!host && sites.some((s) => bare(s) === bare(host) || host.endsWith("." + bare(s)));
  siteOn = on;
  sw.checked = on;
  if (on) note("On: videos on this site (and players it embeds) load over parallel connections.", "check");
  else note("Off. Turn on for sites whose videos load slowly (video files and HLS streams). Does not help YouTube, Netflix or live streams. The page reloads.");

  sw.onchange = async () => {
    if (on) {
      await chrome.runtime.sendMessage({ disable: host, tabId: tab.id });
      window.close();
      return;
    }
    // The extension needs to read video files from whichever server hosts them, so it asks
    // for access to all sites once. Which sites it runs on is still up to this switch.
    // The request must come first (directly from the click).
    const asked = chrome.permissions.request({ origins: ["<all_urls>"] });
    chrome.storage.local.set({ pending: { host, tabId: tab.id } });   // no host: the worker reads it
    if (await asked) {
      // The address can be read now that the extension has access.
      if (!host) host = hostOf((await chrome.tabs.get(tab.id).catch(() => ({}))).url);
      if (!host) {
        chrome.storage.local.set({ pending: null });
        sw.checked = false;
        $("site").textContent = "This page";
        note("Only works on web pages.");
        return;
      }
      await chrome.runtime.sendMessage({ enable: host, tabId: tab.id });
      window.close();
    } else {
      sw.checked = false;
      note("Needs access to sites to fetch the videos. Nothing was changed.", "alert");
    }
  };
})();
