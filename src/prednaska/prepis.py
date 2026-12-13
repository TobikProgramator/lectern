"""Samotný přepis přes mlx-whisper (Whisper na Apple Silicon)."""
import time
from pathlib import Path

import mlx_whisper

from .audio import SR, energie, nacti_wav

MODELY = {
    "turbo": "mlx-community/whisper-large-v3-turbo",  # rychlý, ~1,6 GB
    "large-v3": "mlx-community/whisper-large-v3-mlx",  # nejpřesnější z obecných, ~3 GB, pomalejší
}


# Věty, které Whisper běžně vymýšlí v tichu a šumu (z titulků videí, na kterých se učil).
HALUCINACE = {"dekuji", "dekuji za pozornost", "dekuji vam", "dekujeme", "titulky vytvoril jirka kovac", "titulky vytvoril",
              "titulky", "preklad", "dabing", "na shledanou", "diky za sledovani", "dobrou chut", "to je vse", "ahoj", "hotovo",
              "dekuji za sledovani", "dekuji ze jste se divali", "podekovani", "konec"}


def _norm(text: str) -> str:
    import re
    import unicodedata
    t = unicodedata.normalize("NFD", text.lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return re.sub(r"[^a-z0-9 ]+", "", t).strip()


def _cisty(segmenty: list[dict], zvuk=None) -> list[dict]:
    """Vyhodí nejisté věty z ticha, zacyklené opakování a stejné věty za sebou."""
    out, posledni = [], ""
    for sg in segmenty:
        txt = _norm(sg["text"])
        if not txt:
            continue
        if sg["no_speech_prob"] > 0.6 and sg["avg_logprob"] < -1.0:   # pravidlo samotného Whisperu
            continue
        if sg["compression_ratio"] > 2.4:                              # opakování dokola
            continue
        if zvuk is not None:  # věta z úseku bez řeči (jen šum nebo ticho) je vymyšlená
            seg = zvuk[int(sg["start"] * SR): int(sg["end"] * SR) + 1]
            spicka, podil = energie(seg) if len(seg) >= 2400 else (0.0, 1.0)
            if spicka < -42 or podil < 0.05:
                continue
        if txt.startswith(("titulky vytvoril", "titulky", "preklad")) and len(txt.split()) <= 5:
            continue
        if txt in HALUCINACE and (sg["avg_logprob"] < -0.45 or sg["no_speech_prob"] > 0.25):
            continue
        if txt == posledni:                                            # stejná věta hned znovu
            continue
        out.append(sg)
        posledni = txt
    return out


def prepis(wav: str | Path, model: str = "turbo", prompt: str | None = None, halucinace: bool = False) -> dict:
    """Vrátí {text, segmenty, cas_s, delka_s, model}. `prompt` = slovník pojmů; `halucinace` = ochrana před
    vymýšlením textu v tichu (pomalejší, potřebuje časy slov)."""
    audio = nacti_wav(wav)
    repo = MODELY.get(model, model)
    t0 = time.time()
    opts = dict(
        language="cs",
        initial_prompt=prompt or None,
        condition_on_previous_text=False,  # bez tohohle se Whisper v dlouhých nahrávkách zacyklí v opakování
        temperature=(0.0, 0.2, 0.4, 0.6),
        compression_ratio_threshold=2.4,
        logprob_threshold=-1.0,
        no_speech_threshold=0.6,
        verbose=None,
    )
    if halucinace:
        opts.update(word_timestamps=True, hallucination_silence_threshold=2.0)
    r = mlx_whisper.transcribe(audio, path_or_hf_repo=repo, **opts)
    return {
        "text": r["text"].strip(),
        "segmenty": _cisty([{"start": s["start"], "end": s["end"], "text": s["text"].strip(),
                             "no_speech_prob": s.get("no_speech_prob", 0.0), "avg_logprob": s.get("avg_logprob", 0.0),
                             "compression_ratio": s.get("compression_ratio", 1.0)} for s in r["segments"]], audio),
        "cas_s": time.time() - t0,
        "delka_s": len(audio) / SR,
        "model": model,
    }
