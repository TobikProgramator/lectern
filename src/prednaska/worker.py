"""Mac worker: bere nahrávky z fronty na VPS (/lectern), přepíše je Whisperem a pošle Markdown zpět.

Běží jako démon (launchd, `lectern worker`): drží s serverem dlouhé spojení a přepis začne v okamžiku, kdy
nahrávka dorazí, pokud je Mac vzhůru. Jedna instance naráz (zámek), jen během přepisu drží Mac vzhůru (`caffeinate`). Nastavení: ~/.prednaska/config.json
  {"server": "https://<your-host>/lectern/api", "model": "turbo", "profil": "zaklad"}
(or the LECTERN_SERVER environment variable)
"""
import fcntl
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from . import audio, slovnik, vystup

DOMOV = Path.home() / ".prednaska"
VYCHOZI = {"server": os.environ.get("LECTERN_SERVER", ""), "model": "turbo", "profil": "zaklad"}


def _log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, file=sys.stderr, flush=True)


def nastaveni() -> dict:
    f = DOMOV / "config.json"
    try:
        cfg = VYCHOZI | json.loads(f.read_text())
        if os.environ.get("LECTERN_SERVER"):  # proměnná prostředí má přednost před souborem
            cfg["server"] = os.environ["LECTERN_SERVER"]
        return cfg
    except (OSError, ValueError):
        return dict(VYCHOZI)


def _ssl() -> ssl.SSLContext:
    try:  # Python z uv nemusí vidět systémové certifikáty
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
EXT_RE = re.compile(r"^[a-z0-9]{1,5}\Z")
MAX_JSON = 2 * 1024 ** 2   # odpověď serveru delší než tohle je podezřelá
MAX_STAZENI = 3 * 1024 ** 3  # víc než 3 GB z jedné úlohy nestahuj


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


class Api:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        parts = urllib.parse.urlsplit(self.base)
        host = parts.hostname or ""
        if parts.scheme not in ("http", "https"):
            raise SystemExit("Adresa serveru musí začínat https:// (nebo http:// jen pro localhost).")
        if parts.scheme != "https" and host not in ("127.0.0.1", "localhost", "::1") and os.environ.get("LECTERN_ALLOW_HTTP") != "1":
            raise SystemExit("Server musí být přes https (nebo localhost). Přes http by šly nahrávky nešifrovaně.")
        self.ctx = _ssl() if self.base.startswith("https") else None
        # bez přesměrování: server (nebo někdo cestou) nás nesmí poslat na jinou adresu ani z https na http
        self.opener = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=self.ctx))

    def req(self, method: str, path: str, data: bytes | dict | None = None, query: dict | None = None,
            ctype: str = "application/json", timeout: float = 60):
        url = self.base + path + ("?" + urllib.parse.urlencode(query) if query else "")
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        r = urllib.request.Request(url, data=data, method=method, headers={"X-Lectern": "1", "User-Agent": "prednaska-worker"} | ({"Content-Type": ctype} if data is not None else {}))
        return self.opener.open(r, timeout=timeout)

    def json(self, method: str, path: str, data=None, **kw):
        with self.req(method, path, data, **kw) as r:
            if r.status == 204:
                return None
            raw = r.read(MAX_JSON + 1)
            if len(raw) > MAX_JSON:
                raise ValueError("odpověď serveru je příliš velká")
            return json.loads(raw or b"null")

    def stahni(self, path: str, dst: Path, od: int = 0) -> int:
        """Stáhne soubor (nebo jen konec od bajtu `od`, připojí ho k `dst`). Vrátí počet stažených bajtů."""
        r = urllib.request.Request(self.base + path, method="GET",
                                   headers={"X-Lectern": "1", "User-Agent": "prednaska-worker", **({"Range": f"bytes={od}-"} if od else {})})
        n = 0
        with self.opener.open(r, timeout=300) as resp:
            navazat = bool(od) and resp.status == 206  # server musí potvrdit částečnou odpověď, jinak začínáme znovu
            base = od if navazat else 0
            with open(dst, "ab" if navazat else "wb") as fh:
                while chunk := resp.read(1 << 20):
                    fh.write(chunk)
                    n += len(chunk)
                    if base + n > MAX_STAZENI:
                        raise OSError("Nahrávka je nečekaně velká, stahování přerušeno.")
        return n


def _slovnik_pro(predmet: str) -> str | None:
    """Slovník se použije, když se předmět jmenuje stejně jako uložený slovník (např. STAT101)."""
    for kod in (predmet or "").replace("/", " ").split():
        if slovnik.KOD_RE.match(kod) and ".." not in kod and slovnik.cesta(kod).exists():
            return kod
    return None


def zpracuj(api: Api, job: dict, cfg: dict) -> None:
    i = job["id"]
    if not ID_RE.match(str(i)):
        raise ValueError("server poslal neplatné id úlohy")
    def faze(f, text=""):
        try:
            api.json("POST", f"/worker/jobs/{i}/progress", {"faze": f, "text": text})
        except OSError:
            pass
    _log(f"Úloha {i}: {job.get('nazev') or job.get('soubor')} ({job.get('velikost', 0) / 1e6:.0f} MB)")
    with tempfile.TemporaryDirectory(prefix="prednaska-") as tmp:
        ext = str(job.get("ext") or "bin")
        src = Path(tmp) / f"zdroj.{ext if EXT_RE.match(ext) else 'bin'}"
        faze("stahuje")
        api.stahni(f"/worker/jobs/{i}/audio", src)
        faze("priprava", f"profil {cfg['profil']}")
        wav = audio.priprav(src, Path(tmp) / "zvuk.wav", cfg["profil"], timeout=3600)
        delka = wav.stat().st_size / (audio.SR * 2)
        kod = _slovnik_pro(job.get("predmet", ""))
        odhad = max(1, round(delka * 0.12 / 60))
        faze("prepis", f"{delka / 60:.0f} min zvuku, odhad ~{odhad} min" + (f", slovník {kod}" if kod else ""))
        from .prepis import prepis  # import až tady: mlx se načítá pomalu
        r = prepis(wav, cfg["model"], slovnik.prompt_pro(kod) if kod else None)
        faze("odesila")
        meta = {"predmet": job.get("predmet"), "nazev": job.get("nazev"), "datum": job.get("datum"),
                "zdroj_nahravky": job.get("zdroj"), "soubor": job.get("soubor"), "model": r["model"],
                "profil_zvuku": cfg["profil"], "slovnik": kod, "delka_min": round(r["delka_s"] / 60, 1),
                "prepsano": vystup.dnes()}
        md = vystup.markdown(r["segmenty"], meta)
        api.json("POST", f"/worker/jobs/{i}/result", md.encode(), ctype="text/markdown; charset=utf-8", timeout=120,
                 query={"delka_s": round(r["delka_s"], 1), "cas_s": round(r["cas_s"], 1), "model": r["model"], "smazat_zvuk": 1})
    uklid_zive(i)
    _log(f"Úloha {i} hotová: {r['delka_s'] / 60:.1f} min za {r['cas_s']:.0f} s")


def _posledni_radek(e: BaseException) -> str:
    radky = [r.strip() for r in str(e).splitlines() if r.strip()]
    return radky[-1] if radky else type(e).__name__


LIVE: dict[str, dict] = {}  # stav živých úloh: {id: {"soubor": Path, "konec": s potvrzeného textu}}
LIVE_OKNO_MIN = 6.0   # nepřepisuj, dokud není aspoň tolik nového zvuku
LIVE_OKRAJ = 4.0      # konec okna je nejistý (rozříznutá slova), potvrdí se až příště


def zivy_pruchod(api: Api, job: dict, cfg: dict) -> None:
    """Přepíše nový zvuk rozpracované nahrávky a pošle text do aplikace. Konečný přepis později udělá celý průchod."""
    i = job["id"]
    prijato = int(job.get("prijato") or 0)
    if not ID_RE.match(str(i)):
        return
    st = LIVE.setdefault(i, {"soubor": DOMOV / "live" / f"{i}.bin", "konec": 0.0})
    st["t"] = time.time()
    st["soubor"].parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    have = st["soubor"].stat().st_size if st["soubor"].exists() else 0
    if have > prijato:  # server má míň než my (nová nahrávka pod stejným id nemůže být, ale pro jistotu)
        st["soubor"].unlink()
        have = 0
        st.update(konec=0.0)
    if have < prijato:
        api.stahni(f"/worker/jobs/{i}/audio", st["soubor"], od=have)
    start = st["konec"]
    with tempfile.TemporaryDirectory(prefix="prednaska-live-") as tmp:
        try:
            wav = audio.priprav(st["soubor"], Path(tmp) / "okno.wav", "zivy", od=start, timeout=120)
        except SystemExit:
            api.json("POST", f"/worker/jobs/{i}/live", {"segmenty": [], "draft": "", "prijato": prijato})
            return
        delka = wav.stat().st_size / (audio.SR * 2)
        if delka < LIVE_OKNO_MIN:
            api.json("POST", f"/worker/jobs/{i}/live", {"segmenty": [], "draft": "", "upto": start, "prijato": prijato})
            return
        spicka, podil = audio.energie(audio.nacti_wav(wav))
        if spicka < -42 or podil < 0.06:  # ticho: nepřepisuj (Whisper by si vymýšlel) a okno nenech růst
            st["konec"] = start + max(0.0, delka - 1.0)
            api.json("POST", f"/worker/jobs/{i}/live", {"segmenty": [], "draft": "", "upto": st["konec"], "prijato": prijato})
            return
        from .prepis import prepis
        kod = _slovnik_pro(job.get("predmet", ""))
        zadani = slovnik.prompt_pro(kod) if kod else None  # bez minulého textu: ten Whisper zacyklil
        r = prepis(wav, cfg["model"], zadani)
    hotove, koncept = [], []
    for sg in r["segmenty"]:
        if not sg["text"]:
            continue
        if sg["end"] <= delka - LIVE_OKRAJ or delka > 60:
            hotove.append({"start": start + sg["start"], "text": sg["text"]})
            st["konec"] = start + sg["end"]
        else:
            koncept.append(sg["text"])
    api.json("POST", f"/worker/jobs/{i}/live", {"segmenty": hotove, "draft": " ".join(koncept), "upto": st["konec"],
                                                 "prijato": prijato})


def uklid_stare_zive() -> None:
    """Zahodí rozpracované živé nahrávky, na kterých se hodinu nic nedělo (přerušená nebo smazaná nahrávka)."""
    for i in [i for i, st in LIVE.items() if time.time() - st.get("t", 0) > 3600]:
        uklid_zive(i)


def uklid_zive(api_job_id: str) -> None:
    st = LIVE.pop(api_job_id, None)
    if st and st["soubor"].exists():
        st["soubor"].unlink(missing_ok=True)


def kolo(api: Api, cfg: dict, wait: bool = False) -> int:
    """Zpracuje všechno, co čeká. Vrátí počet zpracovaných úloh."""
    n = 0
    uklid_stare_zive()
    while True:  # s wait=True server drží spojení, dokud nepřijde úloha, takže přepis začne hned
        job = api.json("POST", "/worker/claim", b"{}", query={"wait": 25} if wait else None, timeout=45)
        if not job:
            return n
        if not isinstance(job, dict):
            raise ValueError("server poslal neočekávaný tvar úlohy")
        if not ID_RE.match(str(job.get("id", ""))):
            _log("Server poslal úlohu s neplatným id, ignoruji.")
            return n
        if job.get("live_pass"):
            try:
                zivy_pruchod(api, job, cfg)
            except (Exception, SystemExit) as e:  # živý náhled je bonus, nikdy nesmí shodit worker
                _log(f"Živý průchod {job['id']} selhal: {type(e).__name__}: {e}")
                try:
                    api.json("POST", f"/worker/jobs/{job['id']}/live", {"segmenty": [], "draft": "", "prijato": int(job.get("prijato") or 0)})
                except (OSError, ValueError, TypeError):
                    pass
            continue
        kofein = subprocess.Popen(["caffeinate", "-i", "-w", str(os.getpid())]) if sys.platform == "darwin" else None
        try:
            zpracuj(api, job, cfg)
        except (Exception, SystemExit) as e:  # noqa: BLE001 – chybu pošli do aplikace, ať ji uživatel vidí
            _log(f"Úloha {job['id']} selhala: {type(e).__name__}: {e}")
            uklid_zive(job["id"])
            zprava = (f"Nahrávku se nepodařilo přečíst. Není poškozená nebo jiný typ souboru? ({_posledni_radek(e)})"
                      if isinstance(e, SystemExit) and "ffmpeg" in str(e) else f"{type(e).__name__}: {e}")
            try:
                api.json("POST", f"/worker/jobs/{job['id']}/fail", {"chyba": zprava[:500]})
            except OSError:
                pass
        finally:
            if kofein:
                kofein.terminate()  # Mac smí znovu usnout, jakmile je hotovo
        n += 1


def main(once: bool, server: str | None) -> int:
    cfg = nastaveni()
    if server:
        cfg["server"] = server
    DOMOV.mkdir(parents=True, exist_ok=True, mode=0o700)
    (DOMOV / "live").mkdir(exist_ok=True, mode=0o700)
    try:
        os.chmod(DOMOV, 0o700)
    except OSError:
        pass
    lock = open(DOMOV / "worker.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0  # jiný worker už běží
    if not cfg["server"]:
        _log("Chybí adresa serveru. Nastav ~/.prednaska/config.json (\"server\") nebo LECTERN_SERVER.")
        return 2
    api = Api(cfg["server"])
    for f in (DOMOV / "live").glob("*.bin"):  # zbytky živých nahrávek z minulého běhu
        f.unlink(missing_ok=True)
    chyb = 0
    while True:
        try:
            n = kolo(api, cfg, wait=not once)  # démon: dlouhé čekání, přepis začne v okamžiku odeslání
            if n:
                _log(f"Zpracováno {n}.")
            chyb = 0
        except (urllib.error.URLError, OSError, TimeoutError, ValueError) as e:
            chyb += 1
            if chyb in (1, 10):
                _log(f"Server nedostupný ({cfg['server']}): {e}")
            if once:
                return 1
            time.sleep(min(60, 5 * chyb))  # po probuzení Macu ze spánku naváže po pár sekundách
        if once:
            return 0
