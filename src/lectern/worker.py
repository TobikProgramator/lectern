"""Mac worker: takes recordings from the Lectern server queue, transcribes them with Whisper and posts Markdown back.

Runs as a daemon (launchd, `lectern worker`): it holds a long-lived connection to the server and starts a job the
moment a recording arrives, as long as the Mac is awake. One instance at a time (lock); the Mac is only kept awake
(`caffeinate`) while a transcription runs. Settings: ~/.lectern/config.json
  {"server": "https://<your-host>/lectern/api", "model": "turbo", "profile": "basic", "language": "en",
   "polish_model": "mlx-community/gemma-3-4b-it-qat-4bit", "live_model": "turbo"}   <- optional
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
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from . import audio, correct, glossary, live, output
from .transcribe import build_prompt

HOME = Path.home() / ".lectern"
DEFAULTS = {"server": "", "model": "turbo", "profile": "basic", "language": None, "polish_model": None, "final_model": None, "live_model": None}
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


def _terms_for(job: dict) -> list[str]:
    """Glossary terms for a job: the subject's terms from the app (built from slides, edited on the phone) plus a local glossary."""
    terms = [str(t) for t in (job.get("subject_terms") or [])]
    code = _glossary_for(job.get("subject", ""))
    if code:
        try:
            terms += [t for t in glossary.load(code) if t not in terms]
        except SystemExit:
            pass
    return terms


def handle_slides(api: Api, task: dict) -> None:
    """Builds glossary terms from slides uploaded in the app and posts them back (the phone shows them in the subject)."""
    subject = task.get("subject", "")
    done, terms = [], []
    with tempfile.TemporaryDirectory(prefix="lectern-slides-") as tmp:
        files = []
        for sl in task.get("slides", []):
            sid = str(sl.get("id", ""))
            if not re.fullmatch(r"[0-9a-f]{12}", sid):
                continue
            dst = Path(tmp) / f"{sid}.pdf"
            try:
                api.download(f"/worker/subjects/{urllib.parse.quote(subject, safe='')}/slides/{sid}", dst)
                files.append(dst)
            except OSError:
                pass
            done.append(sid)
        if files:
            try:
                terms = glossary.extract(files, 40)
            except Exception as e:  # noqa: BLE001 - a broken PDF must not stop the worker
                _log(f"Slides for {subject}: {type(e).__name__}: {e}")
    api.json("POST", f"/worker/subjects/{urllib.parse.quote(subject, safe='')}/terms", {"terms": terms, "done": done})
    _log(f"Subject {subject}: {len(terms)} terms from {len(done)} slide file(s).")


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
        parts = job.get("parts") or []  # a resumed recording: earlier parts first, then the last one
        phase("downloading", f"{len(parts) + 1} parts" if parts else "")
        srcs = []
        for k, p in enumerate(parts):
            pe = str(p.get("ext") or "bin")
            f = Path(tmp) / f"part{k}.{pe if EXT_RE.match(pe) else 'bin'}"
            api.download(f"/worker/jobs/{i}/audio?part={k}", f)
            srcs.append(f)
        api.download(f"/worker/jobs/{i}/audio", src)
        srcs.append(src)
        phase("preparing", f"profile {cfg['profile']}")
        if parts:
            wav = audio.concat_wavs([audio.prepare(f, Path(tmp) / f"p{k}.wav", cfg["profile"], timeout=3600) for k, f in enumerate(srcs)],
                                    Path(tmp) / "audio.wav")
        else:
            wav = audio.prepare(src, Path(tmp) / "audio.wav", cfg["profile"], timeout=3600)
        duration = wav.stat().st_size / (audio.SR * 2)
        terms = _terms_for(job)
        estimate = max(1, round(duration * 0.12 / 60))
        phase("transcribing", f"{duration / 60:.0f} min of audio, about {estimate} min" + (f", {len(terms)} glossary terms" if terms else ""))
        from .transcribe import transcribe  # imported here: mlx loads slowly
        language = cfg.get("language")
        # the final pass may use a bigger, slower model than the live preview (e.g. large-v3 is clearly better for Czech)
        r = transcribe(wav, cfg.get("final_model") or cfg["model"], build_prompt(language, glossary.prompt_from(job.get("subject") or "", terms) if terms else None), language=language)
        for sg in r["segments"]:
            sg["text"] = correct.apply_rules(sg["text"])
        plain = send_peaks(api, i, srcs, Path(tmp))
        if parts and plain:  # one file for playback in the app instead of separate parts
            try:
                data = audio.encode_m4a(plain, Path(tmp) / "merged.m4a").read_bytes()
                with api.req("POST", f"/worker/jobs/{i}/merged", data, ctype="audio/mp4", timeout=600):
                    pass
            except Exception as e:  # noqa: BLE001
                _log(f"Job {i}: merged audio skipped ({type(e).__name__}: {e})")
        phase("uploading")
        meta = {"subject": job.get("subject"), "title": job.get("title"), "date": job.get("date"),
                "source": job.get("source"), "file": job.get("filename"), "model": r["model"],
                "audio_profile": cfg["profile"], "glossary": (job.get("subject") if terms else None), "duration_min": round(r["duration_s"] / 60, 1),
                "transcribed": output.today()}
        md = output.markdown(r["segments"], meta)
        api.json("POST", f"/worker/jobs/{i}/result", md.encode(), ctype="text/markdown; charset=utf-8", timeout=120,
                 query={"duration_s": round(r["duration_s"], 1), "took_s": round(r["took_s"], 1), "model": r["model"],
                        "delete_audio": 0})  # kept on the server for playback; the user can delete it per lecture
        if live.POLISHER:  # the raw transcript is already in the app; the polished one replaces it when ready
            threading.Thread(target=polish_final, args=(api, i, r["segments"], meta), daemon=True, name="polish-final").start()
    live.cleanup(i)
    _log(f"Job {i} done: {r['duration_s'] / 60:.1f} min in {r['took_s']:.0f} s")


def send_peaks(api: Api, job_id: str, srcs: list[Path], tmp: Path, bins: int = 600) -> Path | None:
    """A loudness outline of the whole recording (unfiltered audio, RMS per bin, 0-255) for the app's player.
    Returns the unfiltered WAV of all parts (used for the merged playback file). Optional: a failure here never
    fails the transcript."""
    plain = None
    try:
        import numpy as np
        wavs = [audio.prepare(f, tmp / f"plain{k}.wav", "none", timeout=900) for k, f in enumerate(srcs)]
        plain = wavs[0] if len(wavs) == 1 else audio.concat_wavs(wavs, tmp / "plain.wav")
        x = audio.load_wav(plain)
        if len(x) < bins * 10:
            return plain
        n = len(x) // bins
        rms = np.sqrt(np.mean(np.square(x[: n * bins].reshape(bins, n)), axis=1))
        ref = float(np.percentile(rms, 98)) or 1.0
        peaks = [int(v) for v in np.clip(np.sqrt(rms / ref) * 255, 0, 255).round()]  # sqrt: quiet speech stays visible
        api.json("POST", f"/worker/jobs/{job_id}/peaks", {"peaks": peaks}, timeout=30)
    except Exception as e:  # noqa: BLE001
        _log(f"Job {job_id}: waveform skipped ({type(e).__name__}: {e})")
    return plain


def polish_final(api: Api, job_id: str, segments: list[dict], meta: dict) -> None:
    """Polishes the finished transcript sentence by sentence in the background and swaps it in when done."""
    awake = subprocess.Popen(["caffeinate", "-i", "-w", str(os.getpid())]) if sys.platform == "darwin" else None
    try:
        api.json("POST", f"/worker/jobs/{job_id}/polish", {"state": "working"})
        full = " ".join(sg["text"] for sg in segments)
        topic = live.POLISHER.topic(full)  # what the lecture is about: context for every block below
        known = glossary.personal_terms()
        if known:
            topic = (topic + " | " if topic else "") + "Known names: " + ", ".join(known)
        # blocks of a few sentences (not single sentences): the model needs surrounding text to fix endings and misheard words
        blocks, cur = [], []
        for sg in segments:
            # never let a block cross a 30 s timestamp boundary, or the polished transcript loses its timestamps
            if cur and (int(sg["start"] // 30) != int(cur[0]["start"] // 30) or sum(len(x["text"]) for x in cur) > 320):
                blocks.append(cur)
                cur = []
            cur.append(sg)
        if cur:
            blocks.append(cur)
        out, prev = [], ""
        for blk in blocks:
            while live.active():  # a recording in progress comes first
                time.sleep(1)
            text = live.POLISHER.polish(" ".join(x["text"] for x in blk), prev, topic)
            out.append({"start": blk[0]["start"], "end": blk[-1]["end"], "text": text})  # one entry per block, timestamp of its start
            prev = text
        md = output.markdown(out, {**meta, "polished": "yes"})
        api.json("POST", f"/worker/jobs/{job_id}/transcript", md.encode(), ctype="text/markdown; charset=utf-8", timeout=120)
        _log(f"Job {job_id} polished.")
    except Exception as e:  # noqa: BLE001
        _log(f"Polishing {job_id} failed: {type(e).__name__}: {e}")
        try:
            api.json("POST", f"/worker/jobs/{job_id}/polish", {"state": "failed"})
        except Exception:  # noqa: BLE001
            pass
    finally:
        if awake:
            awake.terminate()


def _last_line(e: BaseException) -> str:
    lines = [r.strip() for r in str(e).splitlines() if r.strip()]
    return lines[-1] if lines else type(e).__name__


_CORR_AT = [0.0]


def sync_corrections(api: Api) -> None:
    """Fetches the corrections taught on the phone (at most every 30 s); they apply to live and final transcripts."""
    if time.time() - _CORR_AT[0] < 30:
        return
    _CORR_AT[0] = time.time()
    try:
        correct.set_remote((api.json("GET", "/corrections") or {}).get("rules", []))
    except (OSError, ValueError):
        pass


def run_round(api: Api, cfg: dict, wait: bool = False) -> int:
    """Processes everything that is waiting. Returns the number of jobs processed."""
    n = 0
    live.cleanup_stale()
    while True:  # with wait=True the server holds the connection until a job arrives, so work starts at once
        job = api.json("POST", "/worker/claim", b"{}", query={"wait": 25} if wait else None, timeout=45)
        if not job:
            return n
        if not isinstance(job, dict):
            raise ValueError("the server sent an unexpected job shape")
        sync_corrections(api)
        if job.get("task") == "slides":
            try:
                handle_slides(api, job)
            except (OSError, ValueError) as e:
                _log(f"Slides task failed: {e}")
            continue
        if not ID_RE.match(str(job.get("id", ""))):
            _log("The server sent a job with an invalid id, ignoring it.")
            return n
        if job.get("live_pass"):
            try:
                live.live_pass(api, job, cfg, _terms_for(job))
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
            live.cleanup(job["id"])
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
    if cfg.get("polish_model"):
        from .polish import Polisher
        live.start_polisher(Polisher(cfg["polish_model"], cfg.get("language")))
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
