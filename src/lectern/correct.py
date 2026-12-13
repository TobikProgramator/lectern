"""Corrections applied to Whisper's output before it is shown.

1. Your own rules, ~/.lectern/corrections.txt, one per line:  wrong => right   (whole words/phrases, case-insensitive).
   Add a line whenever Whisper keeps getting the same thing wrong (a name, an abbreviation, a recurring slip).
2. Glossary snapping: a word Whisper was unsure about that is very close to a term from the subject glossary is
   replaced by that term (the glossary is built from your slides, so those are the words that matter)."""
import re
import unicodedata
from difflib import SequenceMatcher
from pathlib import Path

from .glossary import HOME

RULES_FILE = HOME / "corrections.txt"
_cache: dict = {"mtime": None, "rules": []}
_remote: list = []  # rules taught on the phone (tap a word, fix it), synced from the server by the worker


def set_remote(rules: list[dict]) -> None:
    global _remote
    out = []
    for r in rules[:500]:
        wrong, right = str(r.get("wrong", "")).strip(), str(r.get("right", "")).strip()
        if wrong:
            out.append((re.compile(rf"(?<!\w){re.escape(wrong)}(?!\w)", re.IGNORECASE), right))
    _remote = out


def _strip(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s.lower()) if unicodedata.category(c) != "Mn")


def load_rules() -> list[tuple[re.Pattern, str]]:
    try:
        mtime = RULES_FILE.stat().st_mtime
    except OSError:
        return []
    if _cache["mtime"] != mtime:
        rules = []
        for line in RULES_FILE.read_text(encoding="utf-8").splitlines():
            if "=>" not in line or line.lstrip().startswith("#"):
                continue
            wrong, right = (x.strip() for x in line.split("=>", 1))
            if wrong:
                rules.append((re.compile(rf"(?<!\w){re.escape(wrong)}(?!\w)", re.IGNORECASE), right))
        _cache.update(mtime=mtime, rules=rules)
    return _cache["rules"]


def _keep_case(right: str):
    def rep(m):  # "Šeptej" at the start of a sentence becomes "Šeptem", not "šeptem"
        w = m.group(0)
        if right and w[:1].isupper() and right[:1].islower():
            return right[0].upper() + right[1:]
        return right
    return rep


def apply_rules(text: str) -> str:
    for pat, right in load_rules() + _remote:
        text = pat.sub(_keep_case(right), text)
    return text


def glossary_words(terms: list[str]) -> list[str]:
    """Single-word terms and acronyms from the glossary (phrases are handled by the rules file)."""
    return [t for t in terms if " " not in t and len(t) >= 3]


# Whisper splits speech into segments and sometimes starts one with a lower-case letter after a full stop ("... model. ale tak")
# or with a capital after a comma ("..., Tak tomu"). These words are never capitalised mid-sentence.
LOWER_WORDS = {
    "a", "ale", "že", "aby", "tak", "takže", "protože", "který", "která", "které", "jak", "kde", "když", "potom", "tedy", "ještě",
    "to", "ten", "ta", "si", "se", "je", "jsem", "jsou", "by", "bude", "ne", "ano", "nebo", "tomu", "jenže", "až", "než", "jako",
    "kdy", "co", "proč", "tam", "tady", "už", "jen", "také", "taky", "pak", "teď", "takhle", "vlastně", "prostě",
    "and", "but", "so", "that", "because", "which", "when", "where", "then", "or", "as", "if", "the", "is", "it", "we", "you",
}
_LOW = "a-záčďéěíňóřšťúůýž"
_UP = "A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ"
_SENTENCE_END = re.compile(rf"([.!?\u2026])(\s+)([{_LOW}])")
_AFTER_COMMA = re.compile(rf"([,;:])(\s+)([{_UP}])([{_LOW}]*)")


def tidy(text: str) -> str:
    """Fixes capitalisation at sentence and segment boundaries: a letter after . ! ? is capitalised, a function word
    that was capitalised after a comma is lower-cased. Names and abbreviations are left alone."""
    text = _SENTENCE_END.sub(lambda m: m.group(1) + m.group(2) + m.group(3).upper(), text)

    def low(m):
        word = m.group(3) + m.group(4)
        return m.group(1) + m.group(2) + (word.lower() if word.lower() in LOWER_WORDS and len(word) > 1 else word)

    return _AFTER_COMMA.sub(low, text)


def tidy_after(prev: str, text: str) -> str:
    """Tidies `text` knowing what came right before it (the end of the previous sentence or segment)."""
    text = text.strip()
    if not text:
        return text
    p = prev.rstrip()
    if p and p[-1] in ".!?\u2026":
        text = text[0].upper() + text[1:]
    elif p and p[-1] in ",;:" and text[0].isupper():
        first = re.match(rf"[{_UP}][{_LOW}]*", text)
        if first and first.group(0).lower() in LOWER_WORDS and len(first.group(0)) > 1:
            text = text[0].lower() + text[1:]
    return tidy(text)


def snap(word: str, prob: float, candidates: list[str], min_ratio: float = 0.8) -> str:
    """Replaces an unsure word by a glossary term it almost matches. Confident words are never touched."""
    core = word.strip(".,;:!?()\"'")
    if prob >= 0.75 or len(core) < 4 or not candidates:
        return word
    low = _strip(core)
    best, score = None, 0.0
    for c in candidates:
        if _strip(c) == low:
            return word.replace(core, c)  # same letters, different diacritics or case
        r = SequenceMatcher(None, low, _strip(c)).ratio()
        if r > score:
            best, score = c, r
    if best and score >= min_ratio:
        return word.replace(core, best)
    return word


def correct_words(words: list[dict], terms: list[str] | None, min_ratio: float = 0.8) -> list[dict]:
    """words: [{text, start, end, p}] -> the same with corrections applied."""
    cands = glossary_words(terms or [])
    out = []
    for w in words:
        t = snap(w["text"], w.get("p", 1.0), cands, min_ratio)
        out.append({**w, "text": t})
    return out
