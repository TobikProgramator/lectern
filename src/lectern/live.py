"""Live transcription engine (the Mac side).

While a recording is still running, the Mac keeps transcribing the newest audio about once a second. To show text
that is both fast and stable it uses *local agreement*: a sentence is only confirmed once two consecutive passes
agree on it. Unconfirmed text is sent as a grey draft that keeps changing. Corrections (your rules file, glossary
snapping) are applied before anything leaves the Mac, so the phone never shows the uncorrected version.

The final transcript is made later by a full pass over the finished recording; this is only the preview."""
import queue
import re
import tempfile
import threading
import time
from pathlib import Path

import numpy as np

from . import audio, correct, glossary
from .glossary import HOME
from .transcribe import transcribe

POLISHER = None      # a polish.Polisher when "polish_model" is configured
_POLISH_Q: "queue.Queue" = queue.Queue()
LIVE: dict[str, dict] = {}  # {job id: {"file": Path, "end": s of confirmed text, "prev": unconfirmed sentence keys, "t": last used}}
MIN_WINDOW = 1.0     # seconds of new audio needed before a pass is worth running
MAX_WINDOW = 20.0    # if nothing gets confirmed for this long, force-confirm all but the last FORCE_TAIL seconds
FORCE_TAIL = 2.5
EDGE = 0.4           # a sentence ending this close to the end of the window may still be growing
ID_RE = re.compile(r"^[0-9a-f]{32}\Z")


def _key(text: str) -> str:
    return re.sub(r"\W+", "", correct._strip(text))


def _fix(text: str, terms: list[str] | None, prev: str = "") -> str:
    """Corrections before anything is shown: glossary snapping (strict, there are no word probabilities here), your rules,
    then capitalisation that fits what came before."""
    if terms:
        words = [{"text": w, "p": 0.5} for w in text.split()]
        text = " ".join(w["text"] for w in correct.correct_words(words, terms, min_ratio=0.86))
    return correct.tidy_after(prev, correct.apply_rules(text))


def live_pass(api, job: dict, cfg: dict, terms: list[str] | None) -> None:
    """One pass over the newest audio of a recording in progress; posts confirmed text and the draft to the server.

    Speed matters more than polish here: no prompt and no word timestamps (together they made a pass about four
    times slower). A sentence is confirmed once two passes in a row produce the same text for it; sentences that are
    still changing are sent as a grey draft that updates about once a second."""
    i = job["id"]
    received = int(job.get("received") or 0)
    if not ID_RE.match(str(i)):
        return
    st = LIVE.setdefault(i, {"file": HOME / "live" / f"{i}.bin", "end": 0.0, "prev": []})
    st["t"] = time.time()
    st["file"].parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    have = st["file"].stat().st_size if st["file"].exists() else 0
    if have > received:  # the server has less than we do (should not happen, but be safe)
        st["file"].unlink()
        have = 0
        st.update(end=0.0, prev=[])
    if have < received:
        api.download(f"/worker/jobs/{i}/audio", st["file"], start=have)
    start = st["end"]

    off = float(job.get("part_start_s") or 0)  # a resumed recording: this part starts this far into the lecture

    def post(segments, draft="", upto=None):
        body = {"segments": [dict(sg, start=round(float(sg.get("start", 0)) + off, 2)) for sg in segments], "draft": draft, "received": received}
        if upto is not None:
            body["upto"] = upto + off
        return api.json("POST", f"/worker/jobs/{i}/live", body)

    with tempfile.TemporaryDirectory(prefix="lectern-live-") as tmp:
        try:
            raw = audio.prepare(st["file"], Path(tmp) / "raw.wav", "gate", start=start, timeout=60)
        except SystemExit:
            post([])
            return
        duration = raw.stat().st_size / (audio.SR * 2)
        if duration < MIN_WINDOW:
            post([], upto=start)
            return
        db = audio.frame_db(audio.load_wav(raw))
        # running noise floor of this recording (the quietest stretch seen so far), so speech is judged against the
        # room, not against a fixed level
        st["floor"] = min(st.get("floor", 0.0), float(np.percentile(db, 10)))
        if not audio.is_speech(db, st["floor"]):  # silence: don't transcribe (Whisper would invent text)
            # the speaker paused: the sentence still in the draft is final now, confirm it instead of dropping it
            pending = st.get("pending", [])
            out, prev = [], st.get("last", "")
            for sg in pending:
                prev = _fix(sg["text"], terms, prev)
                out.append({"start": sg["start"], "text": prev})
            if out:
                st["last"] = prev
            st["end"] = max(start + max(0.0, duration - 0.6), pending[-1]["end"] if pending else 0.0)
            st["prev"], st["pending"] = [], []
            answer = post(out, upto=st["end"])
            _queue_polish(api, i, st, out, answer, terms)
            return
        wav = audio.prepare(st["file"], Path(tmp) / "window.wav", "live", start=start, timeout=60)
        r = transcribe(wav, cfg.get("live_model") or cfg["model"], None, language=cfg.get("language"))  # live_model: a faster model just for the preview

    segs = [{"start": start + s["start"], "end": start + s["end"], "text": s["text"]} for s in r["segments"] if s["text"]]
    k = 0
    for n, sg in enumerate(segs):
        stable = n < len(st["prev"]) and _key(sg["text"]) == st["prev"][n] and sg["end"] <= start + duration - EDGE
        forced = duration > MAX_WINDOW and sg["end"] <= start + duration - FORCE_TAIL
        if not (stable or forced):
            break
        k = n + 1
    confirmed, rest = segs[:k], segs[k:]
    st["prev"] = [_key(sg["text"]) for sg in rest]
    st["pending"] = rest  # kept so a pause can confirm them
    out = []
    if confirmed:
        st["end"] = confirmed[-1]["end"]
        prev = st.get("last", "")
        for sg in confirmed:
            prev = _fix(sg["text"], terms, prev)
            out.append({"start": sg["start"], "text": prev})
        st["last"] = prev
    answer = post(out, _fix(" ".join(sg["text"] for sg in rest), terms, st.get("last", "")), st["end"])
    _queue_polish(api, i, st, out, answer, terms)


def _queue_polish(api, i: str, st: dict, out: list[dict], answer, terms) -> None:
    if not (POLISHER and out and isinstance(answer, dict) and isinstance(answer.get("count"), int)):
        return
    base = answer["count"] - len(out)  # index of the first new sentence on the server
    for n, sg in enumerate(out):
        before = (st.get("tail", "") + " " + " ".join(x["text"] for x in out[:n])).strip()
        _POLISH_Q.put((api, i, base + n, sg["text"], before[-450:], _topic(terms)))
    st["tail"] = (st.get("tail", "") + " " + " ".join(x["text"] for x in out)).strip()[-450:]


def _topic(terms: list[str] | None) -> str:
    known = list(dict.fromkeys(glossary.personal_terms() + list(terms or [])))[:40]
    return ("Known names and terms: " + ", ".join(known)) if known else ""


def active() -> bool:
    """True while a recording is being transcribed live (final-transcript polishing then steps aside)."""
    return any(time.time() - st.get("t", 0) < 10 for st in LIVE.values())


def start_polisher(polisher) -> None:
    """Background thread that polishes confirmed live sentences and swaps them in on the phone."""
    global POLISHER
    POLISHER = polisher

    def run():
        while True:
            api, job_id, idx, text, context, topic = _POLISH_Q.get()
            try:
                fixed = polisher.polish(text, context, topic)
                if fixed != text:
                    api.json("POST", f"/worker/jobs/{job_id}/live", {"edits": [{"i": idx, "text": fixed}], "edits_only": True})
            except Exception:  # polishing is a bonus
                pass

    threading.Thread(target=run, daemon=True, name="polish-live").start()


def cleanup_stale() -> None:
    """Drops recordings in progress that nothing has touched for an hour (interrupted or deleted recordings)."""
    for i in [i for i, st in LIVE.items() if time.time() - st.get("t", 0) > 3600]:
        cleanup(i)


def cleanup(job_id: str) -> None:
    st = LIVE.pop(job_id, None)
    if st and st["file"].exists():
        st["file"].unlink(missing_ok=True)
