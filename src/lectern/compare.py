"""Comparison: transcribes the same stretch of a recording with different settings and computes the error rate
against a hand-corrected text.

WER = share of wrong words (after normalisation: lower case, no punctuation); CER = the same per character.
Lower is better. Use it to decide which model / pre-processing / glossary suits your recordings."""
import json
import re
import tempfile
from datetime import datetime
from pathlib import Path

import jiwer

from . import audio, glossary
from .transcribe import transcribe


def normalize(text: str) -> str:
    """Unifies spelling so style is not punished, only mistakes: lower case, no punctuation. Write numbers in the
    reference as digits (1050, not "one thousand fifty"), the way Whisper writes them."""
    t = text.lower()
    t = re.sub(r"[^\w\s]", " ", t, flags=re.UNICODE).replace("_", " ")
    return re.sub(r"\s+", " ", t).strip()


def compare(file: Path, reference: Path, models: list[str], profiles: list[str], glossary_code: str | None,
            start: float = 0, duration: float | None = None, candidates: list[tuple[str, Path]] | None = None,
            hallucination_guard: bool = False, source: str = "", out_dir: Path | None = None,
            language: str | None = None) -> list[dict]:
    ref = normalize(Path(reference).read_text(encoding="utf-8"))
    if not ref:
        raise SystemExit("The reference text is empty.")
    prompt = glossary.prompt_for(glossary_code) if glossary_code else None
    rows: list[dict] = []
    out_dir = out_dir or Path("comparison") / f"{datetime.now():%Y%m%d-%H%M%S}-{Path(file).stem}"
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for profile in profiles:
            wav = audio.prepare(file, Path(tmp) / f"{profile}.wav", profile, start, duration)
            for model in models:
                for with_glossary in ([False, True] if prompt else [False]):
                    print(f"  ... {model} / {profile} / glossary={'yes' if with_glossary else 'no'}", flush=True)
                    r = transcribe(wav, model, prompt if with_glossary else None, hallucination_guard, language)
                    hyp = normalize(r["text"])
                    rows.append({
                        "candidate": f"{model} / {profile}" + (" / glossary" if with_glossary else ""),
                        "wer": jiwer.wer(ref, hyp) * 100, "cer": jiwer.cer(ref, hyp) * 100,
                        "took_s": r["took_s"], "rtf": r["took_s"] / r["duration_s"], "words": len(hyp.split()),
                    })
                    name = re.sub(r"[^\w]+", "_", rows[-1]["candidate"]).strip("_")
                    (out_dir / f"{name}.txt").write_text(r["text"] + "\n", encoding="utf-8")
    for name, f in candidates or []:  # e.g. a transcript from another tool pasted into a file
        hyp = normalize(Path(f).read_text(encoding="utf-8"))
        rows.append({"candidate": name, "wer": jiwer.wer(ref, hyp) * 100, "cer": jiwer.cer(ref, hyp) * 100,
                     "took_s": None, "rtf": None, "words": len(hyp.split())})
    rows.sort(key=lambda r: r["wer"])
    (out_dir / "result.md").write_text(table_md(rows, len(ref.split()), source), encoding="utf-8")
    (out_dir / "result.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nResults saved to {out_dir}/")
    return rows


def table_md(rows: list[dict], ref_words: int, source: str = "") -> str:
    out = [f"Reference: {ref_words} words" + (f" · source: {source}" if source else ""), "",
           "| # | candidate | WER % | CER % | time s | RTF |", "|---|---|---|---|---|---|"]
    for i, r in enumerate(rows, 1):
        took = f"{r['took_s']:.0f}" if r["took_s"] is not None else "-"
        rtf = f"{r['rtf']:.2f}" if r["rtf"] is not None else "-"
        out.append(f"| {i} | {r['candidate']} | {r['wer']:.1f} | {r['cer']:.1f} | {took} | {rtf} |")
    out += ["", "RTF = transcription time / recording length (0.1 means 10x faster than real time)."]
    return "\n".join(out) + "\n"
