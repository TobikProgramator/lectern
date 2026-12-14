"""Audio preparation: turns a video or audio file into 16 kHz mono WAV, optionally filtered (a profile)."""
import subprocess
import wave
from pathlib import Path

import imageio_ffmpeg
import numpy as np

# Pre-processing profiles. Which one is best for your recordings should be decided by measurement
# (`lectern compare`), not by feel: with Whisper, denoising sometimes helps and sometimes hurts.
PROFILES = {
    "none": None,  # only convert to 16 kHz mono
    "basic": "highpass=f=80,lowpass=f=7600,loudnorm=I=-18:TP=-2:LRA=11",  # speech band + loudness normalisation
    # live preview: dynamic normalisation with a capped gain, so quiet (distant) speech reaches Whisper at a usable level
    # without blowing silence up into "speech"; silence itself is caught by the relative gate before Whisper runs
    "live": "highpass=f=80,lowpass=f=7600,dynaudnorm=f=150:g=15:m=12",
    "gate": "highpass=f=80,lowpass=f=7600",  # unprocessed levels, only for deciding whether there is speech at all
    "strong": "highpass=f=100,lowpass=f=7000,afftdn=nr=12:nf=-30:tn=1,loudnorm=I=-18:TP=-2:LRA=11",  # + FFT denoise
}
SR = 16000
MAX_DURATION_S = 8 * 3600      # longer input is cut off (protects against audio that would fill the disk)
MAX_WAV_BYTES = 1_200_000_000  # largest allowed WAV (8 h of 16 kHz mono 16 bit is about 0.92 GB)


def ffmpeg_exe() -> str:
    return imageio_ffmpeg.get_ffmpeg_exe()


def prepare(src: str | Path, dst: str | Path, profile: str = "basic", start: float = 0,
            duration: float | None = None, timeout: int = 1800) -> Path:
    """Extracts audio from `src` (video or audio) into `dst` (16 kHz mono WAV), optionally only start..start+duration s."""
    if profile not in PROFILES:
        raise SystemExit(f"Unknown profile '{profile}'. Options: {', '.join(PROFILES)}")
    # -nostdin: ffmpeg must never wait for input; -protocol_whitelist file: a playlist (HLS etc.) hidden inside a
    # "recording" must not open network connections; -fs and -t cap the output; the timeout kills a stuck ffmpeg.
    cmd = [ffmpeg_exe(), "-nostdin", "-y", "-loglevel", "error", "-protocol_whitelist", "file"]
    if start:
        cmd += ["-ss", str(start)]
    cmd += ["-i", str(src), "-vn", "-ac", "1", "-ar", str(SR)]
    if PROFILES[profile]:
        cmd += ["-af", PROFILES[profile]]
    cmd += ["-t", str(MAX_DURATION_S if duration is None else min(duration, MAX_DURATION_S))]  # output duration cap
    cmd += ["-c:a", "pcm_s16le", "-fs", str(MAX_WAV_BYTES), str(dst)]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise SystemExit(f"ffmpeg ran longer than {timeout} s on {src}, aborted.")
    if r.returncode:
        raise SystemExit(f"ffmpeg failed on {src}:\n{r.stderr.strip()}")
    return Path(dst)


def load_wav(path: str | Path) -> np.ndarray:
    """Loads a 16 kHz mono WAV into a float32 array (what Whisper wants); needs no ffmpeg on PATH."""
    if Path(path).stat().st_size > MAX_WAV_BYTES + 4096:
        raise SystemExit("The audio is too large.")
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1, "expected 16 kHz mono"
        data = w.readframes(w.getnframes())
    return np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0


def frame_db(audio: np.ndarray) -> np.ndarray:
    """Loudness of each 30 ms frame in dBFS."""
    n = len(audio) // 480
    if n < 1:
        return np.array([-120.0])
    fr = audio[: n * 480].reshape(n, 480)
    return 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1)) + 1e-9)


def is_speech(db: np.ndarray, floor: float, margin: float = 9.0) -> bool:
    """Speech if the loud frames stand clearly above the recording's own noise floor. Relative on purpose: a phone on a
    desk in a big room records quiet speech, a fixed dBFS threshold would call all of it silence."""
    return float(np.percentile(db, 95)) >= max(floor + margin, -80.0)


def energy(audio: np.ndarray) -> tuple[float, float]:
    """(loud peak in dBFS, share of 30 ms frames that are clearly louder than the noise floor).

    Used to recognise silence: in silence Whisper invents text ("Thank you.", "Subtitles by ..."), so we don't
    run it there at all."""
    n = len(audio) // 480
    if n < 5:
        return -120.0, 0.0
    fr = audio[: n * 480].reshape(n, 480)
    db = 20 * np.log10(np.sqrt((fr ** 2).mean(axis=1)) + 1e-9)
    floor = float(np.percentile(db, 10))
    threshold = max(-46.0, floor + 10.0)
    return float(np.percentile(db, 95)), float((db > threshold).mean())


def concat_wavs(srcs: list[Path], dst: Path) -> Path:
    """Joins 16 kHz mono WAVs (the parts of a resumed recording) into one, in order."""
    with wave.open(str(dst), "wb") as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(SR)
        total = 0
        for s in srcs:
            with wave.open(str(s), "rb") as w:
                assert w.getframerate() == SR and w.getnchannels() == 1, "expected 16 kHz mono"
                while frames := w.readframes(SR * 60):
                    total += len(frames)
                    if total > MAX_WAV_BYTES:
                        raise SystemExit("The audio is too large.")
                    out.writeframes(frames)
    return dst


def encode_m4a(src: Path, dst: Path, timeout: int = 1800) -> Path:
    """A compact AAC file for playback in the app (speech at 48 kbit/s)."""
    cmd = [ffmpeg_exe(), "-nostdin", "-y", "-loglevel", "error", "-protocol_whitelist", "file", "-i", str(src),
           "-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", str(dst)]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0 or not dst.exists():
        raise SystemExit(f"ffmpeg could not encode the merged audio: {r.stderr.strip()[:300]}")
    return dst
