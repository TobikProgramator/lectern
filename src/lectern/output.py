"""Output: Markdown with per-minute timestamps, ready to paste into a notes assistant."""
from datetime import date
from pathlib import Path

from .correct import tidy_after


def _hms(sec: float) -> str:
    sec = int(sec)
    return f"{sec // 3600:02d}:{sec % 3600 // 60:02d}:{sec % 60:02d}"


def markdown(segments: list[dict], meta: dict, offset_s: float = 0) -> str:
    header = ["---"]
    for k, v in meta.items():
        if v not in (None, ""):
            header.append(f"{k}: {v}")
    title = f"Lecture transcript{' ' + str(meta['subject']) if meta.get('subject') else ''}"
    header += ["---", "", f"# {title}", "",
               "> Automatic transcript (Whisper). It may contain errors, especially in technical terms and numbers. "
               "When turning it into notes, mark unclear passages with [?] and do not add anything from your own knowledge.", ""]
    body, minute, paragraph, last = [], -1, [], ""
    for s in segments:
        t = offset_s + s["start"]
        m = int(t // 30)  # a timestamp every 30 seconds
        if m != minute:
            if paragraph:
                text = tidy_after(last, " ".join(paragraph))
                body.append(text)
                last, paragraph = text, []
            body.append(f"\n[{_hms(m * 30)}]")
            minute = m
        paragraph.append(s["text"])
    if paragraph:
        body.append(tidy_after(last, " ".join(paragraph)))
    return "\n".join(header + body) + "\n"


def save(text: str, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def today() -> str:
    return date.today().isoformat()
