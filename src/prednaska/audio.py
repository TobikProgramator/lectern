"""Příprava zvuku: z videa nebo zvuku udělá 16 kHz mono WAV, volitelně s úpravou (profil)."""
import subprocess
import wave
from pathlib import Path

import imageio_ffmpeg
import numpy as np

# Profily předzpracování. Který je nejlepší pro tvoje nahrávky, rozhodne měření (`prednaska porovnej`), ne dojem:
# u Whisperu odšumění někdy pomůže a někdy uškodí.
PROFILY = {
    "zadne": None,  # jen převod na 16 kHz mono
    "zaklad": "highpass=f=80,lowpass=f=7600,loudnorm=I=-18:TP=-2:LRA=11",  # řečové pásmo + vyrovnání hlasitosti
    "zivy": "highpass=f=80,lowpass=f=7600",  # živý náhled: bez loudnorm, ten by ticho zesílil na „řeč" a Whisper by si vymýšlel
    "silny": "highpass=f=100,lowpass=f=7000,afftdn=nr=12:nf=-30:tn=1,loudnorm=I=-18:TP=-2:LRA=11",  # + odšumění (FFT)
}
SR = 16000


def ffmpeg_exe() -> str:
    return imageio_ffmpeg.get_ffmpeg_exe()


MAX_DELKA_S = 8 * 3600         # delší vstup se ořízne (ochrana před zvukem, který by zaplnil disk)
MAX_WAV_B = 1_200_000_000      # největší povolený WAV (8 h 16 kHz mono 16 bit ≈ 0,92 GB)


def priprav(src: str | Path, dst: str | Path, profil: str = "zaklad", od: float = 0, delka: float | None = None,
            timeout: int = 1800) -> Path:
    """Vytáhne zvuk ze `src` (video i zvuk) do `dst` (WAV 16 kHz mono), volitelně jen úsek od–od+delka sekund."""
    if profil not in PROFILY:
        raise SystemExit(f"Neznámý profil '{profil}'. Možnosti: {', '.join(PROFILY)}")
    # -nostdin: ffmpeg nesmí čekat na vstup; -protocol_whitelist file: playlist (HLS apod.) uvnitř „nahrávky“ nesmí
    # otevírat síťová spojení; -fs a -t omezují výstup; timeout ukončí zaseknutý ffmpeg.
    cmd = [ffmpeg_exe(), "-nostdin", "-y", "-loglevel", "error", "-protocol_whitelist", "file"]
    if od:
        cmd += ["-ss", str(od)]
    cmd += ["-i", str(src), "-vn", "-ac", "1", "-ar", str(SR)]
    if PROFILY[profil]:
        cmd += ["-af", PROFILY[profil]]
    cmd += ["-t", str(MAX_DELKA_S if delka is None else min(delka, MAX_DELKA_S))]  # výstupní limit délky
    cmd += ["-c:a", "pcm_s16le", "-fs", str(MAX_WAV_B), str(dst)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise SystemExit(f"ffmpeg běžel déle než {timeout} s na souboru {src}, přerušeno.")
    if r.returncode:
        raise SystemExit(f"ffmpeg selhal na souboru {src}:\n{r.stderr.strip()}")
    return Path(dst)


def nacti_wav(path: str | Path) -> np.ndarray:
    """Načte WAV 16 kHz mono do pole float32 (to, co Whisper chce); nepotřebuje ffmpeg v PATH."""
    if Path(path).stat().st_size > MAX_WAV_B + 4096:
        raise SystemExit("Zvuk je příliš velký.")
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1, "očekávám 16 kHz mono"
        data = w.readframes(w.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def energie(audio: np.ndarray) -> tuple[float, float]:
    """(hlasitá špička v dBFS, podíl úseků po 30 ms, které jsou zřetelně hlasitější než šum). Slouží k poznání ticha:
    v tichu si Whisper vymýšlí text („Děkuji“, „Titulky vytvořil…“), takže tam ho vůbec nespouštíme."""
    n = len(audio) // 480
    if n < 5:
        return -120.0, 0.0
    fr = audio[: n * 480].reshape(n, 480)
    db = 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1)) + 1e-9)
    floor = float(np.percentile(db, 10))
    prah = max(-46.0, floor + 10.0)
    return float(np.percentile(db, 95)), float((db > prah).mean())
