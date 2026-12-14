"use strict";
// Lectern background: soft contour lines that drift very slowly, like a map breathing. About 12 frames a second,
// paused when the app is hidden and still when the system asks for reduced motion. The canvas sits below the content.
window.FX = (() => {
  const cv = document.getElementById("fx");
  const ctx = cv && cv.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const STEP = 10, FPS = 12, SPEED = 0.045;  // field units per second: a full wave takes minutes
  let w = 0, h = 0, t = 0, last = 0, raf = 0, dim = 1, dimTo = 1, rec = 0, recTo = 0;

  function field(x, y) {  // a few slow, low-frequency waves; the contour lines are its level sets
    return Math.sin(x * 0.0061 + 7 + t) * 1.1 + Math.cos(y * 0.0049 - 4.9 + t * 0.6) * 0.9
      + Math.sin((x + y) * 0.0037 + 1.3 - t * 0.8) * 0.8 + Math.cos((x - y * 0.6) * 0.0081 + 2.1 + t * 0.5) * 0.45
      + Math.sin(Math.hypot(x - w * 0.82, y - h * 0.08) * 0.011 - t * 1.2) * 0.6;
  }
  function size() {
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = innerWidth; h = innerHeight;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function draw() {
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    const cols = Math.ceil(w / STEP) + 1, rows = Math.ceil(h / STEP) + 1;
    const v = new Float32Array(cols * rows);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) v[j * cols + i] = field(i * STEP, j * STEP);
    const a = dim, r = Math.round(143 + (255 - 143) * rec), g = Math.round(163 - (163 - 106) * rec), b = Math.round(255 - (255 - 90) * rec);
    ctx.lineWidth = 1;
    let k = 0;
    for (let lv = -2.6; lv <= 2.6; lv += 0.32, k++) {
      ctx.strokeStyle = k % 5 === 0 ? `rgba(${r}, ${g}, ${b}, ${0.3 * a})` : `rgba(170, 182, 210, ${0.13 * a})`;  // every fifth line is an index contour
      ctx.beginPath();
      for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
        const p = v[j * cols + i], q = v[j * cols + i + 1], s = v[(j + 1) * cols + i + 1], d = v[(j + 1) * cols + i];
        const x = i * STEP, y = j * STEP, pts = [];
        const cut = (m, n, x1, y1, x2, y2) => { if ((m < lv) !== (n < lv)) { const f = (lv - m) / (n - m); pts.push(x1 + (x2 - x1) * f, y1 + (y2 - y1) * f); } };
        cut(p, q, x, y, x + STEP, y); cut(q, s, x + STEP, y, x + STEP, y + STEP);
        cut(d, s, x, y + STEP, x + STEP, y + STEP); cut(p, d, x, y, x, y + STEP);
        if (pts.length >= 4) { ctx.moveTo(pts[0], pts[1]); ctx.lineTo(pts[2], pts[3]); }
        if (pts.length === 8) { ctx.moveTo(pts[4], pts[5]); ctx.lineTo(pts[6], pts[7]); }
      }
      ctx.stroke();
    }
  }
  function loop(now) {
    raf = 0;
    if (document.hidden || still.matches) return;
    if (now - last >= 1000 / FPS) {
      const dt = last ? Math.min(0.25, (now - last) / 1000) : 0;
      last = now;
      t += dt * SPEED;
      dim += (dimTo - dim) * 0.15;
      rec += (recTo - rec) * 0.12;
      draw();
    }
    raf = requestAnimationFrame(loop);
  }
  function play() { if (!raf && !still.matches && !document.hidden) { last = 0; raf = requestAnimationFrame(loop); } }
  let rt = null;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { size(); draw(); }, 150); });
  document.addEventListener("visibilitychange", play);
  still.addEventListener?.("change", () => { draw(); play(); });
  size(); draw(); play();
  return {
    recording(on) { recTo = on ? 1 : 0; if (still.matches) { rec = recTo; draw(); } },  // index lines warm to the recording red
    level() {},
    focus() {},
    reading(on) { dimTo = on ? 0.45 : 1; if (still.matches) { dim = dimTo; draw(); } },
  };
})();
