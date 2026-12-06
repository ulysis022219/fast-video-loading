# Store listing – Fast Video Loading

Text for the Chrome Web Store developer dashboard. Edge Add-ons asks for the same fields.

## Package

`store/build/fast-video-loading-<version>.zip`, made by `python build-store.py`.

## Name

Fast Video Loading

## Summary (132 characters max; same as the manifest)

Slow videos buffer faster: video files and HLS/DASH streams load over several connections at once, on sites you turn on.

## Category

Tools

## Language

English

## Description

Some video servers send each connection only a little data per second, so a video buffers
slowly and stalls, even on a fast internet connection. Fast Video Loading downloads such
videos over several connections at once, so they buffer several times faster.

How to use it:
1. Open a page whose video loads slowly.
2. Click the toolbar button and turn the extension on for that site (or press Alt+Shift+F,
   or right-click the page). The page reloads.
3. Videos on that site, and the players it embeds, now load over parallel connections.

What it does:
- Plain video files (MP4, WebM): the page's player is replaced by the extension's own player,
  which loads the video ahead of the play position over several connections.
- HLS and DASH streams: each part of the stream loads over several connections, in playing
  order, and is ready before the player asks for it.
- Finds the best number of connections for each server (6 for HTTP/1.1, more for HTTP/2 and
  HTTP/3 servers where it helps), and remembers it.
- Slows down by itself when a server asks it to (HTTP 429/503).
- Seeking back plays from memory or the disk cache, without loading the same part twice.
- Live stats in the toolbar popup: speed, connections, how far ahead the video is loaded.

It does not help:
- Sites whose servers are already fast.
- YouTube, Netflix and other DRM-protected streams.
- Live streams.

Privacy: the extension collects and sends no data. It downloads only the videos the page
itself plays, from the same servers. Full policy: https://github.com/ulysis022219/fast-video-loading/blob/main/store/PRIVACY.md.

Note: more connections means more requests to the video's server. Use it only on sites whose
terms allow it.

## Privacy practices tab

**Single purpose:**
Make slow-loading videos buffer faster by downloading them over several parallel connections,
on the sites the user turns on.

**Permission justifications:**
- `storage`: keeps the list of sites the user turned on, the settings, per-site totals shown
  on the settings page, and a disk cache of video parts for seeking back.
- `scripting`: registers the extension's content scripts once the user turned a site on. The
  script that speeds up HLS/DASH players is registered only for those sites and the player
  domains they embed. The script that swaps in the extension's video player runs in all frames
  (players are often iframes from other domains), and does nothing unless the page, or a page
  embedding it, is a site the user turned on.
- `activeTab`: reads the current tab's site when the user clicks the toolbar button, to show
  and change whether the extension is on there.
- `declarativeNetRequestWithHostAccess`: sends the page's referrer with the extension's video
  requests, so video servers that check the referrer still answer.
- `contextMenus`: the right-click item "Fast video loading on this site".
- Host permission (optional `<all_urls>`): asked for when the user turns the extension on for a
  site. Video players and video files are often on other domains than the page (embedded
  players, CDNs), so access to one site is not enough. The extension acts only on sites the
  user turned on.

**Remote code:** No, I am not using remote code.

**Data usage:** tick nothing. The extension collects none of the listed data types.
Certify the three statements (no selling, no unrelated use, no creditworthiness use).

**Privacy policy URL:** where you publish `store/PRIVACY.md` (for example a GitHub Pages page,
or the file in a public GitHub repository).

## Images to make

- Icon 128×128: `extension/icons/icon128.png` (already in the package).
- At least 1 screenshot, 1280×800 or 640×400: for example the popup with live stats next to a
  playing video, and the settings page.
- Small promo tile 440×280 (optional).

## Do not mention

- Streamtape, or any file host or pirated-content site.
- "Download videos": the extension does not save videos; it speeds up playback.
