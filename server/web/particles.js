"use strict";
// Subtle particles behind the content. They drift slowly; a tap ripples them, a drag gathers them, a fast swipe scatters them.
// While recording they orbit the button and breathe with the volume. They are never above text (the canvas sits below the content).
window.FX = (() => {
  const c = document.getElementById("fx");
  const ctx = c.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const BASE = [170, 182, 210], KEY = [143, 163, 255], REC = [255, 96, 84];
  let W = 0, H = 0, ps = [], ripples = [], ptr = null, raf = 0, last = 0;
  let dim = 1, dimTo = 1, level = 0, focusEl = null, recording = false;
  // quiet zones: over text and controls particles nearly vanish, so they never cover anything
  let zones = [], zonesAt = 0;
  const QUIET = "main p, main h1, main h2, main h3, main li, main a, main button, main input, main textarea, main time, #recpill, #fab, .menu a";
  function updateZones(now) {
    if (now - zonesAt < 400) return;
    zonesAt = now;
    zones = [];
    for (const n of document.querySelectorAll(QUIET)) {
      const b = n.getBoundingClientRect();
      if (b.width && b.bottom > -20 && b.top < H + 20) zones.push([b.left - 10, b.top - 8, b.right + 10, b.bottom + 8]);
    }
  }
  function quiet(p) {
    for (const z of zones) if (p.x > z[0] && p.x < z[2] && p.y > z[1] && p.y < z[3]) return true;
    return false;
  }

  function make() {
    return { x: Math.random() * W, y: Math.random() * H, vx: 0, vy: 0, r: 0.8 + Math.random() * 1.9,
      a: 0.3 + Math.random() * 0.4, ph: Math.random() * 6.283, sp: 0.4 + Math.random() * 0.8, acc: Math.random() < 0.1, q: 1 };
  }
  function resize() {
    const dpr = Math.min(2, devicePixelRatio || 1);
    W = innerWidth; H = innerHeight;
    c.width = W * dpr; c.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(Math.min(170, Math.max(70, (W * H) / 4600)));
    while (ps.length < n) ps.push(make());
    ps.length = n;
    if (still.matches) { zonesAt = 0; updateZones(performance.now()); draw(); }
  }

  function step(k, now) {
    const t = now * 0.00006;
    let fx = 0, fy = 0;
    if (focusEl) { const b = focusEl.getBoundingClientRect(); fx = b.left + b.width / 2; fy = b.top + b.height / 2; }
    for (const p of ps) {
      // quiet flow
      p.vx += Math.cos(p.ph + t * 3 + p.y * 0.003) * 0.006 * p.sp * k;
      p.vy += (Math.sin(p.ph + t * 2 + p.x * 0.003) * 0.006 - 0.0025) * p.sp * k;
      // finger held: particles converge and swirl slightly
      if (ptr && ptr.down) {
        const dx = ptr.x - p.x, dy = ptr.y - p.y, d = Math.hypot(dx, dy) || 1;
        if (d < 170) { const f = 0.045 * (1 - d / 170) * k; p.vx += (dx / d) * f - (dy / d) * f * 0.35; p.vy += (dy / d) * f + (dx / d) * f * 0.35; }
      }
      // ripples after a tap
      for (const r of ripples) {
        const dx = p.x - r.x, dy = p.y - r.y, d = Math.hypot(dx, dy) || 1, off = Math.abs(d - r.rad);
        if (off < 22) { const f = r.str * (1 - off / 22) * 0.5 * k; p.vx += (dx / d) * f; p.vy += (dy / d) * f; }
      }
      // recording: a gentle orbit around the button that swells with the volume
      if (focusEl) {
        const dx = fx - p.x, dy = fy - p.y, d = Math.hypot(dx, dy) || 1, want = 120 + level * 70;
        if (d < 320) { const f = (d - want) * 0.00018 * k; p.vx += (dx / d) * f - (dy / d) * 0.004 * k; p.vy += (dy / d) * f + (dx / d) * 0.004 * k; }
      }
      const damp = Math.pow(0.955, k);
      p.vx *= damp; p.vy *= damp;
      p.x += p.vx * k; p.y += p.vy * k;
      if (p.x < -10) p.x = W + 10; else if (p.x > W + 10) p.x = -10;
      if (p.y < -10) p.y = H + 10; else if (p.y > H + 10) p.y = -10;
    }
    for (const r of ripples) { r.rad += 2.6 * k; r.str *= Math.pow(0.965, k); }
    ripples = ripples.filter((r) => r.str > 0.03 && r.rad < 320);
    dim += (dimTo - dim) * 0.06 * k;
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    const boost = 1 + level * 0.9;
    // faint links between nearby particles and to the finger: a web forms where you move
    ctx.lineWidth = 1;
    for (let i = 0; i < ps.length; i++) {
      const a = ps[i];
      for (let k = i + 1; k < ps.length; k++) {
        const b = ps[k], dx = a.x - b.x, dy = a.y - b.y, d2 = dx * dx + dy * dy;
        if (d2 > 8100) continue;
        const al = (1 - Math.sqrt(d2) / 90) * 0.2 * Math.min(a.q, b.q) * dim * (1 + level);
        if (al < 0.01) continue;
        ctx.strokeStyle = `rgba(${recording ? "255,140,130" : "150,170,235"},${al})`;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      }
      if (ptr && ptr.down) {
        const dx = a.x - ptr.x, dy = a.y - ptr.y, d = Math.hypot(dx, dy);
        if (d < 150) { ctx.strokeStyle = `rgba(160,180,255,${(1 - d / 150) * 0.4 * a.q})`; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(ptr.x, ptr.y); ctx.stroke(); }
      }
    }
    for (const p of ps) {
      p.q += ((quiet(p) ? 0.12 : 1) - p.q) * 0.15;
      const col = p.acc ? (recording ? REC : KEY) : BASE;
      ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},${Math.min(0.75, p.a * p.q * dim * (p.acc ? 1.2 : 1) * boost)})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r * (1 + level * 0.35), 0, 6.283); ctx.fill();
      if (p.acc) { ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},${0.1 * p.q * dim})`; ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 4.5, 0, 6.283); ctx.fill(); }
    }
    for (const r of ripples) {
      ctx.strokeStyle = `rgba(200,212,240,${0.09 * r.str * dim})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(r.x, r.y, r.rad, 0, 6.283); ctx.stroke();
    }
  }

  function loop(now) {
    const k = Math.min(3, (now - (last || now)) / 16.67 || 1);
    last = now;
    updateZones(now); step(k, now); draw();
    raf = requestAnimationFrame(loop);
  }
  function play() { if (!raf && !still.matches && !document.hidden) { last = 0; raf = requestAnimationFrame(loop); } }
  function pause() { cancelAnimationFrame(raf); raf = 0; }

  // touch: observed passively, scrolling and button taps are never blocked
  addEventListener("pointerdown", (e) => { ptr = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now(), down: true, vx: 0, vy: 0, lt: performance.now() }; }, { passive: true });
  addEventListener("pointermove", (e) => {
    if (!ptr) return;
    const now = performance.now(), dt = Math.max(1, now - ptr.lt);
    ptr.vx = (e.clientX - ptr.x) / dt; ptr.vy = (e.clientY - ptr.y) / dt;
    ptr.x = e.clientX; ptr.y = e.clientY; ptr.lt = now;
  }, { passive: true });
  function up(cancel) {
    if (!ptr) return;
    const moved = Math.hypot(ptr.x - ptr.sx, ptr.y - ptr.sy), speed = Math.hypot(ptr.vx, ptr.vy);
    if (!cancel && moved < 12 && performance.now() - ptr.t < 450) ripples.push({ x: ptr.x, y: ptr.y, rad: 4, str: 1 });
    else if (speed > 0.6) { // swipe: particles in the way scatter along the direction of movement
      for (const p of ps) {
        const d = Math.hypot(p.x - ptr.x, p.y - ptr.y);
        if (d < 180) { const f = (1 - d / 180) * Math.min(4, speed * 2.2); p.vx += ptr.vx / speed * f + (Math.random() - 0.5) * f; p.vy += ptr.vy / speed * f + (Math.random() - 0.5) * f; }
      }
    }
    ptr = null;
  }
  addEventListener("pointerup", () => up(false), { passive: true });
  addEventListener("pointercancel", () => up(true), { passive: true });
  addEventListener("resize", resize);
  addEventListener("scroll", () => (zonesAt = 0), { passive: true });
  document.addEventListener("visibilitychange", () => (document.hidden ? pause() : play()));
  still.addEventListener?.("change", () => (still.matches ? (pause(), draw()) : play()));

  resize(); play();
  return {
    reading(on) { dimTo = on ? 0.28 : 1; },
    focus(el) { focusEl = el; },
    level(v) { level = v; },
    recording(on) { recording = on; if (!on) level = 0; },
  };
})();
