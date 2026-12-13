"""Command line: lectern transcribe | glossary | compare | worker | info"""
import argparse
import sys
import tempfile
from pathlib import Path

from . import audio, correct, glossary, output
from .transcribe import MODELS, build_prompt, transcribe


def _log(*a):
    print(*a, file=sys.stderr, flush=True)


def _config_language() -> str | None:
    from .worker import load_config
    return load_config().get("language") or None


def cmd_transcribe(a):
    language = a.language or _config_language()
    prompt = a.prompt or build_prompt(language, glossary.prompt_for(a.glossary) if a.glossary else None)
    src = Path(a.file)
    if not src.exists():
        raise SystemExit(f"File does not exist: {src}")
    with tempfile.TemporaryDirectory() as tmp:
        _log(f"Preparing audio (profile {a.profile}) ...")
        wav = audio.prepare(src, Path(tmp) / "audio.wav", a.profile, a.start, a.duration)
        _log(f"Transcribing (model {a.model}{', with glossary' if prompt else ''}) ...")
        r = transcribe(wav, a.model, prompt, a.hallucination_guard, language)
    for sg in r["segments"]:
        sg["text"] = correct.apply_rules(sg["text"])
    meta = {
        "subject": a.subject or a.glossary, "date": a.date, "source": a.source, "file": src.name,
        "model": r["model"], "audio_profile": a.profile, "glossary": a.glossary,
        "duration_min": round(r["duration_s"] / 60, 1), "transcribed": output.today(),
    }
    md = output.markdown(r["segments"], meta, offset_s=a.start)
    out = Path(a.o) if a.o else src.with_suffix(".transcript.md")
    output.save(md, out)
    _log(f"Done: {out}  ({r['duration_s'] / 60:.1f} min of audio in {r['took_s']:.0f} s, {r['took_s'] / r['duration_s']:.2f}x real time)")
    print(out)


def cmd_glossary(a):
    if a.pdf:
        terms = glossary.extract([Path(p) for p in a.pdf], a.max)
        glossary.save(a.code, terms, append=a.append)
    if a.add:
        glossary.save(a.code, [t.strip() for t in a.add.split(",") if t.strip()], append=True)
    terms = glossary.load(a.code)
    print(f"Glossary {a.code} ({glossary.path_for(a.code)}), {len(terms)} terms:\n  " + ", ".join(terms))
    print(f"\nPrompt for Whisper ({len(glossary.prompt_for(a.code))} characters):\n  {glossary.prompt_for(a.code)}")


def cmd_compare(a):
    from .compare import compare, normalize, table_md
    cands = []
    for k in a.candidate or []:
        name, _, f = k.partition("=")
        cands.append((name, Path(f)))
    rows = compare(Path(a.file), Path(a.reference), a.models.split(","), a.profiles.split(","), a.glossary,
                   a.start, a.duration, cands, a.hallucination_guard, a.source, Path(a.out) if a.out else None,
                   a.language or _config_language())
    ref_words = len(normalize(Path(a.reference).read_text(encoding="utf-8")).split())
    print("\n" + table_md(rows, ref_words, a.source))
    print(f"Best: {rows[0]['candidate']} (WER {rows[0]['wer']:.1f} %)")


def cmd_worker(a):
    from .worker import main as worker_main
    raise SystemExit(worker_main(a.once, a.server))


def cmd_info(_):
    import importlib.metadata as md
    print("ffmpeg:", audio.ffmpeg_exe())
    print("mlx-whisper:", md.version("mlx-whisper"))
    print("models:", ", ".join(f"{k} -> {v}" for k, v in MODELS.items()))
    print("audio profiles:", ", ".join(audio.PROFILES))
    print("glossaries:", ", ".join(sorted(p.stem for p in glossary.GLOSSARIES.glob("*.txt"))) or "(none)")


def main():
    p = argparse.ArgumentParser(prog="lectern", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("transcribe", help="transcribe a recording to Markdown")
    s.add_argument("file", help="video or audio (mp4, m4a, wav, mp3 ...)")
    s.add_argument("--subject", help="subject code or name for the header (e.g. STAT101)")
    s.add_argument("--date", help="lecture date (YYYY-MM-DD)")
    s.add_argument("--source", choices=["room", "call"], help="where the recording is from (label in the header only)")
    s.add_argument("--model", default="turbo", help=f"{', '.join(MODELS)} or a custom Hugging Face repo (default turbo)")
    s.add_argument("--profile", default="basic", choices=list(audio.PROFILES), help="audio filtering (default basic)")
    s.add_argument("--language", help="language code, e.g. en or cs (default: from config, else auto-detect)")
    s.add_argument("--glossary", help="subject code whose glossary is given to Whisper as its prompt")
    s.add_argument("--prompt", help="custom prompt for Whisper (overrides the glossary)")
    s.add_argument("--start", type=float, default=0, help="start at this second")
    s.add_argument("--duration", type=float, help="transcribe only this many seconds")
    s.add_argument("--hallucination-guard", action="store_true", help="extra protection against invented text in silence (slower)")
    s.add_argument("-o", help="output file (default: next to the recording, *.transcript.md)")
    s.set_defaults(f=cmd_transcribe)

    s = sub.add_parser("glossary", help="build a subject glossary from slides")
    s.add_argument("code")
    s.add_argument("pdf", nargs="*", help="slides as PDF")
    s.add_argument("--max", type=int, default=40, help="at most this many terms (default 40)")
    s.add_argument("--append", action="store_true", help="add to an existing glossary")
    s.add_argument("--add", help="terms by hand, comma separated")
    s.set_defaults(f=cmd_glossary)

    s = sub.add_parser("compare", help="measure the error rate of settings against a corrected text")
    s.add_argument("file", help="recording")
    s.add_argument("reference", help="text file with the hand-corrected transcript of a stretch")
    s.add_argument("--start", type=float, default=0)
    s.add_argument("--duration", type=float, help="length of the stretch in seconds (must match the reference)")
    s.add_argument("--models", default="turbo", help="comma separated, e.g. turbo,large-v3")
    s.add_argument("--profiles", default="none,basic", help="comma separated: none,basic,strong")
    s.add_argument("--language", help="language code (default: from config, else auto-detect)")
    s.add_argument("--glossary", help="subject code; tries every configuration with and without it")
    s.add_argument("--candidate", action="append", help="name=file.txt, a finished transcript from another tool")
    s.add_argument("--source", help="room or call (label in the result)")
    s.add_argument("--hallucination-guard", action="store_true")
    s.add_argument("--out", help="folder for results (default comparison/<time>-<file>)")
    s.set_defaults(f=cmd_compare)

    s = sub.add_parser("worker", help="take recordings from the Lectern server and transcribe them")
    s.add_argument("--once", action="store_true", help="process what is waiting and exit")
    s.add_argument("--server", help="API address (default from ~/.lectern/config.json)")
    s.set_defaults(f=cmd_worker)

    s = sub.add_parser("info", help="versions and settings")
    s.set_defaults(f=cmd_info)

    a = p.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
