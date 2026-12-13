"""Mac worker: takes recordings from the Lectern server queue, transcribes them with Whisper and posts Markdown back.

Runs as a daemon (launchd, `lectern worker`): it holds a long-lived connection to the server and starts a job the
moment a recording arrives, as long as the Mac is awake. One instance at a time (lock); the Mac is only kept awake
(`caffeinate`) while a transcription runs. Settings: ~/.lectern/config.json
  {"server": "https://<your-host>/lectern/api", "model": "turbo", "profile": "basic", "language": "en"}
(the server can also be set with the LECTERN_SERVER environment variable)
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

from . import audio, glossary, output

HOME = Path.home() / ".lectern"
DEFAULTS = {"server": "", "model": "turbo", "profile": "basic", "language": None}
ID_RE = re.compile(r"^[0-9a-f]{32}\Z")
EXT_RE = re.compile(r"^[a-z0-9]{1,5}\Z")
MAX_JSON = 2 * 1024 ** 2       # a server response longer than this is suspicious
MAX_DOWNLOAD = 3 * 1024 ** 3   # never download more than 3 GB for one job


def _log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, file=sys.stderr, flush=True)


def load_config() -> dict:
    cfg = dict(DEFAULTS)
    try:
        cfg |= json.loads((HOME / "config.json").read_text())
    except (OSError, ValueError):
        pass
    if os.environ.get("LECTERN_SERVER"):  # the environment variable wins over the file
        cfg["server"] = os.environ["LECTERN_SERVER"]
    return cfg


def _ssl() -> ssl.SSLContext:
    try:  # Python from uv may not see the system certificates
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


class Api:
    def __init__(self, base: str):
        self.base = base.rstrip("/")
        parts = urllib.parse.urlsplit(self.base)
        host = parts.hostname or ""
        if parts.scheme not in ("http", "https"):
            raise SystemExit("The server address must start with https:// (or http:// for localhost only).")
        if parts.scheme != "https" and host not in ("127.0.0.1", "localhost", "::1") and os.environ.get("LECTERN_ALLOW_HTTP") != "1":
            raise SystemExit("The server must use https (or localhost). Over http recordings would travel unencrypted.")
        self.ctx = _ssl() if parts.scheme == "https" else None
        # no redirects: the server (or someone on the way) must not send us elsewhere or from https to http
        self.opener = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=self.ctx))

    def _headers(self, extra: dict | None = None) -> dict:
        return {"X-Lectern": "1", "User-Agent": "lectern-worker"} | (extra or {})

    def req(self, method: str, path: str, data: bytes | dict | None = None, query: dict | None = None,
            ctype: str = "application/json", timeout: float = 60):
        url = self.base + path + ("?" + urllib.parse.urlencode(query) if query else "")
        if isinstance(data, dict):
            data = json.dumps(data).encode()
        r = urllib.request.Request(url, data=data, method=method,
                                   headers=self._headers({"Content-Type": ctype} if data is not None else None))
        return self.opener.open(r, timeout=timeout)

    def json(self, method: str, path: str, data=None, **kw):
        with self.req(method, path, data, **kw) as r:
            if r.status == 204:
                return None
            raw = r.read(MAX_JSON + 1)
            if len(raw) > MAX_JSON:
                raise ValueError("the server response is too large")
            return json.loads(raw or b"null")

    def download(self, path: str, dst: Path, start: int = 0) -> int:
        """Downloads a file (or only its tail from byte `start`, appended to `dst`). Returns the bytes downloaded."""
        r = urllib.request.Request(self.base + path, method="GET",
                                   headers=self._headers({"Range": f"bytes={start}-"} if start else None))
        n = 0
        with self.opener.open(r, timeout=300) as resp:
            resume = bool(start) and resp.status == 206  # the server must confirm a partial response, else start over
            base = start if resume else 0
            with open(dst, "ab" if resume else "wb") as fh:
                while chunk := resp.read(1 << 20):
                    fh.write(chunk)
                    n += len(chunk)
                    if base + n > MAX_DOWNLOAD:
                        raise OSError("The recording is unexpectedly large, download aborted.")
        return n


def _glossary_for(subject: str) -> str | None:
    """A glossary is used when the subject is named like a saved glossary (e.g. STAT101)."""
    for code in (subject or "").replace("/", " ").split():
        if glossary.CODE_RE.match(code) and ".." not in code and glossary.path_for(code).exists():
            return code
    return None


def process(api: Api, job: dict, cfg: dict) -> None:
    i = job["id"]
    if not ID_RE.match(str(i)):
        raise ValueError("the server sent an invalid job id")

    def phase(name, text=""):
        try:
            api.json("POST", f"/worker/jobs/{i}/progress", {"phase": name, "text": text})
        except OSError:
            pass

    _log(f"Job {i}: {job.get('title') or job.get('filename')} ({(job.get('size') or 0) / 1e6:.0f} MB)")
    with tempfile.TemporaryDirectory(prefix="lectern-") as tmp:
        ext = str(job.get("ext") or "bin")
        src = Path(tmp) / f"source.{ext if EXT_RE.match(ext) else 'bin'}"
        phase("downloading")
        api.download(f"/worker/jobs/{i}/audio", src)
        phase("preparing", f"profile {cfg['profile']}")
        wav = audio.prepare(src, Path(tmp) / "audio.wav", cfg["profile"], timeout=3600)
        duration = wav.stat().st_size / (audio.SR * 2)
        code = _glossary_for(job.get("subject", ""))
        estimate = max(1, round(duration * 0.12 / 60))
        phase("transcribing", f"{duration / 60:.0f} min of audio, about {estimate} min" + (f", glossary {code}" if code else ""))
        from .transcribe import transcribe  # imported here: mlx loads slowly
        r = transcribe(wav, cfg["model"], glossary.prompt_for(code) if code else None, language=cfg.get("language"))
        phase("uploading")
        meta = {"subject": job.get("subject"), "title": job.get("title"), "date": job.get("date"),
                "source": job.get("source"), "file": job.get("filename"), "model": r["model"],
                "audio_profile": cfg["profile"], "glossary": code, "duration_min": round(r["duration_s"] / 60, 1),
                "transcribed": output.today()}
        md = output.markdown(r["segments"], meta)
        api.json("POST", f"/worker/jobs/{i}/result", md.encode(), ctype="text/markdown; charset=utf-8", timeout=120,
                 query={"duration_s": round(r["duration_s"], 1), "took_s": round(r["took_s"], 1), "model": r["model"],
                        "delete_audio": 1})
    cleanup_live(i)
    _log(f"Job {i} done: {r['duration_s'] / 60:.1f} min in {r['took_s']:.0f} s")


def _last_line(e: BaseException) -> str:
    lines = [r.strip() for r in str(e).splitlines() if r.strip()]
    return lines[-1] if lines else type(e).__name__


LIVE: dict[str, dict] = {}  # state of live jobs: {id: {"file": Path, "end": seconds of confirmed text, "t": last used}}
LIVE_MIN_WINDOW = 6.0   # don't transcribe until at least this much new audio has arrived
LIVE_EDGE = 4.0         # the end of the window is uncertain (cut words), it is confirmed next time


def live_pass(api: Api, job: dict, cfg: dict) -> None:
    """Transcribes the new audio of a recording in progress and posts the text to the app.

    The final transcript is made later by a full pass over the finished recording."""
    i = job["id"]
    received = int(job.get("received") or 0)
    if not ID_RE.match(str(i)):
        return
    st = LIVE.setdefault(i, {"file": HOME / "live" / f"{i}.bin", "end": 0.0})
    st["t"] = time.time()
    st["file"].parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    have = st["file"].stat().st_size if st["file"].exists() else 0
    if have > received:  # the server has less than we do (should not happen, but be safe)
        st["file"].unlink()
        have = 0
        st.update(end=0.0)
    if have < received:
        api.download(f"/worker/jobs/{i}/audio", st["file"], start=have)
    start = st["end"]

    def post(segments, draft="", upto=None):
        body = {"segments": segments, "draft": draft, "received": received}
        if upto is not None:
            body["upto"] = upto
        api.json("POST", f"/worker/jobs/{i}/live", body)

    with tempfile.TemporaryDirectory(prefix="lectern-live-") as tmp:
        try:
            wav = audio.prepare(st["file"], Path(tmp) / "window.wav", "live", start=start, timeout=120)
        except SystemExit:
            post([])
            return
        duration = wav.stat().st_size / (audio.SR * 2)
        if duration < LIVE_MIN_WINDOW:
            post([], upto=start)
            return
        peak, share = audio.energy(audio.load_wav(wav))
        if peak < -42 or share < 0.06:  # silence: don't transcribe (Whisper would invent text) and don't let the window grow
            st["end"] = start + max(0.0, duration - 1.0)
            post([], upto=st["end"])
            return
        from .transcribe import transcribe
        code = _glossary_for(job.get("subject", ""))
        prompt = glossary.prompt_for(code) if code else None  # no previous text as a prompt: it made Whisper loop
        r = transcribe(wav, cfg["model"], prompt, language=cfg.get("language"))
    done, draft = [], []
    for sg in r["segments"]:
        if not sg["text"]:
            continue
        if sg["end"] <= duration - LIVE_EDGE or duration > 60:
            done.append({"start": start + sg["start"], "text": sg["text"]})
            st["end"] = start + sg["end"]
        else:
            draft.append(sg["text"])
    post(done, " ".join(draft), st["end"])


def cleanup_stale_live() -> None:
    """Drops recordings in progress that nothing has touched for an hour (interrupted or deleted recordings)."""
    for i in [i for i, st in LIVE.items() if time.time() - st.get("t", 0) > 3600]:
        cleanup_live(i)


def cleanup_live(job_id: str) -> None:
    st = LIVE.pop(job_id, None)
    if st and st["file"].exists():
        st["file"].unlink(missing_ok=True)


def run_round(api: Api, cfg: dict, wait: bool = False) -> int:
    """Processes everything that is waiting. Returns the number of jobs processed."""
    n = 0
    cleanup_stale_live()
    while True:  # with wait=True the server holds the connection until a job arrives, so work starts at once
        job = api.json("POST", "/worker/claim", b"{}", query={"wait": 25} if wait else None, timeout=45)
        if not job:
            return n
        if not isinstance(job, dict):
            raise ValueError("the server sent an unexpected job shape")
        if not ID_RE.match(str(job.get("id", ""))):
            _log("The server sent a job with an invalid id, ignoring it.")
            return n
        if job.get("live_pass"):
            try:
                live_pass(api, job, cfg)
            except (Exception, SystemExit) as e:  # the live preview is a bonus, it must never take the worker down
                _log(f"Live pass {job['id']} failed: {type(e).__name__}: {e}")
                try:
                    api.json("POST", f"/worker/jobs/{job['id']}/live",
                             {"segments": [], "draft": "", "received": int(job.get("received") or 0)})
                except (OSError, ValueError, TypeError):
                    pass
            continue
        awake = subprocess.Popen(["caffeinate", "-i", "-w", str(os.getpid())]) if sys.platform == "darwin" else None
        try:
            process(api, job, cfg)
        except (Exception, SystemExit) as e:  # noqa: BLE001 - report the error to the app so the user sees it
            _log(f"Job {job['id']} failed: {type(e).__name__}: {e}")
            cleanup_live(job["id"])
            message = (f"The recording could not be read. Is it damaged or an unsupported file type? ({_last_line(e)})"
                       if isinstance(e, SystemExit) and "ffmpeg" in str(e) else f"{type(e).__name__}: {e}")
            try:
                api.json("POST", f"/worker/jobs/{job['id']}/fail", {"error": message[:500]})
            except OSError:
                pass
        finally:
            if awake:
                awake.terminate()  # the Mac may sleep again as soon as the work is done
        n += 1


def main(once: bool, server: str | None) -> int:
    cfg = load_config()
    if server:
        cfg["server"] = server
    HOME.mkdir(parents=True, exist_ok=True, mode=0o700)
    (HOME / "live").mkdir(exist_ok=True, mode=0o700)
    try:
        os.chmod(HOME, 0o700)
    except OSError:
        pass
    lock = open(HOME / "worker.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0  # another worker is already running
    if not cfg["server"]:
        _log('No server address. Set "server" in ~/.lectern/config.json or the LECTERN_SERVER environment variable.')
        return 2
    api = Api(cfg["server"])
    for f in (HOME / "live").glob("*.bin"):  # leftovers of live recordings from a previous run
        f.unlink(missing_ok=True)
    errors = 0
    while True:
        try:
            n = run_round(api, cfg, wait=not once)  # daemon: long poll, work starts the moment an upload finishes
            if n:
                _log(f"Processed {n}.")
            errors = 0
        except (urllib.error.URLError, OSError, TimeoutError, ValueError) as e:
            errors += 1
            if errors in (1, 10):
                _log(f"Server unreachable ({cfg['server']}): {e}")
            if once:
                return 1
            time.sleep(min(60, 5 * errors))  # after the Mac wakes from sleep it reconnects within seconds
        if once:
            return 0
