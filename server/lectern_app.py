"""Lectern (/lectern): PWA + fronta nahrávek k přepisu. Modul pro malý http.server na vždy zapnutém stroji (přes Tailscale HTTPS).
Telefon nahrává zvuk po částech (přerušené spojení nevadí), Mac (`lectern worker`) si úlohy bere, přepíše je
Whisperem a pošle výsledek zpět. Přístup: jen požadavky z Tailscale od majitele (hlavička Tailscale-User-Login,
kterou přidává `tailscale serve`, a jen z loopbacku). Bez hesel a tokenů. Data: ~/lectern/<id>/ (meta.json, audio.*, prepis.md)."""
import json
import mimetypes
import os
import re
import shutil
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
BASE = Path(os.environ.get("LECTERN_DIR") or Path.home() / "lectern")
WEB = HERE / "lectern" if (HERE / "lectern").is_dir() else HERE / "web"  # na serveru lectern/, v repozitáři web/
MAX_FILE = 2 * 1024 ** 3          # jedna nahrávka nejvýš 2 GB
MAX_JOBS = 500                   # nejvýš tolik uložených přednášek
MAX_CHUNK = 16 * 1024 ** 2        # jedna část nahrávání nejvýš 16 MB
MIN_FREE = 3 * 1024 ** 3          # na disku musí zůstat aspoň 3 GB
LEASE_S = 6 * 3600                # Mac má na přepis 6 h, pak se úloha vrátí do fronty
STALE_UPLOAD_S = 3 * 86400        # nedokončené nahrávání se po 3 dnech smaže
EXT = {"m4a", "mp3", "mp4", "m4v", "mov", "wav", "aac", "ogg", "oga", "opus", "webm", "caf", "flac", "3gp", "amr"}
ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
LOOPBACK = ("127.0.0.1", "::1", "::ffff:127.0.0.1")
CSP = ("default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; "
       "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
_LOCK = threading.RLock()
_CLAIM = threading.Lock()         # jen jeden Mac naráz si vybírá úlohu
SOCKET_TIMEOUT = 120              # zaseknuté spojení (výpadek signálu) nesmí držet vlákno hodiny
_WAKE = threading.Condition()     # probudí čekající Mac, jakmile je co přepisovat
_JOBLOCKS: dict[str, threading.Lock] = {}


# ---------- přístup ----------
def _owner() -> str:
    if os.environ.get("LECTERN_OWNER"):
        return os.environ["LECTERN_OWNER"]
    try:
        return (HERE / ".lectern-owner").read_text().strip()
    except OSError:
        return ""


def _authorized(h) -> bool:
    if h.client_address[0] not in LOOPBACK:  # identitu smí potvrdit jen lokální proxy (tailscale serve), ne cizí spojení
        return False
    if os.environ.get("LECTERN_NOAUTH") == "1":  # jen vývoj: loopback + Host z loopbacku + žádná stopa po proxy
        host = (urlsplit("//" + (h.headers.get("Host") or "")).hostname or "").lower()
        if host in ("127.0.0.1", "localhost", "::1") and not h.headers.get("Tailscale-User-Login") \
                and not h.headers.get("X-Forwarded-For"):
            return True
    owner = _owner()
    return bool(owner) and h.headers.get("Tailscale-User-Login", "").lower() == owner.lower()


# ---------- úložiště ----------
def _dir(i: str) -> Path:
    return BASE / i


def _load(i: str) -> dict | None:
    try:
        return json.loads((_dir(i) / "meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _atomic(path: Path, data: bytes) -> None:
    """Zápis přes unikátní dočasný soubor a os.replace: čtenář nikdy neuvidí půlku souboru a souběžné zápisy se nepřepisují."""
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
        raise Http(507, "Na serveru není dost místa.")


def _save(m: dict, create: bool = False) -> None:
    d = _dir(m["id"])
    if create:
        _ensure_base()
        d.mkdir(mode=0o700, exist_ok=True)
    elif not d.is_dir():  # úloha mezitím byla smazána: nevytvářej ji znovu
        raise Http(404, "Úloha neexistuje.")
    m["upraveno"] = int(time.time())
    _atomic(d / "meta.json", json.dumps(m, ensure_ascii=False).encode("utf-8"))


def _all() -> list[dict]:
    if not BASE.exists():
        return []
    out = [m for p in BASE.iterdir() if ID_RE.match(p.name) and (m := _load(p.name))]
    return sorted(out, key=lambda m: m["vytvoreno"], reverse=True)


def _audio(m: dict) -> Path:
    return _dir(m["id"]) / f"audio.{m['ext']}"


def _public(m: dict) -> dict:
    keep = ("id", "nazev", "predmet", "datum", "zdroj", "soubor", "velikost", "prijato", "stav", "faze", "faze_text",
            "chyba", "vytvoreno", "upraveno", "start_at", "hotovo_at", "delka_s", "cas_s", "model", "audio_smazano", "live")
    return {k: m.get(k) for k in keep} | {"ma_vysledek": (_dir(m["id"]) / "prepis.md").exists(),
                                             "ma_poznamky": (_dir(m["id"]) / "poznamky.md").exists()}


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
        if m["stav"] == "nahrava" and now - m.get("upraveno", m["vytvoreno"]) > STALE_UPLOAD_S:
            with _joblock(m["id"]):  # znovu ověřit pod zámkem: upload mohl mezitím navázat
                cur = _load(m["id"])
                if cur and cur["stav"] == "nahrava" and now - cur.get("upraveno", cur["vytvoreno"]) > STALE_UPLOAD_S:
                    shutil.rmtree(_dir(m["id"]), ignore_errors=True)
            with _LOCK:
                _JOBLOCKS.pop(m["id"], None)


def _joblock(i: str) -> threading.Lock:
    with _LOCK:
        if i not in _JOBLOCKS and not _dir(i).is_dir():
            return threading.Lock()  # neexistující úloha: jednorázový zámek, ať se slovník nezaplevelí cizími ID
        return _JOBLOCKS.setdefault(i, threading.Lock())


def _delete(i: str) -> None:
    with _joblock(i):
        shutil.rmtree(_dir(i), ignore_errors=True)
    with _LOCK:
        _JOBLOCKS.pop(i, None)


def _num(v, default: float = 0.0) -> float:
    """Konečné číslo z cizího vstupu (NaN a Infinity by rozbily JSON v prohlížeči)."""
    try:
        x = float(v)
    except (TypeError, ValueError):
        return default
    return x if x == x and x not in (float("inf"), float("-inf")) else default


# ---------- HTTP pomocníci ----------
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
        raise Http(400, "Neplatná hlavička Content-Length.")


def _json_body(h, limit: int = 1 << 20) -> dict:
    n = _content_length(h, 0)
    if n < 0 or n > limit:
        raise Http(413, "Příliš velký požadavek.")
    try:
        obj = json.loads(h.rfile.read(n) or b"{}")
    except ValueError:
        raise Http(400, "Neplatný JSON.")
    if not isinstance(obj, dict):
        raise Http(400, "Očekávám JSON objekt.")
    return obj


def _raw_body(h, limit: int) -> bytes:
    n = _content_length(h, -1)
    if n < 0:
        raise Http(411, "Chybí Content-Length.")
    if n > limit:
        raise Http(413, "Příliš velká část.")
    buf = bytearray()
    while len(buf) < n:
        b = h.rfile.read(min(1 << 16, n - len(buf)))
        if not b:
            raise Http(400, "Spojení se přerušilo.")
        buf += b
    return bytes(buf)


# ---------- statické soubory PWA ----------
def _static(h, path: str) -> bool:
    rel = path[len("/lectern"):].lstrip("/") or "index.html"
    allowed = {p.name for p in WEB.iterdir() if p.is_file() and not p.name.startswith(".")} if WEB.exists() else set()
    if rel not in allowed:
        return _send(h, 404, {"error": "nenalezeno"})
    ctype = {"webmanifest": "application/manifest+json", "js": "text/javascript; charset=utf-8",
             "css": "text/css; charset=utf-8", "html": "text/html; charset=utf-8"}.get(
        rel.rsplit(".", 1)[-1], mimetypes.guess_type(rel)[0] or "application/octet-stream")
    headers = {"Content-Security-Policy": CSP}
    if rel == "sw.js":
        headers["Service-Worker-Allowed"] = "/lectern/"
    data = (WEB / rel).read_bytes()
    _send(h, 200, data, ctype, headers)
    return True


def _stream_audio(h, m: dict) -> bool:
    f = _audio(m)
    if not f.exists():
        raise Http(410, "Nahrávka už byla smazána.")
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
        left = size - start  # soubor může mezitím růst (živá nahrávka), pošli přesně tolik, kolik jsme slíbili
        while left > 0 and (chunk := fh.read(min(1 << 20, left))):
            h.wfile.write(chunk)
            left -= len(chunk)
    return True


# ---------- akce ----------
def _create(b: dict) -> dict:
    soubor = os.path.basename(str(b.get("soubor") or "nahravka"))[:120]
    ext = soubor.rsplit(".", 1)[-1].lower() if "." in soubor else ""
    if ext not in EXT:
        raise Http(400, f"Nepodporovaný typ souboru .{ext or '?'} (podporuji {', '.join(sorted(EXT))}).")
    try:
        velikost = int(b.get("velikost") or 0)
    except (TypeError, ValueError):
        velikost = 0
    live = bool(b.get("live"))
    if not (0 <= velikost if live else 0 < velikost) or velikost > MAX_FILE:
        raise Http(413, "Soubor je prázdný nebo větší než 2 GB.")
    datum = str(b.get("datum") or "")
    fp = str(b.get("fingerprint") or "")[:300]
    with _LOCK:
        for m in _all():  # stejný soubor se nahrává znovu → pokračuj tam, kde se přestalo
            if fp and m.get("fingerprint") == fp and m["stav"] == "nahrava":
                return m
            if fp and m.get("fingerprint") == fp and m.get("live") and m["stav"] in ("ceka", "prepisuje"):
                return m  # živá nahrávka, která už se dokončila: nic dalšího nenahrávej
        _ensure_base()
        if len(_all()) >= MAX_JOBS:
            raise Http(429, "Je tu příliš mnoho přednášek. Smaž ty staré.")
        if shutil.disk_usage(BASE).free < velikost + MIN_FREE:
            raise Http(507, "Na serveru není dost místa.")
        m = {
            "id": uuid.uuid4().hex, "nazev": str(b.get("nazev") or "").strip()[:80],
            "predmet": re.sub(r"[^\w .\-/]", "", str(b.get("predmet") or ""), flags=re.UNICODE).strip()[:40],
            "datum": datum if re.fullmatch(r"\d{4}-\d{2}-\d{2}", datum) else time.strftime("%Y-%m-%d"),
            "zdroj": b.get("zdroj") if b.get("zdroj") in ("sal", "teams") else "sal",
            "soubor": soubor, "ext": ext, "velikost": velikost, "prijato": 0, "fingerprint": fp, "live": live,
            "stav": "nahrava", "faze": "", "faze_text": "", "chyba": "", "vytvoreno": int(time.time()),
        }
        _save(m, create=True)
        return m


def _chunk(h, i: str, offset: int) -> dict:
    data = _raw_body(h, MAX_CHUNK)
    with _joblock(i):
        m = _load(i)
        if not m:
            raise Http(404, "Úloha neexistuje.")
        if m["stav"] != "nahrava":
            raise Http(409, "Nahrávání už je uzavřené.", prijato=m["prijato"])
        if offset != m["prijato"]:
            raise Http(409, "Jiný posun, pokračuj od přijatého místa.", prijato=m["prijato"])
        if not m.get("live") and m["prijato"] + len(data) > m["velikost"]:
            raise Http(400, "Víc dat, než bylo ohlášeno.")
        if m["prijato"] + len(data) > MAX_FILE:
            raise Http(413, "Nahrávka je větší než 2 GB.")
        if shutil.disk_usage(BASE).free < len(data) + MIN_FREE:
            raise Http(507, "Na serveru není dost místa.")
        ap = _audio(m)
        with open(ap, "r+b" if ap.exists() else "wb") as fh:
            fh.seek(m["prijato"])
            fh.truncate()  # po případném neúspěšném zápisu minule nesmí v souboru zůstat bajty navíc
            fh.write(data)
        m["prijato"] += len(data)
        _save(m)
    if m.get("live"):
        _notify()  # Mac může hned udělat další živý průchod
    return m


def _finish(i: str) -> dict:
    with _joblock(i):
        m = _load(i)
        if not m:
            raise Http(404, "Úloha neexistuje.")
        if m["stav"] == "nahrava":
            if m.get("live"):
                m["velikost"] = m["prijato"]
                if not m["prijato"]:
                    raise Http(409, "Nahrávka je prázdná.")
            if m["prijato"] != m["velikost"] or _audio(m).stat().st_size != m["velikost"]:
                raise Http(409, "Soubor ještě není celý.", prijato=m["prijato"])
            m.update(stav="ceka", faze="", faze_text="")
            _save(m)
            _notify()
        return m


def _live_file(i: str) -> Path:
    return _dir(i) / "live.json"


def _live_read(i: str) -> dict:
    try:
        return json.loads(_live_file(i).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"segmenty": [], "draft": "", "upto": 0, "at": 0}


def _claim_live() -> dict | None:
    """Živá nahrávka, u které od posledního průchodu přibylo zvuku a kterou zrovna nikdo nepřepisuje."""
    now = int(time.time())

    def ok(m):
        return (m.get("live") and m["stav"] == "nahrava" and m["prijato"] > m.get("live_prijato", 0)
                and m.get("live_lease", 0) < now and now - m.get("upraveno", 0) < 600)

    with _CLAIM:
        for c in sorted((m for m in _all() if ok(m)), key=lambda x: x.get("live_prijato", 0)):
            with _joblock(c["id"]):  # znovu načíst pod zámkem úlohy, ať nepřepíšeme souběžný zápis (chunk, meta…)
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
    """Dlouhé čekání: Mac drží spojení otevřené a dostane úlohu v okamžiku, kdy je nahrávání dokončeno."""
    end = time.time() + max(0.0, min(seconds, 30.0))
    while True:
        m = _claim()
        if m:
            return m
        lv = _claim_live()
        if lv:
            return lv | {"_live": True}
        if time.time() >= end:
            return None
        with _WAKE:
            _WAKE.wait(timeout=min(5.0, max(0.1, end - time.time())))


def _claim() -> dict | None:
    now = int(time.time())

    def ok(m):
        return m["stav"] == "ceka" or (m["stav"] == "prepisuje" and m.get("lease_do", 0) < now)

    with _CLAIM:
        _worker_seen(touch=True)
        for c in sorted((m for m in _all() if ok(m)), key=lambda x: x["vytvoreno"]):
            with _joblock(c["id"]):
                m = _load(c["id"])
                if not m or not ok(m):
                    continue
                m.update(stav="prepisuje", lease_do=now + LEASE_S, faze="stahuje", faze_text="", start_at=now, chyba="")
                _save(m)
                return m
    return None


def _route(h, method: str, rest: str, q: dict) -> bool:
    def one(i):
        if not ID_RE.match(i) or not (m := _load(i)):
            raise Http(404, "Úloha neexistuje.")
        return m

    if rest == "jobs" and method == "GET":
        _cleanup()
        return _send(h, 200, {"jobs": [_public(m) for m in _all()], "worker_seen": _worker_seen(), "now": int(time.time())})
    if rest == "jobs" and method == "POST":
        return _send(h, 200, _public(_create(_json_body(h))))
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
            raise Http(400, "Neplatný offset.")
        return _send(h, 200, _public(_chunk(h, mm.group(1), offset)))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/finish", rest)) and method == "POST":
        return _send(h, 200, _public(_finish(mm.group(1))))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/retry", rest)) and method == "POST":
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if m["stav"] != "chyba" or not _audio(m).exists():
                raise Http(409, "Zopakovat jde jen chybu, u které ještě je nahrávka.")
            m.update(stav="ceka", chyba="", faze="", faze_text="")
            _save(m)
        _notify()
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/result", rest)) and method == "GET":
        f = _dir(one(mm.group(1))["id"]) / "prepis.md"
        if not f.exists():
            raise Http(404, "Přepis ještě není hotový.")
        return _send(h, 200, f.read_bytes(), "text/markdown; charset=utf-8")
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/live", rest)) and method == "GET":
        one(mm.group(1))
        lv = _live_read(mm.group(1))
        try:
            since = max(0, int((q.get("since") or ["0"])[0]))
        except ValueError:
            since = 0
        return _send(h, 200, {"segmenty": lv["segmenty"][since:], "pocet": len(lv["segmenty"]), "draft": lv["draft"],
                              "upto": lv["upto"], "at": lv["at"], "now": int(time.time()), "worker_seen": _worker_seen()})
    if (mm := re.fullmatch(r"jobs/([0-9a-f]{32})/meta", rest)) and method == "POST":
        b = _json_body(h)
        with _joblock(mm.group(1)):
            m = one(mm.group(1))
            if "nazev" in b:
                m["nazev"] = str(b["nazev"]).strip()[:80]
            if "predmet" in b:
                m["predmet"] = re.sub(r"[^\w .\-/]", "", str(b["predmet"]), flags=re.UNICODE).strip()[:40]
            if b.get("zdroj") in ("sal", "teams"):
                m["zdroj"] = b["zdroj"]
            _save(m)
        return _send(h, 200, _public(m))
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/live", rest)) and method == "POST":
        i = mm.group(1)
        b = _json_body(h, 1 << 20)  # tělo se čte před zámkem: zaseknuté spojení nesmí zablokovat úlohu
        with _joblock(i):
            m = one(i)
            lv = _live_read(i)
            segs = b.get("segmenty") if isinstance(b.get("segmenty"), list) else []
            novy = [{"start": _num(x.get("start")), "text": str(x.get("text", ""))[:2000]}
                    for x in segs if isinstance(x, dict) and str(x.get("text", "")).strip()]
            lv["segmenty"] = (lv["segmenty"] + novy)[-5000:]
            lv["draft"] = str(b.get("draft", ""))[:3000]
            lv["upto"] = _num(b.get("upto"), lv["upto"])
            lv["at"] = int(time.time())
            _need_space(1 << 20)
            _atomic(_live_file(i), json.dumps(lv, ensure_ascii=False, allow_nan=False).encode("utf-8"))
            m["live_prijato"] = int(_num(b.get("prijato"), m.get("live_prijato", 0)))
            m["live_lease"] = 0
            _save(m)
        return _send(h, 200, {"ok": True})
    if mm := re.fullmatch(r"jobs/([0-9a-f]{32})/notes", rest):
        i = mm.group(1)
        f = _dir(one(i)["id"]) / "poznamky.md"
        if method == "GET":
            return _send(h, 200, f.read_bytes() if f.exists() else b"", "text/markdown; charset=utf-8")
        if method == "PUT":
            data = _raw_body(h, 1 << 20)
            try:
                data.decode("utf-8")
            except UnicodeDecodeError:
                raise Http(400, "Poznámky musí být text v UTF-8.")
            _need_space(len(data))
            with _joblock(i):
                one(i)
                if data.strip():
                    _atomic(f, data)
                else:
                    f.unlink(missing_ok=True)
            return _send(h, 200, _public(one(i)))
    # --- pro Mac (prednaska worker) ---
    if rest == "worker/claim" and method == "POST":
        m = _claim_wait(_num((q.get("wait") or ["0"])[0]))
        if m and m.pop("_live", False):
            return _send(h, 200, _public(m) | {"ext": m["ext"], "live_pass": True})
        return _send(h, 200, _public(m) | {"ext": m["ext"]}) if m else _send(h, 204)
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/audio", rest)) and method == "GET":
        return _stream_audio(h, one(mm.group(1)))
    if (mm := re.fullmatch(r"worker/jobs/([0-9a-f]{32})/(progress|result|fail)", rest)) and method == "POST":
        i, akce = mm.groups()
        b = _json_body(h) if akce in ("progress", "fail") else {}
        md = _raw_body(h, 8 * 1024 ** 2) if akce == "result" else b""
        if md:
            _need_space(len(md))
        with _joblock(i):
            m = one(i)
            if m["stav"] != "prepisuje":
                raise Http(409, "Úloha se právě nepřepisuje.")
            if akce == "progress":
                m.update(faze=str(b.get("faze", ""))[:30], faze_text=str(b.get("text", ""))[:200], lease_do=int(time.time()) + LEASE_S)
            elif akce == "fail":
                m.update(stav="chyba", chyba=str(b.get("chyba", "neznámá chyba"))[:500], faze="")
            else:
                _atomic(_dir(i) / "prepis.md", md)
                for k in ("delka_s", "cas_s"):
                    m[k] = round(_num((q.get(k) or ["0"])[0]), 1)
                m.update(stav="hotovo", faze="", faze_text="", hotovo_at=int(time.time()), model=(q.get("model") or [""])[0][:60])
                if (q.get("smazat_zvuk") or ["1"])[0] == "1":
                    _audio(m).unlink(missing_ok=True)
                    m["audio_smazano"] = True
            _save(m)
        return _send(h, 200, _public(m))
    raise Http(404, "Neznámá adresa.")


def handle(h, method: str) -> bool:
    """Vrátí True, když požadavek patřil /lectern (a byl obsloužen)."""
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
            return _send(h, 403, {"error": "Přístup jen z tvých zařízení v Tailscale."})
        if path == "/lectern":
            return _send(h, 301, b"", headers={"Location": "/lectern/"})
        if path.startswith("/lectern/api/"):
            # Ochrana před cizími stránkami otevřenými v telefonu: vlastní hlavičku nejde poslat cross-site
            # bez CORS preflightu, na který tenhle server nikdy neodpoví. Platí i pro GET (čtení přepisů, audio).
            if h.headers.get("X-Lectern") != "1":
                return _send(h, 403, {"error": "Chybí hlavička X-Lectern."})
            origin = h.headers.get("Origin")
            if origin and urlsplit(origin).netloc.lower() != (h.headers.get("Host") or "").lower():
                return _send(h, 403, {"error": "Cizí původ požadavku."})
            if h.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none"):
                return _send(h, 403, {"error": "Cizí původ požadavku."})
            return _route(h, method, path[len("/lectern/api/"):].strip("/"), parse_qs(split.query))
        if method in ("GET", "HEAD"):
            return _static(h, path)
        return _send(h, 405, {"error": "metoda není povolená"})
    except Http as e:
        return _send(h, e.code, {"error": e.msg, **e.extra})
    except (BrokenPipeError, ConnectionResetError, TimeoutError):
        return True
    except Exception as e:  # nikdy neshoď celý hostitelský server kvůli jedné chybě
        return _send(h, 500, {"error": f"Chyba serveru: {type(e).__name__}"})
