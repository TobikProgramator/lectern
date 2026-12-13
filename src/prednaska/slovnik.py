"""Slovník předmětu: ze slajdů (PDF) vytáhne odborné pojmy a dá je Whisperu do zadání (initial_prompt).

Whisper pak spíš trefí „současná hodnota“ místo „současná hodnota“ přeslechnuté jinak, zkratky (ČNB, HDP) a názvy.
Slovník je prostý textový soubor ~/.prednaska/slovniky/<kod>.txt (jeden pojem na řádek), klidně ho ručně uprav."""
import re
from collections import Counter
from pathlib import Path

from pypdf import PdfReader

SLOVNIKY = Path.home() / ".prednaska" / "slovniky"
PROMPT_MAX_ZNAKU = 480  # Whisper bere ~224 tokenů zadání; česky to je zhruba tolik znaků
SLOVO = re.compile(r"[^\W\d_]{4,}(?:-[^\W\d_]+)*")
ZKRATKA = re.compile(r"\b[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]{2,6}\b")
STOP = set("""
že který která které kteří které jsou bude budou může mohou jako nebo také tedy takže mezi podle jejich jeho její
tento tato toto tyto této tomto tuto toho jiné jiný jiná další další velmi pouze však proto protože pokud když kde
kdy jak čeho čemu které kterou kterým který bylo byla byli byly jsme jste mají mít být nebo ani aby aby ještě již
např další dále první druhý třetí každý všechny všech více méně roce roku rok roky slide slajd obrázek tabulka
""".split())


def _text_pdf(cesta: Path) -> str:
    r = PdfReader(str(cesta))
    out = []
    for stranka in r.pages:
        try:
            out.append(stranka.extract_text() or "")
        except Exception:
            continue
    return "\n".join(out)


def extrahuj(pdfs: list[Path], max_pojmu: int = 40) -> list[str]:
    """Vybere nejvýznamnější pojmy ze slajdů: dvouslovné spojení a zkratky mají přednost před jednotlivými slovy."""
    slova, dvojice, zkratky = Counter(), Counter(), Counter()
    for pdf in pdfs:
        text = _text_pdf(Path(pdf))
        zkratky.update(ZKRATKA.findall(text))
        for radek in text.splitlines():
            toks = [t.lower() for t in SLOVO.findall(radek)]
            plne = [t for t in toks if t not in STOP]
            slova.update(plne)
            for a, b in zip(toks, toks[1:]):
                if a not in STOP and b not in STOP:
                    dvojice[f"{a} {b}"] += 1
    zk = sorted(((n * 3.0, z) for z, n in zkratky.items() if n >= 2), reverse=True)
    dv = sorted(((n * 2.5, d) for d, n in dvojice.items() if n >= 2), reverse=True)
    uni = sorted(((n * (len(w) ** 0.5), w) for w, n in slova.items() if n >= 2 and len(w) >= 5), reverse=True)
    vybrane: list[str] = []
    # 1) zkratky a dvouslovná spojení (nesou nejvíc), 2) jednotlivá slova, která už nejsou součástí vybraného spojení
    for _, k in sorted(zk + dv, reverse=True):
        if len(vybrane) >= max(1, int(max_pojmu * 0.7)):
            break
        vybrane.append(k)
    spojeni = " | ".join(v for v in vybrane if " " in v)
    for _, k in uni:
        if len(vybrane) >= max_pojmu:
            break
        if k in spojeni or k in vybrane:
            continue
        vybrane.append(k)
    return vybrane


KOD_RE = re.compile(r"^[\w][\w.-]{0,39}\Z")


def cesta(kod: str) -> Path:
    if not KOD_RE.match(kod) or ".." in kod:  # kód je název souboru, nesmí obsahovat lomítka ani úniky z adresáře
        raise SystemExit(f"Neplatný kód slovníku '{kod}' (písmena, číslice, tečka, pomlčka; nejvýš 40 znaků).")
    return SLOVNIKY / f"{kod}.txt"


def uloz(kod: str, pojmy: list[str], pridat: bool = False) -> Path:
    SLOVNIKY.parent.mkdir(exist_ok=True, mode=0o700)
    SLOVNIKY.mkdir(parents=True, exist_ok=True, mode=0o700)
    stare = nacti(kod) if pridat and cesta(kod).exists() else []
    vse = stare + [p for p in pojmy if p not in stare]
    cesta(kod).write_text("\n".join(vse) + "\n", encoding="utf-8")
    return cesta(kod)


def nacti(kod: str) -> list[str]:
    p = cesta(kod)
    if not p.exists():
        raise SystemExit(f"Slovník '{kod}' neexistuje ({p}). Vytvoř ho: prednaska slovnik {kod} slajdy.pdf")
    return [r.strip() for r in p.read_text(encoding="utf-8").splitlines() if r.strip()]


def prompt_pro(kod: str) -> str:
    """Zadání pro Whisper: krátká věta + pojmy, ořezané na PROMPT_MAX_ZNAKU (nejdůležitější pojmy jsou první)."""
    uvod = f"Přednáška z předmětu {kod}. Pojmy: "
    out = uvod
    for i, p in enumerate(nacti(kod)):
        kus = (", " if i else "") + p
        if len(out) + len(kus) + 1 > PROMPT_MAX_ZNAKU:
            break
        out += kus
    return out + "."
