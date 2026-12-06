"""Builds the Chrome Web Store / Edge Add-ons version of the extension.

    python build-store.py

Writes store/build/extension/ (load it unpacked to try it) and
store/build/fast-video-loading-<version>.zip (upload this).

The store version differs from extension/ only in its manifest:
- No built-in Streamtape entry (host permissions, content script): Streamtape is a site
  like any other, turned on from the toolbar button. The code checks the manifest for this.
- No helper app (stproxy.py): no nativeMessaging permission, no access to 127.0.0.1:8765.
  The settings page hides the helper section.
- A description without Streamtape.
"""
import json, os, shutil, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "extension")
OUT = os.path.join(HERE, "store", "build")
EXT = os.path.join(OUT, "extension")

DESCRIPTION = ("Slow videos buffer faster: video files and HLS/DASH streams load over several "
               "connections at once, on sites you turn on.")
assert len(DESCRIPTION) <= 132, len(DESCRIPTION)    # the store's limit

m = json.load(open(os.path.join(SRC, "manifest.json"), encoding="utf-8"))
m["description"] = DESCRIPTION
m.pop("content_scripts", None)
m.pop("host_permissions", None)
opt = [p for p in m.get("optional_permissions", []) if p != "nativeMessaging"]
if opt:
    m["optional_permissions"] = opt
else:
    m.pop("optional_permissions", None)
assert m["optional_host_permissions"] == ["<all_urls>"]

shutil.rmtree(OUT, ignore_errors=True)
shutil.copytree(SRC, EXT, ignore=shutil.ignore_patterns("*.md", ".*"))
with open(os.path.join(EXT, "manifest.json"), "w", encoding="utf-8") as f:
    json.dump(m, f, indent=2, ensure_ascii=False)
    f.write("\n")

# Nothing in the package may still name the helper's or Streamtape's permissions.
text = json.dumps(m)
assert "streamtape" not in text.lower() and "8765" not in text and "nativeMessaging" not in text

zpath = os.path.join(OUT, f"fast-video-loading-{m['version']}.zip")
with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(EXT):
        for name in sorted(files):
            full = os.path.join(root, name)
            z.write(full, os.path.relpath(full, EXT).replace(os.sep, "/"))
print(f"{zpath} ({os.path.getsize(zpath) // 1024} KB)")
