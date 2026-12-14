"use strict";
// Record (or add a file) -> your Mac transcribes it with Whisper -> copy it into your notes assistant -> keep the notes.
const API = "/lectern/api";
const CHUNK = 8 * 1024 * 1024;
const app = document.getElementById("app");
const pill = document.getElementById("recpill");
const STATUS = { uploading: "Uploading", queued: "Waiting for Mac", transcribing: "Transcribing", done: "Done", error: "Error" };
const PHASE = { downloading: "Mac is downloading the recording", preparing: "Preparing audio", transcribing: "Transcribing", uploading: "Sending the transcript" };
const NOTES_PROMPT = `Below is an automatic transcript of a lecture (Whisper). Turn it into coherent study notes:
- structure them by topic with headings, not by time,
- explain the key terms, definitions, formulas and examples the lecturer gives,
- keep the timestamps [HH:MM:SS] next to the main topics so I can jump back to them,
- finish with a summary of the most important points,
- the transcript contains errors: mark unclear or garbled passages with [?] and do not add anything from your own knowledge.

`;

let timer = null;
let upload = null;   // upload in progress
let pending = null;  // a recording from the phone waiting to be sent {file, recId, dur}

// ---------- helpers ----------
function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}
// One icon set (24px grid, 1.8px rounded strokes) instead of shapes drawn in CSS.
const SVGNS = "http://www.w3.org/2000/svg";
const ICONS = {
  menu: [["path", { d: "M4 7h16M4 12h16M4 17h16" }]],
  search: [["circle", { cx: 11, cy: 11, r: 6.5 }], ["path", { d: "M16 16l4.5 4.5" }]],
  back: [["path", { d: "M14.5 5.5L8 12l6.5 6.5" }]],
  next: [["path", { d: "M9.5 5.5L16 12l-6.5 6.5" }]],
  trash: [["path", { d: "M4.5 7h15M9.5 7V4.8h5V7M6.5 7l1 12.2a1.6 1.6 0 0 0 1.6 1.3h5.8a1.6 1.6 0 0 0 1.6-1.3l1-12.2M10 11v6M14 11v6" }]],
  plus: [["path", { d: "M12 5v14M5 12h14" }]],
  more: [["circle", { cx: 5.5, cy: 12, r: 1.4 }], ["circle", { cx: 12, cy: 12, r: 1.4 }], ["circle", { cx: 18.5, cy: 12, r: 1.4 }]],
  pencil: [["path", { d: "M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17v3zM14.5 7.5l3 3" }]],
  undo: [["path", { d: "M9 7L4.5 11.5 9 16" }], ["path", { d: "M4.8 11.5H14a5.5 5.5 0 0 1 0 11h-2" }]],
  wave: [["path", { d: "M3 12h2M7 8v8M11 5v14M15 9v6M19 11v2M21 12h0" }]],
  flag: [["path", { d: "M6 21V4M6 4.6c4-2 6 2 10 0v8.6c-4 2-6-2-10 0" }]],
  pause: [["rect", { x: 6.5, y: 5, width: 3.6, height: 14, rx: 1.2 }], ["rect", { x: 13.9, y: 5, width: 3.6, height: 14, rx: 1.2 }]],
  play: [["path", { d: "M8 5.6v12.8a.8.8 0 0 0 1.2.7l10-6.4a.8.8 0 0 0 0-1.4l-10-6.4A.8.8 0 0 0 8 5.6z" }]],
  stop: [["rect", { x: 6, y: 6, width: 12, height: 12, rx: 2.6 }]],
  back15: [["path", { d: "M4.5 12a7.5 7.5 0 1 0 2.2-5.3" }], ["path", { d: "M4.2 3.8v3.6h3.6" }], ["path", { d: "M10 10v5M13 10h2.6l-.3 2.1c1.6-.4 2.4.4 2.4 1.4s-.9 1.6-1.9 1.6c-.6 0-1.1-.2-1.5-.6" }]],
  fwd15: [["path", { d: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3" }], ["path", { d: "M19.8 3.8v3.6h-3.6" }], ["path", { d: "M8 10v5M11 10h2.6l-.3 2.1c1.6-.4 2.4.4 2.4 1.4s-.9 1.6-1.9 1.6c-.6 0-1.1-.2-1.5-.6" }]],
  doc: [["path", { d: "M7 3.5h6.8L18.5 8v11a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z" }], ["path", { d: "M13.5 3.7V8.2h4.6M8.8 12.5h6.4M8.8 16h4.4" }]],
  notes: [["path", { d: "M7 3.5h10A1.5 1.5 0 0 1 18.5 5v14a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z" }], ["path", { d: "M8.8 8.5h6.4M8.8 12h6.4M8.8 15.5h3.8" }]],
};
function icon(name, cls = "") {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", `ic ${cls}`.trim());
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of ICONS[name] || []) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    svg.append(n);
  }
  return svg;
}
// Every subject gets its own colour (from its name), so lectures can be told apart at a glance.
const SUBJECT_COLORS = ["#79c0ff", "#c3a6ff", "#f59bb8", "#6fd9cf", "#ffb088", "#b7d97a"];
function subjectColor(name) {
  if (!name) return null;
  let h = 0;
  for (const c of name.toLowerCase()) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return SUBJECT_COLORS[h % SUBJECT_COLORS.length];
}
function tint(node, subject) {
  const c = subjectColor(subject);
  if (c) node.style.setProperty("--c", c);
  return node;
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, { cache: "no-store", ...opts, headers: { "X-Lectern": "1", ...(opts.headers || {}) } });
  if (r.status === 204) return null;
  const ct = r.headers.get("content-type") || "";
  const body = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok) {
    const e = new Error((body && body.error) || `Server returned ${r.status}`);
    e.status = r.status; e.body = body;
    throw e;
  }
  return body;
}
function toast(msg, ms = 2800) {
  const t = document.getElementById("toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("on"), ms);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, "0");
function mb(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + " MB" : Math.max(1, Math.round(b / 1e3)) + " KB"; }
function dur(s) { return !s ? "" : s < 60 ? Math.round(s) + " s" : Math.round(s / 60) + " min"; }
function clock(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600);
  return h ? `${h}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}
function ago(sec) {
  if (sec < 90) return "just now";
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
  return `${Math.round(sec / 86400)} days ago`;
}
function shortDate(d) {
  const [y, m, dd] = (d || "").split("-").map(Number);
  return y ? new Date(y, m - 1, dd).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
}
function isoDay(ms) { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
function titleOf(j) {  // a human title: never a file name with its extension
  if (j.title) return j.title;
  const f = (j.filename || "").replace(/\.[a-z0-9]{2,5}$/i, "");
  const t = f.match(/(\d{1,2})[.:](\d{2})$/);  // "Recording 2026-12-13 15.32", older "Nahrávka 13. 12. 14.20"
  if (/^(Recording|Nahr\u00e1vka)\b/.test(f) && t) return `Recording ${t[1].padStart(2, "0")}:${t[2]}`;
  return f || j.subject || "Lecture";
}
function timeOf(j) { return j.created ? new Date(j.created * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""; }
function statusText(j) {
  if (j.status === "transcribing") return PHASE[j.phase] || STATUS.transcribing;
  if (j.status === "uploading") return j.live ? "Recording" : `Sent ${Math.floor((100 * j.received) / j.size)}%`;
  return STATUS[j.status] || j.status;
}
let vtReady = null;  // resolves the page transition once the new screen has drawn
function render(...nodes) {
  app.replaceChildren(...nodes.filter((n) => n != null && n !== false));
  if (vtReady) { const done = vtReady; vtReady = null; done(); }
}
// Tactile presses: a control sinks the moment it's touched and springs back when released. A quick tap on a phone
// still shows the whole press (CSS :active alone is too brief there).
const PRESSABLE = ".fchip, .day-head, .btn, .round, .knob, .key-btn, .chip, .subj-chip, .subj-key, .card, .dock-item, .add-btn, #fab, .tabs button, .menu a, .seek, .result > a, .hit";
document.addEventListener("pointerdown", (e) => {
  const n = e.target.closest && e.target.closest(PRESSABLE);
  if (!n || n.disabled) return;
  n.classList.add("is-pressed");
  const since = performance.now();
  const up = () => {
    setTimeout(() => n.classList.remove("is-pressed"), Math.max(0, 110 - (performance.now() - since)));
    removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
  };
  addEventListener("pointerup", up); addEventListener("pointercancel", up);
}, { passive: true });
function stopPoll() { clearTimeout(timer); timer = null; }
function poll(fn, ms) {
  stopPoll();
  const tick = async () => { if (!document.hidden) await fn().catch(() => {}); timer = setTimeout(tick, ms); };
  timer = setTimeout(tick, ms);
}
function offlineNote(e) {
  return el("p", { class: "notice" }, e.status === 403 ? e.message : "Can't reach the server right now. Is Tailscale on in your phone?");
}
// Top bar shared by every screen: round back button, centred title, optional round action on the right.
function bar(title, right, backHref = "#/") {
  return el("header", { class: "topbar" },
    el("a", { class: "round", href: backHref, "aria-label": "Back" }, icon("back")),
    el("h1", { class: "topbar-title" }, title),
    right || el("span", { class: "round-spacer", "aria-hidden": "true" }));
}
// Everything you can change or delete about a lecture, in one place.
function continueRec(j) {
  if (R.state !== "idle") { toast("A recording is already running."); return; }
  const len = +(localStorage.getItem(`lecternLen:${j.id}`) || 0) || j.duration_s || 0;
  recStart({ id: j.id, offset: len });
}
const canContinue = (j) => !j.audio_deleted && j.status !== "uploading";
function lectureMenu(j, md, notes) {
  return moreBtn("Lecture options", () => [
    canContinue(j) ? { label: "Continue recording", icon: "plus", run: () => continueRec(j) } : null,
    { label: "Edit name and date", icon: "pencil", run: () => editDetails(j) },
    md != null && j.status === "done" ? { label: "Edit transcript text", icon: "doc", run: () => editTranscript(j, md, notes) } : null,
    j.edited ? { label: "Restore original transcript", icon: "undo", run: async () => {
      if (!confirm("Go back to the transcript as it first came from your Mac? Your edits and word fixes in this lecture are undone.")) return;
      try { await api(`/jobs/${j.id}/transcript/restore`, { method: "POST" }); toast("Original transcript restored."); route(); } catch (e) { toast(e.message); }
    } } : null,
    notes ? { label: "Delete notes", icon: "trash", danger: true, run: async () => {
      if (!confirm("Delete the notes of this lecture? The transcript stays.")) return;
      try { await api(`/jobs/${j.id}/notes`, { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: "" }); toast("Notes deleted."); route(); } catch (e) { toast(e.message); }
    } } : null,
    !j.audio_deleted && ["done", "error"].includes(j.status) ? { label: "Delete recording (keep text)", icon: "wave", danger: true, run: async () => {
      if (!confirm("Delete the recording of this lecture? The transcript and notes stay. This can't be undone.")) return;
      try { PLAYER?.audio.pause(); await api(`/jobs/${j.id}/audio`, { method: "DELETE" }); toast("Recording deleted."); route(); } catch (e) { toast(e.message); }
    } } : null,
    { label: "Delete lecture", icon: "trash", danger: true, run: () => remove(j) },
  ]);
}
const trashBtn = (j, md = null, notes = "") => lectureMenu(j, md, notes);
function editDetails(j) {
  formSheet("Lecture details", [
    { name: "title", label: "Name", value: j.title || titleOf(j), maxlength: 80 },
    { name: "date", label: "Date", value: j.date || "", type: "date" }], "Save", async (v) => {
    const n = await api(`/jobs/${j.id}/meta`, { method: "POST", headers: jsonH, body: JSON.stringify({ title: v.title, date: v.date || j.date }) });
    Object.assign(j, n); toast("Saved."); route();
  });
}
function editTranscript(j, md, notes) {
  const head = (md.match(/^---[\s\S]*?\n---\n/) || [""])[0];
  const ta = el("textarea", { class: "transcript-edit", rows: 20, spellcheck: "true", "aria-label": "Transcript text" });
  ta.value = md.slice(head.length);
  const save = el("button", { class: "btn key", type: "button", onclick: async () => {
    save.disabled = true;
    try {
      await api(`/jobs/${j.id}/transcript`, { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: head + ta.value });
      toast("Transcript saved."); route();
    } catch (e) { toast(e.message); save.disabled = false; }
  } }, "Save");
  render(bar("Edit transcript", null, `#/j/${j.id}`),
    el("p", { class: "hint" }, "Keep the [00:00:30] lines: they place the text in time. Restore the original any time from the \u22ef menu."),
    ta, el("div", { class: "actions" }, el("button", { class: "btn soft", type: "button", onclick: () => route() }, "Cancel"), save));
  ta.focus({ preventScroll: true });
}

// ---------- recordings on the phone (IndexedDB): nothing is lost, even if the app crashes ----------
const DB = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open("lectern", 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore("recs", { keyPath: "id" });
      d.createObjectStore("chunks", { autoIncrement: true }).createIndex("rec", "rec");
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const q = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const st = async (name, mode = "readonly") => (await open()).transaction(name, mode).objectStore(name);
  return {
    put: async (rec) => q((await st("recs", "readwrite")).put(rec)),
    add: async (rec, blob) => q((await st("chunks", "readwrite")).add({ rec, blob })),
    all: async () => q((await st("recs")).getAll()),
    blobs: async (rec) => (await q((await st("chunks")).index("rec").getAll(rec))).map((x) => x.blob),
    async del(rec) {
      const s = await st("chunks", "readwrite");
      await new Promise((res, rej) => {
        const c = s.index("rec").openCursor(IDBKeyRange.only(rec));
        c.onsuccess = () => { const cur = c.result; if (cur) { cur.delete(); cur.continue(); } else res(); };
        c.onerror = () => rej(c.error);
      });
      await q((await st("recs", "readwrite")).delete(rec));
    },
  };
})();

// ---------- live upload and transcript preview ----------
// While recording, finished 1 s chunks are sent to the server at once; the Mac transcribes them and the text flows into
// a panel word by word. If the connection drops, the recording keeps saving on the phone and catches up afterwards.
const LV = { jobId: null, off: 0, p: null, again: false, err: null, segs: [], draft: "", rev: -1, seen: 0, now: 0,
  run: false, mem: new Blob([]), memStart: 0, prevDraft: [], bs: [], marks: [], ticking: false };
function lvReset() {
  Object.assign(LV, { jobId: null, off: 0, p: null, again: false, err: null, segs: [], draft: "", rev: -1, seen: 0, now: 0,
    run: false, mem: new Blob([]), memStart: 0, prevDraft: [], bs: [], marks: [], ticking: false });
}
// New audio goes into memory first (so uploading never has to re-read everything from IndexedDB) and is dropped from
// memory once the server confirms it. IndexedDB keeps its own copy for safety.
function lvAdd(blob) { LV.mem = new Blob([LV.mem, blob]); lvPump(); }
function lvPump() {
  if (LV.p) { LV.again = true; return LV.p; }
  LV.p = (async () => {
    await null;  // run the body after LV.p is assigned: with nothing to send it would finish (and clear LV.p) first, leaving a stale promise
    try {
      do {
        LV.again = false;
        if (!LV.jobId) {
          const j = await api("/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ live: true, filename: recName(R.rec), size: 0, date: isoDay(R.rec.started), source: "room",
              subject: localStorage.getItem("lecternLastSubject") || "", fingerprint: "rec:" + R.rec.id }) });
          LV.jobId = j.id; LV.off = j.received || 0; R.rec.jobId = j.id;
          await DB.put(R.rec);
          lvFlushMarks();
        }
        if (LV.off < LV.memStart) await lvReload();
        while (LV.off < LV.memStart + LV.mem.size) {
          const from = LV.off - LV.memStart;
          try {
            const r = await api(`/jobs/${LV.jobId}/chunk?offset=${LV.off}`,
              { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: LV.mem.slice(from, from + CHUNK) });
            LV.off = r.received;
          } catch (e) {
            if (e.status === 409 && e.body && typeof e.body.received === "number") {
              LV.off = e.body.received;
              if (LV.off < LV.memStart) await lvReload();
              continue;
            }
            throw e;
          }
          const drop = LV.off - LV.memStart;
          if (drop > 0) { LV.mem = LV.mem.slice(drop); LV.memStart = LV.off; }
        }
        LV.err = null;
      } while (LV.again);
    } catch (e) { LV.err = e.message || "error"; }
    finally { LV.p = null; }
  })();
  return LV.p;
}
async function lvReload() {  // rare: the server is behind what we dropped from memory, so rebuild it from the saved copy
  await R.chain;
  LV.mem = new Blob(await DB.blobs(R.rec.id)); LV.memStart = 0;
}
// Long poll: the server answers the moment the Mac posts new text, so text appears as soon as it exists.
async function lvLoop() {
  if (LV.run) return;
  LV.run = true;
  while (LV.run && R.state !== "idle") {
    if (!LV.jobId) { await sleep(300); continue; }
    try {
      const d = await api(`/jobs/${LV.jobId}/live?rev=${LV.rev}&wait=20`);
      for (const c of d.changes) LV.segs[c.i] = c.text;  // new sentences, and sentences replaced by their polished version
      LV.draft = d.draft; LV.rev = d.rev; LV.seen = d.worker_seen; LV.now = d.now;
      lvRender();
    } catch { lvRender(); await sleep(1500); }
  }
  LV.run = false;
}
function hms(sec) { const s = Math.floor(sec), m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${pad(m % 60)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`; }
function lvStatus() {
  if (LV.err) return "Connection lost. Saving on the phone, it will catch up.";
  if (!LV.jobId) return "Connecting\u2026";
  if (LV.now && LV.now - LV.seen > 90) return "Your Mac is asleep. Live text resumes when it wakes; the full transcript arrives after the recording.";
  if (!LV.segs.length && !LV.draft) return elapsed() < 20000 ? "Listening\u2026" : "No speech to transcribe yet.";
  return "Live";
}
// Every confirmed sentence is a message bubble; the sentence still being worked on is a muted bubble at the end. Words
// appear one at a time inside the bubble (calm pace, faster only when a backlog builds up). Words that are already visible
// can still change silently when the Mac corrects them.
function lvBubbleEl(b) {
  const e = el("div", { class: "bubble" + (b.draft ? " draft" : "") });
  return e;
}
function lvDraw(b) {  // silent update of what a bubble already shows
  if (!b.el) return;
  b.el.classList.toggle("draft", b.draft);
  const shown = b.words.slice(0, b.shown), spans = b.el.children;
  let same = spans.length === shown.length;
  for (let i = 0; same && i < shown.length; i++) if (spans[i].textContent !== shown[i]) same = false;
  if (same) return;
  b.el.replaceChildren(...shown.flatMap((w, i) => (i ? [" ", el("span", {}, w)] : [el("span", {}, w)])));
}
function lvBox() {
  const body = document.getElementById("live-body");
  if (!body) return null;
  let box = body.querySelector(".bubbles");
  if (!box) { box = el("div", { class: "bubbles" }); body.replaceChildren(box); }
  if (LV.bs.length && LV.bs.some((b) => b.el && !box.contains(b.el))) {  // the panel was rebuilt (pause/resume): restore what was shown
    for (const b of LV.bs) { b.el = null; }
    for (const b of LV.bs) if (b.shown) { b.el = lvBubbleEl(b); box.append(b.el); lvDraw(b); }
  }
  return box;
}
function lvTick() {
  const box = lvBox(), body = document.getElementById("live-body");
  if (!box || R.state === "idle") { LV.ticking = false; return; }
  for (const b of LV.bs) lvDraw(b);
  const next = LV.bs.find((b) => b.shown < b.words.length);
  if (!next) { LV.ticking = false; return; }
  const backlog = LV.bs.reduce((n, b) => n + Math.max(0, b.words.length - b.shown), 0);
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;  // only follow if you are reading the newest text
  if (!next.el) { next.el = lvBubbleEl(next); box.append(next.el); }
  const sp = el("span", { class: "w-new" }, next.words[next.shown]);
  if (next.shown) next.el.append(" ");
  next.el.append(sp);
  next.shown++;
  if (stick) body.scrollTop = body.scrollHeight;
  // Pace: spread the waiting words over about 2.6 s (so they finish about when the next batch arrives), never faster
  // than 14 words/s and never slower than 3/s; a big backlog is caught up at the maximum pace.
  setTimeout(lvTick, Math.max(70, Math.min(330, 2600 / backlog)));
}
function lvRender() {
  const st = document.getElementById("live-s");
  if (!st) return;
  st.textContent = lvStatus();
  const targets = LV.segs.filter(Boolean).map((t) => ({ t, draft: false }));
  if (LV.draft.trim()) targets.push({ t: LV.draft, draft: true });
  lvBox();
  targets.forEach((tg, i) => {
    const b = LV.bs[i] || (LV.bs[i] = { words: [], shown: 0, el: null, draft: false });
    b.words = tg.t.split(/\s+/).filter(Boolean);
    b.draft = tg.draft;
    if (b.shown > b.words.length) b.shown = b.words.length;
  });
  while (LV.bs.length > targets.length) { const b = LV.bs.pop(); b.el?.remove(); }
  for (const b of LV.bs) lvDraw(b);
  if (!LV.ticking && LV.bs.some((b) => b.shown < b.words.length)) { LV.ticking = true; lvTick(); }
}
// A flag the user taps during the lecture ("this will be on the exam"). Sent to the server as seconds into the audio.
async function lvFlushMarks() {
  if (!LV.jobId) return;
  const un = LV.marks.filter((m) => !m.sent);
  if (!un.length) return;
  try {
    await api(`/jobs/${LV.jobId}/marks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ marks: un.map((m) => m.t) }) });
    un.forEach((m) => { m.sent = true; });
  } catch { /* retried on the next mark and at the end */ }
}
function lvMark() {
  if (R.state === "idle") return;
  const t = Math.round(elapsed() / 100) / 10;
  LV.marks.push({ t, sent: false });
  document.getElementById("dial-marks")?.append(dialNotch(t));
  toast(`Marked ${hms(t)}`, 1500);
  document.querySelector(".bubbles")?.append(el("div", { class: "mark-chip" }, `Marked ${hms(t)}`));
  lvFlushMarks();
}
function liveBox() {
  return el("section", { class: "livebox", "aria-label": "Live transcript" },
    el("div", { class: "live-head" }, el("span", { class: "live-t" }, "Live transcript"), el("span", { class: "live-s", id: "live-s" })),
    el("div", { class: "live-body", id: "live-body" }));
}
async function lvFinish(rec) {
  const total = (await DB.blobs(rec.id)).reduce((a, b) => a + b.size, 0);
  if (!total) return false;
  for (let i = 0; i < 5; i++) {
    await lvPump();
    if (LV.jobId && LV.off >= total) break;
    await sleep(1200 * (i + 1));
  }
  if (!LV.jobId || LV.off < total) return false;
  await lvFlushMarks();
  try { await api(`/jobs/${LV.jobId}/finish`, { method: "POST" }); } catch { return false; }
  const id = LV.jobId;
  try { localStorage.setItem(`lecternLen:${id}`, String(Math.round(R.acc / 1000))); } catch { /* full */ }
  await DB.del(rec.id).catch(() => {});
  lvReset();
  toast("Uploaded. Your Mac is finishing the full transcript.");
  location.hash = `#/name/${id}`;
  return true;
}

// ---------- recording with the microphone ----------
const R = { state: "idle", mr: null, stream: null, id: null, rec: null, acc: 0, since: 0, level: 0, ac: null, an: null, lock: null, chain: Promise.resolve(), raf: 0 };
const elapsed = () => R.acc + (R.state === "rec" ? performance.now() - R.since : 0);

// Opens the microphone and a new MediaRecorder for the current part. Returns false if the mic isn't available.
async function micOpen() {
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) { toast("Recording isn't available here. Use Add a file."); return false; }
  try {
    R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } });
  } catch {
    toast("Recording needs the microphone. Allow it in your phone's settings.", 5000);
    return false;
  }
  const mime = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  R.mr = new MediaRecorder(R.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64000 });
  const id = R.id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  R.rec = { id, mime: R.mr.mimeType || mime || "audio/mp4", started: Date.now(), dur: 0, done: false };
  await DB.put(R.rec);
  navigator.storage?.persist?.().catch(() => {});
  R.chain = Promise.resolve();
  const mr = R.mr;
  mr.ondataavailable = (e) => {
    if (!e.data?.size) return;
    lvAdd(e.data);
    R.chain = R.chain.then(() => DB.add(id, e.data)).then(() => { R.rec.dur = Math.round(elapsed() / 1000); return DB.put(R.rec); })
      .catch(() => toast("Can't save on the phone. Is the storage full?", 6000));
  };
  // Leaving the app, a call or a mic error doesn't end the lecture: it pauses, and Resume continues the same lecture.
  mr.onerror = () => recBreak("Recording was interrupted. Tap Resume to continue the same lecture.");
  R.stream.getAudioTracks()[0].onended = () => recBreak("The microphone was interrupted (a call, or leaving the app). Tap Resume to continue the same lecture.");
  mr.onstop = () => { if (R.mr === mr && R.state === "rec") recBreak("Recording was interrupted. Tap Resume to continue the same lecture."); };
  try {
    R.ac = new (window.AudioContext || window.webkitAudioContext)();
    R.an = R.ac.createAnalyser(); R.an.fftSize = 1024;
    R.ac.createMediaStreamSource(R.stream).connect(R.an);
    R.ac.resume?.();
  } catch { R.an = null; }
  return true;
}
function micClose() {
  R.stream?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  R.ac?.close().catch(() => {});
  R.an = null;
}
const extOf = (mime) => /mp4|aac|m4a/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : "webm";
// target: { id, offset } to continue an existing lecture instead of starting a new one
async function recStart(target = null) {
  if (R.state !== "idle") return;
  if (!(await micOpen())) return;
  lvReset();
  R.acc = 0;
  if (target) {
    try {
      await api(`/jobs/${target.id}/resume`, { method: "POST", headers: jsonH, body: JSON.stringify({ ext: extOf(R.rec.mime), offset_s: target.offset || 0 }) });
      LV.jobId = target.id; LV.off = 0; R.rec.jobId = target.id; R.acc = (target.offset || 0) * 1000;
      await DB.put(R.rec);
    } catch (e) { toast(`Can't continue that lecture (${e.message}). Recording a new one.`, 5000); }
  }
  lvPump();
  R.mr.start(1000);
  R.since = performance.now(); R.state = "rec"; R.broken = false;
  lvLoop();
  await wake(true);
  FX.recording(true);
  tick();
  if (location.hash.length > 2) location.hash = "#/"; else drawHero();
}
// The recorder stopped on its own (call, app in the background, mic lost): keep the lecture open, paused.
async function recBreak(msg) {
  if (R.state !== "rec" && !(R.state === "pause" && !R.broken)) return;
  if (R.state === "rec") R.acc += performance.now() - R.since;
  R.state = "pause"; R.broken = true;
  const mr = R.mr;
  await new Promise((res) => { if (mr.state === "inactive") return res(); mr.addEventListener("stop", res, { once: true }); try { mr.stop(); } catch { res(); } });
  await sleep(50); await R.chain;
  micClose();
  R.rec.dur = Math.round(R.acc / 1000); await DB.put(R.rec);
  lvPump();
  if (msg) toast(msg, 6000);
  drawHero();
}
// After a break: wait for the earlier part to finish uploading, then record a new part of the same lecture.
async function recContinue() {
  const old = R.rec, total = (await DB.blobs(old.id)).reduce((a, b) => a + b.size, 0);
  for (let i = 0; i < 6 && !(LV.jobId && LV.off >= total); i++) { await lvPump(); if (!(LV.jobId && LV.off >= total)) await sleep(800 * (i + 1)); }
  if (!LV.jobId || LV.off < total) { toast("The first part is still uploading. Check your connection and tap Resume again.", 5000); return; }
  const jobId = LV.jobId, marks = LV.marks.filter((m) => !m.sent);
  if (!(await micOpen())) return;
  try {
    await api(`/jobs/${jobId}/resume`, { method: "POST", headers: jsonH, body: JSON.stringify({ ext: extOf(R.rec.mime), offset_s: R.acc / 1000 }) });
  } catch (e) { micClose(); await DB.del(R.rec.id).catch(() => {}); R.rec = old; R.id = old.id; toast(`Can't continue yet: ${e.message}`, 5000); return; }
  await DB.del(old.id).catch(() => {});
  Object.assign(LV, { off: 0, mem: new Blob([]), memStart: 0, marks });
  R.rec.jobId = jobId; await DB.put(R.rec);
  R.mr.start(1000);
  R.since = performance.now(); R.state = "rec"; R.broken = false;
  drawHero();
}
function recPause() {
  if (R.state !== "rec") return;
  R.mr.pause(); R.acc += performance.now() - R.since; R.state = "pause"; drawHero();
}
function recResume() {
  if (R.state !== "pause") return;
  if (R.broken) return recContinue();
  R.mr.resume(); R.since = performance.now(); R.state = "rec"; drawHero();
}
async function recStop(msg) {
  if (R.state === "idle") return;
  const mr = R.mr, rec = R.rec;
  if (R.state === "rec") R.acc += performance.now() - R.since;
  R.state = "idle";
  await new Promise((res) => {
    if (mr.state === "inactive") return res();
    mr.addEventListener("stop", res, { once: true });
    try { mr.stop(); } catch { res(); }
  });
  await sleep(50); await R.chain;
  micClose();
  R.broken = false;
  cancelAnimationFrame(R.raf);
  await wake(false);
  FX.recording(false); FX.level(0); FX.focus(null);
  pill.hidden = true;
  rec.done = true; rec.dur = Math.round(R.acc / 1000);
  await DB.put(rec);
  if (msg) toast(msg, 6000);
  LV.run = false;
  if (await lvFinish(rec)) return;
  await openRecording(rec);
}
async function wake(on) {
  try {
    if (on && "wakeLock" in navigator) R.lock = await navigator.wakeLock.request("screen");
    if (!on) { await R.lock?.release(); R.lock = null; }
  } catch { /* not supported */ }
}
function tick() {
  const buf = new Uint8Array(1024);
  const loop = () => {
    if (R.state === "idle") return;
    let lvl = 0;
    if (R.an && R.state === "rec") {
      R.an.getByteTimeDomainData(buf);
      let s = 0; for (const v of buf) s += (v - 128) * (v - 128);
      lvl = Math.min(1, Math.sqrt(s / buf.length) / 40);
    }
    R.level += (lvl - R.level) * 0.2;
    FX.level(R.level);
    const t = clock(elapsed());
    const tm = document.getElementById("timer"); if (tm && tm.textContent !== t) tm.textContent = t;
    dialUpdate(elapsed() / 1000, R.level);
    if (location.hash.length > 2) { pill.hidden = false; pill.lastChild.textContent = t; } else pill.hidden = true;
    R.raf = requestAnimationFrame(loop);
  };
  R.raf = requestAnimationFrame(loop);
}
function recName(rec) {
  const d = new Date(rec.started), m = rec.mime;
  const ext = m.includes("webm") ? "webm" : m.includes("ogg") ? "ogg" : "m4a";
  return `Recording ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${ext}`;
}
async function openRecording(rec) {
  const blobs = await DB.blobs(rec.id);
  if (!blobs.length) { await DB.del(rec.id); toast("The recording is empty."); return route(); }
  pending = { file: new File(blobs, recName(rec), { type: rec.mime.split(";")[0], lastModified: rec.started }), recId: rec.id, dur: rec.dur };
  if (location.hash === "#/add") viewUpload(); else location.hash = "#/add";
}
addEventListener("beforeunload", (e) => { if (R.state !== "idle") e.preventDefault(); });

// ---------- home screen ----------
let heroBox, listBox;
const MAC = { on: false, text: "Checking\u2026" };
function macStatusBtn() {
  return el("button", { class: "round mac-btn", "aria-label": "Mac status", onclick: () => toast(MAC.text) }, el("span", { class: "pip" + (MAC.on ? " on" : "") }));
}
function updateMac(data) {  // data from /jobs, or null when the server can't be reached
  if (!data) { MAC.on = false; MAC.text = "Can't reach the server"; }
  else {
    const d = data.now - data.worker_seen;
    MAC.on = !!data.worker_seen && d < 90;
    MAC.text = !data.worker_seen ? "Mac not connected yet" : MAC.on ? "Mac connected" : `Mac last seen ${ago(d)}`;
  }
  document.querySelectorAll(".mac-btn .pip").forEach((p) => { p.className = "pip" + (MAC.on ? " on" : ""); });
  return data;
}
const dock = document.getElementById("dock"), fab = document.getElementById("fab");
// Tap: record into the last subject. Hold (or right-click): choose the subject first, then recording starts.
let fabHeld = false, fabTimer = null;
function recordInto() {
  const cur = localStorage.getItem("lecternLastSubject") || "";
  pickSubject(cur, (name) => {
    if (name) localStorage.setItem("lecternLastSubject", name); else localStorage.removeItem("lecternLastSubject");
    recStart();
  }, { always: true, title: "Record into", hint: "Recording starts as soon as you pick.", noneLabel: "Without a subject" });
}
fab.addEventListener("pointerdown", () => {
  fabHeld = false;
  clearTimeout(fabTimer);
  fabTimer = setTimeout(() => { fabHeld = true; fab.classList.remove("is-pressed"); navigator.vibrate?.(12); recordInto(); }, 480);
});
for (const ev of ["pointerup", "pointerleave", "pointercancel"]) fab.addEventListener(ev, () => clearTimeout(fabTimer));
fab.addEventListener("click", (e) => { if (fabHeld) { fabHeld = false; e.preventDefault(); return; } recStart(); });
fab.addEventListener("contextmenu", (e) => { e.preventDefault(); clearTimeout(fabTimer); if (!fabHeld) recordInto(); fabHeld = false; });
fab.setAttribute("title", "Record. Hold to choose the subject first.");
fab.setAttribute("aria-label", "Start recording. Hold or right-click to choose the subject first.");
function setDock(active) {  // "lectures" | "subjects" | null (hidden); it is also hidden while recording
  dock.hidden = !active || R.state !== "idle";
  document.getElementById("dock-lectures").classList.toggle("active", active === "lectures");
  document.getElementById("dock-subjects").classList.toggle("active", active === "subjects");
}
// iPhone only: translucent "glass" on the floating layers (dock, menu, toasts). `?glass` previews it elsewhere.
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (IOS || /[?&]glass\b/.test(location.search)) document.documentElement.classList.add("glass");
// A dropdown drawer anchored to a button. items: [{ label, icon, href?, run?, danger? }]
function openDrawer(btn, items, label = "Menu", align = "left") {
  const open = document.getElementById("menu");
  const close = () => {
    const m = document.getElementById("menu");
    btn?.setAttribute("aria-expanded", "false"); btn?.classList.remove("pressed"); document.removeEventListener("keydown", onKey);
    if (!m || calm.matches) { m?.remove(); return; }
    m.id = ""; m.classList.add("closing");  // slides back into the button, then goes
    setTimeout(() => m.remove(), 170);
  };
  const onKey = (e) => { if (e.key === "Escape") { close(); btn?.focus(); } };
  if (open) { const same = open._btn === btn; close(); if (same) return; }
  const nav = el("nav", { class: "menu" + (align === "right" ? " right" : ""), role: "menu", "aria-label": label },
    items.filter(Boolean).map((it) => it.href
      ? el("a", { href: it.href, role: "menuitem", class: it.danger ? "danger" : "", onclick: close }, icon(it.icon), it.label)
      : el("button", { type: "button", role: "menuitem", class: it.danger ? "danger" : "", onclick: () => { close(); it.run(); } }, icon(it.icon), it.label)));
  const m = el("div", { id: "menu", class: "menu-scrim", onclick: (e) => { if (e.target === m) close(); } }, nav);
  m._btn = btn;
  if (btn) {
    const r = btn.getBoundingClientRect();
    if (align === "right") Object.assign(nav.style, { left: "auto", right: `${document.documentElement.clientWidth - r.right}px` });
    else Object.assign(nav.style, { right: "auto", left: `${r.left}px` });
    nav.style.top = `${r.bottom + 10}px`;
    btn.setAttribute("aria-expanded", "true");
    btn.classList.add("pressed");
  }
  document.body.append(m);
  document.addEventListener("keydown", onKey);
  nav.querySelector("a, button")?.focus({ preventScroll: true });
}
function toggleMenu(ev) {
  openDrawer(ev && ev.currentTarget, [
    { href: "#/add", label: "Add a file", icon: "plus" },
    { href: "#/corrections", label: "Corrections", icon: "doc" },
    { href: "#/check", label: "Phone check", icon: "search" }]);
}
const moreBtn = (label, items) => el("button", { class: "round", "aria-label": label, "aria-haspopup": "menu", "aria-expanded": "false",
  onclick: (ev) => openDrawer(ev.currentTarget, items(), label, "right") }, icon("more"));
// A small form in a sheet. fields: [{ name, label, value, type?, maxlength? }]. onSave(values) may throw to keep it open.
function formSheet(title, fields, saveLabel, onSave) {
  const inputs = fields.map((f) => el("input", { type: f.type || "text", name: f.name, value: f.value ?? "", maxlength: String(f.maxlength || 80), "aria-label": f.label }));
  const close = () => scrim.remove();
  const save = el("button", { class: "btn key", type: "submit" }, saveLabel);
  const sheet = el("form", { class: "sheet", role: "dialog", "aria-label": title, onsubmit: async (e) => {
    e.preventDefault();
    save.disabled = true;
    try { await onSave(Object.fromEntries(inputs.map((i) => [i.name, i.value.trim()]))); close(); }
    catch (err) { toast(err.message); save.disabled = false; }
  } },
    el("p", { class: "sheet-t" }, title),
    ...fields.map((f, k) => el("label", {}, el("span", { class: "lab" }, f.label), inputs[k])),
    el("div", { class: "actions" }, el("button", { class: "btn soft", type: "button", onclick: close }, "Cancel"), save));
  const scrim = el("div", { class: "sheet-scrim", onclick: (e) => { if (e.target === scrim) close(); } }, sheet);
  scrim.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  document.body.append(scrim);
  inputs[0]?.focus({ preventScroll: true });
  inputs[0]?.select?.();
}
async function viewHome() {
  heroBox = el("section", { class: "hero live rec-card", "aria-live": "polite" });
  heroBox.hidden = true;
  listBox = el("section", { class: "recent", "aria-label": "Lectures" });
  searchQ = "";
  const searchBar = el("div", { class: "searchbar" }, icon("search", "search-ic"),
    el("input", { type: "search", placeholder: "Search lectures, notes, subjects", "aria-label": "Search", enterkeyhint: "search", autocomplete: "off", oninput: onSearch }));
  render(menuBar("Lectern"), searchBar, heroBox, listBox);
  drawHero();
  await refreshList();
  poll(refreshList, 5000);
}
function drawHero() {
  if (!heroBox || !heroBox.isConnected) return;
  setDock("lectures");
  if (R.state === "idle") {
    heroBox.hidden = true; heroBox.replaceChildren();
    FX.focus(null);
    return;
  }
  const rec = R.state === "rec";
  heroBox.hidden = false;
  heroBox.className = "hero live rec-card" + (rec ? "" : " paused");
  const anchor = el("span", { class: "orb anchor", "aria-hidden": "true" });
  heroBox.replaceChildren(
    el("p", { class: "state" }, el("span", { class: "beacon" }), rec ? "Recording" : "Paused"),
    (() => {
      const cur = localStorage.getItem("lecternLastSubject") || "";
      return tint(el("button", { class: "subj-chip" + (cur ? "" : " empty"), type: "button", onclick: () => pickSubject(cur, async (name) => {
        localStorage.setItem("lecternLastSubject", name);
        if (LV.jobId) { try { await api(`/jobs/${LV.jobId}/meta`, { method: "POST", headers: jsonH, body: JSON.stringify({ subject: name }) }); } catch (e) { toast(e.message); } }
        toast(name ? `Recording into ${name}` : "No subject"); drawHero();
      }) }, cur ? el("span", { class: "dot" }) : icon("plus", "sm"), cur || "Add to a subject"), cur);
    })(),
    dial(rec),
    liveBox(),
    el("div", { class: "controls" },
      rec ? el("button", { class: "btn soft", onclick: recPause }, icon("pause", "fill"), "Pause")
        : el("button", { class: "btn key", onclick: recResume }, icon("play", "fill"), "Resume"),
      el("button", { class: "btn soft", onclick: lvMark, "aria-label": "Mark this moment" }, icon("flag"), "Mark"),
      el("button", { class: "btn stop", onclick: () => confirm("Stop recording and prepare it for sending?") && recStop() },
        icon("stop", "fill"), "Stop")),
    el("p", { class: "hint" }, R.broken ? "Interrupted. Nothing is lost: tap Resume to keep recording into this lecture, or Stop to finish it."
      : "Keep the app open and the screen on. Saved on your phone and sent to your Mac as you speak."),
    anchor);
  lvRender();
  FX.focus(anchor);
}
// The recording clock as a dial: minute ticks round the edge, a red arc that sweeps once an hour, amber notches
// for marks, and in the middle the record knob, pressed in while recording, with a ring that breathes with the voice.
const SVG = (tag, attrs) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
const DIAL_R = 92, DIAL_C = 2 * Math.PI * DIAL_R;
function dialAngle(sec) { return ((sec % 3600) / 3600) * 360; }
function dialNotch(sec) {
  const a = (dialAngle(sec) - 90) * Math.PI / 180;
  return SVG("line", { class: "d-mark", x1: 110 + Math.cos(a) * 98, y1: 110 + Math.sin(a) * 98, x2: 110 + Math.cos(a) * 108, y2: 110 + Math.sin(a) * 108 });
}
function dial(rec) {
  const svg = SVG("svg", { viewBox: "0 0 220 220", class: "dial-svg", "aria-hidden": "true" });
  const ticks = SVG("g", { class: "d-ticks" });
  for (let i = 0; i < 60; i++) {
    const a = (i * 6 - 90) * Math.PI / 180, long = i % 5 === 0;
    ticks.append(SVG("line", { class: long ? "long" : "", x1: 110 + Math.cos(a) * (long ? 100 : 103), y1: 110 + Math.sin(a) * (long ? 100 : 103), x2: 110 + Math.cos(a) * 108, y2: 110 + Math.sin(a) * 108 }));
  }
  const groove = SVG("circle", { class: "d-groove", cx: 110, cy: 110, r: DIAL_R });
  const arc = SVG("circle", { class: "d-arc", id: "dial-arc", cx: 110, cy: 110, r: DIAL_R, "stroke-dasharray": `0 ${DIAL_C}`, transform: "rotate(-90 110 110)" });
  const hand = SVG("circle", { class: "d-hand", id: "dial-hand", cx: 110, cy: 110 - DIAL_R, r: 5.5 });
  const marks = SVG("g", { id: "dial-marks" });
  for (const m of LV.marks || []) marks.append(dialNotch(m.t));
  svg.append(ticks, groove, arc, marks, hand);
  return el("div", { class: "dial" + (rec ? " rec" : ""), id: "dial" }, svg,
    el("div", { class: "dial-core" }, el("span", { class: "dial-glow", "aria-hidden": "true" }),
      el("p", { class: "timer", id: "timer", role: "timer" }, clock(elapsed()))));
}
function dialUpdate(sec, level) {
  const d = document.getElementById("dial");
  if (!d) return;
  d.style.setProperty("--lvl", level.toFixed(3));
  const f = (sec % 3600) / 3600;
  document.getElementById("dial-arc")?.setAttribute("stroke-dasharray", `${(f * DIAL_C).toFixed(1)} ${DIAL_C}`);
  document.getElementById("dial-hand")?.setAttribute("transform", `rotate(${dialAngle(sec).toFixed(2)} 110 110)`);
}
function dayLabel(iso) {
  const [y, m, d] = (iso || "").split("-").map(Number);
  if (!y) return "";
  const dt = new Date(y, m - 1, d), today = new Date(); today.setHours(0, 0, 0, 0);
  const short = dt.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const diff = Math.round((today - dt) / 864e5);
  return diff === 0 ? `Today, ${short}` : diff === 1 ? `Yesterday, ${short}` : dt.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
// How far a lecture is on its way to a finished transcript, 0..1 (shown as a small ring that fills).
function progressOf(j) {
  if (j.status === "uploading") return 0.05 + 0.2 * Math.min(1, (j.received || 0) / (j.size || 1));
  if (j.status === "queued") return 0.3;
  if (j.status === "transcribing") return { downloading: 0.4, preparing: 0.5, transcribing: 0.68, uploading: 0.88 }[j.phase] ?? 0.45;
  if (j.status === "done" && j.polish === "working") return 0.95;
  return null;
}
function statusChip(j, text) {
  const f = progressOf(j);
  const ring = f == null ? null : el("span", { class: "ring", "aria-hidden": "true" });
  ring?.style.setProperty("--f", `${Math.round(f * 100)}%`);
  return el("span", { class: "st " + j.status + (ring ? " has-ring" : ""), title: f == null ? null : `${Math.round(f * 100)} %` }, ring, text);
}
function jobCard(j, inSubject = false) {
  const busy = j.status === "uploading" || j.status === "transcribing" || j.status === "queued";
  return el("a", { class: "card job", href: `#/j/${j.id}` },
    tint(el("span", { class: "tile" + (busy ? " busy" : ""), "aria-hidden": "true" }, icon(j.has_notes ? "notes" : "doc")), j.subject),
    el("div", { class: "job-main" },
      el("p", { class: "title" }, titleOf(j)),
      el("p", { class: "meta" },
        !inSubject && j.subject ? tint(el("span", { class: "subj-tag" }, j.subject), j.subject) : null,
        [inSubject ? shortDate(j.date) : null, titleOf(j).includes(timeOf(j)) ? null : timeOf(j), dur(j.duration_s)].filter(Boolean).map((x, i) => (i || (!inSubject && j.subject) ? "  \u00b7  " : "") + x).join("") || "\u00a0")),
    j.status === "done" && j.polish === "working" ? statusChip(j, "Polishing")
      : j.status === "done" && !j.has_notes ? null : j.status === "done" ? el("span", { class: "st done" }, "Notes") : statusChip(j, statusText(j)));
}
// Days fold away: today and yesterday start open, older days start folded; your choice per day is remembered.
const FOLD_KEY = "lecternFolded";
function foldState() { try { return JSON.parse(localStorage.getItem(FOLD_KEY) || "{}"); } catch { return {}; } }
function isFolded(day) {
  const s = foldState();
  if (day in s) return s[day];
  const today = isoDay(Date.now()), yesterday = isoDay(Date.now() - 864e5);
  return day !== today && day !== yesterday;
}
function dayGroup(day, jobs) {
  // a filtered list is short: open by default, but a day you fold stays folded until the filter changes
  const folded = SUBJ_FILTER ? !!FILTER_FOLD[day] : isFolded(day);
  const total = jobs.reduce((a, j) => a + (j.duration_s || 0), 0);
  const busy = jobs.some((j) => ["uploading", "queued", "transcribing"].includes(j.status));
  const id = `day-${day || "none"}`;
  const body = el("div", { class: "day-body", id }, el("div", { class: "day-inner" }, jobs.map((j) => jobCard(j))));
  const head = el("button", { class: "day-head", type: "button", "aria-expanded": String(!folded), "aria-controls": id, onclick: () => {
    const now = sec.classList.toggle("folded");
    head.setAttribute("aria-expanded", String(!now));
    if (SUBJ_FILTER) { FILTER_FOLD[day] = now; return; }
    const s = foldState(); s[day] = now;
    const keys = Object.keys(s).sort().slice(-120);  // keep the memory small
    localStorage.setItem(FOLD_KEY, JSON.stringify(Object.fromEntries(keys.map((k) => [k, s[k]]))));
  } },
    el("span", { class: "day-t" }, dayLabel(day)),
    el("span", { class: "day-sum" }, [`${jobs.length} ${jobs.length === 1 ? "lecture" : "lectures"}`, total ? dur(total) : null].filter(Boolean).join("  \u00b7  ")),
    busy ? el("span", { class: "day-busy", "aria-label": "Something is still being transcribed" }) : null,
    el("span", { class: "day-chev", "aria-hidden": "true" }, icon("next")));
  const sec = el("section", { class: "day-group" + (folded ? " folded" : "") }, el("h2", { class: "day" }, head), body);
  return sec;
}
let SUBJ_FILTER = sessionStorage.getItem("lecternFilter") || "", FILTER_FOLD = {};
function continueCard(jobs) {
  if (searchQ.length >= 2 || R.state !== "idle") return null;
  const pos = positions(), done = jobs.filter((j) => j.status === "done");
  let j = null, t = 0;
  const listened = done.filter((x) => pos[x.id] && pos[x.id].t > 5 && !x.audio_deleted && (!x.duration_s || pos[x.id].t < x.duration_s - 10) && Date.now() - pos[x.id].at < 14 * 864e5)
    .sort((a, b) => pos[b.id].at - pos[a.id].at);
  if (listened.length) { j = listened[0]; t = pos[j.id].t; }
  else {
    const recent = done.sort((a, b) => b.created - a.created)[0];
    if (recent && Date.now() / 1000 - recent.created < 3 * 86400) j = recent;
  }
  if (!j) return null;
  const T = j.duration_s || 0, f = T ? Math.min(1, t / T) : 0;
  const bar = el("div", { class: "cont-bar", "aria-hidden": "true" }, el("span"));
  bar.firstChild.style.width = `${(f * 100).toFixed(1)}%`;
  const canPlay = !j.audio_deleted;
  const copyBtn = !j.has_notes ? el("button", { class: "btn soft sm", type: "button", onclick: () => copyLater(api(`/jobs/${j.id}/result`).then((md) => NOTES_PROMPT + md), "Copied with the instructions. Paste it into your notes assistant.") }, "Copy for notes") : null;
  return tint(el("section", { class: "cont", "aria-label": t ? "Continue listening" : "Latest lecture" },
    el("p", { class: "cont-k" }, t ? "Continue listening" : "Latest lecture"),
    el("a", { class: "cont-main", href: `#/j/${j.id}` },
      el("p", { class: "cont-t" }, titleOf(j)),
      el("p", { class: "meta" }, j.subject ? tint(el("span", { class: "subj-tag" }, j.subject), j.subject) : null,
        [j.subject ? "" : null, shortDate(j.date), dur(T)].filter((x) => x !== null).join("  \u00b7  "))),
    t ? el("div", { class: "cont-prog" }, el("span", { class: "p-t" }, hms(t)), bar, el("span", { class: "p-t" }, hms(T))) : null,
    el("div", { class: "cont-actions" },
      canPlay ? el("button", { class: "knob play sm-play", type: "button", "aria-label": t ? `Resume at ${hms(t)}` : "Play", onclick: () => { RESUME = { id: j.id, play: true }; location.hash = `#/j/${j.id}`; } }, icon("play", "fill")) : null,
      canPlay ? el("span", { class: "cont-l" }, t ? `Resume ${hms(t)}` : "Play") : el("a", { class: "btn soft sm", href: `#/j/${j.id}` }, "Open"),
      copyBtn)), j.subject);
}
function filterRow(jobs) {
  const names = [...new Set(jobs.map((j) => j.subject).filter(Boolean))];
  if (!names.length || searchQ.length >= 2) return null;
  if (SUBJ_FILTER && !names.includes(SUBJ_FILTER)) SUBJ_FILTER = "";
  const set = (n) => { SUBJ_FILTER = n; FILTER_FOLD = {}; sessionStorage.setItem("lecternFilter", n); refreshList(); };
  return el("div", { class: "filters", role: "toolbar", "aria-label": "Show lectures of a subject" },
    el("button", { type: "button", class: "fchip" + (SUBJ_FILTER ? "" : " on"), "aria-pressed": String(!SUBJ_FILTER), onclick: () => set("") }, "All"),
    names.map((n) => tint(el("button", { type: "button", class: "fchip" + (SUBJ_FILTER === n ? " on" : ""), "aria-pressed": String(SUBJ_FILTER === n), onclick: () => set(SUBJ_FILTER === n ? "" : n) },
      el("span", { class: "dot" }), n), n)));
}
async function copyLater(textPromise, msg) {  // Safari only allows copying inside the tap, so hand it a promise
  try {
    if (window.ClipboardItem && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": textPromise.then((t) => new Blob([t], { type: "text/plain" })) })]);
    } else await navigator.clipboard.writeText(await textPromise);
    toast(msg);
  } catch { toast("Copying failed. Open the lecture and use Copy there."); }
}
async function refreshList() {
  if (!listBox || !listBox.isConnected) return stopPoll();
  let data, unsent = [];
  try { data = updateMac(await api("/jobs")); } catch (e) { updateMac(null); listBox.replaceChildren(offlineNote(e)); return; }
  try { unsent = (await DB.all()).filter((r) => !(r.id === R.id && R.state !== "idle") && r.id !== upload?.recId); } catch { /* no IndexedDB */ }
  if (searchQ.length >= 2) return;  // search results are on screen, don't replace them
  const kids = [];
  if (upload) kids.push(el("a", { class: "notice", href: "#/add" }, `Sending ${upload.name}\u2026 ${Math.floor((100 * upload.sent) / upload.size)}%`));
  for (const r of unsent) {
    kids.push(el("div", { class: "unsent" },
      el("div", {}, el("p", { class: "u-title" }, r.done ? "Unsent recording" : "Interrupted recording"),
        el("p", { class: "meta" }, `${new Date(r.started).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}  \u00b7  ${clock(r.dur * 1000)}`)),
      el("button", { class: "btn key sm", onclick: () => openRecording(r) }, "Send"),
      el("button", { class: "btn quiet sm", onclick: async () => { if (confirm("Discard this recording? This can't be undone.")) { await DB.del(r.id); refreshList(); } } }, "Discard")));
  }
  if (!data.jobs.length) kids.push(el("p", { class: "empty" }, "Transcripts will show up here. Tap the record button, or add a file from the menu."));
  const oldStrip = listBox.querySelector(".filters"), stripX = oldStrip ? oldStrip.scrollLeft : 0;
  const strip = filterRow(data.jobs);  // runs first: it clears a filter whose subject no longer exists
  const cont = continueCard(data.jobs.filter((j) => !SUBJ_FILTER || j.subject === SUBJ_FILTER));
  if (cont) kids.unshift(cont);
  if (strip) kids.push(strip);
  const sorted = data.jobs.filter((j) => !(R.state !== "idle" && j.id === LV.jobId))  // the running recording has its own card above
    .filter((j) => !SUBJ_FILTER || j.subject === SUBJ_FILTER)
    .sort((x, y) => (y.date || "").localeCompare(x.date || "") || y.created - x.created);
  const groups = [];
  for (const j of sorted) {
    if (!groups.length || groups[groups.length - 1].day !== j.date) groups.push({ day: j.date, jobs: [] });
    groups[groups.length - 1].jobs.push(j);
  }
  for (const g of groups) kids.push(dayGroup(g.day, g.jobs));
  listBox.replaceChildren(...kids);
  const ns = listBox.querySelector(".filters"); if (ns) ns.scrollLeft = stripX;  // the 5 s refresh keeps your place in the strip
}

// ---------- search ----------
let searchQ = "", searchT = null, FIND = null;
function fold(s) {  // lower case without diacritics, one output char per input char (positions map back to the original)
  return Array.from(s, (c) => c.normalize("NFD").replace(/\p{M}/gu, "").slice(0, 1).toLowerCase() || c.toLowerCase()).join("");
}
function foldWords(q) { return fold(q).split(/\s+/).filter(Boolean).slice(0, 6); }
function highlightText(text, words) {
  const f = fold(text), ranges = [];
  for (const w of words) { let i = 0; while ((i = f.indexOf(w, i)) >= 0) { ranges.push([i, i + w.length]); i += w.length; } }
  ranges.sort((a, b) => a[0] - b[0]);
  const frag = document.createDocumentFragment();
  let pos = 0;
  for (const [a, b] of ranges) {
    if (b <= pos) continue;
    const from = Math.max(a, pos);
    if (from > pos) frag.append(text.slice(pos, from));
    frag.append(el("mark", {}, text.slice(from, b)));
    pos = b;
  }
  frag.append(text.slice(pos));
  return frag;
}
function highlightIn(root, words) {  // wraps matches in <mark> inside the text nodes of root
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const n of nodes) {
    const f = fold(n.nodeValue);
    if (words.some((w) => f.includes(w))) n.replaceWith(highlightText(n.nodeValue, words));
  }
}
function onSearch(ev) {
  searchQ = ev.target.value.trim();
  clearTimeout(searchT);
  searchT = setTimeout(runSearch, 220);
}
async function runSearch() {
  if (!listBox || !listBox.isConnected) return;
  if (searchQ.length < 2) { refreshList(); return; }
  const q = searchQ;
  try {
    const [r, subs] = await Promise.all([api(`/search?q=${encodeURIComponent(q)}`), api("/subjects")]);
    if (q !== searchQ) return;
    const words = foldWords(q), kids = [];
    const hitSubs = subs.subjects.filter((x) => words.every((w) => fold(x.name).includes(w)));
    if (hitSubs.length) {
      kids.push(el("h2", { class: "day" }, "Subjects"), el("div", { class: "chips" }, hitSubs.map((x) => el("a", { class: "chip", href: `#/subject/${encodeURIComponent(x.name)}` }, highlightText(x.name, words)))));
    }
    if (r.results.length) kids.push(el("h2", { class: "day" }, "Lectures"));
    for (const x of r.results) {
      const open = (hit) => { FIND = { words, t: hit.t ?? null, tab: hit.where === "notes" ? "notes" : "transcript" }; };
      kids.push(el("div", { class: "result" },
        el("a", { href: `#/j/${x.id}`, onclick: () => open(x.hits[0]), style: null }, el("p", { class: "title" }, x.title), el("p", { class: "meta" }, [x.subject, shortDate(x.date)].filter(Boolean).join("  \u00b7  "))),
        x.hits.map((hit) => el("a", { class: "hit", href: `#/j/${x.id}`, onclick: () => open(hit) },
          el("span", { class: "hit-w" }, hit.where === "transcript" ? `Transcript ${hms(hit.t)}` : hit.where === "notes" ? "Notes" : "Title"),
          el("p", { class: "hit-s" }, highlightText(hit.snippet, words))))));
    }
    if (!hitSubs.length && !r.results.length) kids.push(el("p", { class: "empty" }, `No matches for \u201c${q}\u201d.`));
    listBox.replaceChildren(...kids);
  } catch (e) { listBox.replaceChildren(offlineNote(e)); }
}

// ---------- subjects ----------
const jsonH = { "Content-Type": "application/json" };
function menuBar(title) {  // top-level screens: menu, title, Mac status
  const menuBtn = el("button", { class: "round", "aria-label": "Menu", "aria-haspopup": "menu", "aria-expanded": "false", onclick: toggleMenu }, icon("menu"));
  return el("header", { class: "topbar" }, menuBtn, el("h1", { class: "topbar-title" }, title), macStatusBtn());
}
async function viewSubjects() {
  FX.reading(false);
  setDock("subjects");
  const list = el("div");
  const input = el("input", { type: "text", placeholder: "New subject, e.g. Statistics", maxlength: "40", "aria-label": "New subject", enterkeyhint: "done" });
  const form = el("form", { class: "addrow", onsubmit: async (ev) => {
    ev.preventDefault();
    const n = input.value.trim();
    if (!n) return;
    try {
      await api(`/subjects/${encodeURIComponent(n)}/terms`, { method: "POST", headers: jsonH, body: JSON.stringify({ add: [] }) });
      location.hash = `#/subject/${encodeURIComponent(n)}`;
    } catch (e) { toast(e.message); }
  } }, input, el("button", { class: "add-btn", type: "submit", "aria-label": "Add subject" }, icon("plus")));
  render(menuBar("Subjects"), list, el("h2", { class: "day" }, "Add a subject"), form);
  api("/jobs").then(updateMac).catch(() => updateMac(null));
  try {
    const d = await api("/subjects");
    list.replaceChildren(...(d.subjects.length ? d.subjects.map((x) => el("a", { class: "card", href: `#/subject/${encodeURIComponent(x.name)}` },
      tint(el("span", { class: "avatar", "aria-hidden": "true" }, x.name.slice(0, 1).toUpperCase()), x.name),
      el("div", { class: "job-main" }, el("p", { class: "title" }, x.name),
        el("p", { class: "subj-meta" }, [`${x.lectures} lecture${x.lectures === 1 ? "" : "s"}`, x.terms ? `${x.terms} terms` : null, x.slides ? `${x.slides} slide file${x.slides === 1 ? "" : "s"}` : null].filter(Boolean).join("  \u00b7  "))),
      icon("next", "chev-r-ic")))
      : [el("p", { class: "empty" }, "Subjects appear when you name your lectures. Add one below to attach slides before the first lecture.")]));
  } catch (e) { list.replaceChildren(offlineNote(e)); }
}
async function viewSubject(name) {
  FX.reading(false);
  setDock("subjects");
  const enc = encodeURIComponent(name);
  let showAll = false;
  async function load() {
    let d, jobs;
    try { [d, jobs] = await Promise.all([api(`/subjects/${enc}`), api("/jobs").then((r) => r.jobs.filter((j) => j.subject === name))]); }
    catch (e) { render(bar(name, null, "#/subjects"), offlineNote(e)); return; }
    draw(d, jobs);
    if (d.pending) poll(async () => { const n = await api(`/subjects/${enc}`); if (!n.pending) { stopPoll(); load(); } }, 4000);
  }
  function draw(d, jobs) {
    const termInput = el("input", { type: "text", placeholder: "Add a name or term", maxlength: "60", "aria-label": "Add a term" });
    const termForm = el("form", { class: "addrow inset", onsubmit: async (ev) => {
      ev.preventDefault();
      const t = termInput.value.trim();
      if (!t) return;
      try { await api(`/subjects/${enc}/terms`, { method: "POST", headers: jsonH, body: JSON.stringify({ add: [t] }) }); load(); } catch (e) { toast(e.message); }
    } }, termInput, el("button", { class: "add-btn", type: "submit", "aria-label": "Add term" }, icon("plus")));
    const terms = el("div", { class: "panel" },
      el("p", { class: "hint" }, "Words your Mac should recognise in this subject. Built from your slides; add or remove freely."),
      d.terms.length ? el("div", { class: "chips" }, [...d.terms.slice(0, showAll ? 999 : 12).map((t) => el("button", { class: "chip", "aria-label": `Remove ${t}`, onclick: async () => {
        try { await api(`/subjects/${enc}/terms`, { method: "POST", headers: jsonH, body: JSON.stringify({ remove: [t] }) }); load(); } catch (e) { toast(e.message); }
      } }, t, el("span", { class: "x", "aria-hidden": "true" }, "\u00d7"))),
        !showAll && d.terms.length > 12 ? el("button", { class: "chip", onclick: () => { showAll = true; draw(d, jobs); } }, `+${d.terms.length - 12} more`) : null]) : null,
      termForm);
    const pick = el("input", { type: "file", accept: "application/pdf,.pdf", id: "slides-file" });
    pick.addEventListener("change", async () => {
      const f = pick.files[0];
      if (!f) return;
      if (f.size > 40 * 1024 * 1024) { toast("That PDF is larger than 40 MB."); return; }
      toast("Sending slides\u2026", 2500);
      try {
        await api(`/subjects/${enc}/slides?name=${encodeURIComponent(f.name)}`, { method: "PUT", headers: { "Content-Type": "application/pdf" }, body: f });
        toast("Slides sent. Your Mac will pick out the terms.");
        load();
      } catch (e) { toast(e.message, 4000); }
    });
    const slides = el("div", { class: "panel" },
      d.slides.length ? d.slides.map((x) => el("div", { class: "row slide-row" },
        el("span", { class: "pdf-ico", "aria-hidden": "true" }, "PDF"),
        el("div", { class: "job-main" }, el("p", { class: "slide-name" }, x.name), el("p", { class: "subj-meta" }, mb(x.size))),
        el("button", { class: "chip", "aria-label": `Remove ${x.name}`, onclick: async () => {
          if (!confirm(`Remove ${x.name}?`)) return;
          try { await api(`/subjects/${enc}/slides/${x.id}`, { method: "DELETE" }); load(); } catch (e) { toast(e.message); }
        } }, "Remove"))) : el("p", { class: "hint" }, "Add the lecture slides as a PDF and your Mac turns them into terms for better transcripts."),
      d.pending ? el("p", { class: "hint" }, "Your Mac is reading the slides\u2026") : null,
      el("label", { class: "btn soft wide", for: "slides-file" }, "Add slides (PDF)"), pick);
    const menu = moreBtn("Subject options", () => [
      { label: "Rename subject", icon: "pencil", run: () => formSheet("Rename subject", [{ name: "name", label: "Name", value: name, maxlength: 40 }], "Rename", async (v) => {
        if (!v.name) throw new Error("The name can't be empty.");
        const r = await api(`/subjects/${enc}`, { method: "POST", headers: jsonH, body: JSON.stringify({ rename: v.name }) });
        if (localStorage.getItem("lecternLastSubject") === name) localStorage.setItem("lecternLastSubject", r.name);
        toast(`Renamed to ${r.name}`); location.replace(`#/subject/${encodeURIComponent(r.name)}`);
      }) },
      { label: "Delete subject", icon: "trash", danger: true, run: async () => {
        if (!confirm(`Delete the subject "${name}" with its terms and slides? Its ${jobs.length} lecture${jobs.length === 1 ? "" : "s"} stay, without a subject.`)) return;
        try {
          await api(`/subjects/${enc}`, { method: "DELETE" });
          if (localStorage.getItem("lecternLastSubject") === name) localStorage.removeItem("lecternLastSubject");
          toast("Subject deleted."); location.hash = "#/subjects";
        } catch (e) { toast(e.message); }
      } }]);
    render(bar(name, menu, "#/subjects"), el("div", { class: "split" },
      el("div", { class: "col-side" },
        el("h2", { class: "day" }, `Terms${d.terms.length ? " \u00b7 " + d.terms.length : ""}`), terms,
        el("h2", { class: "day" }, "Slides"), slides),
      el("div", { class: "col-main" },
        jobs.length ? el("h2", { class: "day" }, "Lectures") : null, ...jobs.map((j) => jobCard(j, true)))));
  }
  load();
}

// ---------- add / send ----------
function viewUpload() {
  stopPoll();
  if (upload) return drawProgress();
  const p = pending;
  const idle = "Voice Memos, Files or a video from Photos";
  const dTitle = el("span", { class: "drop-t" }, p ? p.file.name : "Choose a recording");
  const dSub = el("span", { class: "drop-s" }, p ? `${clock((p.dur || 0) * 1000)}  \u00b7  ${mb(p.file.size)}` : idle);
  const file = el("input", { type: "file", id: "f", accept: "audio/*,video/*,.m4a,.mp3,.wav,.mp4,.mov,.aac,.ogg,.opus,.webm,.caf,.flac" });
  const subject = el("input", { type: "text", name: "subject", autocomplete: "on", placeholder: "e.g. Statistics" });
  const title = el("input", { type: "text", name: "title", placeholder: "e.g. Week 5, regression" });
  const date = el("input", { type: "date", name: "date", value: isoDay(p ? p.file.lastModified : Date.now()) });
  const drop = el(p ? "div" : "label", { class: "drop" + (p ? " chosen" : ""), for: p ? null : "f" },
    el("span", { class: "drop-ico", "aria-hidden": "true" }), el("span", { class: "drop-txt" }, dTitle, dSub), p ? null : file);
  const go = el("button", { class: "btn key wide", type: "submit", disabled: !p }, "Send for transcription");
  const last = localStorage.getItem("lecternLastSubject"); if (last) subject.value = last;
  file.addEventListener("change", () => {
    const f = file.files[0];
    dTitle.textContent = f ? f.name : "Choose a recording";
    dSub.textContent = f ? `${mb(f.size)}  \u00b7  Change` : idle;
    drop.classList.toggle("chosen", !!f);
    go.disabled = !f;
    if (f && !title.value) title.value = f.name.replace(/\.[^.]+$/, "");
  });
  const seg = (v, label, checked) => el("label", {}, el("input", { type: "radio", name: "source", value: v, checked }), el("span", {}, label));
  const form = el("form", {
    onsubmit: (ev) => {
      ev.preventDefault();
      const f = p ? p.file : file.files[0]; if (!f) return;
      localStorage.setItem("lecternLastSubject", subject.value.trim());
      startUpload(f, { subject: subject.value.trim(), title: title.value.trim(), date: date.value,
        source: form.querySelector("input[name=source]:checked").value }, p?.recId);
    },
  },
    drop,
    el("div", { class: "panel" },
      el("label", {}, el("span", { class: "lab" }, "Subject"), subject),
      el("label", {}, el("span", { class: "lab" }, "Title"), title),
      el("label", {}, el("span", { class: "lab" }, "Date"), date),
      el("div", {}, el("span", { class: "lab" }, "Where was it recorded"),
        el("div", { class: "seg", role: "radiogroup", "aria-label": "Where was it recorded" },
          seg("room", "In the room", true), seg("call", "Online call", false)))),
    go);
  render(bar(p ? "Send recording" : "Add a file"), form);
}

async function startUpload(f, meta, recId) {
  const fp = recId ? "rec:" + recId : [f.name, f.size, f.lastModified].join("|");
  upload = { name: f.name, size: f.size, sent: 0, state: "Preparing\u2026", error: null, recId, file: f, meta };
  if (recId) pending = null;
  drawProgress();
  const ownLock = R.state === "idle";
  if (ownLock) await wake(true);
  try {
    const job = await retry(() => api("/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...meta, filename: f.name, size: f.size, fingerprint: fp }) }));
    let off = job.received || 0;
    if (off) upload.state = "Resuming where it stopped\u2026";
    while (off < f.size) {
      upload.sent = off; upload.state = "Sending"; drawProgress();
      try {
        const r = await retry(() => api(`/jobs/${job.id}/chunk?offset=${off}`,
          { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: f.slice(off, off + CHUNK) }));
        off = r.received;
      } catch (e) {
        if (e.status === 409 && e.body && typeof e.body.received === "number") { off = e.body.received; continue; }
        throw e;
      }
    }
    upload.sent = f.size; upload.state = "Finishing\u2026"; drawProgress();
    await retry(() => api(`/jobs/${job.id}/finish`, { method: "POST" }));
    if (recId) await DB.del(recId).catch(() => {});
    upload = null;
    toast("Sent. Your Mac will transcribe it as soon as it's awake.");
    location.hash = `#/j/${job.id}`;
  } catch (e) {
    upload.error = e.message; drawProgress();
  } finally {
    if (ownLock && R.state === "idle") await wake(false);
  }
}
async function retry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if ((e.status && e.status < 500) || i >= 8) throw e;
      if (upload) { upload.state = `Connection lost, retrying (${i + 1}/8)\u2026`; drawProgress(); }
      await sleep(Math.min(30000, 1500 * 2 ** i));
    }
  }
}
function drawProgress() {
  if (location.hash !== "#/add" || !upload) return;
  const u = upload, pct = Math.floor((100 * u.sent) / u.size);
  const fill = el("span", { class: "fill" });
  const view = [bar("Sending"),
    el("p", { class: "meta center" }, u.name),
    el("div", { class: "panel progress" },
      el("p", { class: "num" }, `${pct}%`),
      el("div", { class: "track", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 }, fill),
      el("p", { class: "hint" }, `${mb(u.sent)} of ${mb(u.size)}${u.error ? "" : `. ${u.state}`}`))];
  if (u.error) {
    view.push(el("p", { class: "err" }, u.error),
      el("button", { class: "btn key wide", onclick: () => { const { file, meta, recId } = u; upload = null; startUpload(file, meta, recId); } }, "Try again"),
      el("p", { class: "hint" }, "It picks up where the upload stopped."));
  } else {
    view.push(el("p", { class: "hint" }, "Feel free to go back home. Sending continues while the app is open."));
  }
  render(...view);
  requestAnimationFrame(() => (fill.style.transform = `scaleX(${pct / 100})`));
}

// ---------- phone check ----------
// Everything that recording in a lecture depends on: server, Mac, home-screen install, microphone, screen wake lock, storage.
async function viewCheck() {
  FX.reading(false);
  const rows = [];
  const list = el("div", { class: "checks" });
  const sum = el("p", { class: "meta" }, "Checking\u2026");
  const row = (state, title, detail, fix) => rows.push({ state, title, detail, fix });
  const draw = () => {
    list.replaceChildren(...rows.map((r) => el("div", { class: "check " + r.state },
      el("span", { class: "cdot", "aria-hidden": "true" }),
      el("div", {}, el("p", { class: "c-t" }, r.title), el("p", { class: "c-d" }, r.detail), r.fix ? el("p", { class: "c-f" }, r.fix) : null))));
    const bad = rows.filter((r) => r.state === "bad").length, warn = rows.filter((r) => r.state === "warn").length;
    sum.textContent = !rows.length ? "Checking\u2026" : bad ? `${bad} thing${bad > 1 ? "s" : ""} to fix.` : warn ? "Works, but a few things deserve attention." : "Everything looks good.";
  };
  const mic = el("button", { class: "btn soft wide", onclick: testMic }, "Test the microphone");
  const again = el("button", { class: "btn key wide", onclick: run }, "Check again");
  render(bar("Phone check"), sum, list, mic, again);

  async function testMic() {
    mic.disabled = true; mic.textContent = "Listening for 3 s, say something\u2026";
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ac = new (window.AudioContext || window.webkitAudioContext)(), an = ac.createAnalyser(); an.fftSize = 1024;
      ac.createMediaStreamSource(st).connect(an); ac.resume?.();
      const buf = new Uint8Array(1024); let peak = 0;
      const end = performance.now() + 3000;
      while (performance.now() < end) { an.getByteTimeDomainData(buf); let s2 = 0; for (const v of buf) s2 += (v - 128) ** 2; peak = Math.max(peak, Math.sqrt(s2 / buf.length)); await sleep(60); }
      st.getTracks().forEach((t) => t.stop()); ac.close().catch(() => {});
      toast(peak > 6 ? "The microphone hears you. All good." : "The microphone is quiet. Speak closer or check that nothing covers it.", 5000);
    } catch { toast("The microphone isn't allowed. Allow it in your phone's settings.", 5000); }
    mic.disabled = false; mic.textContent = "Test the microphone";
    run();
  }
  async function run() {
    rows.length = 0; draw();
    // server and Mac
    try {
      const t0 = performance.now(); const d = await api("/jobs"); const ms = Math.round(performance.now() - t0);
      row(ms < 1500 ? "ok" : "warn", "Server", `Responds in ${ms} ms.`, ms < 1500 ? "" : "Slow connection. Recordings are saved on the phone and catch up later.");
      const age = d.now - d.worker_seen;
      row(d.worker_seen && age < 90 ? "ok" : "warn", "Mac", !d.worker_seen ? "Has not connected yet." : age < 90 ? "Connected, transcribes right away." : `Last seen ${ago(age)}.`,
        d.worker_seen && age < 90 ? "" : "Live text won't run until the Mac is awake. You can still record; the transcript is finished later.");
    } catch (e) {
      row("bad", "Server", e.status === 403 ? e.message : "Can't connect.", "Turn on Tailscale in your phone and try again.");
    }
    // install and environment
    const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
    row(standalone ? "ok" : "warn", "Home-screen app", standalone ? "Launched from the home screen." : "Running in the browser.", standalone ? "" : "Safari: Share, then Add to Home Screen. Only then does the screen stay on and recordings get persistent storage.");
    row(isSecureContext ? "ok" : "bad", "Secure connection", isSecureContext ? "HTTPS." : "Recording doesn't work without HTTPS.", isSecureContext ? "" : "Open the address over https.");
    // recording
    const mime = window.MediaRecorder ? ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((m) => MediaRecorder.isTypeSupported(m)) : null;
    row(mime ? "ok" : "bad", "Recording in the app", mime ? `Supported (${mime.split(";")[0]}).` : "This browser can't record.", mime ? "" : "Use Voice Memos and Add a file.");
    let perm = "";
    try { perm = (await navigator.permissions.query({ name: "microphone" })).state; } catch { /* Safari may not support this */ }
    row(perm === "granted" ? "ok" : perm === "denied" ? "bad" : "warn", "Microphone", perm === "granted" ? "Allowed." : perm === "denied" ? "Blocked." : "Permission is requested on the first recording.",
      perm === "denied" ? "Settings, Safari, Microphone, Allow." : perm === "granted" ? "" : "Use the button below to try the microphone now.");
    // screen and storage
    let wl = "bad";
    if ("wakeLock" in navigator) { try { const l = await navigator.wakeLock.request("screen"); await l.release(); wl = "ok"; } catch { wl = "warn"; } }
    row(wl, "Screen stays on", wl === "ok" ? "Works, the screen won't lock while recording." : wl === "warn" ? "The browser refused right now." : "Not supported.",
      wl === "ok" ? "" : "Turn off Low Power Mode and set Auto-Lock to Never, or record in Voice Memos.");
    let persisted = false;
    try { persisted = (await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()); } catch { /* */ }
    let free = "";
    try { const e = await navigator.storage.estimate(); free = `, about ${mb(Math.max(0, e.quota - e.usage))} free`; } catch { /* */ }
    row(persisted ? "ok" : "warn", "Phone storage", persisted ? `Persistent${free}.` : `May be cleared when space runs low${free}.`, persisted ? "" : "Adding the app to the home screen usually secures storage.");
    try {
      const k = "check-" + Date.now();
      await DB.put({ id: k, started: Date.now(), dur: 0, done: true, mime: "x" }); await DB.del(k);
      row("ok", "Saving recordings", "Writing to the phone works.", "");
    } catch { row("bad", "Saving recordings", "Writing to the phone failed.", "Private browsing can't do this. Open the app from the home screen."); }
    const sw = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/lectern/").catch(() => null) : null;
    row(sw ? "ok" : "warn", "Offline shell", sw ? "Active, the app opens even without a connection." : "Not installed yet.", sw ? "" : "Open the app once more.");
    draw();
  }
  run();
}

// ---------- naming a recording after it ends ----------
async function viewName(id) {
  FX.reading(false);
  let j;
  try { j = await api(`/jobs/${id}`); } catch { location.hash = "#/"; return; }
  const subject = el("input", { type: "text", name: "subject", autocomplete: "on", placeholder: "e.g. Statistics" });
  subject.value = j.subject || localStorage.getItem("lecternLastSubject") || "";
  const title = el("input", { type: "text", name: "title", placeholder: "e.g. Week 5, regression" });
  title.value = j.title || "";
  const seg = (v, label) => el("label", {}, el("input", { type: "radio", name: "source", value: v, checked: (j.source || "room") === v }), el("span", {}, label));
  const form = el("form", {
    onsubmit: async (ev) => {
      ev.preventDefault();
      localStorage.setItem("lecternLastSubject", subject.value.trim());
      try {
        await api(`/jobs/${id}/meta`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subject: subject.value.trim(), title: title.value.trim(), source: form.querySelector("input[name=source]:checked").value }) });
      } catch (e) { toast(e.message); return; }
      location.hash = `#/j/${id}`;
    },
  },
    el("label", {}, el("span", { class: "lab" }, "Subject"), subject),
    el("label", {}, el("span", { class: "lab" }, "Title"), title),
    el("div", {}, el("span", { class: "lab" }, "Where was it recorded"),
      el("div", { class: "seg", role: "radiogroup", "aria-label": "Where was it recorded" }, seg("room", "In the room"), seg("call", "Online call"))),
    el("button", { class: "btn key wide", type: "submit" }, "Save"));
  render(bar("Name this recording"),
    el("p", { class: "meta" }, "The full transcript is already being made. These details just make it easier to find."), form,
    el("button", { class: "btn soft wide", type: "button", onclick: async () => { try { continueRec(await api(`/jobs/${id}`)); } catch (e) { toast(e.message); } } }, "Continue recording"),
    el("a", { class: "btn quiet wide", href: `#/j/${id}` }, "Skip"));
}

// ---------- detail: transcript and notes ----------
async function viewJob(id, tab = "transcript") {
  FX.reading(true);
  let j;
  try { j = await api(`/jobs/${id}`); } catch (e) {
    render(bar("Lecture"), e.status === 404 ? el("p", { class: "empty" }, "This lecture no longer exists.") : offlineNote(e));
    return;
  }
  if (j.status === "done") {
    const [md, notes] = await Promise.all([api(`/jobs/${id}/result`).catch(() => ""), api(`/jobs/${id}/notes`).catch(() => "")]);
    if (j.polish === "working") {  // the polished transcript replaces this one when ready
      poll(async () => {
        if (location.hash !== `#/j/${id}`) return stopPoll();
        const n = await api(`/jobs/${id}`);
        if (n.polish !== "working") { stopPoll(); viewJob(id, tab); }
      }, 5000);
    }
    return drawDone(j, md, notes, tab);
  }
  drawWaiting(j);
  if (j.status !== "error") {
    let sig = JSON.stringify([j.status, j.phase, j.phase_text]);
    poll(async () => {
      if (location.hash !== `#/j/${id}`) return stopPoll();
      const n = await api(`/jobs/${id}`);
      const s = JSON.stringify([n.status, n.phase, n.phase_text]);
      if (s === sig) return;
      sig = s;
      if (n.status === "done" || n.status === "error") { stopPoll(); return viewJob(id); }
      drawWaiting(n);
    }, 4000);
  }
}
function facts(j) {
  const chip = tint(el("button", { class: "subj-chip" + (j.subject ? "" : " empty"), type: "button", "aria-label": j.subject ? `Subject: ${j.subject}. Change` : "Add to a subject",
    onclick: () => pickSubject(j.subject, async (name) => {
      try { const n = await api(`/jobs/${j.id}/meta`, { method: "POST", headers: jsonH, body: JSON.stringify({ subject: name }) }); Object.assign(j, n); toast(name ? `Moved to ${name}` : "Subject removed"); route(); }
      catch (e) { toast(e.message); }
    }) }, j.subject ? el("span", { class: "dot" }) : icon("plus", "sm"), j.subject || "Add to a subject"), j.subject);
  return el("div", { class: "facts" }, chip,
    el("p", { class: "meta" }, [shortDate(j.date), timeOf(j), dur(j.duration_s), j.source === "call" ? "online call" : null].filter(Boolean).join("  \u00b7  ")));
}
// Choosing a subject: existing ones as keys in their colours, a field for a new one, or none.
async function pickSubject(current, onPick, opts = {}) {
  let subs = [];
  try { subs = (await api("/subjects")).subjects.map((x) => x.name); } catch { /* offline: only a new name can be typed */ }
  const close = () => scrim.remove();
  const choose = (name) => { close(); if (opts.always || (name || "") !== (current || "")) onPick(name); };
  const input = el("input", { type: "text", placeholder: "New subject, e.g. Statistics", maxlength: "40", "aria-label": "New subject", enterkeyhint: "done" });
  const keys = el("div", { class: "subj-keys" }, subs.map((n) => tint(el("button", { type: "button", class: "subj-key" + (n === current ? " on" : ""), "aria-pressed": String(n === current), onclick: () => choose(n) },
    el("span", { class: "subj-key-l", "aria-hidden": "true" }, n.slice(0, 1).toUpperCase()), el("span", { class: "subj-key-n" }, n)), n)));
  const sheet = el("form", { class: "sheet", role: "dialog", "aria-label": "Choose a subject", onsubmit: (e) => { e.preventDefault(); const n = input.value.trim(); if (n) { localStorage.setItem("lecternLastSubject", n); choose(n); } } },
    el("p", { class: "sheet-t" }, opts.title || "Subject"),
    opts.hint ? el("p", { class: "hint" }, opts.hint) : null,
    subs.length ? keys : el("p", { class: "hint" }, "No subjects yet. Type the first one below."),
    el("div", { class: "addrow inset" }, input, el("button", { class: "add-btn", type: "submit", "aria-label": "Add subject" }, icon("plus"))),
    el("div", { class: "actions" },
      el("button", { class: "btn soft", type: "button", onclick: close }, "Cancel"),
      current || opts.always ? el("button", { class: "btn quiet", type: "button", onclick: () => choose("") }, opts.noneLabel || "No subject") : el("span")));
  const scrim = el("div", { class: "sheet-scrim", onclick: (e) => { if (e.target === scrim) close(); } }, sheet);
  scrim.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  document.body.append(scrim);
  (sheet.querySelector(".subj-key.on") || sheet.querySelector(".subj-key") || input).focus({ preventScroll: true });
}
function drawWaiting(j) {
  const parts = [bar(titleOf(j), trashBtn(j)), facts(j)];
  if (j.status === "error") {
    parts.push(el("p", { class: "err" }, j.error || "The transcription failed."));
    if (!j.audio_deleted) parts.push(player(j));
    if (!j.audio_deleted) parts.push(el("button", { class: "btn key wide", onclick: async () => {
      try { await api(`/jobs/${j.id}/retry`, { method: "POST" }); viewJob(j.id); } catch (e) { toast(e.message); }
    } }, "Try transcribing again"));
  } else {
    const text = j.status === "transcribing" ? [PHASE[j.phase] || "Transcribing", j.phase_text].filter(Boolean).join(": ")
      : j.status === "queued" ? "Waiting for your Mac. If it's awake, it starts right away; if it's asleep, it starts when you open it."
      : j.live ? "The recording is either still running or was interrupted. The rest is sent from your phone when you open the app."
      : `Sent ${Math.floor((100 * j.received) / j.size)}%. The upload didn't finish; add the same file again and it resumes.`;
    parts.push(el("div", { class: "waiting" }, statusChip(j, STATUS[j.status]), el("p", {}, text)));
    if (canContinue(j) && j.live) parts.push(el("button", { class: "btn soft wide", type: "button", onclick: () => continueRec(j) }, "Continue recording"));
  }
  render(...parts);
}
let TAB_SEEN = { id: null, tab: null };
function tabsFor(j, md, notes, tab) {
  const moved = TAB_SEEN.id === j.id && TAB_SEEN.tab !== tab;  // the pill slides only when you switch, not on arrival
  TAB_SEEN = { id: j.id, tab };
  return el("div", { class: "tabs slide" + (moved ? " moved" : ""), role: "tablist", "data-sel": tab },
    el("button", { role: "tab", "aria-selected": String(tab === "transcript"), onclick: () => drawDone(j, md, notes, "transcript") }, "Transcript"),
    el("button", { role: "tab", "aria-selected": String(tab === "notes"), onclick: () => drawDone(j, md, notes, "notes") },
      "Notes", notes ? el("span", { class: "has", "aria-label": "saved" }) : null));
}
function timeline(j) {  // the whole lecture as a bar: marks as flags, tap anywhere to jump there
  const total = j.duration_s || 0;
  if (total < 20) return null;
  const bar = el("div", { class: "tl-track" });
  for (const t of j.marks || []) {
    const m = el("span", { class: "tl-mark" });
    m.style.setProperty("--x", `${Math.min(100, (100 * t) / total)}%`);
    bar.append(m);
  }
  const box = tint(el("div", { class: "timeline", role: "slider", "aria-label": "Jump in the transcript", "aria-valuemin": "0", "aria-valuemax": String(Math.round(total)), tabindex: "0",
    onclick: (ev) => { const r = bar.getBoundingClientRect(); seekTo(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * total); } },
    el("span", { class: "tl-t" }, "0:00"), bar, el("span", { class: "tl-t" }, hms(total))), j.subject);
  return box;
}
function marksStrip(j) {
  if (!j.marks || !j.marks.length) return null;
  return el("div", { class: "chips", "aria-label": "Marked moments" }, j.marks.map((t) => el("span", { class: "chip mark split-chip" },
    el("button", { type: "button", class: "mk-go", "aria-label": `Go to ${hms(t)}`, onclick: () => seekTo(t) }, icon("flag", "sm"), hms(t)),
    el("button", { type: "button", class: "mk-x", "aria-label": `Remove mark ${hms(t)}`, onclick: async () => {
      try { const n = await api(`/jobs/${j.id}/marks`, { method: "POST", headers: jsonH, body: JSON.stringify({ remove: [t] }) }); j.marks = n.marks; toast(`Mark ${hms(t)} removed`); route(); }
      catch (e) { toast(e.message); }
    } }, "\u00d7"))));
}
// ---------- playback ----------
// Where you stopped listening, per lecture (kept on this device only).
const POS_KEY = "lecternPos";
function positions() { try { return JSON.parse(localStorage.getItem(POS_KEY) || "{}"); } catch { return {}; } }
function savePos(id, t) {
  const p = positions();
  p[id] = { t: Math.round(t), at: Date.now() };
  const keep = Object.entries(p).sort((a, b) => b[1].at - a[1].at).slice(0, 60);
  localStorage.setItem(POS_KEY, JSON.stringify(Object.fromEntries(keep)));
}
let RESUME = null;  // { id, play } set by the home card
let PLAYER = null;  // { audio, jobId, ui }
function seekTo(t, play = false) {
  scrollToT(t);
  if (!PLAYER || !PLAYER.audio.isConnected) return;
  PLAYER.audio.currentTime = Math.max(0, t);
  if (play) PLAYER.audio.play().catch(() => {});
}
function player(j) {
  if (j.audio_deleted) return el("p", { class: "hint player-note" }, "The recording of this lecture wasn't kept. New recordings and files are kept so you can play them back.");
  const audio = el("audio", { preload: "metadata", src: `/lectern/media/${j.id}` });
  const total = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : j.duration_s || 0);
  const playBtn = el("button", { class: "knob play", type: "button", "aria-label": "Play" }, icon("play", "fill"));
  const range = el("input", { type: "range", min: "0", max: "1000", value: "0", step: "1", "aria-label": "Position in the recording" });
  const cur = el("span", { class: "p-t" }, "0:00"), end = el("span", { class: "p-t" }, hms(j.duration_s || 0));
  const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
  let si = 0, dragging = false;
  const speed = el("button", { class: "key-btn", type: "button", "aria-label": "Playback speed" }, "1\u00d7");
  speed.onclick = () => { si = (si + 1) % SPEEDS.length; audio.playbackRate = SPEEDS[si]; speed.textContent = `${SPEEDS[si]}\u00d7`; };
  const skip = (d) => { audio.currentTime = Math.max(0, Math.min(total() || 1e9, audio.currentTime + d)); };
  playBtn.onclick = () => (audio.paused ? audio.play().catch((e) => toast(e.message || "Can't play this recording.")) : audio.pause());
  const sync = () => {
    const on = !audio.paused;
    playBtn.replaceChildren(icon(on ? "pause" : "play", "fill"));
    playBtn.setAttribute("aria-label", on ? "Pause" : "Play");
    playBtn.classList.toggle("on", on);
  };
  audio.addEventListener("play", sync);
  audio.addEventListener("pause", sync);
  audio.addEventListener("loadedmetadata", () => {
    end.textContent = hms(total());
    const saved = positions()[j.id], T = total();
    if (saved && saved.t > 5 && (!T || saved.t < T - 5) && audio.currentTime < 1) audio.currentTime = saved.t;  // open where you left off
    if (RESUME && RESUME.id === j.id) { const go = RESUME.play; RESUME = null; if (go) audio.play().catch(() => toast("Tap play to continue.")); }
  });
  let lastSave = 0;
  const keepPos = () => { if (audio.currentTime > 1) savePos(j.id, audio.currentTime); };
  audio.addEventListener("pause", keepPos);
  audio.addEventListener("timeupdate", () => { const now = Date.now(); if (now - lastSave > 5000 && !audio.paused) { lastSave = now; keepPos(); } });
  let lastRow = null;
  audio.addEventListener("timeupdate", () => {
    const t = audio.currentTime, T = total();
    cur.textContent = hms(t);
    if (!dragging && T) range.value = String(Math.round((1000 * t) / T));
    box.style.setProperty("--p", `${T ? (100 * t) / T : 0}%`);
    box.style.setProperty("--pn", T ? (t / T).toFixed(4) : "0");
    const rows = [...document.querySelectorAll(".min[data-t]")].filter((r) => +r.dataset.t <= t);
    const row = rows[rows.length - 1] || null;
    if (row !== lastRow) { lastRow?.classList.remove("now"); row?.classList.add("now"); lastRow = row; }
  });
  audio.addEventListener("error", () => { box.replaceChildren(el("p", { class: "hint player-note" }, "This recording can't be played here.")); });
  range.addEventListener("input", () => { dragging = true; const t = (+range.value / 1000) * total(); cur.textContent = hms(t); box.style.setProperty("--p", `${range.value / 10}%`); box.style.setProperty("--pn", String(range.value / 1000)); });
  range.addEventListener("change", () => { dragging = false; audio.currentTime = (+range.value / 1000) * total(); });
  const del = el("button", { class: "btn quiet sm", type: "button", onclick: async () => {
    if (!confirm("Delete the recording of this lecture? The transcript and notes stay. This can't be undone.")) return;
    try { audio.pause(); await api(`/jobs/${j.id}/audio`, { method: "DELETE" }); j.audio_deleted = true; box.replaceWith(player(j)); toast("Recording deleted."); } catch (e) { toast(e.message); }
  } }, "Delete recording");
  const track = el("div", { class: "p-track" }, cur, range, end);
  api(`/jobs/${j.id}/peaks`).then((d) => {
    const pk = d && d.peaks;
    if (!pk || !pk.length) return;
    const n = 96, bars = [];  // fewer, wider bars read better than 600 hairlines
    for (let i = 0; i < n; i++) {
      const a = Math.floor((i * pk.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * pk.length) / n));
      bars.push(Math.max(...pk.slice(a, b)) / 255);
    }
    const draw = (cls) => {
      const svg = SVG("svg", { class: "wave-svg " + cls, viewBox: `0 0 ${n * 4} 40`, preserveAspectRatio: "none", "aria-hidden": "true" });
      bars.forEach((v, i) => { const h = Math.max(2, v * 36); svg.append(SVG("rect", { x: i * 4 + 0.6, y: 20 - h / 2, width: 2.6, height: h, rx: 1.3 })); });
      return svg;
    };
    const wave = el("div", { class: "wave" }, draw("base"), el("div", { class: "wave-played" }, draw("lit")));
    const T = j.duration_s || 0;
    if (T) for (const t of j.marks || []) {  // marks sit on the waveform itself, so the separate timeline isn't needed
      const m = el("span", { class: "wave-mark" });
      m.style.left = `calc(8px + (100% - 16px) * ${Math.min(1, t / T).toFixed(4)})`;
      wave.append(m);
    }
    document.querySelector(".timeline")?.remove();
    range.before(wave);
    track.classList.add("has-wave");
    wave.append(range);  // the (invisible) range stays on top: dragging, tapping and the keyboard still work
  }).catch(() => {});
  const box = el("section", { class: "player", "aria-label": "Playback" }, audio,
    el("div", { class: "p-row" },
      el("button", { class: "knob sm", type: "button", "aria-label": "Back 15 seconds", onclick: () => skip(-15) }, icon("back15")),
      playBtn,
      el("button", { class: "knob sm", type: "button", "aria-label": "Forward 15 seconds", onclick: () => skip(15) }, icon("fwd15"))),
    track,
    el("div", { class: "p-foot" }, speed));
  PLAYER = { audio, jobId: j.id };
  return box;
}
function scrollToT(t) {
  const rows = [...document.querySelectorAll(".min[data-t]")].filter((r) => +r.dataset.t <= t);
  (rows[rows.length - 1] || document.querySelector(".min"))?.scrollIntoView({ block: "center", behavior: "smooth" });
}
function applyFind() {  // coming from search: highlight the words and jump to the match
  if (!FIND) return;
  const f = FIND; FIND = null;
  const root = document.querySelector(f.tab === "notes" ? ".notes" : ".reading");
  if (root) highlightIn(root, f.words);
  if (f.t != null) scrollToT(f.t);
  else root?.querySelector("mark")?.scrollIntoView({ block: "center", behavior: "smooth" });
}
function drawDone(j, md, notes, tab) {
  if (FIND && FIND.tab === "notes" && notes) tab = "notes";
  if (tab === "notes" && !notes) return editNotes(j, md, "");
  const name = `${(j.subject || "lecture").replace(/[^\w.-]+/g, "-")}-${j.date}`;
  const tools = tab === "transcript"
    ? [el("div", { class: "actions" },
        el("button", { class: "btn key wide", onclick: () => copy(NOTES_PROMPT + md, "Copied with the instructions. Paste it into your notes assistant.") }, "Copy for notes assistant"),
        el("button", { class: "btn soft", onclick: () => copy(md, "Transcript copied.") }, "Transcript only"),
        el("button", { class: "btn soft", onclick: () => share(md, name + "-transcript.md") }, "Share")),
      timeline(j), marksStrip(j), el("p", { class: "hint tap-hint" }, matchMedia("(hover: hover)").matches ? "Click a word to fix it. Click a time to play from there." : "Tap a word to fix it. Tap a time to play from there.")]
    : [el("div", { class: "actions" },
        el("button", { class: "btn soft", onclick: () => copy(notes, "Notes copied.") }, "Copy"),
        el("button", { class: "btn soft", onclick: () => editNotes(j, md, notes) }, "Edit"))];
  const text = tab === "transcript" ? transcript(md, j.marks || []) : el("article", { class: "reading notes" }, renderNotes(notes));
  const keep = PLAYER && PLAYER.jobId === j.id && PLAYER.audio.isConnected ? PLAYER.audio.closest(".player") : null;  // switching tabs keeps playing
  render(bar(titleOf(j), trashBtn(j, md, notes)), facts(j),
    j.polish === "working" ? el("p", { class: "hint" }, "Polishing grammar and spelling. The text updates when it's done.") : null,
    el("div", { class: "split reader" }, el("div", { class: "col-side" }, keep || player(j), tabsFor(j, md, notes, tab), ...tools), el("div", { class: "col-main" }, text)));
  applyFind();
  const rd = document.querySelector(".reading:not(.notes)");
  rd?.addEventListener("click", (ev) => { if (!ev.target.closest(".seek")) { hoverMark.remove(); onWordTap(ev, j, md, notes); } });
  if (rd && matchMedia("(hover: hover)").matches) {
    rd.addEventListener("pointermove", wordHover);
    rd.addEventListener("pointerleave", () => hoverMark.remove());
  }
}

// iOS leaves fixed elements (the dock) shifted up after the keyboard closes on a short page; hide the dock while
// typing and put the viewport back afterwards.
const isField = (t) => t && t.matches && t.matches("input[type=text], input[type=search], input:not([type]), textarea");
document.addEventListener("focusin", (e) => { if (isField(e.target)) document.body.classList.add("typing"); });
document.addEventListener("focusout", (e) => {
  if (!isField(e.target)) return;
  setTimeout(() => {
    if (isField(document.activeElement)) return;
    document.body.classList.remove("typing");
    window.scrollTo(window.scrollX, window.scrollY);  // makes iOS recompute the layout viewport
  }, 120);
});

// ---------- corrections list ----------
async function viewCorrections() {
  FX.reading(false);
  const list = el("div");
  render(bar("Corrections"), el("p", { class: "meta" }, "Applied to every new transcript, live and final. Add them by tapping a word in a transcript."), list);
  async function load() {
    try {
      const { rules } = await api("/corrections");
      list.replaceChildren(...(rules.length ? [el("div", { class: "panel" }, rules.slice().reverse().map((r) => el("div", { class: "row" },
        el("span", {}, el("span", { class: "subj-meta" }, r.wrong), "  \u2192  ", r.right),
        el("span", { class: "row-btns" },
        el("button", { class: "chip", "aria-label": `Edit ${r.wrong}`, onclick: () => formSheet("Edit correction", [
          { name: "wrong", label: "When the transcript says", value: r.wrong, maxlength: 60 },
          { name: "right", label: "Write instead", value: r.right, maxlength: 80 }], "Save", async (v) => {
          if (!v.wrong || !v.right) throw new Error("Fill in both words.");
          if (v.wrong.toLowerCase() !== r.wrong.toLowerCase()) await api("/corrections", { method: "POST", headers: jsonH, body: JSON.stringify({ remove: r.wrong }) });
          await api("/corrections", { method: "POST", headers: jsonH, body: JSON.stringify({ add: { wrong: v.wrong, right: v.right } }) });
          load();
        }) }, "Edit"),
        el("button", { class: "chip", "aria-label": `Remove ${r.wrong}`, onclick: async () => {
          try { await api("/corrections", { method: "POST", headers: jsonH, body: JSON.stringify({ remove: r.wrong }) }); load(); } catch (e) { toast(e.message); }
        } }, "Remove")))))] : [el("p", { class: "empty" }, "No corrections yet. Tap a word in any transcript to fix it.")]));
    } catch (e) { list.replaceChildren(offlineNote(e)); }
  }
  load();
}

// ---------- tap a word to fix it ----------
const WORD_CH = /[\p{L}\p{N}'\u2019-]/u;
function wordAt(ev) {
  let node, off;
  if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(ev.clientX, ev.clientY); if (!r) return null; node = r.startContainer; off = r.startOffset; }
  else if (document.caretPositionFromPoint) { const c = document.caretPositionFromPoint(ev.clientX, ev.clientY); if (!c) return null; node = c.offsetNode; off = c.offset; }
  if (!node || node.nodeType !== 3) return null;
  const para = node.parentElement && node.parentElement.closest(".min p");
  if (!para) return null;
  const t = node.nodeValue;
  let a = off, b = off;
  while (a > 0 && WORD_CH.test(t[a - 1])) a--;
  while (b < t.length && WORD_CH.test(t[b])) b++;
  if (a === b) return null;
  const pre = document.createRange(); pre.setStart(para, 0); pre.setEnd(node, a);
  return { para, word: t.slice(a, b), offset: pre.toString().length, t0: +para.parentElement.dataset.t };
}
// With a mouse or trackpad, the word under the pointer is outlined, so it's clear what a click will fix.
const hoverMark = el("span", { class: "word-hover", "aria-hidden": "true" });
function wordHover(ev) {
  if (ev.pointerType && ev.pointerType !== "mouse") return;
  const hit = wordAt(ev);
  if (!hit) { hoverMark.remove(); return; }
  const walker = document.createTreeWalker(hit.para, NodeFilter.SHOW_TEXT);
  let pos = 0, node;
  while ((node = walker.nextNode())) {
    const len = node.nodeValue.length;
    if (pos + len >= hit.offset + hit.word.length) break;
    pos += len;
  }
  if (!node) { hoverMark.remove(); return; }
  const r = document.createRange();
  r.setStart(node, hit.offset - pos); r.setEnd(node, hit.offset - pos + hit.word.length);
  const b = r.getBoundingClientRect();
  Object.assign(hoverMark.style, { left: `${b.left + scrollX - 3}px`, top: `${b.top + scrollY - 1}px`, width: `${b.width + 6}px`, height: `${b.height + 2}px` });
  if (!hoverMark.isConnected) document.body.append(hoverMark);
}
function mdBlocks(md) {  // where each timestamp block's text starts in the markdown
  const out = new Map(), re = /\[(\d\d):(\d\d):(\d\d)\]\n([^[]*)/g;
  let m;
  while ((m = re.exec(md))) {
    const lead = m[4].length - m[4].trimStart().length;
    out.set(+m[1] * 3600 + +m[2] * 60 + +m[3], m.index + m[0].length - m[4].length + lead);
  }
  return out;
}
function wordRe(word) { return new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu"); }
function keepCase(found, right) { return found[0] === found[0].toUpperCase() && found[0] !== found[0].toLowerCase() && right ? right[0].toUpperCase() + right.slice(1) : right; }
function bodyStart(md) { const h = md.match(/^---[\s\S]*?\n---\n/); return h ? h[0].length : 0; }
function countWord(md, word) { return (md.slice(bodyStart(md)).match(wordRe(word)) || []).length; }
function onWordTap(ev, j, md, notes) {
  if (window.getSelection && String(window.getSelection()).length) return;  // selecting text, not tapping
  const hit = wordAt(ev);
  if (!hit) return;
  if (j.polish === "working") { toast("The transcript is being polished. Try again in a moment."); return; }
  const count = countWord(md, hit.word);
  const text = hit.para.textContent, a = hit.offset, b = a + hit.word.length;
  const ctx = el("p", { class: "fix-ctx" }, (a > 50 ? "\u2026" : "") + text.slice(Math.max(0, a - 50), a), el("mark", {}, hit.word), text.slice(b, b + 50) + (b + 50 < text.length ? "\u2026" : ""));
  const input = el("input", { type: "text", "aria-label": "Correct spelling", autocapitalize: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "done" });
  input.value = hit.word;
  const all = el("input", { type: "checkbox", checked: count > 1 });
  const always = el("input", { type: "checkbox" });  // off by default: a rule like "místa → místo" would break correct text elsewhere
  const alwaysText = el("span", {});
  const syncAlways = () => { alwaysText.textContent = `Always replace \u201c${hit.word}\u201d with \u201c${input.value.trim() || "\u2026"}\u201d in future transcripts`; };
  const close = () => sheet.remove();
  const save = el("button", { class: "btn key", type: "submit" }, "Fix");
  const sheet = el("div", { class: "sheet-scrim", onclick: (e) => { if (e.target === sheet) close(); } },
    el("form", { class: "sheet", role: "dialog", "aria-label": "Fix a word", onsubmit: async (e) => {
      e.preventDefault();
      const nw = input.value.trim();
      if (!nw || nw === hit.word) return close();
      let out = null;
      if (all.checked) {
        const st = bodyStart(md);
        out = md.slice(0, st) + md.slice(st).replace(wordRe(hit.word), (f) => keepCase(f, nw));
      } else {
        const pos = mdBlocks(md).get(hit.t0);
        if (pos != null && md.substr(pos + a, hit.word.length) === hit.word) out = md.slice(0, pos + a) + nw + md.slice(pos + b);
      }
      if (!out) { toast("Couldn't find that word in the transcript."); return; }
      save.disabled = true;
      try {
        await api(`/jobs/${j.id}/transcript`, { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: out });
        if (always.checked) await api("/corrections", { method: "POST", headers: jsonH, body: JSON.stringify({ add: { wrong: hit.word, right: nw } }) });
      } catch (err) { toast(err.message, 4000); save.disabled = false; return; }
      close();
      const y = window.scrollY;
      drawDone(j, out, notes, "transcript");
      window.scrollTo(0, y);
      toast(always.checked ? "Fixed. Future transcripts will get it right too." : "Fixed.");
    } },
      el("h2", { class: "sheet-t" }, "Fix word"), ctx, input,
      count > 1 ? el("label", { class: "check-row" }, all, `All ${count} in this lecture`) : null,
      el("label", { class: "check-row" }, always, alwaysText),
      el("p", { class: "hint" }, "Use \u201calways\u201d for names and words that are never right, not for real words that were just misheard here."),
      el("div", { class: "actions" }, el("button", { class: "btn soft", type: "button", onclick: close }, "Cancel"), save)));
  input.addEventListener("input", syncAlways);
  syncAlways();
  document.body.append(sheet);
  input.focus(); input.select();
}
function editNotes(j, md, notes) {
  const ta = el("textarea", { rows: 14, placeholder: "Paste the notes your assistant made from the transcript." });
  ta.value = notes;
  const save = el("button", { class: "btn key wide", onclick: async () => {
    save.disabled = true;
    const text = ta.value.trim() ? ta.value : "";
    try {
      await api(`/jobs/${j.id}/notes`, { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: text });
      toast(text ? "Notes saved." : "Notes deleted.");
      if (text) drawDone(j, md, text, "notes"); else drawDone(j, md, "", "transcript");
    } catch (e) { toast(e.message); save.disabled = false; }
  } }, "Save notes");
  render(bar(titleOf(j), trashBtn(j, md, notes)), facts(j), tabsFor(j, md, notes, "notes"),
    el("label", { class: "notes-edit" }, el("span", { class: "lab" }, notes ? "Edit notes" : "Notes from your assistant"), ta), save,
    notes ? null : el("p", { class: "hint gap" }, "On the Transcript tab tap Copy for notes assistant, paste it into your assistant, and copy the result back here."));
}
function transcript(md, marks = []) {
  const box = el("article", { class: "reading", "aria-label": "Transcript" });
  const body = md.replace(/^---[\s\S]*?\n---\n/, "");
  const re = /\[(\d\d:\d\d:\d\d)\]\n([^[]*)/g;
  let m, any = false;
  while ((m = re.exec(body))) {
    const text = m[2].trim();
    if (!text) continue;
    any = true;
    const t0 = +m[1].slice(0, 2) * 3600 + +m[1].slice(3, 5) * 60 + +m[1].slice(6, 8);
    const marked = marks.some((x) => x >= t0 && x < t0 + 30);
    const label = m[1].replace(/^00:/, "");
    const row = el("div", { class: "min" + (marked ? " marked" : ""), "data-t": String(t0) },
      el("button", { class: "seek", type: "button", "aria-label": `Play from ${label}`, onclick: () => seekTo(t0, true) }, el("time", {}, label)), el("p", {}, text));
    box.append(row);
  }
  if (!any) box.append(el("p", {}, body.trim()));
  return box;
}
function inline(text) {
  return text.split(/(\*\*[^*]+\*\*)/).map((s) => (s.startsWith("**") && s.endsWith("**") && s.length > 4 ? el("strong", {}, s.slice(2, -2)) : s));
}
function renderNotes(md) {
  const out = []; let list = null;
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    const h = line.match(/^(#{1,4})\s+(.*)/), li = line.match(/^\s*(?:[-*\u2022]|\d+[.)])\s+(.*)/);
    if (li) { if (!list) out.push(list = el("ul")); list.append(el("li", {}, inline(li[1]))); continue; }
    list = null;
    if (h) out.push(el(h[1].length <= 2 ? "h2" : "h3", {}, h[2].replace(/\*\*/g, "")));
    else if (line.trim()) out.push(el("p", {}, inline(line)));
  }
  return out;
}
async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch { toast("Copying failed. Try Share."); }
}
async function share(md, name) {
  const file = new File([md], name, { type: "text/plain" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); } catch { /* cancelled */ }
    return;
  }
  const a = el("a", { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); a.remove();
}
async function remove(j) {
  if (!confirm(`Delete "${titleOf(j)}" with its transcript and notes? This can't be undone.`)) return;
  try { await api(`/jobs/${j.id}`, { method: "DELETE" }); toast("Deleted."); location.hash = "#/"; }
  catch (e) { toast(e.message); }
}

// ---------- routing ----------
function route() {
  const h = location.hash || "#/";
  stopPoll();
  if (PLAYER && !h.startsWith(`#/j/${PLAYER.jobId}`)) PLAYER.audio.pause();  // leaving the lecture stops its playback
  FX.reading(false);
  window.scrollTo(0, 0);
  document.getElementById("menu")?.remove();
  dock.hidden = true;  // the dock is shown by the screens that use it
  if (h === "#/add") return viewUpload();
  if (h === "#/check") return viewCheck();
  if (h === "#/subjects") return viewSubjects();
  if (h === "#/corrections") return viewCorrections();
  const sj = h.match(/^#\/subject\/(.+)$/);
  if (sj) return viewSubject(decodeURIComponent(sj[1]));
  const nm = h.match(/^#\/name\/([0-9a-f]{32})$/);
  if (nm) return viewName(nm[1]);
  const m = h.match(/^#\/j\/([0-9a-f]{32})$/);
  if (m) return viewJob(m[1]);
  return viewHome();
}
// Page transitions: going deeper, the old page sinks back and the new one rises in from the right; going back
// mirrors it; switching between top-level screens cross-fades with a soft press. Browsers without View
// Transitions, and reduced motion, just switch.
const depthOf = (h) => /^#\/(j|name)\//.test(h) ? 2 : /^#\/(subject\/|add|check|corrections)/.test(h) ? 1 : 0;
let lastHash = location.hash || "#/";
const calm = matchMedia("(prefers-reduced-motion: reduce)");
function navigate() {
  const h = location.hash || "#/", from = depthOf(lastHash), to = depthOf(h);
  lastHash = h;
  if (!document.startViewTransition || calm.matches || document.hidden) return route();
  document.documentElement.dataset.nav = to > from ? "forward" : to < from ? "back" : "side";
  document.startViewTransition(() => new Promise((resolve) => {
    vtReady = resolve;
    route();
    setTimeout(() => { if (vtReady === resolve) { vtReady = null; resolve(); } }, 450);  // never hold the page for a slow request
  }));
}
addEventListener("hashchange", navigate);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (R.state !== "idle") { wake(true); return; }
  if (location.hash === "" || location.hash === "#/") refreshList();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/lectern/sw.js", { scope: "/lectern/" }).catch(() => {});
route();
