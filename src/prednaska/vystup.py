"""Výstup: Markdown s minutovými časovými značkami, připravený k vložení do Gemini."""
from datetime import date
from pathlib import Path


def _hms(sec: float) -> str:
    sec = int(sec)
    return f"{sec // 3600:02d}:{sec % 3600 // 60:02d}:{sec % 60:02d}"


def markdown(segmenty: list[dict], meta: dict, offset_s: float = 0) -> str:
    hlavicka = ["---"]
    for k, v in meta.items():
        if v not in (None, ""):
            hlavicka.append(f"{k}: {v}")
    hlavicka += ["---", "", f"# Přepis přednášky{' ' + str(meta['predmet']) if meta.get('predmet') else ''}", "",
                 "> Automatický přepis (Whisper). Může obsahovat chyby, hlavně v odborných pojmech a číslech. "
                 "Při zpracování do poznámek nejasná místa označ [?] a nic nedoplňuj z vlastních znalostí.", ""]
    telo, minuta, odstavec = [], -1, []
    for s in segmenty:
        t = offset_s + s["start"]
        m = int(t // 60)
        if m != minuta:
            if odstavec:
                telo.append(" ".join(odstavec))
                odstavec = []
            telo.append(f"\n[{_hms(m * 60)}]")
            minuta = m
        odstavec.append(s["text"])
    if odstavec:
        telo.append(" ".join(odstavec))
    return "\n".join(hlavicka + telo) + "\n"


def uloz(text: str, cesta: str | Path) -> Path:
    cesta = Path(cesta)
    cesta.parent.mkdir(parents=True, exist_ok=True)
    cesta.write_text(text, encoding="utf-8")
    return cesta


def dnes() -> str:
    return date.today().isoformat()
