"""Příkazový řádek: prednaska prepis | slovnik | porovnej | worker | info"""
import argparse
import sys
import tempfile
from pathlib import Path

from . import audio, slovnik, vystup
from .prepis import MODELY, prepis


def _log(*a):
    print(*a, file=sys.stderr, flush=True)


def cmd_prepis(a):
    prompt = a.prompt or (slovnik.prompt_pro(a.slovnik) if a.slovnik else None)
    src = Path(a.soubor)
    if not src.exists():
        raise SystemExit(f"Soubor neexistuje: {src}")
    with tempfile.TemporaryDirectory() as tmp:
        _log(f"Připravuji zvuk (profil {a.profil}) …")
        wav = audio.priprav(src, Path(tmp) / "zvuk.wav", a.profil, a.od, a.delka)
        _log(f"Přepisuji (model {a.model}{', se slovníkem' if prompt else ''}) …")
        r = prepis(wav, a.model, prompt, a.halucinace)
    meta = {
        "predmet": a.predmet or a.slovnik, "datum": a.datum, "zdroj_nahravky": a.zdroj, "soubor": src.name,
        "model": r["model"], "profil_zvuku": a.profil, "slovnik": a.slovnik, "delka_min": round(r["delka_s"] / 60, 1),
        "prepsano": vystup.dnes(),
    }
    md = vystup.markdown(r["segmenty"], meta, offset_s=a.od)
    out = Path(a.o) if a.o else src.with_suffix(".prepis.md")
    vystup.uloz(md, out)
    _log(f"Hotovo: {out}  ({r['delka_s'] / 60:.1f} min zvuku za {r['cas_s']:.0f} s, {r['cas_s'] / r['delka_s']:.2f}× reálného času)")
    print(out)


def cmd_slovnik(a):
    if a.pdf:
        pojmy = slovnik.extrahuj([Path(p) for p in a.pdf], a.max)
        slovnik.uloz(a.kod, pojmy, pridat=a.pridat)
    if a.pridej:
        slovnik.uloz(a.kod, [p.strip() for p in a.pridej.split(",") if p.strip()], pridat=True)
    pojmy = slovnik.nacti(a.kod)
    print(f"Slovník {a.kod} ({slovnik.cesta(a.kod)}), {len(pojmy)} pojmů:\n  " + ", ".join(pojmy))
    print(f"\nZadání pro Whisper ({len(slovnik.prompt_pro(a.kod))} znaků):\n  {slovnik.prompt_pro(a.kod)}")


def cmd_porovnej(a):
    from .porovnej import porovnej
    kand = []
    for k in a.kandidat or []:
        jmeno, _, f = k.partition("=")
        kand.append((jmeno, Path(f)))
    radky = porovnej(Path(a.soubor), Path(a.reference), a.modely.split(","), a.profily.split(","), a.slovnik,
                     a.od, a.delka, kand, a.halucinace, a.zdroj, Path(a.vystup) if a.vystup else None)
    from .porovnej import tabulka_md, normalizuj
    ref_slov = len(normalizuj(Path(a.reference).read_text(encoding="utf-8")).split())
    print("\n" + tabulka_md(radky, ref_slov, a.zdroj))
    print(f"Nejlepší: {radky[0]['kandidat']} (WER {radky[0]['wer']:.1f} %)")


def cmd_worker(a):
    from .worker import main as worker_main
    raise SystemExit(worker_main(a.once, a.server))


def cmd_info(_):
    import importlib.metadata as md
    print("ffmpeg:", audio.ffmpeg_exe())
    print("mlx-whisper:", md.version("mlx-whisper"))
    print("modely:", ", ".join(f"{k} → {v}" for k, v in MODELY.items()))
    print("profily zvuku:", ", ".join(audio.PROFILY))
    print("slovníky:", ", ".join(sorted(p.stem for p in slovnik.SLOVNIKY.glob("*.txt"))) or "(žádné)")


def main():
    p = argparse.ArgumentParser(prog="prednaska", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("prepis", help="přepíše nahrávku do Markdownu pro Gemini")
    s.add_argument("soubor", help="video nebo zvuk (mp4, m4a, wav, mp3 …)")
    s.add_argument("--predmet", help="kód nebo název předmětu do hlavičky (např. STAT101)")
    s.add_argument("--datum", help="datum přednášky (YYYY-MM-DD)")
    s.add_argument("--zdroj", choices=["sal", "teams"], help="odkud je nahrávka (jen štítek do hlavičky)")
    s.add_argument("--model", default="turbo", help=f"{', '.join(MODELY)} nebo vlastní Hugging Face repo (výchozí turbo)")
    s.add_argument("--profil", default="zaklad", choices=list(audio.PROFILY), help="úprava zvuku (výchozí zaklad)")
    s.add_argument("--slovnik", help="kód předmětu, jehož slovník se dá Whisperu do zadání")
    s.add_argument("--prompt", help="vlastní zadání pro Whisper (přebíjí slovník)")
    s.add_argument("--od", type=float, default=0, help="začít od sekundy")
    s.add_argument("--delka", type=float, help="přepsat jen tolik sekund")
    s.add_argument("--halucinace", action="store_true", help="ochrana před vymýšlením textu v tichu (pomalejší)")
    s.add_argument("-o", help="výstupní soubor (výchozí: vedle nahrávky *.prepis.md)")
    s.set_defaults(f=cmd_prepis)

    s = sub.add_parser("slovnik", help="slovník předmětu ze slajdů")
    s.add_argument("kod")
    s.add_argument("pdf", nargs="*", help="slajdy v PDF")
    s.add_argument("--max", type=int, default=40, help="nejvýš tolik pojmů (výchozí 40)")
    s.add_argument("--pridat", action="store_true", help="přidat k existujícímu slovníku")
    s.add_argument("--pridej", help="pojmy ručně, oddělené čárkou")
    s.set_defaults(f=cmd_slovnik)

    s = sub.add_parser("porovnej", help="změří chybovost konfigurací proti opravenému textu")
    s.add_argument("soubor", help="nahrávka")
    s.add_argument("reference", help="textový soubor s ručně opraveným přepisem úseku")
    s.add_argument("--od", type=float, default=0)
    s.add_argument("--delka", type=float, help="délka úseku v sekundách (musí odpovídat referenci)")
    s.add_argument("--modely", default="turbo", help="oddělené čárkou, např. turbo,large-v3")
    s.add_argument("--profily", default="zadne,zaklad", help="oddělené čárkou: zadne,zaklad,silny")
    s.add_argument("--slovnik", help="kód předmětu; zkusí každou konfiguraci s ním i bez něj")
    s.add_argument("--kandidat", action="append", help="jmeno=soubor.txt, hotový přepis jiného nástroje (např. Gemini)")
    s.add_argument("--zdroj", help="sal nebo teams (štítek ve výsledku)")
    s.add_argument("--halucinace", action="store_true")
    s.add_argument("--vystup", help="složka pro výsledky (výchozí porovnani/<čas>-<soubor>)")
    s.set_defaults(f=cmd_porovnej)

    s = sub.add_parser("worker", help="bere nahrávky z aplikace Přednášky (VPS) a přepisuje je")
    s.add_argument("--once", action="store_true", help="zpracuj, co čeká, a skonči (pro launchd)")
    s.add_argument("--server", help="adresa API (výchozí z ~/.prednaska/config.json)")
    s.set_defaults(f=cmd_worker)

    s = sub.add_parser("info", help="verze a nastavení")
    s.set_defaults(f=cmd_info)

    a = p.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
