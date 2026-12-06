"""Native messaging host of the "Fast Video Loading" extension.

The extension sends {"start": true} when it wants the helper (stproxy.py) and finds it
not running. This starts it in the background (it exits by itself after 30 idle minutes)
and answers {"ok": true} once it answers on http://127.0.0.1:8765/ping.

Installed by install.ps1; the browser runs it through host.bat.
"""
import json
import os
import struct
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PROXY = os.path.join(os.path.dirname(HERE), "stproxy.py")
PING = "http://127.0.0.1:8765/ping"


def read():
    raw = sys.stdin.buffer.read(4)
    if len(raw) < 4:
        return None
    n = struct.unpack("<I", raw)[0]
    return json.loads(sys.stdin.buffer.read(n).decode("utf-8"))


def write(msg):
    data = json.dumps(msg).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def up():
    try:
        with urllib.request.urlopen(PING, timeout=1) as r:
            return r.read().startswith(b"stproxy")
    except Exception:
        return False


def start():
    exe = sys.executable
    w = os.path.join(os.path.dirname(exe), "pythonw.exe")
    if os.path.exists(w):
        exe = w
    args = [exe, PROXY, "--idle-exit", "1800"]
    if os.name == "nt":
        # Out of the browser's job object, so it keeps running when this host exits.
        base = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
        for flags in (base | 0x01000000, base):     # CREATE_BREAKAWAY_FROM_JOB, if allowed
            try:
                subprocess.Popen(args, creationflags=flags, close_fds=True, cwd=os.path.dirname(PROXY),
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return
            except OSError:
                continue
        raise OSError("could not start stproxy.py")
    subprocess.Popen(args, start_new_session=True, cwd=os.path.dirname(PROXY),
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main():
    msg = read()
    if msg is None:
        return
    try:
        if not up():
            if not os.path.exists(PROXY):
                raise FileNotFoundError(PROXY)
            start()
            for _ in range(25):
                if up():
                    break
                time.sleep(0.2)
        write({"ok": up()} if up() else {"ok": False, "error": "stproxy.py did not start"})
    except Exception as e:
        write({"ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
