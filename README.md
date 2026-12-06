# Fast Video Loading

A Chrome / Edge / Brave extension (Manifest V3) that makes slow videos buffer faster.

Some video servers send each connection only a little data per second, so a video buffers
slowly and stalls even on a fast internet connection. Fast Video Loading downloads such videos
over several connections at once, ahead of the play position, so they start sooner and stop
stalling.

- **Video files (MP4, WebM):** the page's player is replaced by the extension's own player,
  which loads the video ahead of the play position over several parallel range requests.
- **HLS and DASH streams:** each part of the stream loads over several connections, in playing
  order, and is ready before the player asks for it.
- Works only on the sites you turn on (and the players those sites embed).

Example: a test server limited to 200 KB/s per connection, a 45 s run of an MP4 video:

|                    | Without | With   |
|--------------------|---------|--------|
| First frame        | 2.0 s   | 2.6 s  |
| Stalls             | 8 (14 s)| 0      |
| Seconds played     | 28.4 s  | 42.1 s |

## Install

The extension is not in a web store yet. Load it unpacked:

1. Download this repository (Code > Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the `extension` folder.

## Use

1. Open a page whose video loads slowly.
2. Turn the extension on for that site: click the toolbar button, press **Alt+Shift+F**, or
   right-click the page and choose **Fast video loading on this site**. The first time, the
   browser asks for access to all sites: video players and files are often on other domains
   than the page. The page reloads.
3. Play the video. The toolbar popup shows live stats: speed, connections, how many seconds
   are loaded ahead.

Streamtape is always on in this (developer) build. See [Store build](#store-build) for the
version without it.

### Settings

Right-click the toolbar button > **Options**:

- **Connections per server**, separately for video files and for streams (HLS, DASH). By
  default the extension finds the best number for each server (6 for HTTP/1.1, more for
  HTTP/2 and HTTP/3 where it helps) and remembers it.
- **Load ahead**: how many seconds of video to load ahead of the play position.
- **Memory per video** (MB).
- **Skip videos up to** N seconds: short clips (previews, ads) are left alone.
- **Disk cache size**: parts of watched videos are kept, so seeking back or watching again
  does not load them twice. 0 turns it off.
- **Per site**: the sites you turned on, with how many videos and how much data loaded.
- **Helper app** (see below).

## How it works

- `extension/sw.js`, the service worker, does the downloading. A video is split into 512 KB
  chunks. Workers, up to the connection limit, pick the chunk nearest to a play position and
  load it with a range request. A run of nearby chunks shares one request.
- Chunks at the play position come first. When a chunk the player needs now has no free
  connection, the farthest prefetch is stopped to make room. A large chunk at the play
  position loads over two connections.
- When you press play, the start of the video begins loading even before the page's player has
  read the video's header, so the first frame comes sooner.
- `extension/content.js` finds the page's videos and swaps in `player.html`, which reads the
  video from the service worker.
- `extension/seg.js` runs in the page for HLS/DASH players (hls.js, dash.js, Video.js, …) and
  answers their segment requests from parts the service worker loaded in advance.
- When a server answers HTTP 429 or 503, the extension uses fewer connections for a while.
- The connection count is tuned while a video plays: it goes up while that makes loading
  faster.

## Helper app (optional, Windows)

`stproxy.py` is a small local proxy on `127.0.0.1:8765` that loads Streamtape videos with
parallel range requests. The extension can use it as a faster path for Streamtape. It needs
Python 3.

One-time setup, in PowerShell from this folder:

```powershell
powershell -ExecutionPolicy Bypass -File helper\install.ps1 -Id <extension id>
```

The extension id is on the Settings page and on the browser's extensions page. This registers
`helper/native_host.py` as a native messaging host for Chrome, Edge, Brave and Chromium, so the
extension can start the proxy when it needs it. The proxy stops by itself after 30 idle
minutes. Then turn on **Use the helper app** in Settings.

Remove it with `helper\uninstall.ps1`.

You can also run the proxy by hand:

```powershell
python stproxy.py --conns 16 --port 8765
```

`streamtape-fast.user.js` is a userscript (Tampermonkey, Violentmonkey) that plays Streamtape
videos through the running proxy, for browsers without the extension.

## Store build

```powershell
python build-store.py
```

This writes `store/build/extension/` (load it unpacked to try it) and
`store/build/fast-video-loading-<version>.zip` (to upload). The store version has only a
different manifest: no built-in Streamtape entry, no helper app, no `nativeMessaging`
permission. Every site, Streamtape included, is turned on from the toolbar button.

`store/LISTING.md` has the text for the store listing. `store/PRIVACY.md` is the privacy
policy.

## Limits

- It does not help when a server is already fast.
- It does not work on DRM-protected streams (YouTube, Netflix and similar) or live streams.
- More connections means more requests to the video's server. Use it only on sites whose terms
  allow it.

## Privacy

The extension collects and sends no data. It downloads only the videos the page itself plays,
from the same servers, with the same referrer. Settings, the site list and the disk cache stay
in the browser's storage for the extension. See [store/PRIVACY.md](store/PRIVACY.md).

## Files

| Path | What |
|---|---|
| `extension/` | The extension: load this folder unpacked |
| `helper/` | Native messaging host that starts `stproxy.py` (Windows) |
| `stproxy.py` | Local parallel-range proxy for Streamtape |
| `streamtape-fast.user.js` | Userscript that plays Streamtape through `stproxy.py` |
| `build-store.py` | Makes the web store package |
| `store/` | Store listing text and privacy policy |

## License

[MIT](LICENSE)
