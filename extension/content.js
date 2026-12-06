// Replaces a page's video player with the extension's player (player.html), whose video
// requests are served by sw.js from parallel range fetches.
// Streamtape: always (in the full version), as soon as its video appears. Other sites: only
// those turned on in the toolbar popup (or pages embedded in them), and only once a video
// starts playing.
(() => {
  "use strict";
  if (window.__fastVideo) return;              // injected twice (Streamtape + site list)
  window.__fastVideo = true;
  const PLAYER = chrome.runtime.getURL("player.html");
  const STREAMTAPE = /(^|\.)(streamtape\.(com|to|net|xyz|cc|site)|strtape\.(cloud|tech)|streamta\.pe|strcloud\.link|scloud\.online|stape\.fun|shavetape\.cash)$/;
  // Origin of this page; about:blank and srcdoc frames (used by many players) inherit their
  // parent's.
  const ORIGIN = /^https?:$/.test(location.protocol) ? location.origin : self.origin !== "null" ? self.origin : "";
  const HOST = (() => { try { return new URL(ORIGIN).hostname; } catch { return ""; } })();
  const streamtape = STREAMTAPE.test(HOST);
  // The full version's manifest injects this script on Streamtape: always on there. The
  // store version (build-store.py) has no such entry and treats Streamtape like any site.
  const always = streamtape && (chrome.runtime.getManifest().content_scripts || []).length > 0;

  // Plain video file URL of a <video>, or "" (streams built in the page via blob: URLs,
  // HLS/DASH playlists and the like cannot be helped).
  function fileUrl(video) {
    // currentSrc keeps the old URL after a player removed the source (JW Player does).
    if (video.networkState === HTMLMediaElement.NETWORK_EMPTY) return "";
    const source = video.querySelector("source[src]");
    if (!video.currentSrc && !video.getAttribute("src") && source && /mpegurl|dash/i.test(source.type)) return "";
    return toFileUrl(video.currentSrc || video.getAttribute("src") || source?.getAttribute("src") || "");
  }

  function toFileUrl(raw) {
    let u;
    try {
      u = new URL(raw, document.baseURI);
    } catch {
      return "";
    }
    if (!/^https?:$/.test(u.protocol) || /\.(m3u8|mpd)(\?|$)/i.test(u.pathname)) return "";
    if (streamtape && !/get_video/.test(u.href)) return "";
    return u.href;
  }

  // Referer the browser would send with the page's own request for the video.
  function referer(src) {
    if (!ORIGIN) return "";
    return new URL(src).origin === ORIGIN && /^https?:$/.test(location.protocol) ? location.href.split("#")[0] : ORIGIN + "/";
  }

  // Element to cover with our player: the largest ancestor that is about the video's size
  // (it usually also holds the page's own controls), or the video's parent.
  function playerBox(video) {
    const plyr = video.closest(".plyr");
    if (plyr) return plyr;
    const r = video.getBoundingClientRect();
    const area = Math.max(1, r.width * r.height);
    let box = video.parentElement || video.getRootNode().host;
    for (let e = box; e && e !== document.body && e !== document.documentElement; e = e.parentElement) {
      const b = e.getBoundingClientRect();
      if (b.width * b.height > area * 1.5) break;
      box = e;
    }
    return box;
  }

  function attach(video, src) {
    video.dataset.fastVideo = "1";
    const time = video.currentTime || 0;
    const sources = [...video.querySelectorAll("source")];
    let failed = false;
    let current = src;
    let gone = 0;

    // Stop the page's own (slow) download and keep it stopped if its player sets the source
    // again. A different video set by the page goes to our player on Streamtape; elsewhere
    // the page gets its player back (it may be an ad, which the page's player must play and
    // see end) and the new video is considered like any other.
    const stop = () => {
      if (failed) return;
      if (!video.isConnected) {               // the page removed the video (or its player)
        release();
        return;
      }
      // The URLs the page now gives the element: its src, or else its <source> children.
      const attr = video.getAttribute("src");
      const listed = (attr ? [attr] : [...video.querySelectorAll("source[src]")].map((e) => e.getAttribute("src"))).map(toFileUrl);
      if (listed.length && !listed.includes(current)) {
        if (!streamtape) {
          release();
          return;
        }
        if (listed[0]) {
          current = listed[0];
          frame.src = PLAYER + "#" + new URLSearchParams({ u: current, r: referer(current) });
        }
      }
      if (!video.getAttribute("src") && !video.querySelector("source")) return;
      video.pause();
      video.removeAttribute("src");
      video.querySelectorAll("source").forEach((s) => s.remove());
      video.load();
    };

    const box = playerBox(video);
    if (getComputedStyle(box).position === "static") box.style.position = "relative";
    const frame = document.createElement("iframe");
    frame.src = PLAYER + "#" + new URLSearchParams({ u: src, r: referer(src), t: time.toFixed(2) });
    frame.allow = "autoplay; fullscreen; picture-in-picture";
    frame.allowFullscreen = true;
    Object.assign(frame.style, {
      position: "absolute", inset: "0", width: "100%", height: "100%", border: "0", margin: "0",
      zIndex: "2147483647", background: "#000", visibility: "visible",
    });
    const watcher = new MutationObserver(stop);
    const hidden = box.style.visibility;
    stop();
    watcher.observe(video, { attributes: true, attributeFilter: ["src"], childList: true });
    box.style.visibility = "hidden";
    box.appendChild(frame);
    gone = setInterval(() => { if (!video.isConnected) stop(); }, 1000);
    chrome.runtime.sendMessage({ active: true }).catch(() => {});

    // The page set another video: remove our player and leave the element to the page.
    function release() {
      failed = true;
      clearInterval(gone);
      watcher.disconnect();
      window.removeEventListener("message", onMessage);
      frame.remove();
      box.style.visibility = hidden;
      delete video.dataset.fastVideo;
      // The page may go back to the sources it gave the element (e.g. after an ad).
      if (sources.length && !video.querySelector("source")) video.append(...sources);
    }

    // Player could not load the video: give the page its own player back.
    function onMessage(e) {
      if (e.source !== frame.contentWindow || !e.data || e.data.stfast !== "failed") return;
      release();
      video.dataset.fastVideo = "failed";      // do not take it over again
      if (sources.length && current === src) video.append(...sources);
      else video.src = current;
      const t = Number(e.data.time) || 0;
      video.addEventListener("loadedmetadata", () => {
        if (t > 0) video.currentTime = t;
        video.play().catch(() => {});
      }, { once: true });
      video.load();
    }
    window.addEventListener("message", onMessage);
  }

  let cutoff = 30;                             // s: shorter videos are left alone (Settings)
  const warmed = new Set();                    // video URLs sw.js was asked to start loading

  function consider(video, playing) {
    if (!(video instanceof HTMLVideoElement) || video.dataset.fastVideo || !video.isConnected) return;
    const src = fileUrl(video);
    if (!src) return;
    if (!streamtape) {
      // Other sites: only when the video starts playing, and not small or looping
      // background clips, nor clips of `cutoff` s or less (ads, previews; set in Settings).
      // The length is known once the page's player has loaded the metadata
      // ("loadedmetadata" checks again).
      if (!playing) return;
      const r = video.getBoundingClientRect();
      if (r.width < 160 || r.height < 90 || (video.loop && video.muted)) return;
      if (video.readyState < 1) {
        // Meanwhile sw.js starts loading the file's first chunks and its index, so our
        // player starts right away if the video is taken over. It stops after a few seconds
        // if not (a short clip): about 1 MB.
        if (!warmed.has(src)) {
          warmed.add(src);
          chrome.runtime.sendMessage({ warm: src, r: referer(src) }).catch(() => {});
        }
        return;
      }
      if (!(video.duration > cutoff) || video.duration === Infinity) return;
    }
    attach(video, src);
  }

  // Every <video>, including ones inside (open or closed) shadow roots, whose media events
  // do not reach the document. Players often size the video only after it starts, so it
  // is checked again a moment later.
  const hooked = new WeakSet();
  function hook(video) {
    if (hooked.has(video)) return;
    hooked.add(video);
    const check = () => {
      consider(video, !video.paused);
      setTimeout(() => consider(video, !video.paused), 1500);
      streamPlayer(video);
    };
    for (const e of ["play", "playing", "loadedmetadata"]) video.addEventListener(e, check);
    consider(video, !video.paused);
  }

  // A player that builds its stream in the page (MediaSource, a blob: URL; HLS players do)
  // is sped up by seg.js, which sw.js only puts in the sites turned on and the player hosts
  // they embed. A player frame from another host is reported once: seg.js runs there from
  // the next page load.
  let reported = false;
  function streamPlayer(video) {
    if (reported || streamtape || !HOST || !/^blob:/.test(video.currentSrc || video.src)) return;
    if (document.documentElement.dataset.fvSeg) return;
    reported = true;
    chrome.runtime.sendMessage({ player: HOST }).catch(() => {});
  }

  // Elements that can hold a shadow root besides custom elements.
  const CAN_SHADOW = new Set(["article", "aside", "blockquote", "div", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
  const shadowOf = (el) => (chrome.dom?.openOrClosedShadowRoot ? chrome.dom.openOrClosedShadowRoot(el) : el.shadowRoot);
  const observed = new WeakSet();
  // New videos are hooked straight from the mutation records. The full walk for shadow
  // roots (every element of the page) runs at most every FULL ms.
  const FULL = 2500;
  let timer = 0, lastFull = -FULL;
  const later = () => { if (!timer) timer = setTimeout(scanAll, Math.max(300, FULL - (performance.now() - lastFull))); };
  function changed(records) {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.localName === "video") hook(n);
        else if (n.firstElementChild) for (const v of n.getElementsByTagName("video")) hook(v);
      }
    }
    later();
  }
  function scan(root) {
    if (!observed.has(root)) {
      observed.add(root);
      new MutationObserver(changed).observe(root, { childList: true, subtree: true });
    }
    root.querySelectorAll("video").forEach(hook);
    for (const el of root.querySelectorAll("*")) {
      const sr = el.shadowRoot || (el.localName.includes("-") || CAN_SHADOW.has(el.localName) ? shadowOf(el) : null);
      if (sr) scan(sr);
    }
  }
  function scanAll() {
    timer = 0;
    lastFull = performance.now();
    scan(document);
  }

  function start(settings, tuned) {
    document.addEventListener("play", (e) => e.target instanceof HTMLVideoElement && hook(e.target), true);
    scanAll();
    if (streamtape) return;
    // Turn seg.js on in this frame (it runs in the page, so only events reach it). `tuned`:
    // connections per server found best before (seg.js starts from them).
    const s = { aheadSec: 120, memoryMB: 128, conns: 0, quality: "smooth", ...settings };
    const detail = JSON.stringify({ aheadSec: s.aheadSec, memoryMB: s.memoryMB, conns: s.conns, quality: s.quality, tuned: tuned || {} });
    document.documentElement.dataset.fvOn = detail;
    document.dispatchEvent(new CustomEvent("fastvideo:on", { detail }));
    document.addEventListener("fastvideo:hls", (e) => {
      try {
        chrome.runtime.sendMessage({ hls: JSON.parse(e.detail) }).catch(() => {});
      } catch {}
    });
    // The popup is open: seg.js sends its stats every second for a few seconds.
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.fvWatch) document.dispatchEvent(new CustomEvent("fastvideo:watch"));
    });
  }

  if (always) {
    start();
    return;
  }
  // Is this page, or a page embedding it, one of the sites the user turned on? A site also
  // covers its subdomains, and "www." does not matter.
  const bare = (h) => h.replace(/^www\./, "");
  const hosts = [HOST];
  for (const o of location.ancestorOrigins || []) {
    try {
      hosts.push(new URL(o).hostname);
    } catch {}
  }
  chrome.storage.local.get(["sites", "settings", "tuned"]).then(({ sites = [], settings, tuned }) => {
    if (settings && settings.cutoff >= 0) cutoff = Number(settings.cutoff);
    const on = hosts.some((h) => h && sites.some((s) => bare(h) === bare(s) || h.endsWith("." + bare(s))));
    if (on) start(settings, tuned);
  });
})();
