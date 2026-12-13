"use strict";
// Nahraj (nebo přidej soubor) → Mac přepíše Whisperem → zkopíruj do Gemini → ulož si poznámky.
const API = "/lectern/api";
const CHUNK = 8 * 1024 * 1024;
const app = document.getElementById("app");
const pill = document.getElementById("recpill");
const STAV = { nahrava: "Odesílá se", ceka: "Čeká na Mac", prepisuje: "Přepisuje se", hotovo: "Hotovo", chyba: "Chyba" };
const FAZE = { stahuje: "Mac stahuje nahrávku", priprava: "Upravuje zvuk", prepis: "Přepisuje", odesila: "Odesílá přepis" };
const GEMINI = `Níže je automatický přepis přednášky (Whisper, čeština). Udělej z něj ucelené studijní poznámky:
- strukturuj je podle témat s nadpisy, ne podle času,
- vysvětli klíčové pojmy, definice, vzorce a příklady, které přednášející uvádí,
- u hlavních témat zachovej časové značky [HH:MM:SS], ať se k nim můžu vrátit,
- na konci shrň nejdůležitější body,
- přepis obsahuje chyby: nejasná nebo zkomolená místa označ [?] a nic nedoplňuj z vlastních znalostí.

`;

let timer = null;
let upload = null;   // běžící odesílání
let pending = null;  // nahrávka z telefonu čekající na odeslání {file, recId, dur}

// ---------- pomocné ----------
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
    const e = new Error((body && body.error) || `Server vrátil ${r.status}`);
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
  if (sec < 90) return "teď";
  if (sec < 3600) return `před ${Math.round(sec / 60)} min`;
  if (sec < 86400) return `před ${Math.round(sec / 3600)} h`;
  return `před ${Math.round(sec / 86400)} dny`;
}
function datumKratce(d) { const [, m, dd] = (d || "").split("-"); return dd ? `${+dd}. ${+m}.` : ""; }
function isoDen(ms) { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
function nazevJobu(j) { return j.nazev || j.predmet || j.soubor || "Přednáška"; }
function stavText(j) {
  if (j.stav === "prepisuje") return FAZE[j.faze] || STAV.prepisuje;
  if (j.stav === "nahrava") return j.live ? "Nahrává se" : `Odesláno ${Math.floor((100 * j.prijato) / j.velikost)} %`;
  return STAV[j.stav] || j.stav;
}
function render(...nodes) { app.replaceChildren(...nodes.filter((n) => n != null && n !== false)); }
function stopPoll() { clearTimeout(timer); timer = null; }
function poll(fn, ms) {
  stopPoll();
  const tick = async () => { if (!document.hidden) await fn().catch(() => {}); timer = setTimeout(tick, ms); };
  timer = setTimeout(tick, ms);
}
function offlineNote(e) {
  return el("p", { class: "notice" }, e.status === 403 ? e.message : "Server teď nejde zastihnout. Je v telefonu zapnutý Tailscale?");
}
const back = (label = "Zpět") => el("a", { class: "back", href: "#/" }, el("span", { "aria-hidden": "true" }, "‹"), label);

// ---------- nahrávky v telefonu (IndexedDB): nic se neztratí, ani když aplikace spadne ----------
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

// ---------- živé odesílání a náhled přepisu ----------
// Během nahrávání se hotové úseky průběžně posílají na server; Mac je přepisuje a text se ukazuje v panelu.
// Kdyby spojení vypadlo, nahrávka se dál ukládá v telefonu a po obnovení se dohraje.
const LV = { jobId: null, off: 0, p: null, again: false, err: null, segs: [], n: 0, draft: "", seen: 0, now: 0, at: 0, timer: null };
function lvReset() { Object.assign(LV, { jobId: null, off: 0, p: null, again: false, err: null, segs: [], n: 0, draft: "", seen: 0, now: 0, at: 0 }); clearInterval(LV.timer); }
function lvPump() {
  if (LV.p) { LV.again = true; return LV.p; }
  LV.p = (async () => {
    try {
      do {
        LV.again = false;
        if (!LV.jobId) {
          const j = await api("/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ live: true, soubor: recName(R.rec), velikost: 0, datum: isoDen(R.rec.started), zdroj: "sal",
              predmet: localStorage.getItem("lecternLastSubject") || "", fingerprint: "rec:" + R.rec.id }) });
          LV.jobId = j.id; LV.off = j.prijato || 0; R.rec.jobId = j.id;
          await DB.put(R.rec);
        }
        const all = new Blob(await DB.blobs(R.rec.id));
        while (LV.off < all.size) {
          try {
            const r = await api(`/jobs/${LV.jobId}/chunk?offset=${LV.off}`,
              { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: all.slice(LV.off, LV.off + CHUNK) });
            LV.off = r.prijato;
          } catch (e) {
            if (e.status === 409 && e.body && typeof e.body.prijato === "number") { LV.off = e.body.prijato; continue; }
            throw e;
          }
        }
        LV.err = null;
      } while (LV.again);
    } catch (e) { LV.err = e.message || "chyba"; }
    finally { LV.p = null; }
  })();
  return LV.p;
}
async function lvPoll() {
  if (!LV.jobId || R.state === "idle") return;
  try {
    const d = await api(`/jobs/${LV.jobId}/live?since=${LV.n}`);
    LV.segs.push(...d.segmenty); LV.n = d.pocet; LV.draft = d.draft; LV.seen = d.worker_seen; LV.now = d.now; LV.at = d.at;
  } catch { /* stav ukáže lvRender podle LV.err */ }
  lvRender();
}
function lvStatus() {
  if (LV.err) return "Spojení vypadlo. Ukládá se v telefonu a dohraje se.";
  if (!LV.jobId) return "Připojuji…";
  if (LV.now && LV.now - LV.seen > 90) return "Mac spí. Živý text se zapne po jeho probuzení, celý přepis přijde po nahrávce.";
  if (!LV.segs.length && !LV.draft) return elapsed() < 25000 ? "Čekám na první text…" : "Zatím žádná řeč k přepisu.";
  return "Přepisuje Mac, s odstupem několika sekund.";
}
function hms(sec) { const s = Math.floor(sec), m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}:${pad(m % 60)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`; }
function lvRender() {
  const body = document.getElementById("live-body"), st = document.getElementById("live-s");
  if (!body) return;
  st.textContent = lvStatus();
  const stick = body.scrollHeight - body.scrollTop - body.clientHeight < 40;  // jen když čteš nejnovější text
  const rows = LV.segs.slice(-60).map((x) => el("div", { class: "lv" }, el("time", {}, hms(x.start)), el("p", {}, x.text)));
  if (LV.draft) rows.push(el("div", { class: "lv draft" }, el("time", {}, "…"), el("p", {}, LV.draft)));
  body.replaceChildren(...rows);
  if (stick) body.scrollTop = body.scrollHeight;
}
function liveBox() {
  return el("section", { class: "livebox", "aria-label": "Živý přepis" },
    el("div", { class: "live-head" }, el("span", { class: "live-t" }, "Živý přepis"), el("span", { class: "live-s", id: "live-s" })),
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
  toast("Nahráno. Mac to hned dopřepíše celé.");
  location.hash = `#/nazev/${id}`;
  return true;
}

// ---------- nahrávání mikrofonem ----------
const R = { state: "idle", mr: null, stream: null, id: null, rec: null, acc: 0, since: 0, level: 0, ac: null, an: null, lock: null, chain: Promise.resolve(), raf: 0 };
const elapsed = () => R.acc + (R.state === "rec" ? performance.now() - R.since : 0);

async function recStart() {
  if (R.state !== "idle") return;
  if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) return toast("Tady nahrávat nejde. Použij Přidat soubor.");
  try {
    R.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 } });
  } catch {
    return toast("Bez mikrofonu to nepůjde. Povol ho v Nastavení telefonu.", 5000);
  }
  const mime = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"].find((m) => MediaRecorder.isTypeSupported(m)) || "";
  R.mr = new MediaRecorder(R.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64000 });
  const id = R.id = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  R.rec = { id, mime: R.mr.mimeType || mime || "audio/mp4", started: Date.now(), dur: 0, done: false };
  await DB.put(R.rec);
  navigator.storage?.persist?.().catch(() => {});
  lvReset(); lvPump(); LV.timer = setInterval(lvPoll, 3000);
  R.chain = Promise.resolve();
  R.mr.ondataavailable = (e) => {
    if (!e.data?.size) return;
    R.chain = R.chain.then(() => DB.add(id, e.data)).then(() => { R.rec.dur = Math.round(elapsed() / 1000); return DB.put(R.rec); }).then(() => { lvPump(); })
      .catch(() => toast("Do telefonu se nedá ukládat. Není plné úložiště?", 6000));
  };
  R.mr.onerror = () => recStop("Nahrávání se nečekaně zastavilo. Co se nahrálo, je uložené.");
  R.stream.getAudioTracks()[0].onended = () => { if (R.state !== "idle") recStop("Mikrofon se přerušil (hovor nebo odchod z aplikace). Co se nahrálo, je uložené."); };
  R.mr.start(5000);
  R.acc = 0; R.since = performance.now(); R.state = "rec";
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
  clearInterval(LV.timer);
  if (await lvFinish(rec)) return;
  await openRecording(rec);
}
async function wake(on) {
  try {
    if (on && "wakeLock" in navigator) R.lock = await navigator.wakeLock.request("screen");
    if (!on) { await R.lock?.release(); R.lock = null; }
  } catch { /* nepodporováno */ }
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
  return `Nahrávka ${d.getDate()}. ${d.getMonth() + 1}. ${pad(d.getHours())}.${pad(d.getMinutes())}.${ext}`;
}
async function openRecording(rec) {
  const blobs = await DB.blobs(rec.id);
  if (!blobs.length) { await DB.del(rec.id); toast("Nahrávka je prázdná."); return route(); }
  pending = { file: new File(blobs, recName(rec), { type: rec.mime.split(";")[0], lastModified: rec.started }), recId: rec.id, dur: rec.dur };
  if (location.hash === "#/nahrat") viewUpload(); else location.hash = "#/nahrat";
}
addEventListener("beforeunload", (e) => { if (R.state !== "idle") e.preventDefault(); });

// ---------- hlavní obrazovka ----------
let heroBox, listBox, macBox;
async function viewHome() {
  heroBox = el("section", { class: "hero", "aria-live": "polite" });
  listBox = el("section", { class: "recent", "aria-label": "Nedávné přednášky" });
  macBox = el("span", { class: "worker" });
  render(el("header", { class: "top" }, macBox), heroBox, listBox);
  drawHero();
  await refreshList();
  poll(refreshList, 5000);
}
function drawHero() {
  if (!heroBox || !heroBox.isConnected) return;
  if (R.state === "idle") {
    heroBox.className = "hero";
    heroBox.replaceChildren(
      el("button", { class: "orb", onclick: recStart, "aria-label": "Začít nahrávat" }, el("span", { class: "dot" })),
      el("h1", { class: "hero-title" }, "Začít nahrávat"),
      el("p", { class: "hero-sub" }, "Během nahrávání uvidíš živý přepis."),
      el("a", { class: "btn ghost", href: "#/nahrat" }, "Přidat soubor"));
    FX.focus(null);
    return;
  }
  const rec = R.state === "rec";
  heroBox.className = "hero live" + (rec ? "" : " paused");
  const anchor = el("span", { class: "orb anchor", "aria-hidden": "true" });
  heroBox.replaceChildren(
    el("p", { class: "state" }, el("span", { class: "beacon" }), rec ? "Nahrává se" : "Pozastaveno"),
    el("p", { class: "timer", id: "timer", role: "timer" }, clock(elapsed())),
    el("div", { class: "meter", "aria-hidden": "true" }, el("span", { id: "lvl" })),
    el("div", { class: "controls" },
      rec ? el("button", { class: "btn soft", onclick: recPause }, el("span", { class: "i-pause", "aria-hidden": "true" }), "Pozastavit")
        : el("button", { class: "btn key", onclick: recResume }, el("span", { class: "i-play", "aria-hidden": "true" }), "Pokračovat"),
      el("button", { class: "btn stop", onclick: () => confirm("Ukončit nahrávání a připravit ho k odeslání?") && recStop() },
        el("span", { class: "i-stop", "aria-hidden": "true" }), "Ukončit")),
    el("p", { class: "hint" }, "Nech aplikaci otevřenou a obrazovku zapnutou. Ukládá se do telefonu a průběžně se posílá na Mac."),
    liveBox(),
    anchor);
  lvRender();
  FX.focus(anchor);
}
async function refreshList() {
  if (!listBox || !listBox.isConnected) return stopPoll();
  let data, unsent = [];
  try { data = await api("/jobs"); } catch (e) { listBox.replaceChildren(offlineNote(e)); macBox.replaceChildren(); return; }
  try { unsent = (await DB.all()).filter((r) => !(r.id === R.id && R.state !== "idle") && r.id !== upload?.recId); } catch { /* bez IndexedDB */ }
  const d = data.now - data.worker_seen;
  macBox.replaceChildren(el("span", { class: "pip" + (data.worker_seen && d < 90 ? " on" : "") }),
    !data.worker_seen ? "Mac zatím nepřipojen" : d < 90 ? "Mac připojený" : `Mac ${ago(d)}`);
  const kids = [];
  if (upload) kids.push(el("a", { class: "notice", href: "#/nahrat" }, `Odesílám ${upload.name}… ${Math.floor((100 * upload.sent) / upload.size)} %`));
  for (const r of unsent) {
    kids.push(el("div", { class: "unsent" },
      el("div", {}, el("p", { class: "u-title" }, r.done ? "Neodeslaná nahrávka" : "Přerušená nahrávka"),
        el("p", { class: "meta" }, `${new Date(r.started).toLocaleString("cs-CZ", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })}  ·  ${clock(r.dur * 1000)}`)),
      el("button", { class: "btn key sm", onclick: () => openRecording(r) }, "Odeslat"),
      el("button", { class: "btn quiet sm", onclick: async () => { if (confirm("Zahodit tuhle nahrávku? Nejde to vrátit.")) { await DB.del(r.id); refreshList(); } } }, "Zahodit")));
  }
  kids.push(el("h2", { class: "sec" }, "Nedávné"));
  if (!data.jobs.length) kids.push(el("p", { class: "empty" }, "Tady se objeví přepisy. Začni nahrávat, nebo přidej soubor, který už máš."));
  else kids.push(el("ul", { class: "jobs" }, data.jobs.map((j) => el("li", {},
    el("a", { class: "job", href: `#/j/${j.id}` },
      el("div", { class: "job-main" },
        el("p", { class: "title" }, nazevJobu(j)),
        el("p", { class: "meta" }, [datumKratce(j.datum), j.predmet && j.nazev ? j.predmet : null, dur(j.delka_s)].filter(Boolean).join("  ·  "))),
      el("span", { class: "st " + j.stav }, j.ma_poznamky ? "Poznámky" : stavText(j)))))));
  kids.push(el("a", { class: "btn quiet wide checklink", href: "#/kontrola" }, "Kontrola telefonu"));
  listBox.replaceChildren(...kids);
}

// ---------- přidání / odeslání ----------
function viewUpload() {
  stopPoll();
  if (upload) return drawProgress();
  const p = pending;
  const idle = "Záznamy, Soubory nebo video z Fotek";
  const dTitle = el("span", { class: "drop-t" }, p ? p.file.name : "Vybrat nahrávku");
  const dSub = el("span", { class: "drop-s" }, p ? `${clock((p.dur || 0) * 1000)}  ·  ${mb(p.file.size)}` : idle);
  const file = el("input", { type: "file", id: "f", accept: "audio/*,video/*,.m4a,.mp3,.wav,.mp4,.mov,.aac,.ogg,.opus,.webm,.caf,.flac" });
  const predmet = el("input", { type: "text", name: "predmet", autocomplete: "on", placeholder: "např. Statistika" });
  const nazev = el("input", { type: "text", name: "nazev", placeholder: "např. Týden 5, regrese" });
  const datum = el("input", { type: "date", name: "datum", value: isoDen(p ? p.file.lastModified : Date.now()) });
  const drop = el(p ? "div" : "label", { class: "drop" + (p ? " chosen" : ""), for: p ? null : "f" },
    el("span", { class: "drop-ico", "aria-hidden": "true" }), el("span", { class: "drop-txt" }, dTitle, dSub), p ? null : file);
  const go = el("button", { class: "btn key wide", type: "submit", disabled: !p }, "Odeslat k přepisu");
  const last = localStorage.getItem("lecternLastSubject"); if (last) predmet.value = last;
  file.addEventListener("change", () => {
    const f = file.files[0];
    dTitle.textContent = f ? f.name : "Vybrat nahrávku";
    dSub.textContent = f ? `${mb(f.size)}  ·  Změnit` : idle;
    drop.classList.toggle("chosen", !!f);
    go.disabled = !f;
    if (f && !nazev.value) nazev.value = f.name.replace(/\.[^.]+$/, "");
  });
  const seg = (v, label, checked) => el("label", {}, el("input", { type: "radio", name: "zdroj", value: v, checked }), el("span", {}, label));
  const form = el("form", {
    onsubmit: (ev) => {
      ev.preventDefault();
      const f = p ? p.file : file.files[0]; if (!f) return;
      localStorage.setItem("lecternLastSubject", predmet.value.trim());
      startUpload(f, { predmet: predmet.value.trim(), nazev: nazev.value.trim(), datum: datum.value,
        zdroj: form.querySelector("input[name=zdroj]:checked").value }, p?.recId);
    },
  },
    drop,
    el("label", {}, el("span", { class: "lab" }, "Předmět"), predmet),
    el("label", {}, el("span", { class: "lab" }, "Název"), nazev),
    el("label", {}, el("span", { class: "lab" }, "Datum"), datum),
    el("div", {}, el("span", { class: "lab" }, "Kde se nahrávalo"),
      el("div", { class: "seg", role: "radiogroup", "aria-label": "Kde se nahrávalo" },
        seg("sal", "V sále", true), seg("teams", "Online hovor", false))),
    go);
  render(back(), el("h1", { class: "page" }, p ? "Odeslat nahrávku" : "Přidat soubor"), form);
}

async function startUpload(f, meta, recId) {
  const fp = recId ? "rec:" + recId : [f.name, f.size, f.lastModified].join("|");
  upload = { name: f.name, size: f.size, sent: 0, state: "Připravuji…", error: null, recId, file: f, meta };
  if (recId) pending = null;
  drawProgress();
  const ownLock = R.state === "idle";
  if (ownLock) await wake(true);
  try {
    const job = await retry(() => api("/jobs", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...meta, soubor: f.name, velikost: f.size, fingerprint: fp }) }));
    let off = job.prijato || 0;
    if (off) upload.state = "Navazuji, kde se přestalo…";
    while (off < f.size) {
      upload.sent = off; upload.state = "Odesílám"; drawProgress();
      try {
        const r = await retry(() => api(`/jobs/${job.id}/chunk?offset=${off}`,
          { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: f.slice(off, off + CHUNK) }));
        off = r.prijato;
      } catch (e) {
        if (e.status === 409 && e.body && typeof e.body.prijato === "number") { off = e.body.prijato; continue; }
        throw e;
      }
    }
    upload.sent = f.size; upload.state = "Dokončuji…"; drawProgress();
    await retry(() => api(`/jobs/${job.id}/finish`, { method: "POST" }));
    if (recId) await DB.del(recId).catch(() => {});
    upload = null;
    toast("Odesláno. Mac to přepíše, jakmile bude vzhůru.");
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
      if (upload) { upload.state = `Spojení vypadlo, zkouším znovu (${i + 1}/8)…`; drawProgress(); }
      await sleep(Math.min(30000, 1500 * 2 ** i));
    }
  }
}
function drawProgress() {
  if (location.hash !== "#/nahrat" || !upload) return;
  const u = upload, pct = Math.floor((100 * u.sent) / u.size);
  const fill = el("span", { class: "fill" });
  const view = [back("Domů"), el("h1", { class: "page" }, "Odesílám"),
    el("p", { class: "meta" }, u.name),
    el("div", { class: "progress" },
      el("p", { class: "num" }, `${pct} %`),
      el("div", { class: "track", role: "progressbar", "aria-valuenow": pct, "aria-valuemin": 0, "aria-valuemax": 100 }, fill),
      el("p", { class: "hint" }, `${mb(u.sent)} z ${mb(u.size)}${u.error ? "" : `. ${u.state}`}`))];
  if (u.error) {
    view.push(el("p", { class: "err" }, u.error),
      el("button", { class: "btn key wide", onclick: () => { const { file, meta, recId } = u; upload = null; startUpload(file, meta, recId); } }, "Zkusit znovu"),
      el("p", { class: "hint" }, "Naváže se tam, kde odesílání skončilo."));
  } else {
    view.push(el("p", { class: "hint" }, "Klidně se vrať domů. Odesílání poběží dál, dokud je aplikace otevřená."));
  }
  render(...view);
  requestAnimationFrame(() => (fill.style.transform = `scaleX(${pct / 100})`));
}

// ---------- kontrola telefonu ----------
// Všechno, na čem stojí nahrávání v hodině: server, Mac, instalace na plochu, mikrofon, držení displeje, úložiště.
async function viewCheck() {
  FX.reading(false);
  const rows = [];
  const list = el("div", { class: "checks" });
  const sum = el("p", { class: "meta" }, "Zkouším…");
  const row = (state, title, detail, fix) => rows.push({ state, title, detail, fix });
  const draw = () => {
    list.replaceChildren(...rows.map((r) => el("div", { class: "check " + r.state },
      el("span", { class: "cdot", "aria-hidden": "true" }),
      el("div", {}, el("p", { class: "c-t" }, r.title), el("p", { class: "c-d" }, r.detail), r.fix ? el("p", { class: "c-f" }, r.fix) : null))));
    const bad = rows.filter((r) => r.state === "bad").length, warn = rows.filter((r) => r.state === "warn").length;
    sum.textContent = !rows.length ? "Zkouším…" : bad ? `${bad} věcí je potřeba opravit.` : warn ? "Funguje, ale pár věcí stojí za pozornost." : "Všechno je v pořádku.";
  };
  const mic = el("button", { class: "btn soft wide", onclick: testMic }, "Vyzkoušet mikrofon");
  const again = el("button", { class: "btn key wide", onclick: run }, "Zkontrolovat znovu");
  render(back("Domů"), el("h1", { class: "page" }, "Kontrola telefonu"), sum, list, mic, again);

  async function testMic() {
    mic.disabled = true; mic.textContent = "Poslouchám 3 s, mluv…";
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ac = new (window.AudioContext || window.webkitAudioContext)(), an = ac.createAnalyser(); an.fftSize = 1024;
      ac.createMediaStreamSource(st).connect(an); ac.resume?.();
      const buf = new Uint8Array(1024); let peak = 0;
      const end = performance.now() + 3000;
      while (performance.now() < end) { an.getByteTimeDomainData(buf); let s2 = 0; for (const v of buf) s2 += (v - 128) ** 2; peak = Math.max(peak, Math.sqrt(s2 / buf.length)); await sleep(60); }
      st.getTracks().forEach((t) => t.stop()); ac.close().catch(() => {});
      toast(peak > 6 ? "Mikrofon slyší. Je to v pořádku." : "Mikrofon je tichý. Mluv blíž nebo zkontroluj, jestli ho něco nezakrývá.", 5000);
    } catch { toast("Mikrofon není povolený. Povol ho v Nastavení telefonu.", 5000); }
    mic.disabled = false; mic.textContent = "Vyzkoušet mikrofon";
    run();
  }
  async function run() {
    rows.length = 0; draw();
    // server a Mac
    try {
      const t0 = performance.now(); const d = await api("/jobs"); const ms = Math.round(performance.now() - t0);
      row(ms < 1500 ? "ok" : "warn", "Server", `Odpovídá za ${ms} ms.`, ms < 1500 ? "" : "Pomalé spojení. Nahrávka se ukládá v telefonu a dohraje se později.");
      const age = d.now - d.worker_seen;
      row(d.worker_seen && age < 90 ? "ok" : "warn", "Mac", !d.worker_seen ? "Zatím se nepřipojil." : age < 90 ? "Připojený, přepisuje hned." : `Naposledy se ozval ${ago(age)}.`,
        d.worker_seen && age < 90 ? "" : "Živý přepis nepoběží, dokud Mac nebude vzhůru. Nahrávat jde dál a přepis se dodělá později.");
    } catch (e) {
      row("bad", "Server", e.status === 403 ? e.message : "Nejde se připojit.", "Zapni v telefonu Tailscale a zkus to znovu.");
    }
    // instalace a prostředí
    const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
    row(standalone ? "ok" : "warn", "Aplikace na ploše", standalone ? "Spuštěno z plochy." : "Běží v prohlížeči.", standalone ? "" : "Safari → Sdílet → Přidat na plochu. Jen tak drží displej zapnutý a nahrávky mají trvalé úložiště.");
    row(isSecureContext ? "ok" : "bad", "Zabezpečené spojení", isSecureContext ? "HTTPS." : "Bez HTTPS nejde nahrávat.", isSecureContext ? "" : "Otevři adresu přes https.");
    // nahrávání
    const mime = window.MediaRecorder ? ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].find((m) => MediaRecorder.isTypeSupported(m)) : null;
    row(mime ? "ok" : "bad", "Nahrávání v aplikaci", mime ? `Podporováno (${mime.split(";")[0]}).` : "Tenhle prohlížeč nenahrává.", mime ? "" : "Použij Záznamy a v aplikaci Přidat soubor.");
    let perm = "";
    try { perm = (await navigator.permissions.query({ name: "microphone" })).state; } catch { /* Safari to nemusí umět */ }
    row(perm === "granted" ? "ok" : perm === "denied" ? "bad" : "warn", "Mikrofon", perm === "granted" ? "Povolený." : perm === "denied" ? "Zakázaný." : "Povolení se zeptá při prvním nahrávání.",
      perm === "denied" ? "Nastavení telefonu → Safari → Mikrofon → Povolit." : perm === "granted" ? "" : "Tlačítkem níže si mikrofon rovnou vyzkoušíš.");
    // displej a úložiště
    let wl = "bad";
    if ("wakeLock" in navigator) { try { const l = await navigator.wakeLock.request("screen"); await l.release(); wl = "ok"; } catch { wl = "warn"; } }
    row(wl, "Držení displeje", wl === "ok" ? "Funguje, displej se při nahrávání nezamkne." : wl === "warn" ? "Prohlížeč to teď odmítl." : "Není podporováno.",
      wl === "ok" ? "" : "Vypni Úsporný režim a nastav Zámek displeje na Nikdy, nebo nahrávej v Záznamech.");
    let persisted = false;
    try { persisted = (await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()); } catch { /* */ }
    let free = "";
    try { const e = await navigator.storage.estimate(); free = `, zbývá asi ${mb(Math.max(0, e.quota - e.usage))}`; } catch { /* */ }
    row(persisted ? "ok" : "warn", "Úložiště v telefonu", persisted ? `Trvalé${free}.` : `Může se smazat při nedostatku místa${free}.`, persisted ? "" : "Přidáním na plochu se úložiště zpravidla zajistí.");
    try {
      const k = "kontrola-" + Date.now();
      await DB.put({ id: k, started: Date.now(), dur: 0, done: true, mime: "x" }); await DB.del(k);
      row("ok", "Ukládání nahrávky", "Zápis do telefonu funguje.", "");
    } catch { row("bad", "Ukládání nahrávky", "Zápis do telefonu selhal.", "V soukromém prohlížení to nejde. Otevři aplikaci z plochy."); }
    const sw = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/lectern/").catch(() => null) : null;
    row(sw ? "ok" : "warn", "Offline obal", sw ? "Aktivní, aplikace se otevře i bez spojení." : "Ještě se nenainstaloval.", sw ? "" : "Otevři aplikaci ještě jednou.");
    draw();
  }
  run();
}

// ---------- pojmenování po nahrávce ----------
async function viewName(id) {
  FX.reading(false);
  let j;
  try { j = await api(`/jobs/${id}`); } catch { location.hash = "#/"; return; }
  const predmet = el("input", { type: "text", name: "predmet", autocomplete: "on", placeholder: "např. Statistika" });
  predmet.value = j.predmet || localStorage.getItem("lecternLastSubject") || "";
  const nazev = el("input", { type: "text", name: "nazev", placeholder: "např. Týden 5, regrese" });
  nazev.value = j.nazev || "";
  const seg = (v, label) => el("label", {}, el("input", { type: "radio", name: "zdroj", value: v, checked: (j.zdroj || "sal") === v }), el("span", {}, label));
  const form = el("form", {
    onsubmit: async (ev) => {
      ev.preventDefault();
      localStorage.setItem("lecternLastSubject", predmet.value.trim());
      try {
        await api(`/jobs/${id}/meta`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ predmet: predmet.value.trim(), nazev: nazev.value.trim(), zdroj: form.querySelector("input[name=zdroj]:checked").value }) });
      } catch (e) { toast(e.message); return; }
      location.hash = `#/j/${id}`;
    },
  },
    el("label", {}, el("span", { class: "lab" }, "Předmět"), predmet),
    el("label", {}, el("span", { class: "lab" }, "Název"), nazev),
    el("div", {}, el("span", { class: "lab" }, "Kde se nahrávalo"),
      el("div", { class: "seg", role: "radiogroup", "aria-label": "Kde se nahrávalo" }, seg("sal", "V sále"), seg("teams", "Online hovor"))),
    el("button", { class: "btn key wide", type: "submit" }, "Uložit"));
  render(back("Domů"), el("h1", { class: "page" }, "Pojmenovat nahrávku"),
    el("p", { class: "meta" }, "Hotový přepis už se dělá. Údaje jen usnadní hledání."), form,
    el("a", { class: "btn quiet wide", href: `#/j/${id}` }, "Přeskočit"));
}

// ---------- detail: přepis a poznámky ----------
async function viewJob(id, tab = "prepis") {
  FX.reading(true);
  let j;
  try { j = await api(`/jobs/${id}`); } catch (e) {
    render(back(), e.status === 404 ? el("p", { class: "empty" }, "Tahle přednáška už neexistuje.") : offlineNote(e));
    return;
  }
  if (j.stav === "hotovo") {
    const [md, notes] = await Promise.all([api(`/jobs/${id}/result`).catch(() => ""), api(`/jobs/${id}/notes`).catch(() => "")]);
    return drawDone(j, md, notes, tab);
  }
  drawWaiting(j);
  if (j.stav !== "chyba") {
    let sig = JSON.stringify([j.stav, j.faze, j.faze_text]);
    poll(async () => {
      if (location.hash !== `#/j/${id}`) return stopPoll();
      const n = await api(`/jobs/${id}`);
      const s = JSON.stringify([n.stav, n.faze, n.faze_text]);
      if (s === sig) return;
      sig = s;
      if (n.stav === "hotovo" || n.stav === "chyba") { stopPoll(); return viewJob(id); }
      drawWaiting(n);
    }, 4000);
  }
}
function facts(j) {
  return el("p", { class: "meta" }, [j.predmet, datumKratce(j.datum), j.zdroj === "teams" ? "online" : "sál", dur(j.delka_s),
    j.cas_s ? `přepsáno za ${dur(j.cas_s)}` : null].filter(Boolean).join("  ·  "));
}
function drawWaiting(j) {
  const parts = [back(), el("h1", { class: "page" }, nazevJobu(j)), facts(j)];
  if (j.stav === "chyba") {
    parts.push(el("p", { class: "err" }, j.chyba || "Přepis se nepovedl."));
    if (!j.audio_smazano) parts.push(el("button", { class: "btn key wide", onclick: async () => {
      try { await api(`/jobs/${j.id}/retry`, { method: "POST" }); viewJob(j.id); } catch (e) { toast(e.message); }
    } }, "Zkusit přepsat znovu"));
  } else {
    const text = j.stav === "prepisuje" ? [FAZE[j.faze] || "Přepisuje se", j.faze_text].filter(Boolean).join(": ")
      : j.stav === "ceka" ? "Čeká na Mac. Když je vzhůru, začne hned; když spí, začne po jeho otevření."
      : j.live ? "Nahrávání buď ještě běží, nebo se přerušilo. Zbytek se dohraje z telefonu, jakmile otevřeš aplikaci."
      : `Odesláno ${Math.floor((100 * j.prijato) / j.velikost)} %. Odesílání nedoběhlo; přidej stejný soubor znovu a naváže se.`;
    parts.push(el("div", { class: "waiting" }, el("span", { class: "st " + j.stav }, STAV[j.stav]), el("p", {}, text)));
  }
  parts.push(el("button", { class: "danger", onclick: () => remove(j) }, "Smazat přednášku"));
  render(...parts);
}
function tabsFor(j, md, notes, tab) {
  return el("div", { class: "tabs", role: "tablist" },
    el("button", { role: "tab", "aria-selected": String(tab === "prepis"), onclick: () => drawDone(j, md, notes, "prepis") }, "Přepis"),
    el("button", { role: "tab", "aria-selected": String(tab === "poznamky"), onclick: () => drawDone(j, md, notes, "poznamky") },
      "Poznámky", notes ? el("span", { class: "has", "aria-label": "uložené" }) : null));
}
function drawDone(j, md, notes, tab) {
  if (tab === "poznamky" && !notes) return editNotes(j, md, "");
  const name = `${(j.predmet || "prednaska").replace(/[^\w.-]+/g, "-")}-${j.datum}`;
  const body = tab === "prepis"
    ? [el("div", { class: "actions" },
        el("button", { class: "btn key wide", onclick: () => copy(GEMINI + md, "Zkopírováno i se zadáním. Vlož to do Gemini.") }, "Zkopírovat pro Gemini"),
        el("button", { class: "btn soft", onclick: () => copy(md, "Přepis zkopírován.") }, "Jen přepis"),
        el("button", { class: "btn soft", onclick: () => share(md, name + "-prepis.md") }, "Sdílet")),
      transcript(md)]
    : [el("div", { class: "actions" },
        el("button", { class: "btn soft", onclick: () => copy(notes, "Poznámky zkopírovány.") }, "Zkopírovat"),
        el("button", { class: "btn soft", onclick: () => editNotes(j, md, notes) }, "Upravit")),
      el("article", { class: "reading notes" }, renderNotes(notes))];
  render(back(), el("h1", { class: "page" }, nazevJobu(j)), facts(j), tabsFor(j, md, notes, tab), ...body,
    el("button", { class: "danger", onclick: () => remove(j) }, "Smazat přednášku"));
}
function editNotes(j, md, notes) {
  const ta = el("textarea", { rows: 14, placeholder: "Sem vlož poznámky, které ti z přepisu udělalo Gemini." });
  ta.value = notes;
  const save = el("button", { class: "btn key wide", onclick: async () => {
    save.disabled = true;
    const text = ta.value.trim() ? ta.value : "";
    try {
      await api(`/jobs/${j.id}/notes`, { method: "PUT", headers: { "Content-Type": "text/markdown; charset=utf-8" }, body: text });
      toast(text ? "Poznámky uloženy." : "Poznámky smazány.");
      if (text) drawDone(j, md, text, "poznamky"); else drawDone(j, md, "", "prepis");
    } catch (e) { toast(e.message); save.disabled = false; }
  } }, "Uložit poznámky");
  render(back(), el("h1", { class: "page" }, nazevJobu(j)), facts(j), tabsFor(j, md, notes, "poznamky"),
    el("label", { class: "notes-edit" }, el("span", { class: "lab" }, notes ? "Upravit poznámky" : "Poznámky z Gemini"), ta), save,
    notes ? null : el("p", { class: "hint gap" }, "V záložce Přepis dej Zkopírovat pro Gemini, vlož to do Gemini a výsledek zkopíruj sem."));
}
function transcript(md) {
  const box = el("article", { class: "reading", "aria-label": "Přepis" });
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
    const h = line.match(/^(#{1,4})\s+(.*)/), li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)/);
    if (li) { if (!list) out.push(list = el("ul")); list.append(el("li", {}, inline(li[1]))); continue; }
    list = null;
    if (h) out.push(el(h[1].length <= 2 ? "h2" : "h3", {}, h[2].replace(/\*\*/g, "")));
    else if (line.trim()) out.push(el("p", {}, inline(line)));
  }
  return out;
}
async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch { toast("Kopírování se nepovedlo. Zkus Sdílet."); }
}
async function share(md, name) {
  const file = new File([md], name, { type: "text/plain" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); } catch { /* zrušeno */ }
    return;
  }
  const a = el("a", { href: URL.createObjectURL(file), download: name });
  document.body.append(a); a.click(); a.remove();
}
async function remove(j) {
  if (!confirm(`Smazat „${nazevJobu(j)}“ i s přepisem a poznámkami? Nejde to vrátit.`)) return;
  try { await api(`/jobs/${j.id}`, { method: "DELETE" }); toast("Smazáno."); location.hash = "#/"; }
  catch (e) { toast(e.message); }
}

// ---------- směrování ----------
function route() {
  const h = location.hash || "#/";
  stopPoll();
  FX.reading(false);
  window.scrollTo(0, 0);
  if (h === "#/nahrat") return viewUpload();
  if (h === "#/kontrola") return viewCheck();
  const nm = h.match(/^#\/nazev\/([0-9a-f]{32})$/);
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
