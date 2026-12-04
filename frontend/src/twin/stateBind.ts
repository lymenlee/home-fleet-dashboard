// ── L3 live-house data layer (v52.0): /api/all → named state channels ─────────────────────────
// Mapping table v1: see REQUIREMENTS §4.3 (awaiting the original item-by-item sign-off).
// Status colors follow the §4.1 freeze: green #34D399 / amber #FBBF24 / red #F87171.
// Ch56 discipline: no AbortController (getJSON ships its own plain-Promise timeout); no syntax beyond ES2015.
import * as THREE from 'three';
import { getJSON } from '../api';

export type Tri = 'up' | 'warn' | 'down';

export interface TwinStates {
  omen: Tri;               // omen itself: amber when Tctl>85, otherwise up (no offline state)
  nas: Tri;
  nasLoadN: number;        // NAS load1 over 4 cores, normalized 0..1 (v52.5: → nas-led brightness; 4 cores measured via SSH on 11-02)
  alienware: Tri;          // Alienware laptop (tailnet host)
  ninfer: Tri;             // h90 ok = up
  printer: 'idle' | 'printing' | 'down';
  tab: Tri;
  gpuUtil: number;         // alienware GPU util 0..100 (→ alienware-screen brightness)
  omenGpuUtil: number;     // omen GPU util 0..100 (v52.4: → omen-fan-front brightness)
  todos: { text: string; done: boolean }[]; // first 4 items shown on the whiteboard
}

const C_UP = 0x34d399, C_WARN = 0xfbbf24, C_DOWN = 0xf87171; // §4.1

/* snapshot → states (semantics aligned with L2 format.ts: up===false → offline; status==='unreachable' → unreachable) */
export function deriveStates(s: any): TwinStates {
  const tri = (o: any, extra?: () => boolean): Tri => {
    if (!o) return 'down';
    if (o.up === false || o.status === 'unreachable') return 'down';
    if (extra && extra()) return 'warn';
    return 'up';
  };
  const nas = s && s.nas;
  const nasLoad1 = (nas && Array.isArray(nas.load)) ? Math.max(0, Number(nas.load[0]) || 0) : 0;
  const nasLoadN = Math.min(1, nasLoad1 / 4); // v52.5: normalized over NAS 4 cores (measured via SSH on 11-02)
  const omen = s && s.omen;
  const tctl = (omen && omen.temps && typeof omen.temps.Tctl === 'number') ? omen.temps.Tctl : 0;
  const omenGpuUtil = (omen && omen.gpu && typeof omen.gpu.util === 'number')
    ? Math.max(0, Math.min(100, omen.gpu.util)) : 0; // v52.4: fan-light brightness source
  const p = s && s.printer;
  let printer: TwinStates['printer'] = 'down';
  if (p && p.up !== false) {
    if (p.cups === 'disabled' || p.state === 'stopped' || p.state === 'disabled') printer = 'down';
    else if (p.state === 'printing') printer = 'printing';
    else printer = 'idle';
  }
  const todos: TwinStates['todos'] = [];
  if (s && Array.isArray(s.todo)) {
    for (let i = 0; i < s.todo.length && todos.length < 4; i++) {
      const t = s.todo[i];
      if (!t || !t.title) continue;
      todos.push({ text: String(t.title), done: /done|✅/i.test(String(t.status || '')) });
    }
  }
  return {
    omen: omen ? (tctl > 85 ? 'warn' : 'up') : 'down',
    nas: tri(s && s.nas),
    nasLoadN,
    alienware: tri(s && s.alienware),
    ninfer: s && s.ninfer && s.ninfer.h90 && s.ninfer.h90.status === 'ok' ? 'up' : 'down',
    printer,
    tab: tri(s && s.tab),
    gpuUtil: s && s.alienware && s.alienware.gpu ? Math.max(0, Math.min(100, Number(s.alienware.gpu.util) || 0)) : 0,
    omenGpuUtil,
    todos,
  };
}

interface Chan {
  mat: any;                // MeshStandardMaterial (emissive path) or MeshBasicMaterial (color-brightness path)
  basic: boolean;          // material without emissive (Basic is common for screens/logos)
  glow?: boolean;          // basic+map additive glow plane: swapped to a white glow texture at bind time (see grab)
  col: THREE.Color;        // current target color
  base: number;            // target emissiveIntensity (Basic: brightness multiplier)
  pulse: boolean;          // slow pulse while online (2.5s, 0.8–1.0×)
  pulseAmp: number;        // pulse amplitude (v52.5: 0.2=±10% subtle; 0.7=0.3–1.0× strong breathing, used by nas-power)
  blink: boolean;          // blink while printing (~2.5Hz)
}

/* white radial glow (shared texture for glow planes: hue is entirely delegated to the material.color multiply) */
let whiteGlow: THREE.Texture | null = null;
const getWhiteGlow = (): THREE.Texture => {
  if (whiteGlow) return whiteGlow;
  const cv = document.createElement('canvas');
  cv.width = 128; cv.height = 128;
  const g2 = cv.getContext('2d')!;
  const gr = g2.createRadialGradient(64, 64, 0, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,255,255,0.9)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g2.fillStyle = gr; g2.fillRect(0, 0, 128, 128);
  whiteGlow = new THREE.CanvasTexture(cv);
  whiteGlow.colorSpace = THREE.SRGBColorSpace;
  return whiteGlow;
};

/* writeMat: std → sync emissive color + intensity; basic → color × brightness (v52.0 first-run pitfall: screens/some logos
   are MeshBasicMaterial with no emissive, so setHex crashed outright → lastErr 'reading setHex'.
   Second-run pitfall: glow-plane textures baked with a hard green/cyan hue, red × green = muddy olive; the std path
   wrote intensity only, never color, so amber warn never appeared → both fixed in writeMat) */
const writeMat = (c: Chan, i: number) => {
  if (c.basic) { c.mat.color.copy(c.col).multiplyScalar(Math.max(0, Math.min(i, 1.4))); }
  else { c.mat.emissive.copy(c.col); c.mat.emissiveIntensity = i; }
};

/* Binding entry: called once after the scene is built. Each channel clones its own material instance (avoids shared materials bleeding state). */
export function bindTwinStates(scene: THREE.Scene, drawWhiteboard: (items: { text: string; done: boolean }[]) => void, setDemo: (demo: boolean) => void) {
  const chans: Record<string, Chan> = {};
  const dbg: any = { polls: 0, oks: 0, lastErr: null, chans: [] as string[], last: {} as Record<string, number> }; // last = current base brightness per channel (v52.4 diagnostics)
  (window as any).__twinSb = dbg; // diagnostic probe (safe to remove after acceptance)
  const grab = (name: string): Chan | null => {
    const m = scene.getObjectByName(name);
    if (!m || !((m as THREE.Mesh).isMesh)) return null;
    const src = (m as THREE.Mesh).material;
    const orig: any = Array.isArray(src) ? src[0] : src;
    const mat = orig.clone();
    (m as THREE.Mesh).material = mat;
    const ch: Chan = { mat, basic: !('emissive' in mat), col: new THREE.Color(0xffffff), base: 0, pulse: false, pulseAmp: 0.2, blink: false };
    if (!ch.basic) mat.emissive.copy(ch.col);
    // glow planes (basic + additive blending + texture): original texture hue baked in → swap to white glow, hue fully delegated to the color multiply
    if (ch.basic && mat.map && mat.blending === THREE.AdditiveBlending) {
      mat.map = getWhiteGlow();
      ch.glow = true;
    }
    chans[name] = ch;
    return ch;
  };
  const names = ['omen-fan-front', 'omen-fan-ring', 'omen-logo', 'nas-power', 'nas-led',
    'alienware-logo', 'alienware-strip', 'alienware-key', 'alienware-screen',
    'laptop2-screen', 'printer-led', 'tab-screen'];
  names.forEach((n) => grab(n));
  dbg.chans = Object.keys(chans);

  const setChan = (n: string, color: number, base: number, pulse = false, blink = false, pulseAmp = 0.2) => {
    const c = chans[n]; if (!c) return;
    c.col.setHex(color); c.base = base; c.pulse = pulse; c.blink = blink; c.pulseAmp = pulseAmp;
    dbg.last[n] = base; // v52.4 diagnostics: current target brightness per channel
  };

  let wbKey = '';
  const set = (st: TwinStates) => {
    // Omen tower: fan-light brightness ∝ GPU util (v52.4: 0%→0.25 dim, 100%→1.4 bright, no pulse — the load itself is the activity signal); logo green when online / amber when overheated (v55.8 T07: online color blue-white 0x38bdf8 → green 0x3dff7a, Omen's green identity)
    const oc = st.omen === 'warn' ? C_WARN : 0x7dd3fc;
    const fanI = 0.25 + 1.15 * (st.omenGpuUtil / 100);
    setChan('omen-fan-front', st.omen === 'down' ? 0x111318 : oc, st.omen === 'down' ? 0.05 : fanI, false);
    // v52.7 full-load marker ring: white ring lights up when util>90% (full load identifiable at a glance); under additive blending base=0 (color×0=black) = fully invisible
    setChan('omen-fan-ring', 0xffffff, st.omen === 'down' ? 0 : (st.omenGpuUtil > 90 ? 1.2 : 0), false);
    setChan('omen-logo', st.omen === 'down' ? 0x111318 : (st.omen === 'warn' ? C_WARN : 0x3dff7a), st.omen === 'down' ? 0.05 : 1.0, st.omen === 'up'); // v55.8 T07: online 0x38bdf8→0x3dff7a (cyan-blue → green)
    // NAS: power LED green with strong breathing (v52.5 0.3–1.0× → v52.6 trough 30% darker: 0.21–1.0×) / red when offline; disk-LED brightness ∝ load1/4 cores (v52.6 idle end 0.25→0.175)
    const nasLedI = 0.175 + 1.225 * st.nasLoadN;
    setChan('nas-power', st.nas === 'up' ? C_UP : C_DOWN, st.nas === 'up' ? 1.2 : 1.0, st.nas === 'up', false, 0.79);
    setChan('nas-led', st.nas === 'up' ? 0x67e8f9 : 0x111318, st.nas === 'up' ? nasLedI : 0.05);
    // Alienware laptop: logo green (v55.8 T07 cyan → green; glow plane follows the lid, synced green) / strip cyan, key pale cyan, screen brightness ∝ GPU util
    const awOn = st.alienware === 'up';
    setChan('alienware-logo', awOn ? 0x3dff7a : 0x111318, awOn ? 1.0 : 0.05, awOn); // v55.8 T07: 0x22d3ee→0x3dff7a (glow plane = this channel)
    setChan('alienware-strip', awOn ? 0x22d3ee : 0x111318, awOn ? 1.0 : 0.05, awOn);
    setChan('alienware-key', awOn ? 0x22d3ee : 0x111318, awOn ? 0.3 : 0.03);
    setChan('alienware-screen', awOn ? 0xdbeafe : 0x14171c, awOn ? 0.45 + 0.55 * (st.gpuUtil / 100) : 0.05);
    // desktop laptop #12 ← ninfer
    setChan('laptop2-screen', st.ninfer === 'up' ? 0xdbeafe : 0x14171c, st.ninfer === 'up' ? 0.85 : 0.05, st.ninfer === 'up');
    // printer: idle = steady green (pulsing) / printing = green blink / down = red
    setChan('printer-led',
      st.printer === 'down' ? C_DOWN : C_UP,
      st.printer === 'down' ? 1.0 : 1.0,
      st.printer === 'idle',
      st.printer === 'printing');
    // tablet screen
    setChan('tab-screen', st.tab === 'up' ? 0xbfd7ff : 0x14171c, st.tab === 'up' ? 0.8 : 0.05);
    // whiteboard TODOs (redrawn only when content changes)
    const key = st.todos.map((t) => (t.done ? '✓' : '□') + t.text).join('|');
    if (key !== wbKey) { wbKey = key; if (st.todos.length) drawWhiteboard(st.todos); }
  };

  /* per-frame micro-animation (called by the render loop): slow pulse + printing blink */
  const frame = (nowMs: number) => {
    for (const k in chans) {
      const c = chans[k];
      let i = c.base;
      if (c.blink) { i = Math.sin((nowMs / 1000) * Math.PI * 2 * 2.5) > 0 ? c.base : c.base * 0.15; }
      else if (c.pulse) { // v52.5: amplitude per-channel (amp 0.2=subtle ±10%; 0.7=strong breathing 0.3–1.0×)
        i = c.base * (1 - c.pulseAmp + c.pulseAmp * (0.5 + 0.5 * Math.sin((nowMs / 2500) * Math.PI * 2)));
      }
      writeMat(c, i);
    }
  };

  /* polling: 15s period, 12s timeout (< period to prevent overlap); on failure keep the last valid value (same discipline as L2: never blank out) */
  const poll = () => {
    getJSON<any>('/api/all', 12000).then((s) => {
      dbg.polls++;
      if (s && typeof s === 'object' && s.omen) { dbg.oks++; setDemo(s.demo === true); set(deriveStates(s)); }
      else dbg.lastErr = 'no omen key';
    }).catch((e) => { dbg.lastErr = String((e && e.message) || e); })
      .then(() => { window.setTimeout(poll, 15000); });
  };
  void poll();

  return { set, frame };
}
