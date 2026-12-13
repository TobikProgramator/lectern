"""Subject glossary: pulls technical terms out of slides (PDF) and gives them to Whisper as its prompt (initial_prompt).

Whisper is then more likely to get terms, abbreviations and names right. A glossary is a plain text file,
~/.lectern/glossaries/<code>.txt (one term per line); edit it by hand if you like."""
import re
from collections import Counter
from pathlib import Path

from pypdf import PdfReader

HOME = Path.home() / ".lectern"
GLOSSARIES = HOME / "glossaries"
PROMPT_MAX_CHARS = 480  # Whisper takes about 224 prompt tokens, which is roughly this many characters
WORD = re.compile(r"[^\W\d_]{4,}(?:-[^\W\d_]+)*")
ACRONYM = re.compile(r"\b[A-ZÀ-Ž]{2,6}\b")
CODE_RE = re.compile(r"^[\w][\w.-]{0,39}\Z")
STOP = set("""
the and for are but not you all can had her was one our out has have this that with from they been were which their
there would about these other into more some than then them what when where will your also each because while
že který která které kteří jsou bude budou může mohou jako nebo také tedy takže mezi podle jejich jeho její
tento tato toto tyto této tomto tuto toho jiné jiný jiná další velmi pouze však proto protože pokud když kde
kdy jak čeho čemu kterou kterým bylo byla byli byly jsme jste mají mít být ani aby ještě již
slide slides figure table
""".split())


def _pdf_text(path: Path) -> str:
    r = PdfReader(str(path))
    out = []
    for page in r.pages:
        try:
            out.append(page.extract_text() or "")
        except Exception:
            continue
    return "\n".join(out)


def extract(pdfs: list[Path], max_terms: int = 40) -> list[str]:
    """Picks the most significant terms from slides: two-word phrases and acronyms beat single words."""
    words, pairs, acronyms = Counter(), Counter(), Counter()
    for pdf in pdfs:
        text = _pdf_text(Path(pdf))
        acronyms.update(ACRONYM.findall(text))
        for line in text.splitlines():
            toks = [t.lower() for t in WORD.findall(line)]
            full = [t for t in toks if t not in STOP]
            words.update(full)
            for a, b in zip(toks, toks[1:]):
                if a not in STOP and b not in STOP:
                    pairs[f"{a} {b}"] += 1
    ac = sorted(((n * 3.0, z) for z, n in acronyms.items() if n >= 2), reverse=True)
    pr = sorted(((n * 2.5, d) for d, n in pairs.items() if n >= 2), reverse=True)
    uni = sorted(((n * (len(w) ** 0.5), w) for w, n in words.items() if n >= 2 and len(w) >= 5), reverse=True)
    chosen: list[str] = []
    # 1) acronyms and two-word phrases (they carry the most), 2) single words not already inside a chosen phrase
    for _, k in sorted(ac + pr, reverse=True):
        if len(chosen) >= max(1, int(max_terms * 0.7)):
            break
        chosen.append(k)
    phrases = " | ".join(v for v in chosen if " " in v)
    for _, k in uni:
        if len(chosen) >= max_terms:
            break
        if k in phrases or k in chosen:
            continue
        chosen.append(k)
    return chosen


def path_for(code: str) -> Path:
    if not CODE_RE.match(code) or ".." in code:  # the code is a file name: no slashes or directory escapes
        raise SystemExit(f"Invalid glossary code '{code}' (letters, digits, dot, dash; at most 40 characters).")
    return GLOSSARIES / f"{code}.txt"


def save(code: str, terms: list[str], append: bool = False) -> Path:
    HOME.mkdir(exist_ok=True, mode=0o700)
    GLOSSARIES.mkdir(parents=True, exist_ok=True, mode=0o700)
    old = load(code) if append and path_for(code).exists() else []
    allterms = old + [t for t in terms if t not in old]
    path_for(code).write_text("\n".join(allterms) + "\n", encoding="utf-8")
    return path_for(code)


def load(code: str) -> list[str]:
    p = path_for(code)
    if not p.exists():
        raise SystemExit(f"Glossary '{code}' does not exist ({p}). Create it: lectern glossary {code} slides.pdf")
    return [r.strip() for r in p.read_text(encoding="utf-8").splitlines() if r.strip()]


TERMS_FILE = HOME / "terms.txt"


def personal_terms() -> list[str]:
    """Your own vocabulary (names, brands, jargon), one per line in ~/.lectern/terms.txt. Given to Whisper and to the
    polish model for every recording, so that names are spelled right and misheard sounds map to the right name."""
    try:
        lines = TERMS_FILE.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    return [t.strip() for t in lines if t.strip() and not t.lstrip().startswith("#")]


def terms_prompt() -> str:
    terms = personal_terms()
    return ("Names and terms: " + ", ".join(terms) + ".") if terms else ""


def prompt_for(code: str) -> str:
    return prompt_from(code, load(code))


def prompt_from(label: str, terms: list[str]) -> str:
    """Prompt for Whisper: a short sentence plus the terms, cut to PROMPT_MAX_CHARS (the most important terms come first)."""
    out = f"Lecture on {label}. Terms: "
    for i, t in enumerate(terms):
        piece = (", " if i else "") + t
        if len(out) + len(piece) + 1 > PROMPT_MAX_CHARS:
            break
        out += piece
    return out + "."
