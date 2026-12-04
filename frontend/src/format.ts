import type { Disk, Down, Gpu, NetMap } from './types';

/*
 * Offline detection — one function so cards, hover tips and the detail panel
 * all agree (decision log 10-28: "hover and the detail panel use the same metric").
 *
 * Returns the reason string if the source is down, otherwise null. Three shapes count as down:
 *   - missing (undefined/null): the source never arrived
 *   - {up:false, reason}: device convention (prototype OFF())
 *   - {status:"unreachable", reason}: generic collector failure (REQUIREMENTS §3)
 * Arrays (tailnet/cron/todo) are healthy by construction.
 * Assumption: no healthy payload uses status:"unreachable" as a normal value.
 * NInfer's status lives at h90.status (not top-level), so that holds today.
 */
export function downReason(d: unknown): string | null {
  if (d === undefined || d === null) return '无数据';
  if (Array.isArray(d)) return null;
  if (typeof d !== 'object') return null;
  const o = d as Down;
  if (o.up === false) return o.reason || '离线';
  if (o.status === 'unreachable') return o.reason || '不可达';
  return null;
}

export function asList<T>(d: T[] | Down | undefined): T[] {
  return Array.isArray(d) ? d : [];
}

/* Null-coalescing helper (the source can use `??`, esbuild lowers it, but `or(a && a.b, d)` reads the same and keeps
   the default's type independent so `or(num, '—')` types as number | string). */
export const or = <T, D>(v: T | null | undefined, d: D): T | D => (v === null || v === undefined ? d : v);

export function num(v: number | null | undefined, dec = 0, unit = ''): string {
  return typeof v === 'number' && isFinite(v) ? v.toFixed(dec) + unit : '—';
}

/* Humanize GPT token usage (M/B tok). 0/invalid → '0 tok'. */
export function tok(n: number | null | undefined): string {
  if (!n || !(n > 0) || !isFinite(n)) return '0 tok';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B tok';
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M tok';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K tok';
  return String(n) + ' tok';
}

/* "86%" → 86; anything unparsable → NaN, so comparisons fail closed (no highlight). */
export function pct(p: string | undefined): number {
  return p ? parseFloat(p) : NaN;
}

/* Engine-card model-name humanization (§2.8 dynamic): the backend returns the raw model filename
   (.ninfer base name / run.sh argument); this maps it to a display name. Unlisted names go through generic prettification
   (capitalize a trailing "digits+letter" suffix, capitalize the first letter, leave the rest as-is). This table only decides "how it reads",
   never changes data — the backend's truth wins. */
const KNOWN_MODEL_NAMES: Record<string, string> = {
  bonsai2_27b: 'Bonsai 27B',
  'bonsai2-27b': 'Bonsai 27B',
  'bonsai2-9b': 'Bonsai 9B',
  qwen38_27b: 'Qwen 3.8 27B',
  'qwen38-27b': 'Qwen 3.8 27B',
  qwen3_8_27b: 'Qwen 3.8 27B',
  qwen35_9b: 'Qwen3.5 9B',
};

export function modelDisplay(raw?: string): string {
  if (!raw) return '—';
  const n = raw.trim();
  const hit = KNOWN_MODEL_NAMES[n];
  if (hit) return hit;
  /* Generic: capitalize a trailing (digits)(lowercase-letter) suffix ("27b" → "27B"), and the first letter. */
  let s = n.replace(/(\d)([a-z])$/, (_m, d, c) => d + c.toUpperCase());
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/*
 * Disk severity thresholds. The prototype marks ≥80% amber and >90% red.
 * The internal task brief only fixes ">90% highlight"; I keep the prototype's amber step
 * because the project owner tried that prototype and approved it.
 * Invalidated if: §4.1 publishes different thresholds.
 */
export function diskLevel(p: number): '' | 'hot' | 'crit' {
  if (!(p >= 0)) return '';
  return p > 90 ? 'crit' : p >= 80 ? 'hot' : '';
}

/*
 * Look disks up by mount target, never by array index. The prototype hard-coded
 * disks[3]/disks[4] for Alienware, but the live payload has already reordered
 * (bigdata/windata moved from /run/media/... to /mnt/...), so index access
 * silently shows the wrong disk.
 */
export function diskBy(disks: Disk[] | undefined, pred: (d: Disk) => boolean): Disk | undefined {
  return (disks || []).filter(pred)[0];
}
export const diskAt = (disks: Disk[] | undefined, target: string) =>
  diskBy(disks, (d) => d.target === target);
export const diskEnds = (disks: Disk[] | undefined, suffix: string) =>
  diskBy(disks, (d) => !!d.target && d.target.slice(-suffix.length) === suffix);

export function diskTxt(d: Disk | undefined): string {
  return d ? `${or(d.used, '?')}/${or(d.size, '?')}（${or(d.pct, '?')}）` : '—';
}

export function vram(g: Gpu | undefined): string {
  if (!g || typeof g.vram_used !== 'number' || typeof g.vram_total !== 'number') return '—';
  return `${(g.vram_used / 1024).toFixed(1)} / ${(g.vram_total / 1024).toFixed(0)} G`;
}

export function netList(n: NetMap | undefined): [string, string][] {
  return n ? Object.keys(n).map((k) => [k, n[k]] as [string, string]) : [];
}

/* "up 2 days, 19 hours, 8 minutes" → "2d 19h"; best-effort, falls back to the raw text. */
export function shortUptime(u: string | undefined): string {
  if (!u) return '—';
  const m = u.match(/up\s+(.+?)(?:,\s*\d+\s*users?|$)/);
  const s = (m ? m[1] : u).trim();
  const d = s.match(/(\d+)\s*day/);
  const h = s.match(/(\d+)\s*hour/) || s.match(/(\d+):\d+/);
  const mi = s.match(/(\d+)\s*min/);
  const parts: string[] = [];
  if (d) parts.push(d[1] + 'd');
  if (h) parts.push(h[1] + 'h');
  if (!d && mi) parts.push(mi[1] + 'm');
  return parts.length ? parts.join(' ') : s;
}

export function two(n: number): string {
  return n < 10 ? '0' + n : String(n);
}
export function clock(d: Date): string {
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

/* Byte-count humanization (L2 v55 launch params): 32768 → "32k", 131072 → "128k"; invalid → '?'
   (fit and cap must each show their own unit — never read them mixed). */
export const fmtK = (n?: number | null): string => {
  if (!n || typeof n !== 'number' || !isFinite(n) || n <= 0) return '?';
  const k = Math.round(n / 1024);
  return k >= 1024 ? `${Math.round(k / 1024)}M` : `${k}k`;
};

/* Engine launch-params rendering (L2 v55): all keys optional, missing ones simply don't display; order nc / fit·cap / kv-dtype / spec.
   Backend truth wins — when Route-A/Strata is active and proc has no fit row, show only cap (never draw '? fit'). */
export function fmtParams(p: {
  concurrency?: number | null; ctx_fit?: number | null; ctx_cap?: number | null;
  kv_dtype?: string | null; spec?: string | null;
}): string {
  const r: string[] = [];
  if (p.concurrency != null) r.push('nc ' + p.concurrency);
  if (p.ctx_fit != null || p.ctx_cap != null) {
    const a: string[] = [];
    if (p.ctx_fit != null) a.push('fit ' + fmtK(p.ctx_fit));
    if (p.ctx_cap != null) a.push('cap ' + fmtK(p.ctx_cap));
    r.push(a.join(' / '));
  }
  if (p.kv_dtype) r.push(String(p.kv_dtype));
  // 11-14: a numeric spec (Strata's --spec 4) must be named — a bare number would read as a concurrency lane;
  // NInfer's drafter name (dflash2) stays bare.
  if (p.spec) r.push(/^\d+$/.test(String(p.spec)) ? 'spec ' + p.spec : String(p.spec));
  return r.length ? r.join(' · ') : '—';
}
