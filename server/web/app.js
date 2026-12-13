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
function mb(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : (b / 1e6).toFixed(b < 1e7 ? 1 : 0) + " MB"; }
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
function titleOf(j) { return j.title || j.subject || j.filename || "Lecture"; }
function statusText(j) {
  if (j.status === "transcribing") return PHASE[j.phase] || STATUS.transcribing;
  if (j.status === "uploading") return j.live ? "Recording" : `Sent ${Math.floor((100 * j.received) / j.size)}%`;
  return STATUS[j.status] || j.status;
}
function render(...nodes) { app.replaceChildren(...nodes.filter((n) => n != null && n !== false)); }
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
function bar(title, right) {
  return el("header", { class: "topbar" },
    el("a", { class: "round", href: "#/", "aria-label": "Back" }, el("span", { class: "chev", "aria-hidden": "true" })),
    el("h1", { class: "topbar-title" }, title),
    right || el("span", { class: "round-spacer", "aria-hidden": "true" }));
}
const trashBtn = (j) => el("button", { class: "round danger-round", "aria-label": "Delete lecture", onclick: () => remove(j) }, el("span", { class: "trash", "aria-hidden": "true" }));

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
  run: false, mem: new Blob([]), memStart: 0, prevDraft: [] };
function lvReset() {
  Object.assign(LV, { jobId: null, off: 0, p: null, again: false, err: null, segs: [], draft: "", rev: -1, seen: 0, now: 0,
    run: false, mem: new Blob([]), memStart: 0, prevDraft: [], words: [], shown: 0, nodes: [], ticking: false });
}
// New audio goes into memory first (so uploading never has to re-read everything from IndexedDB) and is dropped from
// memory once the server confirms it. IndexedDB keeps its own copy for safety.
function lvAdd(blob) { LV.mem = new Blob([LV.mem, blob]); lvPump(); }
function lvPump() {
  if (LV.p) { LV.again = true; return LV.p; }
  LV.p = (async () => {
    try {
      do {
        LV.again = false;
        if (!LV.jobId) {
          const j = await api("/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ live: true, filename: recName(R.rec), size: 0, date: isoDay(R.rec.started), source: "room",
              subject: localStorage.getItem("lecternLastSubject") || "", fingerprint: "rec:" + R.rec.id }) });
          LV.jobId = j.id; LV.off = j.received || 0; R.rec.jobId = j.id;
          await DB.put(R.rec);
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
function lvStatus() {
  if (LV.err) return "Connection lost. Saving on the phone, it will catch up.";
  if (!LV.jobId) return "Connecting\u2026";
  if (LV.now && LV.now - LV.seen > 90) return "Your Mac is asleep. Live text resumes when it wakes; the full transcript arrives after the recording.";
  if (!LV.segs.length && !LV.draft) return elapsed() < 20000 ? "Listening\u2026" : "No speech to transcribe yet.";
  return "Live";
}
// Words are revealed one after another at a calm, steady pace (faster only when a long backlog builds up), instead of a
// whole sentence appearing at once. Words that were already shown can still change silently when the Mac corrects them.
LV.words = []; LV.shown = 0; LV.nodes = []; LV.ticking = false;
function lvTarget() {
  const done = LV.segs.join(" ").split(/\s+/).filter(Boolean), draft = LV.draft.split(/\s+/).filter(Boolean);
  LV.words = done.map((t) => ({ t, draft: false })).concat(draft.map((t) => ({ t, draft: true })));
}
function lvPara() {
  const body = document.getElementById("live-body");
  if (!body) return null;
  let p = body.querySelector(".lv-text");
  if (!p) { p = el("p", { class: "lv-text" }); body.replaceChildren(p); LV.nodes = []; }
  if (LV.nodes.length && !p.contains(LV.nodes[0])) LV.nodes = [];  // the panel was rebuilt (pause/resume): restore what was shown
  if (!LV.nodes.length && LV.shown) for (let i = 0; i < Math.min(LV.shown, LV.words.length); i++) lvAppend(p, i, false);
  return p;
}
function lvAppend(p, i, animate) {
  const w = LV.words[i];
  const n = el("span", { class: (w.draft ? "lv-draft" : "lv-done") + (animate ? " w-new" : "") }, w.t);
  if (LV.nodes.length) p.append(" ");
  p.append(n);
  LV.nodes.push(n);
}
function lvSync(p) {  // silent corrections of words that are already visible
  for (let i = 0; i < LV.nodes.length; i++) {
    const w = LV.words[i], n = LV.nodes[i];
    if (!w) { n.remove(); LV.nodes.length = i; LV.shown = Math.min(LV.shown, i); break; }
    if (n.textContent !== w.t) n.textContent = w.t;
    const cls = w.draft ? "lv-draft" : "lv-done";
    if (!n.classList.contains(cls)) { n.classList.remove("lv-draft", "lv-done"); n.classList.add(cls); }
  }
}
function lvTick() {
  const body = document.getElementById("live-body"), p = lvPara();
  if (!p || R.state === "idle") { LV.ticking = false; return; }
  lvSync(p);
  const backlog = LV.words.length - LV.shown;
  if (backlog <= 0) { LV.ticking = false; return; }
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;  // only follow if you are reading the newest text
  lvAppend(p, LV.shown, true); LV.shown++;  // always exactly one word at a time
  if (stick) body.scrollTop = body.scrollHeight;
  // Pace: spread the waiting words over about 2.6 s (so they finish about when the next batch arrives), never faster
  // than 14 words/s and never slower than 3/s; a big backlog is caught up at the maximum pace.
  setTimeout(lvTick, Math.max(70, Math.min(330, 2600 / backlog)));
}
function lvRender() {
  const st = document.getElementById("live-s");
  if (!st) return;
  st.textContent = lvStatus();
  lvTarget();
  const p = lvPara();
  if (p) lvSync(p);
  if (!LV.ticking && LV.words.length > LV.shown) { LV.ticking = true; lvTick(); }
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
  try { await api(`/jobs/${LV.jobId}/finish`, { method: "POST" }); } catch { return false; }
  const id = LV.jobId;
  await DB.del(rec.id).catch(() => {});
  lvReset();
  toast("Uploaded. Your Mac is finishing the full transcript.");
  location.hash = `#/name/${id}`;
  return true;
}

// ---------- recording with the microphone ----------
const R = { state: "idle", mr: null, stream: null, id: null, rec: null, acc: 0, since: 0, level: 0, ac: null, an: null, lock: null, chain: Promise.resolve(), raf: 0 };
const elapsed = () => R.acc + (R.state === "rec" ? performance.now() - R.since : 0);

async function recStart() {
  if (R.state !== "idle") return;
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) return toast("Recording isn't available here. Use Add a file.");
  try {
    R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } });
  } catch {
    return toast("Recording needs the microphone. Allow it in your phone's settings.", 5000);
  }
  const mime = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  R.mr = new MediaRecorder(R.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64000 });
  const id = R.id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  R.rec = { id, mime: R.mr.mimeType || mime || "audio/mp4", started: Date.now(), dur: 0, done: false };
  await DB.put(R.rec);
  navigator.storage?.persist?.().catch(() => {});
  lvReset(); lvPump();
  R.chain = Promise.resolve();
  R.mr.ondataavailable = (e) => {
    if (!e.data?.size) return;
    lvAdd(e.data);
    R.chain = R.chain.then(() => DB.add(id, e.data)).then(() => { R.rec.dur = Math.round(elapsed() / 1000); return DB.put(R.rec); })
      .catch(() => toast("Can't save on the phone. Is the storage full?", 6000));
  };
  R.mr.onerror = () => recStop("Recording stopped unexpectedly. What was recorded is saved.");
  R.stream.getAudioTracks()[0].onended = () => { if (R.state !== "idle") recStop("The microphone was interrupted (a call, or leaving the app). What was recorded is saved."); };
  R.mr.start(1000);
  R.acc = 0; R.since = performance.now(); R.state = "rec";
  lvLoop();
  try {
    R.ac = new (window.AudioContext || window.webkitAudioContext)();
    R.an = R.ac.createAnalyser(); R.an.fftSize = 1024;
    R.ac.createMediaStreamSource(R.stream).connect(R.an);
    R.ac.resume?.();
  } catch { R.an = null; }
  await wake(true);
  FX.recording(true);
  tick();
  if (location.hash.length > 2) location.hash = "#/"; else drawHero();
}
function recPause() {
  if (R.state !== "rec") return;
  R.mr.pause(); R.acc += performance.now() - R.since; R.state = "pause"; drawHero();
}
function recResume() {
  if (R.state !== "pause") return;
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
  R.stream.getTracks().forEach((t) => t.stop());
  R.ac?.close().catch(() => {});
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
    const lv = document.getElementById("lvl"); if (lv) lv.style.transform = `scaleX(${Math.max(0.02, R.level).toFixed(3)})`;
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
let heroBox, listBox, macBtn;
const fab = document.getElementById("fab");
fab.addEventListener("click", recStart);
function toggleMenu() {
  const open = document.getElementById("menu");
  if (open) { open.remove(); return; }
  const m = el("div", { id: "menu", class: "menu-scrim", onclick: (e) => { if (e.target === m) m.remove(); } },
    el("nav", { class: "menu", "aria-label": "Menu" },
      el("a", { href: "#/add", onclick: () => m.remove() }, "Add a file"),
      el("a", { href: "#/check", onclick: () => m.remove() }, "Phone check")));
  document.body.append(m);
}
async function viewHome() {
  heroBox = el("section", { class: "hero live rec-card", "aria-live": "polite" });
  heroBox.hidden = true;
  listBox = el("section", { class: "recent", "aria-label": "Lectures" });
  macBtn = el("button", { class: "round", "aria-label": "Mac status", onclick: () => toast(macBtn.dataset.text || "Checking\u2026") }, el("span", { class: "pip" }));
  const menuBtn = el("button", { class: "round", "aria-label": "Menu", onclick: toggleMenu }, el("span", { class: "burger", "aria-hidden": "true" }));
  render(el("header", { class: "topbar" }, menuBtn, el("h1", { class: "topbar-title" }, "Lectern"), macBtn), heroBox, listBox);
  drawHero();
  await refreshList();
  poll(refreshList, 5000);
}
function drawHero() {
  if (!heroBox || !heroBox.isConnected) return;
  fab.hidden = R.state !== "idle";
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
    el("p", { class: "timer", id: "timer", role: "timer" }, clock(elapsed())),
    el("div", { class: "meter", "aria-hidden": "true" }, el("span", { id: "lvl" })),
    el("div", { class: "controls" },
      rec ? el("button", { class: "btn soft", onclick: recPause }, el("span", { class: "i-pause", "aria-hidden": "true" }), "Pause")
        : el("button", { class: "btn key", onclick: recResume }, el("span", { class: "i-play", "aria-hidden": "true" }), "Resume"),
      el("button", { class: "btn stop", onclick: () => confirm("Stop recording and prepare it for sending?") && recStop() },
        el("span", { class: "i-stop", "aria-hidden": "true" }), "Stop")),
    el("p", { class: "hint" }, "Keep the app open and the screen on. The recording is saved on your phone and sent to your Mac as you speak."),
    liveBox(),
    anchor);
  lvRender();
  FX.focus(anchor);
}
function dayLabel(iso) {
  const [y, m, d] = (iso || "").split("-").map(Number);
  if (!y) return "";
  const dt = new Date(y, m - 1, d), today = new Date(); today.setHours(0, 0, 0, 0);
  const short = dt.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const diff = Math.round((today - dt) / 864e5);
  return diff === 0 ? `Today, ${short}` : diff === 1 ? `Yesterday, ${short}` : dt.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
function jobCard(j) {
  const busy = j.status === "uploading" || j.status === "transcribing" || j.status === "queued";
  return el("a", { class: "card job", href: `#/j/${j.id}` },
    el("span", { class: "doc-ico" + (j.has_notes ? " notes" : "") + (busy ? " busy" : "") , "aria-hidden": "true" }),
    el("div", { class: "job-main" },
      el("p", { class: "title" }, titleOf(j)),
      el("p", { class: "meta" }, [j.subject && j.title ? j.subject : null, dur(j.duration_s)].filter(Boolean).join("  \u00b7  ") || "\u00a0")),
    j.status === "done" && !j.has_notes ? null : el("span", { class: "st " + j.status }, j.has_notes ? "Notes" : statusText(j)));
}
async function refreshList() {
  if (!listBox || !listBox.isConnected) return stopPoll();
  let data, unsent = [];
  try { data = await api("/jobs"); } catch (e) { listBox.replaceChildren(offlineNote(e)); macBtn.dataset.text = "Can't reach the server"; macBtn.firstChild.className = "pip"; return; }
  try { unsent = (await DB.all()).filter((r) => !(r.id === R.id && R.state !== "idle") && r.id !== upload?.recId); } catch { /* no IndexedDB */ }
  const d = data.now - data.worker_seen, on = !!data.worker_seen && d < 90;
  macBtn.firstChild.className = "pip" + (on ? " on" : "");
  macBtn.dataset.text = !data.worker_seen ? "Mac not connected yet" : on ? "Mac connected" : `Mac last seen ${ago(d)}`;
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
  let day = null;
  const sorted = data.jobs.filter((j) => !(R.state !== "idle" && j.id === LV.jobId))  // the running recording has its own card above
    .sort((x, y) => (y.date || "").localeCompare(x.date || "") || y.created - x.created);
  for (const j of sorted) {
    if (j.date !== day) { day = j.date; kids.push(el("h2", { class: "day" }, dayLabel(day))); }
    kids.push(jobCard(j));
  }
  listBox.replaceChildren(...kids);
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
  return el("p", { class: "meta" }, [j.subject, shortDate(j.date), j.source === "call" ? "online" : "in the room", dur(j.duration_s),
    j.took_s ? `transcribed in ${dur(j.took_s)}` : null, j.polish === "done" ? "polished" : null].filter(Boolean).join("  \u00b7  "));
}
function drawWaiting(j) {
  const parts = [bar(titleOf(j), trashBtn(j)), facts(j)];
  if (j.status === "error") {
    parts.push(el("p", { class: "err" }, j.error || "The transcription failed."));
    if (!j.audio_deleted) parts.push(el("button", { class: "btn key wide", onclick: async () => {
      try { await api(`/jobs/${j.id}/retry`, { method: "POST" }); viewJob(j.id); } catch (e) { toast(e.message); }
    } }, "Try transcribing again"));
  } else {
    const text = j.status === "transcribing" ? [PHASE[j.phase] || "Transcribing", j.phase_text].filter(Boolean).join(": ")
      : j.status === "queued" ? "Waiting for your Mac. If it's awake, it starts right away; if it's asleep, it starts when you open it."
      : j.live ? "The recording is either still running or was interrupted. The rest is sent from your phone when you open the app."
      : `Sent ${Math.floor((100 * j.received) / j.size)}%. The upload didn't finish; add the same file again and it resumes.`;
    parts.push(el("div", { class: "waiting" }, el("span", { class: "st " + j.status }, STATUS[j.status]), el("p", {}, text)));
  }
  render(...parts);
}
function tabsFor(j, md, notes, tab) {
  return el("div", { class: "tabs", role: "tablist" },
    el("button", { role: "tab", "aria-selected": String(tab === "transcript"), onclick: () => drawDone(j, md, notes, "transcript") }, "Transcript"),
    el("button", { role: "tab", "aria-selected": String(tab === "notes"), onclick: () => drawDone(j, md, notes, "notes") },
      "Notes", notes ? el("span", { class: "has", "aria-label": "saved" }) : null));
}
function drawDone(j, md, notes, tab) {
  if (tab === "notes" && !notes) return editNotes(j, md, "");
  const name = `${(j.subject || "lecture").replace(/[^\w.-]+/g, "-")}-${j.date}`;
  const body = tab === "transcript"
    ? [el("div", { class: "actions" },
        el("button", { class: "btn key wide", onclick: () => copy(NOTES_PROMPT + md, "Copied with the instructions. Paste it into your notes assistant.") }, "Copy for notes assistant"),
        el("button", { class: "btn soft", onclick: () => copy(md, "Transcript copied.") }, "Transcript only"),
        el("button", { class: "btn soft", onclick: () => share(md, name + "-transcript.md") }, "Share")),
      transcript(md)]
    : [el("div", { class: "actions" },
        el("button", { class: "btn soft", onclick: () => copy(notes, "Notes copied.") }, "Copy"),
        el("button", { class: "btn soft", onclick: () => editNotes(j, md, notes) }, "Edit")),
      el("article", { class: "reading notes" }, renderNotes(notes))];
  render(bar(titleOf(j), trashBtn(j)), facts(j),
    j.polish === "working" ? el("p", { class: "hint" }, "Polishing grammar and spelling. The text updates when it's done.") : null,
    tabsFor(j, md, notes, tab), ...body);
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
  render(bar(titleOf(j), trashBtn(j)), facts(j), tabsFor(j, md, notes, "notes"),
    el("label", { class: "notes-edit" }, el("span", { class: "lab" }, notes ? "Edit notes" : "Notes from your assistant"), ta), save,
    notes ? null : el("p", { class: "hint gap" }, "On the Transcript tab tap Copy for notes assistant, paste it into your assistant, and copy the result back here."));
}
function transcript(md) {
  const box = el("article", { class: "reading", "aria-label": "Transcript" });
  const body = md.replace(/^---[\s\S]*?\n---\n/, "");
  const re = /\[(\d\d:\d\d:\d\d)\]\n([^[]*)/g;
  let m, any = false;
  while ((m = re.exec(body))) {
    const text = m[2].trim();
    if (!text) continue;
    any = true;
    box.append(el("div", { class: "min" }, el("time", {}, m[1].replace(/^00:/, "")), el("p", {}, text)));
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
  FX.reading(false);
  window.scrollTo(0, 0);
  document.getElementById("menu")?.remove();
  fab.hidden = true;  // only the home screen shows the record button
  if (h === "#/add") return viewUpload();
  if (h === "#/check") return viewCheck();
  const nm = h.match(/^#\/name\/([0-9a-f]{32})$/);
  if (nm) return viewName(nm[1]);
  const m = h.match(/^#\/j\/([0-9a-f]{32})$/);
  if (m) return viewJob(m[1]);
  return viewHome();
}
addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (R.state !== "idle") { wake(true); return; }
  if (location.hash === "" || location.hash === "#/") refreshList();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/lectern/sw.js", { scope: "/lectern/" }).catch(() => {});
route();
