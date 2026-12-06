"""Streamtape parallel-range proxy.

Streamtape throttles each HTTP connection (~0.2 MB/s). This proxy fetches the
video in small chunks over many connections at once and serves it to the
browser from localhost, with Range/seek support.

Also the helper of the "Fast Video Loading" extension: GET /p?u=<video url>&r=<referer>
with a Range header returns that range like the server would, but loads it over several
connections at once (browsers allow only 6 per HTTP/1.1 server). The extension starts it
through a native messaging host (helper/native_host.py, installed by helper/install.ps1).

Usage:
    python stproxy.py [--conns 16] [--port 8765] [--per 4] [--idle-exit SECONDS]
Then either:
  - open http://127.0.0.1:8765/ and paste any streamtape link, or
  - take any streamtape link and replace the domain with 127.0.0.1:8765, e.g.
    https://streamtape.com/v/K4MD6dyK4ZF09BK/x -> http://127.0.0.1:8765/v/K4MD6dyK4ZF09BK/x
"""
import argparse
import http.client
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
import urllib.error
import urllib.request
from collections import OrderedDict
from urllib.parse import urlsplit, parse_qs
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36"
CHUNK = 512 * 1024          # bytes per range request
AHEAD = 64                  # chunks to prefetch ahead of each play position (~32 MB)
MAX_CACHE = 600             # chunks kept in memory (~300 MB)
HEDGE_AFTER = 2.0           # seconds before a stalled near-playhead chunk gets a duplicate fetch
HEDGE_RANGE = 4             # only chunks this close to the playhead get duplicates


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def resolve(vid):
    """Return (cdn_url, size, filename) for a streamtape video id."""
    page_url = f"https://streamtape.com/v/{vid}/"
    req = urllib.request.Request(page_url, headers={"User-Agent": UA})
    html = urllib.request.urlopen(req, timeout=30).read().decode("utf8", "replace")
    m = re.search(r"norobotlink'\)\.innerHTML = '([^']*)'\s*\+\s*\('([^']*)'\)((?:\.substring\(\d+\))+)", html)
    if not m:
        raise SystemExit("Could not find video link on page (deleted or page format changed).")
    skip = sum(int(n) for n in re.findall(r"\d+", m.group(3)))
    get_video = "https:" + m.group(1) + m.group(2)[skip:] + "&stream=1"
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(get_video, method="HEAD",
                                 headers={"User-Agent": UA, "Referer": "https://streamtape.com/"})
    try:
        r = opener.open(req, timeout=30)
        cdn = get_video
    except urllib.error.HTTPError as e:
        if e.code not in (301, 302, 303, 307, 308):
            raise
        cdn = e.headers["Location"]
    r = urllib.request.urlopen(urllib.request.Request(cdn, method="HEAD", headers={"User-Agent": UA}), timeout=30)
    size = int(r.headers["Content-Length"])
    t = re.search(r'<meta name="og:title" content="([^"]*)"', html)
    name = t.group(1) if t else vid
    return cdn, size, name


class Fetcher:
    """Pool of worker threads that fill a chunk cache, nearest-to-playhead first."""

    def __init__(self, vid, conns):
        self.vid = vid
        self.closed = False
        self.last_used = time.time()
        self.cdn, self.size, self.name = resolve(vid)
        self.nchunks = (self.size + CHUNK - 1) // CHUNK
        self.cache = OrderedDict()          # idx -> bytes
        self.inflight = {}                  # idx -> [start times of active fetches]
        self.heads = {}                     # handler id -> current chunk idx
        self.cv = threading.Condition()
        self.bytes_fetched = 0
        self.t0 = time.time()
        self.local = threading.local()     # per-worker keep-alive connection
        for _ in range(conns):
            threading.Thread(target=self._worker, daemon=True).start()

    # ---- scheduling ----
    def _pick(self):
        """Nearest chunk to any playhead that is neither cached nor being fetched.
        A chunk right at the playhead whose only fetch is stalled gets a second fetch."""
        best = None
        now = time.time()
        for h in self.heads.values():
            for i in range(h, min(h + AHEAD, self.nchunks)):
                if i in self.cache:
                    continue
                d = i - h
                if best is not None and d >= best[0]:
                    break
                fl = self.inflight.get(i)
                if not fl or (d < HEDGE_RANGE and len(fl) == 1 and now - fl[0] > HEDGE_AFTER):
                    best = (d, i)
                    break
        return None if best is None else best[1]

    def _wanted(self, idx):
        if idx in self.cache:
            return False
        if not self.heads:
            return True
        return any(h <= idx < h + AHEAD for h in self.heads.values())

    def _worker(self):
        while True:
            with self.cv:
                idx = self._pick()
                while idx is None and not self.closed:
                    self.cv.wait(timeout=0.5)
                    idx = self._pick()
                if self.closed:
                    return
                t = time.time()
                self.inflight.setdefault(idx, []).append(t)
            data = self._fetch(idx)
            with self.cv:
                fl = self.inflight.get(idx, [])
                if t in fl:
                    fl.remove(t)
                if not fl:
                    self.inflight.pop(idx, None)
                if data is not None and idx not in self.cache:
                    self.cache[idx] = data
                    self.bytes_fetched += len(data)
                    self._evict()
                self.cv.notify_all()

    def _evict(self):
        keep = set()
        for h in self.heads.values():
            keep.update(range(h, h + AHEAD))
        for idx in list(self.cache):
            if len(self.cache) <= MAX_CACHE:
                break
            if idx not in keep:
                del self.cache[idx]

    def _conn(self):
        u = urlsplit(self.cdn)
        c = getattr(self.local, "conn", None)
        if c is None or getattr(self.local, "host", None) != u.netloc:
            if c is not None:
                c.close()
            cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
            c = self.local.conn = cls(u.netloc, timeout=20)
            self.local.host = u.netloc
        return c, u.path + ("?" + u.query if u.query else "")

    def _drop_conn(self):
        c = getattr(self.local, "conn", None)
        if c is not None:
            c.close()
        self.local.conn = None

    def _fetch(self, idx):
        start = idx * CHUNK
        end = min(start + CHUNK, self.size) - 1
        for attempt in range(5):
            try:
                c, path = self._conn()
                c.request("GET", path, headers={"User-Agent": UA, "Range": f"bytes={start}-{end}"})
                r = c.getresponse()
                if r.status in (403, 404, 410):     # link expired: get a fresh one
                    self._drop_conn()
                    try:
                        self.cdn = resolve(self.vid)[0]
                    except Exception:
                        pass
                    raise IOError(r.status)
                if r.status != 206:
                    self._drop_conn()
                    raise IOError(r.status)
                buf = bytearray()
                while True:
                    with self.cv:
                        if self.closed or not self._wanted(idx):
                            self._drop_conn()   # seeked away, or a duplicate fetch won
                            return None
                    piece = r.read(32768)
                    if not piece:
                        break
                    buf += piece
                if len(buf) == end - start + 1:
                    return bytes(buf)
                self._drop_conn()
            except Exception:
                self._drop_conn()
            time.sleep(0.5 + attempt)
        return None

    # ---- consumer API ----
    def close(self):
        with self.cv:
            self.closed = True
            self.cache.clear()
            self.cv.notify_all()

    def get(self, idx, hid):
        self.last_used = time.time()
        with self.cv:
            self.heads[hid] = idx
            self.cv.notify_all()
            while idx not in self.cache:
                self.cv.wait(timeout=1)
            self.cache.move_to_end(idx)
            return self.cache[idx]

    def release(self, hid):
        with self.cv:
            self.heads.pop(hid, None)

    def rate(self):
        return self.bytes_fetched / max(time.time() - self.t0, 0.001) / 1048576


# ---- /p: one range request from the extension, loaded over several connections ----
PIECE = 512 * 1024          # bytes per upstream request
FIRST = 128 * 1024          # first piece smaller: the player gets data sooner
pool = ThreadPoolExecutor(max_workers=48)
conns = threading.local()   # per pool thread: netloc -> keep-alive connection
last_activity = time.time()


class Upstream(Exception):
    """Server answered with something other than the range (status, headers, body)."""

    def __init__(self, status, headers, body):
        super().__init__(status)
        self.status, self.headers, self.body = status, headers, body


def _conn(netloc, scheme):
    d = getattr(conns, "d", None)
    if d is None:
        d = conns.d = {}
    c = d.get((scheme, netloc))
    if c is None:
        cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
        c = d[(scheme, netloc)] = cls(netloc, timeout=20)
    return c


def _drop(netloc, scheme):
    d = getattr(conns, "d", {})
    c = d.pop((scheme, netloc), None)
    if c is not None:
        c.close()


def fetch_piece(url, ref, start, end, cancel):
    """Bytes start..end of url, or raises. Returns (data, total size)."""
    for attempt in range(4):
        if cancel.is_set():
            return None, 0
        u = urlsplit(url)
        try:
            c = _conn(u.netloc, u.scheme)
            headers = {"User-Agent": UA, "Range": f"bytes={start}-{end}", "Accept-Encoding": "identity"}
            if ref:
                headers["Referer"] = ref
            c.request("GET", u.path + ("?" + u.query if u.query else ""), headers=headers)
            r = c.getresponse()
            if r.status in (301, 302, 303, 307, 308) and r.getheader("Location"):
                r.read()
                url = urllib.request.urljoin(url, r.getheader("Location"))
                continue
            cr = r.getheader("Content-Range") or ""
            m = re.match(r"bytes (\d+)-(\d+)/(\d+)", cr)
            if r.status != 206 or not m or int(m.group(1)) != start or int(m.group(2)) != end:
                body = r.read(65536)
                _drop(u.netloc, u.scheme)
                raise Upstream(r.status, [(k, v) for k, v in r.getheaders() if k.lower() in ("content-type",)], body)
            buf = bytearray()
            while len(buf) < end - start + 1:
                if cancel.is_set():
                    _drop(u.netloc, u.scheme)
                    return None, 0
                piece = r.read(65536)
                if not piece:
                    break
                buf += piece
            if len(buf) == end - start + 1:
                return bytes(buf), int(m.group(3))
            _drop(u.netloc, u.scheme)
        except Upstream:
            raise
        except Exception:
            _drop(u.netloc, u.scheme)
        time.sleep(0.3 * (attempt + 1))
    raise IOError("piece failed")


class Registry:
    """One Fetcher per video id; keeps the most recent few, closes the rest."""

    def __init__(self, conns, keep=3):
        self.conns, self.keep = conns, keep
        self.items = {}
        self.lock = threading.Lock()

    def get(self, vid):
        with self.lock:
            f = self.items.get(vid)
            if f is None:
                f = self.items[vid] = Fetcher(vid, self.conns)
                print(f"\n{f.name}: {f.size / 1048576:.1f} MB")
                for old in sorted(self.items.values(), key=lambda x: x.last_used)[:-self.keep]:
                    if not old.heads:
                        old.close()
                        del self.items[old.vid]
            f.last_used = time.time()
            return f


HOME = """<!doctype html><meta charset=utf-8><title>Streamtape fast player</title>
<body style="font:16px sans-serif;background:#111;color:#eee;padding:40px">
<h2>Paste a streamtape link</h2>
<form onsubmit="var m=this.u.value.match(/\\/(?:v|e)\\/([A-Za-z0-9]+)/);if(m)location='/v/'+m[1]+'/';else alert('No video id in that link');return false">
<input name=u size=70 autofocus style="font-size:16px;padding:6px"> <button>Play</button></form>"""

PAGE = """<!doctype html><meta charset=utf-8><title>{name}</title>
<body style="margin:0;background:#000">
<video src="/stream/{vid}.mp4" controls autoplay style="width:100vw;height:100vh"></video>"""


def make_handler(reg):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def end_headers(self):
            # The extension's worker calls from its own origin.
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Range")
            self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            super().end_headers()

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            global last_activity
            last_activity = time.time()
            if self.path == "/ping":
                return self._text("stproxy 1")
            if self.path.startswith("/p?"):
                return self._proxy()
            if self.path in ("/", "/index.html"):
                return self._html(HOME)
            m = re.match(r"/(?:v|e)/([A-Za-z0-9]+)", self.path)
            if m:
                try:
                    f = reg.get(m.group(1))
                except Exception as e:
                    return self._html(f"<body style='font:16px sans-serif'>Could not load video: {e}", 502)
                return self._html(PAGE.format(name=f.name, vid=f.vid))
            m = re.match(r"/stream/([A-Za-z0-9]+)\.mp4", self.path)
            if not m:
                return self.send_error(404)
            try:
                f = reg.get(m.group(1))
            except Exception:
                return self.send_error(502)
            start, end = 0, f.size - 1
            m = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
            if m:
                if m.group(1):
                    start = int(m.group(1))
                    if m.group(2):
                        end = min(int(m.group(2)), f.size - 1)
                elif m.group(2):
                    start = max(f.size - int(m.group(2)), 0)
                self.send_response(206)
                self.send_header("Content-Range", f"bytes {start}-{end}/{f.size}")
            else:
                self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            self.end_headers()
            hid = object()
            pos = start
            try:
                while pos <= end:
                    idx = pos // CHUNK
                    data = f.get(idx, hid)
                    off = pos - idx * CHUNK
                    piece = data[off: off + (end - pos + 1)]
                    self.wfile.write(piece)
                    pos += len(piece)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            finally:
                f.release(hid)

        def _text(self, text, code=200):
            body = text.encode()
            self.send_response(code)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _proxy(self):
            """GET /p?u=&r= with Range bytes=a-b: the range, fetched as pieces over up to
            `per` connections at once and written in order."""
            q = parse_qs(self.path[3:])
            url = (q.get("u") or [""])[0]
            ref = (q.get("r") or [""])[0]
            m = re.match(r"bytes=(\d+)-(\d+)$", self.headers.get("Range", "").strip())
            if not re.match(r"https?://", url) or not m:
                return self._text("need u= and Range: bytes=a-b", 400)
            start, end = int(m.group(1)), int(m.group(2))
            if end < start:
                return self._text("bad range", 416)
            pieces = []
            a = start
            while a <= end:
                b = min(a + (FIRST if a == start else PIECE) - 1, end)
                pieces.append((a, b))
                a = b + 1
            cancel = threading.Event()
            futs = {}

            def submit(i):
                if i < len(pieces) and i not in futs:
                    futs[i] = pool.submit(fetch_piece, url, ref, pieces[i][0], pieces[i][1], cancel)

            for i in range(reg.per):
                submit(i)
            try:
                try:
                    data, total = futs[0].result()
                except Upstream as e:
                    self.send_response(e.status)
                    for k, v in e.headers:
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(e.body)))
                    self.end_headers()
                    self.wfile.write(e.body)
                    return
                except Exception as e:
                    return self._text(f"upstream failed: {e}", 502)
                self.send_response(206)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
                self.send_header("Content-Length", str(end - start + 1))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                for i in range(len(pieces)):
                    if i:
                        data, _ = futs[i].result()
                    del futs[i]
                    submit(i + reg.per)
                    if data is None:
                        raise IOError("cancelled")
                    self.wfile.write(data)
            except Exception:
                # Client went away or a piece failed after the headers: drop the connection
                # (the extension sees a short read and asks again).
                self.close_connection = True
            finally:
                cancel.set()
                for f in futs.values():
                    f.cancel()

        def _html(self, text, code=200):
            body = text.encode()
            self.send_response(code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--conns", type=int, default=16)
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--per", type=int, default=4, help="connections per extension request (/p)")
    ap.add_argument("--idle-exit", type=float, default=0, help="exit after this many seconds without requests")
    a = ap.parse_args()
    reg = Registry(a.conns)
    reg.per = max(1, a.per)
    print(f"Open http://127.0.0.1:{a.port}/  ({a.conns} connections per video)")
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(reg))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        while True:
            time.sleep(5)
            if a.idle_exit and time.time() - last_activity > a.idle_exit:
                os._exit(0)
            for f in list(reg.items.values()):
                if f.heads:
                    print(f"\r{f.name[:40]}: {f.rate():.2f} MB/s avg, cached {len(f.cache) * CHUNK / 1048576:.0f} MB   ", end="", flush=True)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
