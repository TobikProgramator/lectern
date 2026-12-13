"""Porovnávač: stejný úsek nahrávky přepíše v různých konfiguracích a spočítá chybovost proti ručně opravenému textu.

WER = podíl chybných slov (po normalizaci: malá písmena, bez interpunkce); CER = totéž po znacích.
Nižší je lepší. Rozhoduje se podle něj, který model / předzpracování / slovník se pro tvoje nahrávky hodí."""
import json
import re
import tempfile
from datetime import datetime
from pathlib import Path

import jiwer

from . import audio, slovnik
from .prepis import prepis


def normalizuj(text: str) -> str:
    """Sjednotí zápis, ať se netrestá styl, ne chyba: malá písmena, bez interpunkce, '%' a 'procent/procenta/…' je totéž,
    'Kč' a 'korun/koruny/…' je totéž. Čísla piš do reference číslicemi (1050, ne tisíc padesát), jak je píše Whisper."""
    t = text.lower().replace("%", " procent ")
    t = re.sub(r"\bkč\b", " korun ", t)
    t = re.sub(r"\bprocent\w*", " procent ", t)
    t = re.sub(r"\bkorun\w*|\bkoruny\b", " korun ", t)
    t = re.sub(r"[^\w\s]", " ", t, flags=re.UNICODE).replace("_", " ")
    return re.sub(r"\s+", " ", t).strip()


def porovnej(soubor: Path, reference: Path, modely: list[str], profily: list[str], slovnik_kod: str | None,
             od: float = 0, delka: float | None = None, kandidati: list[tuple[str, Path]] | None = None,
             halucinace: bool = False, zdroj: str = "", vystup: Path | None = None) -> list[dict]:
    ref = normalizuj(Path(reference).read_text(encoding="utf-8"))
    if not ref:
        raise SystemExit("Referenční text je prázdný.")
    prompt = slovnik.prompt_pro(slovnik_kod) if slovnik_kod else None
    radky: list[dict] = []
    vystup = vystup or Path("porovnani") / f"{datetime.now():%Y%m%d-%H%M%S}-{Path(soubor).stem}"
    vystup.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for profil in profily:
            wav = audio.priprav(soubor, Path(tmp) / f"{profil}.wav", profil, od, delka)
            for model in modely:
                for se_slovnikem in ([False, True] if prompt else [False]):
                    print(f"  … {model} / {profil} / slovník={'ano' if se_slovnikem else 'ne'}", flush=True)
                    r = prepis(wav, model, prompt if se_slovnikem else None, halucinace)
                    hyp = normalizuj(r["text"])
                    radky.append({
                        "kandidat": f"{model} / {profil}" + (" / slovník" if se_slovnikem else ""),
                        "wer": jiwer.wer(ref, hyp) * 100, "cer": jiwer.cer(ref, hyp) * 100,
                        "cas_s": r["cas_s"], "rtf": r["cas_s"] / r["delka_s"], "slov": len(hyp.split()),
                    })
                    nazev = re.sub(r"[^\w]+", "_", radky[-1]["kandidat"]).strip("_")
                    (vystup / f"{nazev}.txt").write_text(r["text"] + "\n", encoding="utf-8")
    for jmeno, f in kandidati or []:  # např. přepis z Gemini vložený do souboru
        hyp = normalizuj(Path(f).read_text(encoding="utf-8"))
        radky.append({"kandidat": jmeno, "wer": jiwer.wer(ref, hyp) * 100, "cer": jiwer.cer(ref, hyp) * 100,
                      "cas_s": None, "rtf": None, "slov": len(hyp.split())})
    radky.sort(key=lambda r: r["wer"])
    tabulka = tabulka_md(radky, len(ref.split()), zdroj)
    (vystup / "vysledek.md").write_text(tabulka, encoding="utf-8")
    (vystup / "vysledek.json").write_text(json.dumps(radky, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nVýsledky uloženy do {vystup}/")
    return radky


def tabulka_md(radky: list[dict], slov_ref: int, zdroj: str = "") -> str:
    out = [f"Reference: {slov_ref} slov" + (f" · zdroj: {zdroj}" if zdroj else ""), "",
           "| # | kandidát | WER % | CER % | čas s | RTF |", "|---|---|---|---|---|---|"]
    for i, r in enumerate(radky, 1):
        cas = f"{r['cas_s']:.0f}" if r["cas_s"] is not None else "–"
        rtf = f"{r['rtf']:.2f}" if r["rtf"] is not None else "–"
        out.append(f"| {i} | {r['kandidat']} | {r['wer']:.1f} | {r['cer']:.1f} | {cas} | {rtf} |")
    out += ["", "RTF = čas přepisu / délka nahrávky (0,1 znamená 10× rychleji než reálný čas)."]
    return "\n".join(out) + "\n"
