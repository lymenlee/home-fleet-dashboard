import { useEffect, useRef, useState } from 'react';
import { T as TWrap } from '../i18n';
import { getJSON } from '../api';
import { GPU_TEMP_MAX, TCTL_MAX } from '../cards';
import { two } from '../format';

/*
 * Omen trend drill-down: 9 metrics × 4 ranges, threshold line + anomaly dots,
 * "jump to first breach", ←/→ to switch metric and 1–4 to switch range.
 * The UI behaviour is ported from the prototype. The data source is NOT.
 *
 * Data rule (internal task brief, "trend data"): the only source is
 *   GET /api/history?src=omen&metric=<m>&range=<r>&interval=5m
 * That endpoint is P1.5 and currently 404s. On 404 or any error we render an
 * explicit "time series not wired (P1.5)" placeholder. The prototype's sin/noise synthesis
 * is deliberately not ported, not even as a fallback, because a plausible-looking
 * fake curve on a monitoring screen is worse than a blank one.
 *
 * I also rejected using /api/all's `tctl_hist`/`load_hist` (real, ~90 × 1-min
 * samples) as a 1h fallback. Those arrays carry no timestamps (the 1-min spacing
 * would be inferred), and the brief names /api/history as the single trend
 * source. See DONE.md known gaps: it's a cheap follow-up if the project owner wants it.
 *
 * Assumptions about the not-yet-written endpoint (§4.5 only gives the URL):
 *   - metric keys: tctl, tccd2, temp1, nvme0, nvme1, gpu_temp, gpu_power, vram, load
 *     (§4.5 shows `metric=tctl`; the rest are my naming and must be aligned when
 *     P1.5 lands)
 *   - body: an array, or {points|data|samples|series|values: [...]}, where each
 *     item is [t, v] or {ts|t|time|bucket, v|value|avg}; t is epoch s/ms or an
 *     ISO/"YYYY-MM-DD HH:MM:SS" string. parseSeries() accepts all of these, so the
 *     backend author isn't forced into one shape before §4.5 is detailed.
 * Invalidated if: P1.5 fixes a schema. Then replace parseSeries with a strict parser.
 */

interface Metric { k: string; n: string; unit: string; thr: number | null; dec: number }
export const METRICS: Metric[] = [
  { k: 'tctl', n: '🌡️ Tctl（CPU 温度）', unit: '°C', thr: TCTL_MAX, dec: 1 },
  { k: 'tccd2', n: '🌡️ TCcd2', unit: '°C', thr: null, dec: 1 },
  { k: 'temp1', n: '🌡️ 主板 temp1', unit: '°C', thr: null, dec: 1 },
  { k: 'nvme0', n: '💾 NVMe 系统盘', unit: '°C', thr: null, dec: 1 },
  { k: 'nvme1', n: '💾 NVMe 数据盘', unit: '°C', thr: null, dec: 1 },
  { k: 'gpu_temp', n: '🎛 GPU 温度', unit: '°C', thr: GPU_TEMP_MAX, dec: 0 },
  { k: 'gpu_power', n: '⚡ GPU 功耗', unit: 'W', thr: null, dec: 0 },
  { k: 'vram', n: '🧩 VRAM 占用', unit: 'GB', thr: null, dec: 1 },
  { k: 'load', n: '⚙️ 负载均值', unit: '', thr: null, dec: 2 },
];
export const RANGES = ['1h', '6h', '24h', '7d'] as const;
type Range = typeof RANGES[number];

interface Pt { t: number; v: number }
type Load =
  | { s: 'loading' }
  | { s: 'na'; why: string }      // endpoint missing / failing → honest placeholder
  | { s: 'empty' }                // endpoint answers but has no points yet
  | { s: 'ok'; pts: Pt[] };

/*
 * 60s result cache (including failures), matching the backend's 60s TTL and the
 * §4.5 60s sampler. Without it, holding → would re-request on every keypress,
 * and while the endpoint 404s that's 9 pointless requests per metric sweep.
 */
const CACHE: Record<string, { at: number; v: Load }> = {};
const TTL = 60000;

function toMs(t: unknown): number {
  if (typeof t === 'number') return t < 1e12 ? t * 1000 : t;
  if (typeof t === 'string') {
    if (/^\d+(\.\d+)?$/.test(t)) return toMs(Number(t));
    return Date.parse(t.indexOf('T') < 0 ? t.replace(' ', 'T') : t);
  }
  return NaN;
}
export function parseSeries(j: unknown): Pt[] {
  let arr: unknown = j;
  if (j && typeof j === 'object' && !Array.isArray(j)) {
    const o = j as Record<string, unknown>;
    arr = o.points || o.data || o.samples || o.series || o.values;
  }
  if (!Array.isArray(arr)) return [];
  const out: Pt[] = [];
  for (const it of arr) {
    let t: unknown, v: unknown;
    if (Array.isArray(it)) { t = it[0]; v = it[1]; }
    else if (it && typeof it === 'object') {
      const o = it as Record<string, unknown>;
      t = o.ts !== undefined ? o.ts : o.t !== undefined ? o.t : o.time !== undefined ? o.time : o.bucket;
      v = o.v !== undefined ? o.v : o.value !== undefined ? o.value : o.avg;
    }
    const tm = toMs(t), vn = typeof v === 'string' ? parseFloat(v) : (v as number);
    if (isFinite(tm) && typeof vn === 'number' && isFinite(vn)) out.push({ t: tm, v: vn });
  }
  return out.sort((a, b) => a.t - b.t);
}

function useHistory(metric: string, range: Range): Load {
  const key = metric + '|' + range;
  const hit = CACHE[key];
  const [st, setSt] = useState<Load>(hit && Date.now() - hit.at < TTL ? hit.v : { s: 'loading' });
  useEffect(() => {
    const h = CACHE[key];
    if (h && Date.now() - h.at < TTL) { setSt(h.v); return; }
    let live = true;
    setSt({ s: 'loading' });
    const url = `/api/history?src=omen&metric=${encodeURIComponent(metric)}&range=${range}&interval=5m`;
    getJSON<unknown>(url, 15000).then(
      (j) => { const pts = parseSeries(j); return pts.length >= 2 ? { s: 'ok', pts } as Load : { s: 'empty' } as Load; },
      (e: Error & { status?: number }) => ({ s: 'na', why: e && e.status === 404 ? '端点 404' : (e && e.name === 'AbortError' ? '请求超时' : (e && e.message) || '请求失败') } as Load),
    ).then((v) => { CACHE[key] = { at: Date.now(), v }; if (live) setSt(v); });
    return () => { live = false; };
  }, [key, metric, range]);
  return st;
}

function fmtT(ms: number, spanSec: number): string {
  const d = new Date(ms);
  return spanSec >= 48 * 3600 ? `${d.getMonth() + 1}/${d.getDate()}` : `${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function Trend({ suspended }: { suspended: boolean }) {
  const [metric, setMetric] = useState('tctl');
  const [range, setRange] = useState<Range>('24h');
  const [view, setView] = useState<[number, number] | null>(null);
  const m = METRICS.filter((x) => x.k === metric)[0];
  const data = useHistory(metric, range);

  /*
   * Keyboard: ←/→ metric, 1–4 range. A document-level listener that exists only
   * while this component is mounted, i.e. only while the Omen panel is open,
   * which is the prototype's scoping rule ("trend shortcuts apply only to the Omen card") for free.
   * Ignored while the raw-JSON modal is up or focus is in a form control, so the
   * <select> keeps its native arrow behaviour.
   */
  const susp = useRef(suspended);
  susp.current = suspended;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (susp.current || e.altKey || e.ctrlKey || e.metaKey) return;
      const tg = e.target as HTMLElement | null;
      if (tg && /^(SELECT|INPUT|TEXTAREA)$/.test(tg.tagName)) return;
      const i = METRICS.map((x) => x.k).indexOf(metric);
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const d = e.key === 'ArrowRight' ? 1 : -1;
        setMetric(METRICS[(i + d + METRICS.length) % METRICS.length].k); setView(null);
        return;
      }
      const ri = ['1', '2', '3', '4'].indexOf(e.key);
      if (ri >= 0) { setRange(RANGES[ri]); setView(null); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [metric]);

  return (<TWrap>
    <section>
      <div className="st">趋势下钻</div>
      <div className="trow">
        <select value={metric} onChange={(e) => { setMetric(e.target.value); setView(null); }} aria-label="指标">
          {METRICS.map((x) => <option key={x.k} value={x.k}>{x.n}</option>)}
        </select>
        <span className={'badge' + (data.s === 'ok' ? ' real' : data.s === 'na' ? ' na' : '')}>
          {data.s === 'ok' ? '实测 · /api/history' : data.s === 'na' ? '未接入' : data.s === 'empty' ? '无样本' : '加载中'}
        </span>
        <div className="rbtns">
          {RANGES.map((r, i) => (
            <button key={r} className={r === range ? 'on' : ''} title={`快捷键 ${i + 1}`} onClick={() => { setRange(r); setView(null); }}>{r}</button>
          ))}
        </div>
      </div>
      {data.s === 'ok'
        ? <Chart m={m} pts={data.pts} view={view} setView={setView} />
        : <Placeholder data={data} metric={m} range={range} />}
    </section>
  </TWrap>);
}

function Placeholder({ data, metric, range }: { data: Load; metric: Metric; range: Range }) {
  return (
    <div className="chartwrap ph-box">
      <svg viewBox="0 0 640 240" aria-hidden="true">
        {[0, 1, 2, 3, 4].map((i) => <line key={i} x1="52" x2="626" y1={16 + i * 49.5} y2={16 + i * 49.5} className="grid" />)}
      </svg>
      <div className="ph-msg">
        {data.s === 'loading' ? <b>加载中…</b> : data.s === 'empty'
          ? <><b>暂无样本</b><span>/api/history 已响应，但 {metric.n} · {range} 尚无数据点</span></>
          : <><b>时序未接入（P1.5）</b>
              <span>{metric.n} · {range} — /api/history {data.s === 'na' ? data.why : ''}</span>
              <span className="dn">history 表与 60s 采样器上线后此处自动显示真实曲线；不渲染合成数据</span></>}
      </div>
    </div>
  );
}

/* ---------------- hand-written SVG chart (prototype technique, no chart lib) ---------------- */
const W = 640, H = 240, L = 52, R = 14, T = 16, B = 26, PW = W - L - R, PH = H - T - B;

function Chart({ m, pts, view, setView }: { m: Metric; pts: Pt[]; view: [number, number] | null; setView: (v: [number, number] | null) => void }) {
  const [hov, setHov] = useState<{ p: Pt; px: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const v0 = view ? view[0] : t0, v1 = view ? view[1] : t1;
  const span = Math.max(v1 - v0, 1);
  let vis = pts.filter((p) => p.t >= v0 && p.t <= v1);
  if (vis.length < 2) vis = pts;
  let lo = Infinity, hi = -Infinity;
  for (const p of vis) { if (p.v < lo) lo = p.v; if (p.v > hi) hi = p.v; }
  // Pull the threshold into frame only when the data comes near it (prototype behaviour).
  if (m.thr != null && m.thr > lo && m.thr < hi) { lo = Math.min(lo, m.thr - 1); hi = Math.max(hi, m.thr + 1); }
  if (hi - lo < 1e-9) hi = lo + 1;
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  const X = (t: number) => L + ((t - v0) / span) * PW;
  const Y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * PH;

  let d = '';
  for (const p of vis) d += (d ? 'L' : 'M') + X(p.t).toFixed(1) + ',' + Y(p.v).toFixed(1);
  const area = `${d} L${X(vis[vis.length - 1].t).toFixed(1)},${T + PH} L${X(vis[0].t).toFixed(1)},${T + PH} Z`;
  const anomVis = m.thr == null ? [] : vis.filter((p) => p.v > (m.thr as number));
  const anomAll = m.thr == null ? [] : pts.filter((p) => p.v > (m.thr as number));
  const spanSec = span / 1000;

  const jumpFirst = () => {
    const f = anomAll[0];
    if (!f) return;
    const half = Math.min((t1 - t0) * 0.25, 3 * 3600e3);
    setView([Math.max(t0, f.t - half), Math.min(t1, f.t + half)]);
  };
  const onMove = (e: React.MouseEvent) => {
    const r = svgRef.current && svgRef.current.getBoundingClientRect();
    if (!r) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    if (px < L || px > W - R) { setHov(null); return; }
    const t = v0 + ((px - L) / PW) * span;
    let best = vis[0], bd = Infinity;
    for (const p of vis) { const dd = Math.abs(p.t - t); if (dd < bd) { bd = dd; best = p; } }
    setHov({ p: best, px });
  };

  return (<TWrap>
    <>
      <div className="chartwrap">
        <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} onMouseMove={onMove} onMouseLeave={() => setHov(null)}>
          <defs>
            <linearGradient id="tg" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#38BDF8" stopOpacity=".14" />
              <stop offset="1" stopColor="#38BDF8" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 1, 2, 3, 4].map((i) => {
            const v = lo + ((hi - lo) * i) / 4, y = Y(v);
            return <g key={'y' + i}><line x1={L} y1={y} x2={W - R} y2={y} className="grid" />
              <text x={L - 8} y={y + 4} textAnchor="end" className="ax">{v.toFixed(m.dec > 0 ? 1 : 0)}</text></g>;
          })}
          {[0, 1, 2, 3, 4].map((i) => {
            const t = v0 + (span * i) / 4;
            return <text key={'x' + i} x={X(t)} y={H - 8} textAnchor="middle" className="ax">{fmtT(t, spanSec)}</text>;
          })}
          <path d={area} fill="url(#tg)" />
          <path d={d} fill="none" stroke="#38BDF8" strokeWidth="1.6" strokeLinejoin="round" />
          {m.thr != null && m.thr >= lo && m.thr <= hi ? <g>
            <line x1={L} y1={Y(m.thr)} x2={W - R} y2={Y(m.thr)} stroke="#F87171" strokeWidth="1.2" strokeDasharray="6 5" />
            <text x={W - R - 4} y={Y(m.thr) - 6} textAnchor="end" className="ax thr">阈值 {m.thr}{m.unit}</text>
          </g> : null}
          {anomVis.map((p, i) => <circle key={i} cx={X(p.t)} cy={Y(p.v)} r="3.2" fill="#FF0000" />)}
          {anomVis.length ? <circle cx={X(anomVis[0].t)} cy={Y(anomVis[0].v)} r="7" fill="none" stroke="#FF0000" strokeWidth="1.4" /> : null}
          {hov ? <g>
            <line x1={X(hov.p.t)} x2={X(hov.p.t)} y1={T} y2={T + PH} stroke="#8B98A9" strokeDasharray="3 3" />
            <circle cx={X(hov.p.t)} cy={Y(hov.p.v)} r="3.6" fill="#E6EDF3" />
          </g> : null}
        </svg>
        {hov ? <div className="readout" style={{ left: Math.min((hov.px / W) * 100, 72) + '%', top: Math.max((Y(hov.p.v) / H) * 100 - 14, 2) + '%' }}>
          {hov.p.v.toFixed(m.dec)}{m.unit} · {fmtT(hov.p.t, spanSec)}
        </div> : null}
      </div>
      <div className="abar">
        {anomAll.length ? <>
          <span className="err">● {anomAll.length} 次越限（{m.thr}{m.unit}）</span>
          <button onClick={jumpFirst}>跳到首次越限 →</button>
          {view ? <button className="rst" onClick={() => setView(null)}>⟲ 全览</button> : null}
        </> : <span>{m.thr == null ? '本指标无告警阈值' : '当前范围内无越限'}</span>}
      </div>
    </>
  </TWrap>);
}
