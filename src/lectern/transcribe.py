"""The transcription itself, via mlx-whisper (Whisper on Apple Silicon)."""
import re
import time
import unicodedata
from pathlib import Path

import mlx_whisper
import numpy as np

from .audio import SR, frame_db, is_speech, load_wav

MODELS = {
    "turbo": "mlx-community/whisper-large-v3-turbo",  # fast, about 1.6 GB
    "large-v3": "mlx-community/whisper-large-v3-mlx",  # most accurate general model, about 3 GB, slower
}

# Phrases Whisper tends to invent in silence and noise (from the subtitles of the videos it was trained on).
# Stored without diacritics, lower case. Czech and English.
HALLUCINATIONS = {
    "dekuji", "dekuji za pozornost", "dekuji vam", "dekujeme", "titulky vytvoril jirka kovac", "titulky vytvoril",
    "titulky", "preklad", "dabing", "na shledanou", "diky za sledovani", "dobrou chut", "to je vse", "ahoj", "hotovo",
    "dekuji za sledovani", "dekuji ze jste se divali", "podekovani", "konec",
    "thank you", "thanks", "thank you for watching", "thanks for watching", "bye", "bye bye", "the end", "you",
    "subtitles by", "amara org", "please subscribe",
}
def build_prompt(language: str | None, glossary_prompt: str | None = None, context: str = "") -> str | None:
    """Prompt for Whisper: your personal names and terms, the subject glossary, then the most recent text.

    (A "style primer" sentence was tried and removed: in a test it made large-v3 write "Cloud" instead of "Claude".)"""
    from .glossary import terms_prompt
    parts = [terms_prompt(), glossary_prompt or "", context.strip()]
    return " ".join(x for x in parts if x).strip()[-800:] or None


HALLUCINATION_PREFIXES = ("titulky vytvoril", "titulky", "preklad", "subtitles by", "translated by", "subtitled by")


def _norm(text: str) -> str:
    t = unicodedata.normalize("NFD", text.lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9 ]+", "", t).strip()


def _clean(segments: list[dict], audio=None) -> list[dict]:
    """Drops low-confidence sentences from silence, looping repetition and identical consecutive sentences."""
    out, last = [], ""
    floor = float(np.percentile(frame_db(audio), 10)) if audio is not None and len(audio) > SR else None
    for sg in segments:
        txt = _norm(sg["text"])
        if not txt:
            continue
        if sg["no_speech_prob"] > 0.6 and sg["avg_logprob"] < -1.0:  # Whisper's own rule
            continue
        if sg["compression_ratio"] > 2.4:  # repeating over and over
            continue
        if floor is not None:  # a sentence from a stretch without speech (just noise or silence) is invented
            seg = audio[int(sg["start"] * SR): int(sg["end"] * SR) + 1]
            if len(seg) >= 2400 and not is_speech(frame_db(seg), floor, margin=7.0):
                continue
        if txt.startswith(HALLUCINATION_PREFIXES) and len(txt.split()) <= 5:
            continue
        if txt in HALLUCINATIONS and (sg["avg_logprob"] < -0.45 or sg["no_speech_prob"] > 0.25):
            continue
        if txt == last:  # the same sentence again right away
            continue
        out.append(sg)
        last = txt
    return out


def transcribe(wav: str | Path, model: str = "turbo", prompt: str | None = None, hallucination_guard: bool = False,
               language: str | None = None, words: bool = False) -> dict:
    """Returns {text, segments, took_s, duration_s, model}.

    `prompt` = glossary of terms, `language` = e.g. "cs" or "en" (None = auto-detect), `hallucination_guard` =
    protection against invented text in silence (slower, needs word timestamps)."""
    audio = load_wav(wav)
    repo = MODELS.get(model, model)
    t0 = time.time()
    opts = dict(
        language=language or None,
        initial_prompt=prompt or None,
        condition_on_previous_text=False,  # without this Whisper loops into repetition on long recordings
        temperature=(0.0, 0.2, 0.4, 0.6),
        compression_ratio_threshold=2.4,
        logprob_threshold=-1.0,
        no_speech_threshold=0.6,
        verbose=None,
    )
    if hallucination_guard or words:
        opts.update(word_timestamps=True)
    if hallucination_guard:
        opts.update(hallucination_silence_threshold=2.0)
    r = mlx_whisper.transcribe(audio, path_or_hf_repo=repo, **opts)
    return {
        "text": r["text"].strip(),
        "segments": _clean([{"start": s["start"], "end": s["end"], "text": s["text"].strip(),
                             "no_speech_prob": s.get("no_speech_prob", 0.0), "avg_logprob": s.get("avg_logprob", 0.0),
                             "compression_ratio": s.get("compression_ratio", 1.0), "words": s.get("words", [])}
                            for s in r["segments"]], audio),
        "took_s": time.time() - t0,
        "duration_s": len(audio) / SR,
        "model": model,
    }
