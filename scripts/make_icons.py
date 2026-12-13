"""Makes the PWA PNG icons (a sound wave over a highlighter stripe) with numpy only, no Pillow."""
import struct
import sys
import zlib
from pathlib import Path

import numpy as np

INK = (15, 17, 21)
MARK = (143, 163, 255)
WHITE = (245, 247, 250)


def kresli(n: int, safe: float) -> np.ndarray:
    ss = 4
    N = n * ss
    y, x = np.mgrid[0:N, 0:N].astype(np.float32) / N
    img = np.zeros((N, N, 3), np.float32)
    img[:] = INK
    c, r = 0.5, safe / 2  # safe area (smaller for the maskable icon)
    # highlighter: a slanted stripe behind the wave
    band = (np.abs((y - c) + (x - c) * 0.12) < r * 0.20) & (np.abs(x - c) < r * 0.92)
    img[band] = MARK
    # wave: 7 rounded bars
    vysky = [0.28, 0.55, 0.85, 1.0, 0.7, 0.45, 0.25]
    w = r * 0.13
    for i, h in enumerate(vysky):
        cx = c + (i - 3) * r * 0.27
        hh = r * 0.78 * h
        dx = np.abs(x - cx)
        dy = np.maximum(np.abs(y - c) - (hh - w / 2), 0)
        bar = (dx / (w / 2)) ** 2 + (dy / (w / 2)) ** 2 <= 1
        bar |= (dx <= w / 2) & (np.abs(y - c) <= hh - w / 2)
        img[bar] = WHITE
    return img.reshape(n, ss, n, ss, 3).mean(axis=(1, 3)).round().astype(np.uint8)


def png(a: np.ndarray, path: Path) -> None:
    h, w, _ = a.shape
    raw = b"".join(b"\x00" + a[i].tobytes() for i in range(h))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "server/web")
    for n, safe, name in [(180, 0.82, "icon-180.png"), (192, 0.82, "icon-192.png"), (512, 0.82, "icon-512.png"),
                          (512, 0.62, "icon-maskable.png")]:
        png(kresli(n, safe), out / name)
        print(out / name)
