// Settings page: loading options, disk cache, helper app, and per-site totals.
// Settings are stored as one object ("settings"); sw.js and content.js read it.
const $ = (id) => document.getElementById(id);
const DEFAULTS = { cutoff: 30, conns: 0, quality: "smooth", aheadSec: 120, memoryMB: 128, diskMB: 1024, helper: false };
const NUMBERS = ["cutoff", "aheadSec", "memoryMB", "diskMB"];
const MB = 1048576;
const size = (b) => (b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : Math.round(b / MB) + " MB");

let S = { ...DEFAULTS };
let savedTimer = 0;

async function save() {
  const next = { ...S };
  next.conns = Number($("conns").value);
  next.quality = $("quality").value === "high" ? "high" : "smooth";
  for (const k of NUMBERS) {
    const el = $(k);
    let v = Math.round(Number(el.value));
    if (!Number.isFinite(v)) v = DEFAULTS[k];
    v = Math.min(Number(el.max), Math.max(Number(el.min), v));
    el.value = v;
    next[k] = v;
  }
  next.helper = $("helper").checked;
  S = next;
  await chrome.storage.local.set({ settings: S });
  $("saved").classList.add("show");
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => $("saved").classList.remove("show"), 1200);
  showDisk();
}

async function showDisk() {
  const r = await chrome.runtime.sendMessage({ diskInfo: true }).catch(() => null);
  $("disk").textContent = !r
    ? ""
    : !(S.diskMB > 0)
      ? "Off."
      : `${size(r.bytes)} of ${size(r.limit)} used by ${r.videos} video${r.videos === 1 ? "" : "s"}.`;
}

// The helper is started through native messaging, which needs a permission and a one-time
// install of the helper on this computer.
async function showHelper() {
  const on = $("helper").checked;
  $("helperBox").hidden = !on;
  if (!on) return;
  $("install").textContent = `powershell -ExecutionPolicy Bypass -File helper\\install.ps1 -Id ${chrome.runtime.id}`;
  $("helperState").className = "muted";
  $("helperState").textContent = "Checking…";
  const r = await chrome.runtime.sendMessage({ helperCheck: true }).catch((e) => ({ up: false, error: String(e) }));
  $("helperState").className = r.up ? "ok" : "bad";
  $("helperState").textContent = r.up ? "The helper is running." : "Not running: " + (r.error || "unknown error");
}

async function showTotals() {
  const { totals = {} } = await chrome.storage.local.get("totals");
  const rows = Object.entries(totals).sort((a, b) => b[1].bytes - a[1].bytes);
  const body = $("totals");
  body.textContent = "";
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="5" class="muted">Nothing loaded yet.</td></tr>`;
    return;
  }
  for (const [site, t] of rows) {
    const tr = document.createElement("tr");
    const mins = t.saved / 60;
    const cells = [
      site,
      String(t.videos),
      size(t.bytes),
      mins >= 90 ? (mins / 60).toFixed(1) + " h" : mins >= 1 ? Math.round(mins) + " min" : Math.round(t.saved) + " s",
      t.last ? new Date(t.last).toLocaleDateString() : "",
    ];
    cells.forEach((c, i) => {
      const td = document.createElement("td");
      td.textContent = c;
      if (i > 0 && i < 4) td.className = "n";
      tr.append(td);
    });
    body.append(tr);
  }
}

(async () => {
  for (let n = 1; n <= 16; n++) $("conns").append(new Option(String(n), String(n)));
  const { settings } = await chrome.storage.local.get("settings");
  S = { ...DEFAULTS, ...settings };
  $("conns").value = String(S.conns);
  $("quality").value = S.quality;
  for (const k of NUMBERS) $(k).value = S[k];
  $("helper").checked = !!S.helper && !!chrome.runtime.sendNativeMessage;

  // The store version (build-store.py) ships without the helper (no nativeMessaging).
  if (!(chrome.runtime.getManifest().optional_permissions || []).includes("nativeMessaging")) $("helperSection").hidden = true;

  for (const k of ["conns", "quality", ...NUMBERS]) $(k).addEventListener("change", save);
  $("helper").addEventListener("change", async () => {
    // The permission request must come straight from the click.
    if ($("helper").checked && !(await chrome.permissions.request({ permissions: ["nativeMessaging"] }).catch(() => false))) {
      $("helper").checked = false;
      return;
    }
    await save();
    showHelper();
  });
  $("helperCheck").onclick = showHelper;
  $("clearDisk").onclick = async () => {
    await chrome.runtime.sendMessage({ clearDisk: true });
    showDisk();
  };
  $("resetTotals").onclick = async () => {
    await chrome.storage.local.set({ totals: {} });
    showTotals();
  };

  // Brave lists _execute_action first, so look the command up by name.
  const cmd = (await chrome.commands.getAll().catch(() => [])).find((c) => c.name === "toggle-site");
  $("shortcut").innerHTML = cmd && cmd.shortcut ? cmd.shortcut.split("+").map((k) => `<kbd>${k}</kbd>`).join("+") : "A keyboard shortcut (none set)";
  $("shortcutsPage").textContent = /Edg\//.test(navigator.userAgent) ? "edge://extensions/shortcuts" : "chrome://extensions/shortcuts";

  showDisk();
  showHelper();
  showTotals();
  setInterval(showDisk, 3000);
  chrome.storage.onChanged.addListener((ch) => { if (ch.totals) showTotals(); });
})();
