import { useEffect, useMemo, useRef, useState } from 'react';

/*
 * /wall ambient layer: particle net (the project owner 10-29 upgrade decision, §4.1 revised in sync)
 *   Slow-drifting dots + connecting lines between particles (alpha decays with distance,
 *   line breaks past the threshold, reconnects when they get close again).
 *   Lines need per-frame distance math → pure CSS can't do it → single Canvas 2D layer
 *   (§4.1 ban revised 10-29; WebGL still banned). rAF capped at 20fps to save Tizen GPU
 *   (Ch56 fully supports Canvas 2D/rAF).
 *   Canvas unavailable (getContext returns null) → fall back to the static CSS particle
 *   grid (original implementation kept).
 *
 * 10-29 trial parameters (finalized after the project owner tried the effect; written back to §4.1 before finalizing):
 *   N=90 · dot radius 1.6px · dot alpha 50% · line max alpha 45% · speed 1.6–4.8px/s ·
 *   link radius ≈ 12% of the short side
 * Historical baseline (10-28 spec, superseded): pure CSS 24 particles / opacity≤8% / 10px drift over 35–55s.
 * Invalidated if: this layer + the 12-card DOM stutters on the TV (Tizen Ch56) → lower N or fall back to the static grid.
 */
const N = 90;               // trial value, 4th tuning 10-29 (initial 60; spec baseline 24)
const DOT_R = 1.6;          // dot radius px (trial value; CSS baseline was 3px diameter)
const DOT_ALPHA = 0.5;      // trial value (spec baseline 0.08)
const LINE_ALPHA = 0.45;    // line max alpha (trial value; spec baseline = no lines)
const SPEED_MIN = 1.6;      // px/s (trial value, 4th tuning 10-29; 3rd tuning 1.2; initial 0.4; baseline ≈0.2)
const SPEED_MAX = 4.8;
const FPS_CAP = 20;         // Tizen GPU budget
const CYAN = '56,189,248';  // #38BDF8 (§4.1 primary accent colour)

type P = { x: number; y: number; vx: number; vy: number; a: number };

export function Ambient() {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const [canvasOk, setCanvasOk] = useState(true);

  useEffect(() => {
    if (!canvasOk) return;
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) { setCanvasOk(false); return; }  // fall back to the static CSS particle grid

    let w = 0, h = 0, raf = 0, last = -1;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      w = window.innerWidth; h = window.innerHeight;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      cv.style.width = w + 'px'; cv.style.height = h + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    // deterministic seed (kept from the old CSS version, 1337: layout identical across reloads)
    let seed = 1337;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    const ps: P[] = Array.from({ length: N }, () => {
      const ang = rnd() * Math.PI * 2;
      const sp = SPEED_MIN + rnd() * (SPEED_MAX - SPEED_MIN);
      return { x: rnd() * w, y: rnd() * h, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, a: 0.4 + rnd() * 0.6 };
    });

    const step = (t: number) => {
      raf = requestAnimationFrame(step);
      if (last >= 0 && t - last < 1000 / FPS_CAP) return;   // frame cap
      const dt = last < 0 ? 0 : Math.min((t - last) / 1000, 0.25);
      last = t;

      // move + edge bounce (no wrap-around: bouncing makes line behaviour more predictable)
      for (const p of ps) {
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (p.x < 0) { p.x = 0; p.vx = Math.abs(p.vx); }
        else if (p.x > w) { p.x = w; p.vx = -Math.abs(p.vx); }
        if (p.y < 0) { p.y = 0; p.vy = Math.abs(p.vy); }
        else if (p.y > h) { p.y = h; p.vy = -Math.abs(p.vy); }
      }

      ctx.clearRect(0, 0, w, h);
      const maxD = Math.max(90, Math.min(w, h) * 0.12);
      const maxD2 = maxD * maxD;

      // line drawing O(n²): 60 particles → 1770 pairs, negligible at 20fps
      ctx.lineWidth = 1;
      for (let i = 0; i < ps.length; i++) {
        const a = ps[i];
        for (let j = i + 1; j < ps.length; j++) {
          const b = ps[j];
          const dx = a.x - b.x, dy = a.y - b.y;
          const d2 = dx * dx + dy * dy;
          if (d2 >= maxD2) continue;
          const al = (1 - Math.sqrt(d2) / maxD) * LINE_ALPHA;
          if (al < 0.01) continue;
          ctx.strokeStyle = 'rgba(' + CYAN + ',' + al.toFixed(3) + ')';
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
      }
      // dots
      for (const p of ps) {
        ctx.fillStyle = 'rgba(' + CYAN + ',' + (DOT_ALPHA * p.a).toFixed(3) + ')';
        ctx.beginPath(); ctx.arc(p.x, p.y, DOT_R, 0, 6.2832); ctx.fill();
      }
    };
    raf = requestAnimationFrame(step);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, [canvasOk]);

  // fallback branch: canvas unavailable → static CSS particle grid (original 10-28 implementation kept)
  const dots = useMemo(() => {
    let seed = 1337;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    return Array.from({ length: N }, (_, i) => ({
      left: 4 + (i % 8) * 12 + rnd() * 8,
      top: 8 + Math.floor(i / 8) * 30 + rnd() * 18,
      dur: 5 + rnd() * 4,
      delay: -(rnd() * 9),
      alpha: (DOT_ALPHA * (0.4 + rnd() * 0.6)).toFixed(3),
    }));
  }, []);

  if (!canvasOk) {
    return (
      <div className="ambient" aria-hidden="true">
        {dots.map((d, i) => (
          <span key={i} className="amb-dot" style={{
            left: d.left + '%', top: d.top + '%',
            animationDuration: d.dur + 's', animationDelay: d.delay + 's',
            opacity: parseFloat(d.alpha),
          }} />
        ))}
      </div>
    );
  }

  return (
    <div className="ambient" aria-hidden="true">
      <canvas ref={ref} className="amb-canvas" />
    </div>
  );
}
