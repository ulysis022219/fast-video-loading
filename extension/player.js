// Plays the video from "stream?u=<original url>", which sw.js (the extension's service
// worker) answers with data fetched over several parallel connections.
// Hash: u=<video url>&r=<referer>&t=<start time>, or just the encoded video url.
(() => {
  const video = document.querySelector("video");
  const stream = () => {
    const h = location.hash.slice(1);
    const p = h.startsWith("u=") ? new URLSearchParams(h) : new URLSearchParams({ u: decodeURIComponent(h) });
    const u = p.get("u") || "";
    if (!/^https?:\/\//.test(u)) return null;
    const q = new URLSearchParams({ u });
    if (p.get("r")) q.set("r", p.get("r"));
    return { url: "stream?" + q, src: u, t: Number(p.get("t")) || 0 };
  };

  // Chrome stops an idle extension service worker after ~30 s, which would lose its cache.
  // Any request to it counts as activity.
  // Its reply says when it was started: a different one means it was restarted.
  const ping = () => fetch("ping").then((r) => r.text()).catch(() => "");
  let boot = "";
  ping().then((b) => { boot = b; });
  setInterval(() => ping().then((b) => { if (b) boot = b; }), 20000);

  // Tells the worker which video this tab plays and how playback goes (toolbar badge and
  // popup stats).
  let watched = 0;
  const watch = () => {
    if (!cur) return;
    watched = Date.now();
    const now = video.currentTime;
    let ahead = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= now + 0.5 && video.buffered.end(i) > now) ahead = video.buffered.end(i) - now;
    }
    const state = video.error ? "error" : video.ended ? "ended" : video.paused ? "paused"
      : video.readyState < 3 ? "waiting" : "playing";
    chrome.runtime.sendMessage({ watch: cur.src, player: { t: now, d: video.duration || 0, ahead, state } }).catch(() => {});
  };
  setInterval(watch, 2000);
  for (const e of ["waiting", "playing", "pause", "ended"]) video.addEventListener(e, watch);
  // Timers are throttled in background tabs; media events are not.
  for (const e of ["timeupdate", "progress"]) {
    video.addEventListener(e, () => { if (Date.now() - watched > 2000) watch(); });
  }

  let cur = null;
  let target = 0;                  // where playback should be once the video has loaded
  let lastData = Date.now();       // last time data arrived (or the player was content)
  function load(at, play) {
    cur = stream();
    if (!cur) return;
    target = at;
    lastData = Date.now();
    video.src = cur.url;
    watch();
    if (at > 0) video.addEventListener("loadedmetadata", () => { video.currentTime = target; }, { once: true });
    if (play) video.play().catch(() => {});
  }
  const position = () => (video.readyState >= 1 ? video.currentTime : target);

  // On an error (e.g. the service worker was restarted mid-response), reload the stream
  // at the same position (at most once a minute). If that fails too, hand the page its own
  // player back.
  let lastRetry = 0;
  video.addEventListener("error", () => {
    if (!cur) return;
    if (Date.now() - lastRetry > 60000) {
      lastRetry = Date.now();
      load(position(), !video.paused || video.autoplay);
      return;
    }
    parent.postMessage({ stfast: "failed", time: position() }, "*");
  });

  // A request can also hang without an error (seen when the service worker restarts while
  // the player sends it). Waiting for data for 3 s: reload at once if the worker was
  // restarted. No data for 10 s while it should be loading: reload anyway.
  for (const e of ["progress", "loadeddata", "canplay", "playing", "seeked"]) {
    video.addEventListener(e, () => { lastData = Date.now(); });
  }
  let checking = false;
  setInterval(() => {
    const busy = video.readyState < 3 && (!video.paused || video.readyState < 1) && video.networkState === 2;
    if (!cur || !busy) {
      lastData = Date.now();
      return;
    }
    const quiet = Date.now() - lastData;
    if (quiet > 10000) {
      load(position(), true);
    } else if (quiet > 3000 && !checking) {
      checking = true;
      ping().then((b) => {
        checking = false;
        if (b && boot && b !== boot) {
          boot = b;
          load(position(), true);
        }
      });
    }
  }, 1000);

  // The page switched to another video.
  window.addEventListener("hashchange", () => {
    lastRetry = 0;
    load(stream()?.t || 0, true);
  });

  video.autoplay = true;
  load(stream()?.t || 0, true);
})();
