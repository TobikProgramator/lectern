"""Grammar and spelling polish with a small local language model (runs only on your Mac).

Whisper writes what it hears, including colloquial endings and slips ("v mojí češtině" as "v moji češtině"). A
language model can fix those because it knows the grammar. The model runs in its own process (`python -m
lectern.polish` reads JSON lines on stdin), so MLX is never used from two threads and a crash can't take the worker
down. Every answer is sanity-checked: if the model rewrites too much (or answers with chatter), the original text is kept.

Enable it by setting "polish_model" in ~/.lectern/config.json, e.g. "mlx-community/gemma-3-4b-it-qat-4bit"."""
import json
import re
import subprocess
import sys
import threading
from difflib import SequenceMatcher

LANG_NAMES = {"cs": "Czech", "en": "English", "sk": "Slovak", "de": "German", "pl": "Polish", "fr": "French", "es": "Spanish"}

INSTRUCTION = (
    "You are a proofreader for automatically transcribed speech in {lang}. Fix ONLY: spelling, diacritics, grammar "
    "(inflection endings, i/y, agreement), punctuation and capitalisation. Do NOT rephrase, summarise, shorten, "
    "extend or translate. Keep every number, name, abbreviation and technical term as it is. Keep the speaker's "
    "wording, also colloquial wording, unless it is an outright mistake. If the text is already correct, return it "
    "exactly as it is. Answer with the corrected text ONLY: no quotes, no comments, no explanation.")


CHECKS = (" Always check: (1) every sentence starts with a capital letter and ends with punctuation; (2) agreement of "
          "adjectives, nouns and verbs in gender, number and case; (3) commas before subordinate clauses; (4) the "
          "words are real words in that language: replace an obvious non-word by the most likely intended word. "
          "I will send texts one by one. Answer with the corrected text only.")

# A few examples make a small model much more reliable. (input, corrected) per language; others get none.
SHOTS = {
    "Czech": [
        ("minulý týden jsme se bavily o dlouhodobých investicích", "Minulý týden jsme se bavili o dlouhodobých investicích."),
        ("Takže ty krátké články mají velké význam a čtenáři je rádi čtou", "Takže ty krátké články mají velký význam a čtenáři je rádi čtou."),
        ("Ty výpočty jsou správní, ale musíme je zkontrolovat.", "Ty výpočty jsou správné, ale musíme je zkontrolovat."),
    ],
    "English": [
        ("so last week we talked about there investments", "So last week we talked about their investments."),
        ("the results is very clear and we dont need more data", "The results are very clear and we don't need more data."),
    ],
}


def _words(t: str) -> list[str]:
    return re.findall(r"\w+", t.lower())


def sane(original: str, answer: str) -> str:
    """Returns the model's answer if it looks like a light correction of `original`, else `original`."""
    a = answer.strip().strip('"\u201c\u201d').strip()
    if not a or "\n\n" in a or a.lower().startswith(("here", "sure", "corrected", "text:", "opraven")):
        return original
    if not 0.8 <= len(a) / max(1, len(original)) <= 1.25:
        return original
    if SequenceMatcher(None, original.lower(), a.lower()).ratio() < 0.8:
        return original
    ow, aw = _words(original), _words(a)
    changed = sum(1 for tag, i1, i2, j1, j2 in SequenceMatcher(None, ow, aw).get_opcodes() if tag != "equal" for _ in range(max(i2 - i1, j2 - j1)))
    if changed > max(2, int(0.35 * len(ow))):  # it rewrote more than a proofreader should
        return original
    return a


class Polisher:
    """Client for the polish process. Thread-safe; starts the process lazily and restarts it if it dies."""

    def __init__(self, model: str, language: str | None):
        self.model, self.language = model, language
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()

    def _start(self) -> None:
        self.proc = subprocess.Popen([sys.executable, "-m", "lectern.polish", self.model], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)

    def polish(self, text: str, context: str = "") -> str:
        text = text.strip()
        if len(text) < 8:
            return text
        with self.lock:
            for attempt in (1, 2):
                try:
                    if self.proc is None or self.proc.poll() is not None:
                        self._start()
                    msg = {"text": text, "context": context[-200:], "language": LANG_NAMES.get(self.language or "", "the same language as the text")}
                    self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + "\n")
                    self.proc.stdin.flush()
                    line = self.proc.stdout.readline()
                    if not line:
                        raise OSError("polish process ended")
                    return sane(text, json.loads(line)["text"])
                except (OSError, ValueError, KeyError):
                    self.close()
                    if attempt == 2:
                        return text
        return text

    def close(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
        self.proc = None


def _serve(model_name: str) -> None:
    from mlx_lm import generate, load
    from mlx_lm.sample_utils import make_sampler

    model, tok = load(model_name)
    sampler = make_sampler(temp=0.0)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            lang = req.get("language") or "the same language as the text"
            msgs = [{"role": "user", "content": INSTRUCTION.format(lang=lang) + CHECKS}, {"role": "assistant", "content": "Understood."}]
            for src, fixed in SHOTS.get(lang, []):
                msgs += [{"role": "user", "content": src}, {"role": "assistant", "content": fixed}]
            ctx = f"(Previous sentence, context only, do not output it: {req['context']})\n" if req.get("context") else ""
            msgs.append({"role": "user", "content": f"{ctx}{req['text']}"})
            prompt = tok.apply_chat_template(msgs, add_generation_prompt=True, tokenize=False)
            n = len(tok.encode(req["text"]))
            out = generate(model, tok, prompt=prompt, max_tokens=int(n * 1.6) + 24, sampler=sampler, verbose=False)
            print(json.dumps({"text": out}, ensure_ascii=False), flush=True)
        except Exception as e:  # never die on one bad request
            print(json.dumps({"text": req.get("text", "") if isinstance(req, dict) else "", "error": type(e).__name__}), flush=True)


if __name__ == "__main__":
    _serve(sys.argv[1])
