"""Lectern (/lectern): PWA plus a queue of recordings waiting to be transcribed.

A module for a small http.server on an always-on machine, reached over Tailscale HTTPS. The phone uploads audio in
chunks (a dropped connection is fine), the Mac (`lectern worker`) takes the jobs, transcribes them with Whisper and
posts the result back.

Access: only requests from loopback that carry the owner's Tailscale identity (header Tailscale-User-Login, added
by `tailscale serve`). No passwords or tokens. Data: ~/lectern/<id>/ (meta.json, audio.*, transcript.md, ...)."""
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import unicodedata
import uuid
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

HERE = Path(__file__).resolve().parent
BASE = Path(os.environ.get("LECTERN_DIR") or Path.home() / "lectern")
WEB = HERE / "lectern" if (HERE / "lectern").is_dir() else HERE / "web"  # installed as lectern/, in the repo as web/
MAX_FILE = 2 * 1024 ** 3          # one recording: 2 GB at most
MAX_JOBS = 500                    # stored lectures: at most this many
MAX_CHUNK = 16 * 1024 ** 2        # one upload chunk: 16 MB at most
MAX_SLIDES = 40 * 1024 ** 2       # one slides PDF: 40 MB at most
MAX_TERMS = 200                   # glossary terms per subject
MIN_FREE = 3 * 1024 ** 3          # keep at least 3 GB of disk free
LEASE_S = 6 * 3600                # the Mac has 6 h for a job, then it goes back to the queue
STALE_UPLOAD_S = 3 * 86400        # an unfinished upload is deleted after 3 days
SOCKET_TIMEOUT = 120              # a stuck connection (lost signal) must not hold a thread for hours
EXT = {"m4a", "mp3", "mp4", "m4v", "mov", "wav", "aac", "ogg", "oga", "opus", "webm", "caf", "flac", "3gp", "amr"}
ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
LOOPBACK = ("127.0.0.1", "::1", "::ffff:127.0.0.1")
SOURCES = ("room", "call")
CSP = ("default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; "
       "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
_LOCK = threading.RLock()
_CLAIM = threading.Lock()         # only one worker at a time picks a job
_WAKE = threading.Condition()     # wakes a waiting worker as soon as there is something to transcribe
_LIVE_COND = threading.Condition()  # wakes a viewer waiting for new live text
_JOBLOCKS: dict[str, threading.Lock] = {}
_SUBJ_LOCK = threading.RLock()


# ---------- access ----------
def _owner() -> str:
    if os.environ.get("LECTERN_OWNER"):
        return os.environ["LECTERN_OWNER"]
    try:
        return (HERE / ".lectern-owner").read_text().strip()
    except OSError:
        return ""


def _authorized(h) -> bool:
    if h.client_address[0] not in LOOPBACK:  # only the local proxy (tailscale serve) may vouch for an identity
        return False
    if os.environ.get("LECTERN_NOAUTH") == "1":  # development only: loopback + loopback Host + no proxy headers
        host = (urlsplit("//" + (h.headers.get("Host") or "")).hostname or "").lower()
        if host in ("127.0.0.1", "localhost", "::1") and not h.headers.get("Tailscale-User-Login") \
                and not h.headers.get("X-Forwarded-For"):
            return True
    owner = _owner()
    return bool(owner) and h.headers.get("Tailscale-User-Login", "").lower() == owner.lower()


# ---------- storage ----------
def _dir(i: str) -> Path:
    return BASE / i


def _load(i: str) -> dict | None:
    try:
        return json.loads((_dir(i) / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _atomic(path: Path, data: bytes) -> None:
    """Write via a unique temp file and os.replace: readers never see half a file, concurrent writes don't collide."""
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _ensure_base() -> None:
    BASE.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        os.chmod(BASE, 0o700)
    except OSError:
        pass


def _need_space(n: int) -> None:
    _ensure_base()
    if shutil.disk_usage(BASE).free < n + MIN_FREE // 3:
        raise Http(507, "Not enough disk space on the server.")


def _save(m: dict, create: bool = False) -> None:
    d = _dir(m["id"])
    if create:
        _ensure_base()
        d.mkdir(mode=0o700, exist_ok=True)
    elif not d.is_dir():  # the job was deleted in the meantime: don't recreate it
        raise Http(404, "No such job.")
    m["updated"] = int(time.time())
    _atomic(d / "meta.json", json.dumps(m, ensure_ascii=False).encode("utf-8"))


def _all() -> list[dict]:
    if not BASE.exists():
        return []
    out = [m for p in BASE.iterdir() if ID_RE.match(p.name) and (m := _load(p.name))]
    return sorted(out, key=lambda m: m["created"], reverse=True)


def _audio(m: dict) -> Path:
    """The part being recorded or the only part (earlier parts of a resumed recording are _part_file)."""
    return _dir(m["id"]) / f"audio.{m['ext']}"


def _part_file(m: dict, k: int) -> Path:
    return _dir(m["id"]) / f"audio.p{k}.{m['parts'][k]['ext']}"


def _close_part(m: dict) -> None:
    """Ends the part being recorded. An empty part after a resume is dropped and the previous part becomes current."""
    if not m["received"] and m.get("parts"):
        last = m["parts"].pop()
        k = len(m["parts"])
        src = _dir(m["id"]) / f"audio.p{k}.{last['ext']}"
        _audio(m).unlink(missing_ok=True)
        m.update(ext=last["ext"], received=last["size"], part_start_s=last.get("start_s", 0))
        src.replace(_audio(m))
    m["size"] = m["received"]


def _public(m: dict) -> dict:
    keep = ("id", "title", "subject", "date", "source", "filename", "size", "received", "status", "phase", "phase_text",
            "error", "created", "updated", "started_at", "done_at", "duration_s", "took_s", "model", "audio_deleted", "live", "polish", "marks", "edited",
            "parts", "part_start_s")
    return {k: m.get(k) for k in keep} | {"has_result": (_dir(m["id"]) / "transcript.md").exists(),
                                          "has_notes": (_dir(m["id"]) / "notes.md").exists()}


def _worker_seen(touch: bool = False) -> int:
    f = BASE / "_worker.json"
    if touch:
        _ensure_base()
        _atomic(f, json.dumps({"seen": int(time.time())}).encode())
    try:
        return json.loads(f.read_text())["seen"]
    except (OSError, ValueError, KeyError):
        return 0


def _cleanup() -> None:
    now = time.time()
    for m in _all():
        if m["status"] == "uploading" and now - m.get("updated", m["created"]) > STALE_UPLOAD_S:
            with _joblock(m["id"]):  # re-check under the lock: the upload may have resumed meanwhile
                cur = _load(m["id"])
                if cur and cur["status"] == "uploading" and now - cur.get("updated", cur["created"]) > STALE_UPLOAD_S:
                    if cur.get("parts") or (_dir(m["id"]) / "transcript.md").exists():  # a resumed lecture: close it, keep it
                        _close_part(cur)
                        cur.update(status="queued" if cur["size"] else "done", phase="", phase_text="")
                        _save(cur)
                        _notify()
                        continue
                    shutil.rmtree(_dir(m["id"]), ignore_errors=True)
            with _LOCK:
                _JOBLOCKS.pop(m["id"], None)


def _joblock(i: str) -> threading.Lock:
    with _LOCK:
        if i not in _JOBLOCKS and not _dir(i).is_dir():
            return threading.Lock()  # no such job: a throwaway lock, so foreign IDs can't pile up in the dict
        return _JOBLOCKS.setdefault(i, threading.Lock())


def _delete(i: str) -> None:
    with _joblock(i):
        shutil.rmtree(_dir(i), ignore_errors=True)
    with _LOCK:
        _JOBLOCKS.pop(i, None)


def _num(v, default: float = 0.0) -> float:
    """A finite number from untrusted input (NaN and Infinity would break JSON in the browser)."""
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return x if x == x and x not in (float("inf"), float("-inf")) else default


def _clean_subject(v) -> str:
    return re.sub(r"[^\w .\-/]", "", str(v or ""), flags=re.UNICODE).strip()[:40]


# ---------- HTTP helpers ----------
class Http(Exception):
    def __init__(self, code: int, msg: str, **extra):
        super().__init__(msg)
        self.code, self.msg, self.extra = code, msg, extra


def _security_headers(h) -> None:
    h.send_header("Cache-Control", "no-store")
    h.send_header("X-Content-Type-Options", "nosniff")
    h.send_header("Referrer-Policy", "no-referrer")
    h.send_header("Cross-Origin-Resource-Policy", "same-origin")


def _send(h, code: int, body=b"", ctype="application/json; charset=utf-8", headers: dict | None = None) -> bool:
    if not isinstance(body, (bytes, bytearray)):
        body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
    h.send_response(code)
    h.send_header("Content-Type", ctype)
    h.send_header("Content-Length", str(len(body)))
    _security_headers(h)
    for k, v in (headers or {}).items():
        h.send_header(k, v)
    h.end_headers()
    if h.command != "HEAD":
        h.wfile.write(body)
    return True


def _content_length(h, default: int) -> int:
    try:
        return int(h.headers.get("Content-Length") or default)
    except ValueError:
        raise Http(400, "Invalid Content-Length header.")


def _json_body(h, limit: int = 1 << 20) -> dict:
    n = _content_length(h, 0)
    if n < 0 or n > limit:
        raise Http(413, "Request too large.")
    try:
        obj = json.loads(h.rfile.read(n) or b"{}")
    except ValueError:
        raise Http(400, "Invalid JSON.")
    if not isinstance(obj, dict):
        raise Http(400, "Expected a JSON object.")
    return obj


def _raw_body(h, limit: int) -> bytes:
    n = _content_length(h, -1)
    if n < 0:
        raise Http(411, "Content-Length required.")
    if n > limit:
        raise Http(413, "Chunk too large.")
    buf = bytearray()
    while len(buf) < n:
        b = h.rfile.read(min(1 << 16, n - len(buf)))
        if not b:
            raise Http(400, "Connection interrupted.")
        buf += b
    return bytes(buf)


# ---------- static PWA files ----------
def _static(h, path: str) -> bool:
    rel = path[len("/lectern"):].lstrip("/") or "index.html"
    allowed = {p.name for p in WEB.iterdir() if p.is_file() and not p.name.startswith(".")} if WEB.exists() else set()
    if rel not in allowed:
        return _send(h, 404, {"error": "not found"})
    ctype = {"webmanifest": "application/manifest+json", "js": "text/javascript; charset=utf-8",
             "css": "text/css; charset=utf-8", "html": "text/html; charset=utf-8"}.get(
        rel.rsplit(".", 1)[-1], mimetypes.guess_type(rel)[0] or "application/octet-stream")
    headers = {"Content-Security-Policy": CSP}
    if rel == "sw.js":
        headers["Service-Worker-Allowed"] = "/lectern/"
    data = (WEB / rel).read_bytes()
    _send(h, 200, data, ctype, headers)
    return True


def _stream_audio(h, m: dict, f: Path | None = None) -> bool:
    f = f or _audio(m)
    if not f.exists():
        raise Http(410, "The recording has already been deleted.")
    size = f.stat().st_size
    start = 0
    rng = re.fullmatch(r"bytes=(\d{1,15})-", h.headers.get("Range", ""))
    if rng:
        start = int(rng.group(1))
        if start >= size:
            return _send(h, 416, b"", headers={"Content-Range": f"bytes */{size}"})
    h.send_response(206 if start else 200)
    h.send_header("Content-Type", "application/octet-stream")
    h.send_header("Content-Length", str(size - start))
    if start:
        h.send_header("Content-Range", f"bytes {start}-{size - 1}/{size}")
    _security_headers(h)
    h.end_headers()
    with open(f, "rb") as fh:
        fh.seek(start)
        left = size - start  # the file may still grow (live recording): send exactly what we promised
        while left > 0 and (chunk := fh.read(min(1 << 20, left))):
            h.wfile.write(chunk)
            left -= len(chunk)
    return True


MEDIA_TYPES = {"webm": "audio/webm", "m4a": "audio/mp4", "mp4": "audio/mp4", "m4v": "video/mp4", "mov": "video/quicktime",
               "mp3": "audio/mpeg", "wav": "audio/wav", "aac": "audio/aac", "ogg": "audio/ogg", "oga": "audio/ogg",
               "opus": "audio/ogg", "caf": "audio/x-caf", "flac": "audio/flac", "3gp": "audio/3gpp", "amr": "audio/amr"}


def _play_audio(h, m: dict, head: bool) -> bool:
    """Playback for the owner's browser: the media type and full byte ranges (Safari asks for bytes=0-1 first)."""
    f = _audio(m)
    if m.get("audio_deleted") or not f.exists():
        raise Http(410, "The recording has been deleted.")
    size = f.stat().st_size
    start, end = 0, size - 1
    rh = h.headers.get("Range", "")
    if rh:
        rng = re.fullmatch(r"bytes=(\d{0,15})-(\d{0,15})", rh.strip())
        if not rng or (not rng.group(1) and not rng.group(2)):
            return _send(h, 416, b"", headers={"Content-Range": f"bytes */{size}"})
        a, b = rng.groups()
        if a:
            start, end = int(a), min(int(b), size - 1) if b else size - 1
        else:  # the last N bytes
            start, end = max(0, size - int(b)), size - 1
        if start >= size or start > end:
            return _send(h, 416, b"", headers={"Content-Range": f"bytes */{size}"})
    h.send_response(206 if rh else 200)
    h.send_header("Content-Type", MEDIA_TYPES.get(m.get("ext", ""), "application/octet-stream"))
    h.send_header("Content-Length", str(end - start + 1))
    h.send_header("Accept-Ranges", "bytes")
    if rh:
        h.send_header("Content-Range", f"bytes {start}-{end}/{size}")
    _security_headers(h)
    h.end_headers()
    if head:
        return True
    with open(f, "rb") as fh:
        fh.seek(start)
        left = end - start + 1
        while left > 0 and (chunk := fh.read(min(1 << 20, left))):
            h.wfile.write(chunk)
            left -= len(chunk)
    return True


# ---------- actions ----------
def _create(b: dict) -> dict:
    filename = os.path.basename(str(b.get("filename") or "recording"))[:120]
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in EXT:
        raise Http(400, f"Unsupported file type .{ext or '?'} (supported: {', '.join(sorted(EXT))}).")
    try:
        size = int(b.get("size") or 0)
    except (TypeError, ValueError):
        size = 0
    live = bool(b.get("live"))
    if not (0 <= size if live else 0 < size) or size > MAX_FILE:
        raise Http(413, "The file is empty or larger than 2 GB.")
    date = str(b.get("date") or "")
    fp = str(b.get("fingerprint") or "")[:300]
    with _LOCK:
        for m in _all():  # the same file uploaded again: resume where it stopped
            if fp and m.get("fingerprint") == fp and m["status"] == "uploading":
                return m
            if fp and m.get("fingerprint") == fp and m.get("live") and m["status"] in ("queued", "transcribing"):
                return m  # a live recording that already finished: don't upload anything again
        _ensure_base()
        if len(_all()) >= MAX_JOBS:
            raise Http(429, "Too many lectures stored. Delete some old ones.")
        if shutil.disk_usage(BASE).free < size + MIN_FREE:
            raise Http(507, "Not enough disk space on the server.")
        m = {
            "id": uuid.uuid4().hex, "title": str(b.get("title") or "").strip()[:80],
            "subject": _clean_subject(b.get("subject")),
            "date": date if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) else time.strftime("%Y-%m-%d"),
            "source": b.get("source") if b.get("source") in SOURCES else "room",
            "filename": filename, "ext": ext, "size": size, "received": 0, "fingerprint": fp, "live": live,
            "status": "uploading", "phase": "", "phase_text": "", "error": "", "created": int(time.time()),
        }
        _save(m, create=True)
        return m


def _chunk(h, i: str, offset: int) -> dict:
    data = _raw_body(h, MAX_CHUNK)
    with _joblock(i):
        m = _load(i)
        if not m:
            raise Http(404, "No such job.")
        if m["status"] != "uploading":
            raise Http(409, "The upload is already closed.", received=m["received"])
        if offset != m["received"]:
            raise Http(409, "Wrong offset, continue from the received position.", received=m["received"])
        if not m.get("live") and m["received"] + len(data) > m["size"]:
            raise Http(400, "More data than announced.")
        if m["received"] + len(data) > MAX_FILE:
            raise Http(413, "The recording is larger than 2 GB.")
        if shutil.disk_usage(BASE).free < len(data) + MIN_FREE:
            raise Http(507, "Not enough disk space on the server.")
        ap = _audio(m)
        with open(ap, "r+b" if ap.exists() else "wb") as fh:
            fh.seek(m["received"])
            fh.truncate()  # after a failed write earlier, no stray bytes may remain in the file
            fh.write(data)
        m["received"] += len(data)
        _save(m)
    if m.get("live"):
        _notify()  # the Mac can run the next live pass right away
    return m


def _finish(i: str) -> dict:
    with _joblock(i):
        m = _load(i)
        if not m:
            raise Http(404, "No such job.")
        if m["status"] == "uploading":
            if m.get("live"):
                _close_part(m)
                if not m["received"]:
                    raise Http(409, "The recording is empty.")
            if m["received"] != m["size"] or _audio(m).stat().st_size != m["size"]:
                raise Http(409, "The file is not complete yet.", received=m["received"])
            m.update(status="queued", phase="", phase_text="")
            _save(m)
            _notify()
        return m


def _live_file(i: str) -> Path:
    return _dir(i) / "live.json"


def _live_read(i: str) -> dict:
    try:
        return json.loads(_live_file(i).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"segments": [], "draft": "", "upto": 0, "at": 0, "rev": 0}


def _claim_live() -> dict | None:
    """A recording in progress that gained audio since the last pass and that nobody is transcribing right now."""
    now = int(time.time())

    def ok(m):
        return (m.get("live") and m["status"] == "uploading" and m["received"] > m.get("live_received", 0)
                and m.get("live_lease", 0) < now and now - m.get("updated", 0) < 600)

    with _CLAIM:
        for c in sorted((m for m in _all() if ok(m)), key=lambda x: x.get("live_received", 0)):
            with _joblock(c["id"]):  # reload under the job lock so we never overwrite a concurrent write
                m = _load(c["id"])
                if not m or not ok(m):
                    continue
                m["live_lease"] = now + 90
                _save(m)
                return m
    return None


def _notify() -> None:
    with _WAKE:
        _WAKE.notify_all()


def _claim_wait(seconds: float) -> dict | None:
    """Long poll: the worker keeps the connection open and gets a job the moment an upload completes."""
    end = time.time() + max(0.0, min(seconds, 30.0))
    while True:
        _worker_seen(touch=True)  # heartbeat, also while only live passes are being served
        lv = _claim_live()  # a recording in progress comes before the queue of finished recordings
        if lv:
            return lv | {"_live": True}
        m = _claim()
        if m:
            return m
        t = _claim_task()
        if t:
            return t
        if time.time() >= end:
            return None
        with _WAKE:
            _WAKE.wait(timeout=min(5.0, max(0.1, end - time.time())))


def _claim() -> dict | None:
    now = int(time.time())

    def ok(m):
        return m["status"] == "queued" or (m["status"] == "transcribing" and m.get("lease_until", 0) < now)

    with _CLAIM:
        _worker_seen(touch=True)
        for c in sorted((m for m in _all() if ok(m)), key=lambda x: x["created"]):
            with _joblock(c["id"]):
                m = _load(c["id"])
                if not m or not ok(m):
                    continue
                m.update(status="transcribing", lease_until=now + LEASE_S, phase="downloading", phase_text="",
                         started_at=now, error="")
                _save(m)
                return m
    return None


# ---------- search ----------
def _fold(s: str) -> str:
    """Lower case without diacritics, same length as the input, so positions map back to the original text."""
    out = []
    for c in s:
        d = "".join(x for x in unicodedata.normalize("NFD", c) if unicodedata.category(x) != "Mn")
        out.append((d or c)[:1].lower() if len(d) >= 1 else c.lower())
    return "".join(out)


def _snippet(text: str, folded: str, words: list[str], width: int = 90) -> str:
    pos = min((i for i in (folded.find(w) for w in words) if i >= 0), default=0)
    a = max(0, pos - width // 3)
    b = min(len(text), a + width)
    return ("\u2026" if a else "") + " ".join(text[a:b].split()) + ("\u2026" if b < len(text) else "")


def _search(query: str) -> list[dict]:
    words = [w for w in _fold(query).split() if w][:6]
    if not words:
        return []
    results = []
    for m in _all():
        hits = []
        head = f"{m.get('title', '')} {m.get('subject', '')} {m.get('filename', '')}"
        if all(w in _fold(head) for w in words):
            hits.append({"where": "title", "snippet": head.strip()})
        d = _dir(m["id"])
        try:
            tr = (d / "transcript.md").read_text(encoding="utf-8") if (d / "transcript.md").exists() else ""
        except OSError:
            tr = ""
        n = 0
        for blk in re.finditer(r"\[(\d\d):(\d\d):(\d\d)\]\n([^\[]*)", tr):
            text = blk.group(4).strip()
            if text and all(w in _fold(text) for w in words):
                hits.append({"where": "transcript", "t": int(blk.group(1)) * 3600 + int(blk.group(2)) * 60 + int(blk.group(3)),
                             "snippet": _snippet(text, _fold(text), words)})
                n += 1
                if n >= 3:
                    break
        try:
            notes = (d / "notes.md").read_text(encoding="utf-8") if (d / "notes.md").exists() else ""
        except OSError:
            notes = ""
        for line in notes.splitlines():
            if line.strip() and all(w in _fold(line) for w in words):
                hits.append({"where": "notes", "snippet": _snippet(line, _fold(line), words)})
                break
        if hits:
            results.append({"id": m["id"], "title": m.get("title") or m.get("subject") or m.get("filename"), "subject": m.get("subject", ""),
                            "date": m.get("date", ""), "hits": hits})
        if len(results) >= 40:
            break
    return results


# ---------- subjects: glossary terms and slides ----------
def _subj_file() -> Path:
    return BASE / "_subjects.json"


def _subj_load() -> dict:
    try:
        d = json.loads(_subj_file().read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _subj_save(d: dict) -> None:
    _ensure_base()
    _atomic(_subj_file(), json.dumps(d, ensure_ascii=False).encode("utf-8"))


def _subj_name(raw: str) -> str:
    name = _clean_subject(unquote(raw))
    if not name or ".." in name or name.startswith("."):
        raise Http(400, "Invalid subject name.")
    return name


def _subj_terms(name: str) -> list[str]:
    return list((_subj_load().get(name) or {}).get("terms", []))[:MAX_TERMS]


def _slides_dir(name: str) -> Path:
    import hashlib
    return BASE / "_slides" / hashlib.sha1(name.encode()).hexdigest()[:16]


def _subjects_list() -> list[dict]:
    store = _subj_load()
    names: dict[str, dict] = {n: {"lectures": 0, "last": ""} for n in store}
    for m in _all():
        n = m.get("subject") or ""
        if n:
            e = names.setdefault(n, {"lectures": 0, "last": ""})
            e["lectures"] += 1
            e["last"] = max(e["last"], m.get("date", ""))
    out = []
    for n, e in names.items():
        sd = store.get(n) or {}
        out.append({"name": n, "lectures": e["lectures"], "last": e["last"], "terms": len(sd.get("terms", [])),
                    "slides": len(sd.get("slides", [])), "pending": len(sd.get("pending", []))})
    return sorted(out, key=lambda x: (x["last"], x["name"]), reverse=True)


def _claim_task() -> dict | None:
    """Slides waiting for the Mac to extract glossary terms from them."""
    with _SUBJ_LOCK:
        for name, sd in _subj_load().items():
            ids = [x for x in sd.get("pending", [])]
            if ids:
                slides = [{"id": x["id"], "name": x["name"]} for x in sd.get("slides", []) if x["id"] in ids]
                if slides:
                    return {"task": "slides", "subject": name, "slides": slides}
    return None


# ---------- corrections taught from the phone ("tap a word to fix it") ----------
def _corr_file() -> Path:
    return BASE / "_corrections.json"


def _corr_load() -> list[dict]:
    try:
        d = json.loads(_corr_file().read_text(encoding="utf-8"))
        return [x for x in d if isinstance(x, dict) and x.get("wrong")] if isinstance(d, list) else []
    except (OSError, ValueError):
        return []


def _route(h, method: str, rest: str, q: dict) -> bool:
    def one(i):
        if not ID_RE.match(i) or not (m := _load(i)):
            raise Http(404, "No such job.")
        return m

    if rest == "jobs" and method == "GET":
        _cleanup()
        return _send(h, 200, {"jobs": [_public(m) for m in _all()], "worker_seen": _worker_seen(), "now": int(time.time())})
    if rest == "jobs" and method == "POST":
        return _send(h, 200, _public(_create(_json_body(h))))
    if rest == "corrections" and method == "GET":
        return _send(h, 200, {"rules": _corr_load()})
    if rest == "corrections" and method == "POST":
        b = _json_body(h)
        with _SUBJ_LOCK:
            rules = _corr_load()
            add = b.get("add") if isinstance(b.get("add"), dict) else None
            if add:
                wrong, right = str(add.get("wrong", "")).strip()[:60], str(add.get("right", "")).strip()[:80]
                if not wrong or wrong.lower() == right.lower():
                    raise Http(400, "Nothing to correct.")
                rules = [r for r in rules if r["wrong"].lower() != wrong.lower()] + [{"wrong": wrong, "right": right}]
            if isinstance(b.get("remove"), str):
                rules = [r for r in rules if r["wrong"].lower() != b["remove"].strip().lower()]
            rules = rules[-500:]
            _ensure_base()
            _atomic(_corr_file(), json.dumps(rules, ensure_ascii=False).encode("utf-8"))
        return _send(h, 200, {"rules": rules})
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/transcript", rest)) and method == "PUT":
        md = _raw_body(h, 8 * 1024 ** 2)
        try:
            md.decode("utf-8")
        except UnicodeDecodeError:
            raise Http(400, "The transcript must be UTF-8 text.")
        _need_space(len(md))
        i = mm.group(1)
        with _joblock(i):
            m = one(i)
            if m["status"] != "done":
                raise Http(409, "The transcript is not ready yet.")
            if m.get("polish") == "working":
                raise Http(409, "The transcript is being polished right now. Try again in a moment.")
            raw = _dir(i) / "transcript.raw.md"
            if not raw.exists() and (_dir(i) / "transcript.md").exists():
                shutil.copyfile(_dir(i) / "transcript.md", raw)
            _atomic(_dir(i) / "transcript.md", md)
            m["edited"] = int(time.time())
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/transcript/restore", rest)) and method == "POST":  # undo all edits
        i = mm.group(1)
        with _joblock(i):
            m = one(i)
            raw = _dir(i) / "transcript.raw.md"
            if not raw.exists():
                raise Http(404, "There is no earlier version to go back to.")
            if m.get("polish") == "working":
                raise Http(409, "The transcript is being polished right now. Try again in a moment.")
            _atomic(_dir(i) / "transcript.md", raw.read_bytes())
            m.pop("edited", None)
            _save(m)
        return _send(h, 200, _public(m))
    if rest == "search" and method == "GET":
        return _send(h, 200, {"results": _search(str((q.get("q") or [""])[0])[:100])})
    if rest == "subjects" and method == "GET":
        return _send(h, 200, {"subjects": _subjects_list()})
    if (mm := re.fullmatch(r"subjects/([^/]+)", rest)) and method == "GET":
        name = _subj_name(mm.group(1))
        sd = _subj_load().get(name) or {}
        return _send(h, 200, {"name": name, "terms": sd.get("terms", []), "slides": sd.get("slides", []), "pending": len(sd.get("pending", []))})
    if (mm := re.fullmatch(r"subjects/([^/]+)", rest)) and method == "POST":  # rename; lectures move with it
        name, b = _subj_name(mm.group(1)), _json_body(h)
        new = _clean_subject(b.get("rename"))
        if not new or ".." in new or new.startswith("."):
            raise Http(400, "Invalid subject name.")
        if new == name:
            return _send(h, 200, {"name": new})
        with _SUBJ_LOCK:
            d = _subj_load()
            old = d.pop(name, None)
            if old:
                tgt = d.setdefault(new, {"terms": [], "slides": [], "pending": []})
                tgt["terms"] = (tgt.get("terms", []) + [t for t in old.get("terms", []) if t not in tgt.get("terms", [])])[:MAX_TERMS]
                tgt["slides"] = tgt.get("slides", []) + old.get("slides", [])
                tgt["pending"] = tgt.get("pending", []) + old.get("pending", [])
                src, dst = _slides_dir(name), _slides_dir(new)
                if src.exists():
                    dst.mkdir(parents=True, exist_ok=True, mode=0o700)
                    for f in src.iterdir():
                        f.replace(dst / f.name)
                    shutil.rmtree(src, ignore_errors=True)
            _subj_save(d)
        for m in _all():
            if m.get("subject") == name:
                with _joblock(m["id"]):
                    if (cur := _load(m["id"])) and cur.get("subject") == name:
                        cur["subject"] = new
                        _save(cur)
        return _send(h, 200, {"name": new})
    if (mm := re.fullmatch(r"subjects/([^/]+)", rest)) and method == "DELETE":  # the lectures stay, without a subject
        name = _subj_name(mm.group(1))
        with _SUBJ_LOCK:
            d = _subj_load()
            if d.pop(name, None) is not None:
                _subj_save(d)
            shutil.rmtree(_slides_dir(name), ignore_errors=True)
        for m in _all():
            if m.get("subject") == name:
                with _joblock(m["id"]):
                    if (cur := _load(m["id"])) and cur.get("subject") == name:
                        cur["subject"] = ""
                        _save(cur)
        return _send(h, 200, {"ok": True})
    if (mm := re.fullmatch(r"subjects/([^/]+)/terms", rest)) and method == "POST":
        name, b = _subj_name(mm.group(1)), _json_body(h)
        with _SUBJ_LOCK:
            d = _subj_load()
            sd = d.setdefault(name, {"terms": [], "slides": [], "pending": []})
            rm = {str(x).strip() for x in (b.get("remove") or []) if isinstance(x, str)}
            terms = [t for t in sd.get("terms", []) if t not in rm]
            for t in (b.get("add") or []):
                t = str(t).strip()[:60]
                if t and t not in terms and len(terms) < MAX_TERMS:
                    terms.append(t)
            sd["terms"] = terms
            _subj_save(d)
        return _send(h, 200, {"name": name, "terms": terms})
    if (mm := re.fullmatch(r"subjects/([^/]+)/slides", rest)) and method == "PUT":
        name = _subj_name(mm.group(1))
        data = _raw_body(h, MAX_SLIDES)
        if not data.startswith(b"%PDF"):
            raise Http(400, "Slides must be a PDF file.")
        _need_space(len(data))
        sid = uuid.uuid4().hex[:12]
        fname = os.path.basename(str((q.get("name") or ["slides.pdf"])[0]))[:80] or "slides.pdf"
        with _SUBJ_LOCK:
            d = _subj_load()
            sd = d.setdefault(name, {"terms": [], "slides": [], "pending": []})
            if len(sd["slides"]) >= 30:
                raise Http(429, "Too many slide files for this subject.")
            sdir = _slides_dir(name)
            sdir.mkdir(parents=True, exist_ok=True, mode=0o700)
            (sdir / f"{sid}.pdf").write_bytes(data)
            sd["slides"].append({"id": sid, "name": fname, "size": len(data), "added": int(time.time())})
            sd["pending"].append(sid)
            _subj_save(d)
        _notify()  # wake the Mac so it builds the glossary right away
        return _send(h, 200, {"name": name, "slides": sd["slides"]})
    if (mm := re.fullmatch(r"subjects/([^/]+)/slides/([0-9a-f]{12})", rest)) and method == "DELETE":
        name, sid = _subj_name(mm.group(1)), mm.group(2)
        with _SUBJ_LOCK:
            d = _subj_load()
            sd = d.get(name) or {}
            sd["slides"] = [x for x in sd.get("slides", []) if x["id"] != sid]
            sd["pending"] = [x for x in sd.get("pending", []) if x != sid]
            if name in d:
                d[name] = sd
                _subj_save(d)
            (_slides_dir(name) / f"{sid}.pdf").unlink(missing_ok=True)
        return _send(h, 200, {"ok": True})
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/marks", rest)) and method == "POST":
        b = _json_body(h)
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            marks = [float(x) for x in m.get("marks", [])]
            for t in (b.get("remove") if isinstance(b.get("remove"), list) else []):
                t = _num(t, -1)
                marks = [x for x in marks if abs(x - t) > 0.05]
            for t in (b.get("marks") if isinstance(b.get("marks"), list) else []):
                t = _num(t, -1)
                if t >= 0 and all(abs(t - x) > 1.0 for x in marks) and len(marks) < 300:
                    marks.append(round(t, 1))
            m["marks"] = sorted(marks)
            _save(m)
        return _send(h, 200, _public(m))
    if mm := re.fullmatch(r"jobs/([0-9a-f]{32})", rest):
        i = mm.group(1)
        if method == "GET":
            return _send(h, 200, _public(one(i)))
        if method == "DELETE":
            one(i)
            _delete(i)
            return _send(h, 200, {"ok": True})
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/chunk", rest)) and method == "PUT":
        try:
            offset = int((q.get("offset") or ["-1"])[0])
        except ValueError:
            raise Http(400, "Invalid offset.")
        return _send(h, 200, _public(_chunk(h, mm.group(1), offset)))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/finish", rest)) and method == "POST":
        return _send(h, 200, _public(_finish(mm.group(1))))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/retry", rest)) and method == "POST":
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if m["status"] != "error" or not _audio(m).exists():
                raise Http(409, "Only a failed job whose recording still exists can be retried.")
            m.update(status="queued", error="", phase="", phase_text="")
            _save(m)
        _notify()
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/resume", rest)) and method == "POST":
        # Continue recording into this lecture: what is there becomes an earlier part, new audio goes to a new part.
        # Works mid-recording (after an interruption) and for a finished lecture (it is transcribed again in full).
        b = _json_body(h)
        ext = str(b.get("ext", "")).lower().strip(".")
        if ext not in EXT:
            raise Http(400, f"Unsupported file type .{ext or '?'}.")
        offset = max(0.0, _num(b.get("offset_s"), 0.0))
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if m.get("audio_deleted"):
                raise Http(409, "The recording of this lecture was deleted, so it can't be continued.")
            cur = _audio(m)
            if m["status"] == "uploading" and not m["received"]:  # nothing recorded in this part yet: just reuse it
                cur.unlink(missing_ok=True)
            else:
                if m["status"] == "uploading" and (not cur.exists() or cur.stat().st_size != m["received"]):
                    raise Http(409, "The earlier part is still uploading.", received=m["received"])
                if not cur.exists():
                    raise Http(409, "The recording of this lecture is missing.")
                parts = m.setdefault("parts", [])
                if len(parts) >= 50:
                    raise Http(429, "This lecture has too many parts.")
                parts.append({"ext": m["ext"], "size": cur.stat().st_size, "start_s": m.get("part_start_s", 0)})
                cur.replace(_part_file(m, len(parts) - 1))
            (_dir(m["id"]) / "peaks.json").unlink(missing_ok=True)
            m.update(ext=ext, received=0, size=0, live=True, live_received=0, live_lease=0, status="uploading", phase="", phase_text="",
                     error="", polish="", part_start_s=round(offset, 1))
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/audio", rest)) and method == "DELETE":  # keep the transcript, drop the sound
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if m["status"] in ("uploading", "queued", "transcribing"):
                raise Http(409, "The recording is still needed for the transcript.")
            for k in range(len(m.get("parts") or [])):
                _part_file(m, k).unlink(missing_ok=True)
            m["parts"] = []
            _audio(m).unlink(missing_ok=True)
            m["audio_deleted"] = True
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/peaks", rest)) and method == "GET":
        f = _dir(one(mm.group(1))["id"]) / "peaks.json"
        if not f.exists():
            raise Http(404, "No waveform for this lecture.")
        return _send(h, 200, f.read_bytes())
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/result", rest)) and method == "GET":
        f = _dir(one(mm.group(1))["id"]) / "transcript.md"
        if not f.exists():
            raise Http(404, "The transcript is not ready yet.")
        return _send(h, 200, f.read_bytes(), "text/markdown; charset=utf-8")
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/live", rest)) and method == "GET":
        one(mm.group(1))
        client_rev = int(_num((q.get("rev") or ["-1"])[0], -1))
        end = time.time() + min(_num((q.get("wait") or ["0"])[0]), 25.0)  # long poll: answer as soon as something changed
        while True:
            lv = _live_read(mm.group(1))
            if lv.get("rev", 0) != client_rev or time.time() >= end:
                break
            with _LIVE_COND:
                _LIVE_COND.wait(timeout=min(2.0, max(0.05, end - time.time())))
        changes = [{"i": n, "start": sg.get("start", 0), "text": sg["text"]} for n, sg in enumerate(lv["segments"])
                   if sg.get("rev", 0) > client_rev]  # new segments and segments edited (polished) since the client's revision
        return _send(h, 200, {"changes": changes, "count": len(lv["segments"]), "draft": lv["draft"],
                              "upto": lv["upto"], "at": lv["at"], "rev": lv.get("rev", 0), "now": int(time.time()),
                              "worker_seen": _worker_seen()})
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/meta", rest)) and method == "POST":
        b = _json_body(h)
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if "title" in b:
                m["title"] = str(b["title"]).strip()[:80]
            if "subject" in b:
                m["subject"] = _clean_subject(b["subject"])
            if "date" in b:
                d = str(b["date"])
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d):
                    raise Http(400, "The date must look like 2026-12-14.")
                m["date"] = d
            if b.get("source") in SOURCES:
                m["source"] = b["source"]
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/live", rest)) and method == "POST":
        i = mm.group(1)
        b = _json_body(h, 1 << 20)  # the body is read before taking the lock: a stuck connection must not block the job
        with _joblock(i):
            m = one(i)
            lv = _live_read(i)
            segs = b.get("segments") if isinstance(b.get("segments"), list) else []
            lv["rev"] = int(lv.get("rev", 0)) + 1
            new = [{"start": _num(x.get("start")), "text": str(x.get("text", ""))[:2000], "rev": lv["rev"]}
                   for x in segs if isinstance(x, dict) and str(x.get("text", "")).strip()]
            lv["segments"] = (lv["segments"] + new)[-5000:]
            for ed in (b.get("edits") if isinstance(b.get("edits"), list) else []):  # polished text replaces a confirmed sentence
                if isinstance(ed, dict) and isinstance(ed.get("i"), int) and 0 <= ed["i"] < len(lv["segments"]) \
                        and str(ed.get("text", "")).strip():
                    lv["segments"][ed["i"]].update(text=str(ed["text"])[:2000], rev=lv["rev"])
            only_edits = bool(b.get("edits_only"))  # a polish result: must not touch the draft or the pass bookkeeping
            if not only_edits:
                lv["draft"] = str(b.get("draft", ""))[:3000]
                lv["upto"] = _num(b.get("upto"), lv["upto"])
                lv["at"] = int(time.time())
            _need_space(1 << 20)
            _atomic(_live_file(i), json.dumps(lv, ensure_ascii=False, allow_nan=False).encode("utf-8"))
            if not only_edits:
                m["live_received"] = int(_num(b.get("received"), m.get("live_received", 0)))
                m["live_lease"] = 0
                _save(m)
        with _LIVE_COND:
            _LIVE_COND.notify_all()
        return _send(h, 200, {"ok": True, "count": len(lv["segments"])})
    if mm := re.fullmatch(r"jobs/([0-9a-f]{32})/notes", rest):
        i = mm.group(1)
        f = _dir(one(i)["id"]) / "notes.md"
        if method == "GET":
            return _send(h, 200, f.read_bytes() if f.exists() else b"", "text/markdown; charset=utf-8")
        if method == "PUT":
            data = _raw_body(h, 1 << 20)
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise Http(400, "Notes must be UTF-8 text.")
            _need_space(len(data))
            with _joblock(i):
                one(i)
                if data.strip():
                    _atomic(f, data)
                else:
                    f.unlink(missing_ok=True)
            return _send(h, 200, _public(one(i)))
    # --- for the Mac (lectern worker) ---
    if rest == "worker/claim" and method == "POST":
        m = _claim_wait(_num((q.get("wait") or ["0"])[0]))
        if m and m.get("task"):
            return _send(h, 200, m)
        if m and m.pop("_live", False):
            return _send(h, 200, _public(m) | {"ext": m["ext"], "live_pass": True, "subject_terms": _subj_terms(m.get("subject", ""))})
        return _send(h, 200, _public(m) | {"ext": m["ext"], "subject_terms": _subj_terms(m.get("subject", ""))}) if m else _send(h, 204)
    if (mm := re.fullmatch(r"worker/subjects/([^/]+)/slides/([0-9a-f]{12})", rest)) and method == "GET":
        f = _slides_dir(_subj_name(mm.group(1))) / f"{mm.group(2)}.pdf"
        if not f.exists():
            raise Http(404, "No such slides file.")
        return _send(h, 200, f.read_bytes(), "application/pdf")
    if (mm := re.fullmatch(r"worker/subjects/([^/]+)/terms", rest)) and method == "POST":
        name, b = _subj_name(mm.group(1)), _json_body(h)
        with _SUBJ_LOCK:
            d = _subj_load()
            sd = d.setdefault(name, {"terms": [], "slides": [], "pending": []})
            for t in (b.get("terms") or []):
                t = str(t).strip()[:60]
                if t and t not in sd["terms"] and len(sd["terms"]) < MAX_TERMS:
                    sd["terms"].append(t)
            done = {x for x in (b.get("done") or []) if isinstance(x, str)}
            sd["pending"] = [x for x in sd.get("pending", []) if x not in done]
            _subj_save(d)
        return _send(h, 200, {"terms": sd["terms"]})
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/audio", rest)) and method == "GET":
        m = one(mm.group(1))
        part = (q.get("part") or [""])[0]
        if part != "":
            if not part.isdigit() or int(part) >= len(m.get("parts") or []):
                raise Http(404, "No such part.")
            return _stream_audio(h, m, _part_file(m, int(part)))
        return _stream_audio(h, m)
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/merged", rest)) and method == "POST":
        # the Mac joined the parts of a resumed recording into one file, so the app can play it as one
        data = _raw_body(h, 1024 ** 3)
        _need_space(len(data))
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if m["status"] != "transcribing":
                raise Http(409, "The job is not being transcribed right now.")
            old = [_part_file(m, k) for k in range(len(m.get("parts") or []))] + [_audio(m)]
            tmp = _dir(m["id"]) / "audio.merged.tmp"
            tmp.write_bytes(data)
            for f in old:
                f.unlink(missing_ok=True)
            m.update(ext="m4a", parts=[], part_start_s=0, size=len(data), received=len(data))
            tmp.replace(_audio(m))
            _save(m)
        return _send(h, 204, b"")
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/(progress|result|fail)", rest)) and method == "POST":
        i, action = mm.groups()
        b = _json_body(h) if action in ("progress", "fail") else {}
        md = _raw_body(h, 8 * 1024 ** 2) if action == "result" else b""
        if md:
            _need_space(len(md))
        with _joblock(i):
            m = one(i)
            if m["status"] != "transcribing":
                raise Http(409, "The job is not being transcribed right now.")
            if action == "progress":
                m.update(phase=str(b.get("phase", ""))[:30], phase_text=str(b.get("text", ""))[:200],
                         lease_until=int(time.time()) + LEASE_S)
            elif action == "fail":
                m.update(status="error", error=str(b.get("error", "unknown error"))[:500], phase="")
            else:
                _atomic(_dir(i) / "transcript.md", md)
                for k in ("duration_s", "took_s"):
                    m[k] = round(_num((q.get(k) or ["0"])[0]), 1)
                m.update(status="done", phase="", phase_text="", done_at=int(time.time()), model=(q.get("model") or [""])[0][:60])
                if (q.get("delete_audio") or ["1"])[0] == "1":
                    _audio(m).unlink(missing_ok=True)
                    m["audio_deleted"] = True
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/peaks", rest)) and method == "POST":  # loudness outline for the player
        b = _json_body(h)
        peaks = b.get("peaks")
        if not isinstance(peaks, list) or not 10 <= len(peaks) <= 2000 or not all(isinstance(x, int) and 0 <= x <= 255 for x in peaks):
            raise Http(400, "peaks must be 10-2000 integers 0-255")
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            _atomic(_dir(m["id"]) / "peaks.json", json.dumps({"peaks": peaks}).encode())
        return _send(h, 204, b"")
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/polish", rest)) and method == "POST":
        b = _json_body(h)
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            m["polish"] = "working" if b.get("state") == "working" else ("" if b.get("state") == "failed" else m.get("polish", ""))
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/transcript", rest)) and method == "POST":
        md = _raw_body(h, 8 * 1024 ** 2)
        _need_space(len(md))
        i = mm.group(1)
        with _joblock(i):
            m = one(i)
            if m["status"] != "done":
                raise Http(409, "The job is not done.")
            raw = _dir(i) / "transcript.raw.md"
            if not raw.exists():  # keep the unpolished original
                shutil.copyfile(_dir(i) / "transcript.md", raw)
            _atomic(_dir(i) / "transcript.md", md)
            m["polish"] = "done"
            _save(m)
        return _send(h, 200, _public(m))
    raise Http(404, "Unknown address.")


def handle(h, method: str) -> bool:
    """Returns True if the request belonged to /lectern (and was handled)."""
    split = urlsplit(h.path)
    path = split.path
    if not (path == "/lectern" or path.startswith("/lectern/")):
        return False
    try:
        try:
            h.connection.settimeout(SOCKET_TIMEOUT)
        except (AttributeError, OSError):
            pass
        if not _authorized(h):
            return _send(h, 403, {"error": "Access is limited to the owner's devices on Tailscale."})
        if path == "/lectern":
            return _send(h, 301, b"", headers={"Location": "/lectern/"})
        if path.startswith("/lectern/api/"):
            # Protection against other web pages open in the phone's browser: a custom header can't be sent
            # cross-site without a CORS preflight, which this server never answers. This applies to GET as well.
            if h.headers.get("X-Lectern") != "1":
                return _send(h, 403, {"error": "Missing X-Lectern header."})
            origin = h.headers.get("Origin")
            if origin and urlsplit(origin).netloc.lower() != (h.headers.get("Host") or "").lower():
                return _send(h, 403, {"error": "Foreign origin."})
            if h.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
                return _send(h, 403, {"error": "Foreign origin."})
            return _route(h, method, path[len("/lectern/api/"):].strip("/"), parse_qs(split.query))
        if (mm := re.fullmatch(r"/lectern/media/([0-9a-f]{32})", path)) and method in ("GET", "HEAD"):
            # An <audio> element can't send X-Lectern, so media is allowed only for same-origin media requests:
            # browsers set Sec-Fetch-* themselves and pages can't forge them; a missing header is refused.
            if h.headers.get("Sec-Fetch-Site") != "same-origin" or h.headers.get("Sec-Fetch-Dest") not in ("audio", "video", "empty"):
                return _send(h, 403, {"error": "Playback works only inside Lectern."})
            m = _load(mm.group(1))
            if not m:
                raise Http(404, "This lecture no longer exists.")
            return _play_audio(h, m, method == "HEAD")
        if method in ("GET", "HEAD"):
            return _static(h, path)
        return _send(h, 405, {"error": "method not allowed"})
    except Http as e:
        return _send(h, e.code, {"error": e.msg, **e.extra})
    except (BrokenPipeError, ConnectionResetError, TimeoutError):
        return True
    except Exception as e:  # never take down the whole host server because of one bad request
        return _send(h, 500, {"error": f"Server error: {type(e).__name__}"})
