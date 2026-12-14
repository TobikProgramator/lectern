"""Makes the PWA icons and iPhone launch screens with numpy only (no Pillow).

The mark is the app's record button: a red disc inside a thin ring, on the app's charcoal background."""
import struct
import sys
import zlib
from pathlib import Path

import numpy as np

BG = np.array([16, 18, 21], np.float32)       # --bg
RED = np.array([255, 90, 79], np.float32)     # --rec
RING = np.array([96, 102, 114], np.float32)

# iPhone launch screens: (pixel width, pixel height, CSS device width, CSS device height, pixel ratio)
SPLASH = [
    (1320, 2868, 440, 956, 3), (1206, 2622, 402, 874, 3), (1290, 2796, 430, 932, 3), (1179, 2556, 393, 852, 3),
    (1284, 2778, 428, 926, 3), (1170, 2532, 390, 844, 3), (1125, 2436, 375, 812, 3), (1242, 2688, 414, 896, 3),
    (828, 1792, 414, 896, 2), (750, 1334, 375, 667, 2),
]


def draw(w: int, h: int, cx: float, cy: float, unit: float) -> np.ndarray:
    """The mark centred at (cx, cy); `unit` is the ring radius in pixels. Edges are anti-aliased analytically."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    d = np.hypot(x - cx, y - cy)
    img = np.empty((h, w, 3), np.float32)
    img[:] = BG
    ring = np.clip(max(0.75, unit * 0.022) - np.abs(d - unit) + 0.5, 0, 1)[..., None]  # thin, crisp ring
    img = img * (1 - ring * .9) + RING * ring * .9
    disc = np.clip(unit * 0.7 - d + 0.5, 0, 1)[..., None]
    img = img * (1 - disc) + RED * disc
    return img.round().clip(0, 255).astype(np.uint8)


def png(a: np.ndarray, path: Path) -> None:
    h, w, _ = a.shape
    raw = b"".join(b"\x00" + a[i].tobytes() for i in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                     + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


if __name__ == "__main__":
    out = Path(sys.argv[1] if len(sys.argv) > 1 else "server/web")
    for n, size, name in [(180, 0.30, "icon-180.png"), (192, 0.30, "icon-192.png"), (512, 0.30, "icon-512.png"),
                          (512, 0.24, "icon-maskable.png")]:
        png(draw(n, n, n / 2, n / 2, n * size), out / name)
    links = []
    for w, h, cw, ch, r in SPLASH:
        name = f"splash-{w}x{h}.png"
        png(draw(w, h, w / 2, h * 0.46, w * 0.11), out / name)
        links.append(f'<link rel="apple-touch-startup-image" media="(device-width: {cw}px) and (device-height: {ch}px) and '
                     f'(-webkit-device-pixel-ratio: {r}) and (orientation: portrait)" href="/lectern/{name}">')
    print("\n".join(links))
