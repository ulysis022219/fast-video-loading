// ==UserScript==
// @name         Streamtape fast loading (via local stproxy)
// @namespace    local.stproxy
// @version      1.0
// @description  Plays Streamtape videos through stproxy.py on 127.0.0.1:8765, which loads them over many parallel connections. Falls back to the normal source if the proxy is not running.
// @match        *://streamtape.com/*
// @match        *://*.streamtape.com/*
// @match        *://streamtape.to/*
// @match        *://streamtape.net/*
// @match        *://streamtape.xyz/*
// @match        *://streamtape.cc/*
// @match        *://streamtape.site/*
// @match        *://strtape.cloud/*
// @match        *://strtape.tech/*
// @match        *://streamta.pe/*
// @match        *://strcloud.link/*
// @match        *://scloud.online/*
// @match        *://stape.fun/*
// @match        *://shavetape.cash/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  "use strict";
  const PROXY = "http://127.0.0.1:8765";

  const m = location.pathname.match(/^\/(?:v|e)\/([A-Za-z0-9]+)/);
  if (!m) return;
  const proxied = `${PROXY}/stream/${m[1]}.mp4`;
  let failed = false;

  function hook(video) {
    if (video.dataset.stproxy) return;
    video.dataset.stproxy = "1";
    let original = null;

    function swap() {
      if (failed) return;
      const src = video.getAttribute("src") || "";
      if (!src || src.startsWith(PROXY)) return;
      if (!/get_video|tapecontent|\.mp4/.test(src)) return;
      original = src;
      const t = video.currentTime;
      const wasPlaying = !video.paused;
      video.src = proxied;
      if (t) video.currentTime = t;
      if (wasPlaying) video.play().catch(() => {});
      console.log("[stproxy] playing via", proxied);
    }

    // Proxy not running (or blocked): go back to Streamtape's own source.
    video.addEventListener("error", () => {
      if (failed || !original || !(video.currentSrc || "").startsWith(PROXY)) return;
      failed = true;
      console.warn("[stproxy] proxy unavailable, using original source");
      const t = video.currentTime;
      video.src = original;
      if (t) video.currentTime = t;
    });

    // The player sets/changes src after load: catch every change.
    new MutationObserver(swap).observe(video, { attributes: true, attributeFilter: ["src"] });
    swap();
  }

  function scan() {
    document.querySelectorAll("video").forEach(hook);
  }
  new MutationObserver(scan).observe(document, { childList: true, subtree: true });
  scan();
})();
