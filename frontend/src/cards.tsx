import type { ReactNode } from 'react';
import type {
  Alienware, CardId, Claude, Codex, CronJob, Disk, Dot, Gpu, Hermes, Nas, NInfer, Omen,
  QuotaWindow, Printer, Qwen359b, Snapshot, TodoItem, Todoist,
} from './types';
import {
  asList, diskAt, diskEnds, diskLevel, diskTxt, downReason, netList, num, or,
  modelDisplay, pct, shortUptime, tok, vram, fmtParams, fmtK,
} from './format';

/*
 * Card catalogue: a declarative port of the prototype's CARDS array.
 *
 * Each card is a set of pure functions over the snapshot. Card.tsx renders the
 * three layers (name+dot → core → 2–3 subs), DetailPanel.tsx renders fields/
 * disks/list, and the hover tip uses `tip`. Keeping the data → text mapping in
 * one table means the card, the tip and the panel can't disagree, and
 * /wall and / share it verbatim (spec: L2 = L1 + interaction).
 *
 * Considered and rejected: one bespoke React component per device. That reads
 * nicer for the first card, but it scatters the offline/threshold logic across
 * 12 files, and the prototype (the approved baseline) is already table-shaped.
 *
 * Changes from the prototype:
 *   - Every value the prototype hard-coded ("12% (416G/3.6T)", "tailnet 2 days",
 *     "active", "ok", "full", "1 device offline") is now derived from the data.
 *     Hard-coded values are fine in a frozen demo but lie on a live dashboard.
 *   - Disks are looked up by mount target (see format.ts diskBy).
 *   - Offline handling covers every card, not just `dev` cards, because any
 *     collector can return {status:"unreachable"}.
 * Values are React nodes, not HTML strings, so nothing from the backend can
 * inject markup (§4.4: minimal attack surface). The prototype needed esc().
 */

export type Zone = 'hw' | 'sw' | 'task';
/*
 * Field width rule (prototype "long values get the full-width tier"): half-width is for short scalars
 * (temps, counts). Anything that can exceed ~14 chars (uptime strings, multi-part
 * "a · b · c" values, URLs, NIC lists) is marked wide, so values never break
 * mid-token in the 480px panel. Verified on live data at 1920×1080.
 */
export type Field = [label: string, value: ReactNode, wide?: boolean];
export interface ListRow { k: string; left: ReactNode; right: ReactNode; dim?: boolean }

export interface CardDef {
  id: CardId;
  zone: Zone;
  title: string;
  /** Dynamic header override (engine card follows Hermes main engine, §2.8). */
  titleOf?: (s: Snapshot) => string;
  size?: 'big' | 'small';
  dot: (s: Snapshot) => Dot;
  core: (s: Snapshot) => { v: ReactNode; unit?: ReactNode };
  subs: (s: Snapshot) => ReactNode[];
  tip: (s: Snapshot) => string;
  fields: (s: Snapshot) => Field[];
  disks?: (s: Snapshot) => Disk[] | undefined;
  list?: (s: Snapshot) => ListRow[];
  listTitle?: string;
  /* source object used for offline detection + raw JSON */
  src: (s: Snapshot) => unknown;
}

/*
 * Board bands, top to bottom (§4.1 four-row layout, the project owner 11-02). A band is a visual
 * row; a zone is a colour/semantic group. They used to be 1:1 except that hw
 * wrapped big+small cards in one box. The hw zone now straddles sw: big cards in
 * row 1, small cards in row 3, and the lower band has no label because repeating
 * "Hardware" there would read as a fourth zone.
 *
 * `size` picks the zone's cards by CardDef.size, so CARDS keeps its catalogue
 * order and zone colouring needs no changes.
 *
 * Considered and rejected: keeping one hw zone and pulling sw into the middle
 * with flex `order`. <section> can't interleave with its own children, so it
 * would need display:contents (Ch65, the TV is Ch56).
 * Invalidated if: a third card size appears in a zone (it would match no band
 * and silently vanish), or a zone needs to span a row on its own again.
 */
export interface Band { key: string; z: Zone; label?: string; size?: 'big' | 'small' }
export const BANDS: Band[] = [
  { key: 'hw-big', z: 'hw', label: '硬件', size: 'big' },
  { key: 'sw', z: 'sw', label: '软件' },
  { key: 'hw-small', z: 'hw', size: 'small' },
  { key: 'task', z: 'task', label: '任务' },
];

/* Thresholds from §4.1 "highlight outliers (Tctl>85°C, disk>90%, NRestarts>0)". GPU 85 follows the prototype chart threshold. */
export const TCTL_MAX = 85;
export const GPU_TEMP_MAX = 85;

const Hl = ({ lv, children }: { lv: '' | 'hot' | 'crit'; children: ReactNode }) =>
  <b className={lv ? 'hl-' + lv : undefined}>{children}</b>;
const UpDn = ({ s }: { s: string }) => <span className={s === 'up' ? 'up' : 'dn'}>{s}</span>;

function NetRow({ net }: { net: Record<string, string> | undefined }) {
  const l = netList(net);
  if (!l.length) return <>—</>;
  return <>{l.map(([k, v], i) => <span key={k}>{i ? ' · ' : ''}{k} <UpDn s={v} /></span>)}</>;
}

function worstDisk(disks: Disk[] | undefined): number {
  return (disks || []).reduce((m, d) => Math.max(m, pct(d.pct) || 0), 0);
}

/* ------------------------------ hardware ------------------------------ */

const omen = (s: Snapshot): Omen => s.omen || {};
const aw = (s: Snapshot): Alienware => s.alienware || {};
const nas = (s: Snapshot): Nas => s.nas || {};
const codex = (s: Snapshot): Codex => s.codex || {};
const prn = (s: Snapshot): Printer => s.printer || {};

/* Codex quota thresholds (§2.4, the project owner 11-02: hitting the wall changes the colour): ≥60% amber / ≥95% red.
 * Hl has only two tiers, hot/crit — hot=amber, crit=red; the two windows are judged independently. */
export const QUOTA_WARN = 60;
export const QUOTA_CRIT = 95;
/* Hermes card amber threshold (§2.7, the project owner 11-03): warn only when the service started ≥3 times within 24h.
 * NRestarts is cumulative and never decays (one intentional restart stays yellow forever) → moved to 24h-window semantics. (The 9B card was retired 11-03; this constant is now used only by hermes.) */
export const STARTS_24H_WARN = 3;
function quotaLevel(w: QuotaWindow | null | undefined): '' | 'hot' | 'crit' {
  const p = w && w.used_percent;
  if (p === null || p === undefined) return '';
  return p >= QUOTA_CRIT ? 'crit' : p >= QUOTA_WARN ? 'hot' : '';
}
/* epoch seconds → local MM-DD HH:MM (ES5-safe, same format as the TV's Ch56) */
function fmtEpoch(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts * 1000);
  const p = (n: number) => (n < 10 ? '0' + n : '' + n);
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* Speed dual windows (11-02, the original call: option b + no fabrication + the big core figure yields to speed):
 * status belongs to the border colour/dot; the big core figure = speed (11-03: engine card = 1m mean; 11-14 Strata
 * switched to 1m total throughput — once /metrics gained wall-clock timestamps, the premise "logs have no timestamps so a 1m figure can't be fabricated" disappeared); the subs line = 1h mean reference.
 * An empty window renders idle with reduced visual weight: dimmed digits, labelled idle — never glaring, never red; idle is not an anomaly.
 * Idle also darkens the elite frame (Card.tsx .idle class, CSS .card.elite.idle), legible from a distance. */
type SpeedWin = { tps?: number | null; req_done?: number; note?: string; tps_1h?: number | null; req_1h?: number; per_req_1h?: number | null; busy?: boolean; phase?: string | null } | null | undefined;
function speedTps(w: SpeedWin): number | null {
  return w && typeof w.tps === 'number' ? w.tps : null;
}
/* 11-03: after the main figure moved to the 1m mean, this line became the 1h mean reference (consumes the h window);
 * 11-14 Strata: 1h total throughput + per-request average (they diverge only under concurrency; the project owner questioned the accounting) */
function speedLine(h: SpeedWin, strata: boolean) {
  if (strata) {
    const a = h && typeof h.tps_1h === 'number' ? h.tps_1h : null;
    const pr = h && typeof h.per_req_1h === 'number' ? h.per_req_1h : null;
    if (a !== null || pr !== null) {
      return <>⚡ 1h 总吞吐 <b>{or(a, '—')} tok/s</b>（单请求均 {or(pr, '—')} · {or(h && h.req_1h, 0)} req）</>;
    }
    return <>⚡ 1h 总吞吐 <b style={{ opacity: 0.45 }}>空闲</b>（0 req）</>;
  }
  const a = speedTps(h);
  if (a !== null) {
    return <>⚡ 1h 均 <b>{a} tok/s</b>（{or(h && h.req_done, '—')} req）</>;
  }
  return <>⚡ 1h 均 <b style={{ opacity: 0.45 }}>空闲</b>（0 req）</>;
}

/* 11-03: engine idle = online and no requests completed within the 1m window (Strata follows the same rule since 11-14; the old "Strata = no activity in the session window"
 * was unified once /metrics gained timestamps).
 * Idle darkens the elite frame (Card.tsx → .idle class); idle is not an anomaly, dot/error-state semantics unchanged. */
export function engineIdle(s: Snapshot, id: CardId): boolean {
  if (id === 'ninfer') {
    const e = activeEngine(s), n = s.ninfer || ({} as NInfer);
    if (!engineUp(s, e.kind)) return false;
    const w = e.kind === 'strata' ? n.speed_strata : e.kind === 'routea' ? n.speed_routea_1m : n.speed_1m;
    // 11-19: empty tps but busy (long in-flight request) ≠ idle — the card no longer dims while the GPU is fully loaded.
    return !(w && (typeof w.tps === 'number' || (w as SpeedWin)?.busy));
  }
  if (id === 'qwen35_9b') {
    const b = s.qwen35_9b || ({} as Qwen359b);
    if (b.status !== 'ok') return false;
    return !(b.speed_1m && typeof b.speed_1m.tps === 'number');
  }
  return false;
}

export const CARDS: CardDef[] = [
  {
    id: 'omen', zone: 'hw', title: 'Omen 30L', size: 'big', src: (s) => s.omen,
    dot: (s) => {
      const o = omen(s);
      const hot = or(o.temps && o.temps.Tctl, 0) > TCTL_MAX || or(o.gpu && o.gpu.temp, 0) > GPU_TEMP_MAX
        || worstDisk(o.disks) > 90;
      return hot ? 'warn' : 'ok';
    },
    core: (s) => {
      const t = omen(s).temps;
      const v = t && t.Tctl;
      return { v: <Hl lv={or(v, 0) > TCTL_MAX ? 'crit' : ''}>{num(v, 1)}</Hl>, unit: '°C Tctl' };
    },
    subs: (s) => {
      const o = omen(s), g = o.gpu || {}, root = diskAt(o.disks, '/'), nv = o.nvme || [];
      return [
        <>🎛 3090 <b>{num(g.temp, 0, '°C')} · {num(g.util, 0, '%')} · {num(g.power, 0, 'W')}</b></>,
        <>⚙️ load <b>{or(o.load && o.load[0], '—')}</b> · 🧠 RAM {or(o.ram && o.ram[1], '—')} / {or(o.ram && o.ram[0], '—')}</>,
        <>💾 磁盘 / <Hl lv={diskLevel(pct(root && root.pct))}>{or(root && root.pct, '—')}</Hl>（{or(root && root.used, '?')}/{or(root && root.size, '?')}）</>,
        <>🌡️ NVMe 系统 <b>{num(nv[0] && nv[0].c, 1, '°C')}</b> · 数据 {num(nv[1] && nv[1].c, 1, '°C')}</>,
      ];
    },
    tip: (s) => {
      const o = omen(s);
      return `🌡️ ${num(o.temps && o.temps.Tctl, 1, '°C')} · ⚡ ${num(o.gpu && o.gpu.power, 0, 'W')} · ⚙️ ${or(o.load && o.load[0], '—')} · 点按打开详情`;
    },
    fields: (s) => {
      const o = omen(s), g = o.gpu || {}, nv = o.nvme || [], t = o.temps || {};
      return [
        ['⏱️ uptime', or(o.uptime, '—'), true],
        ['⚙️ load (1/5/15m)', (o.load || []).join(' / ') || '—', true],
        ['🧠 内存（用/总）', `${or(o.ram && o.ram[1], '—')} / ${or(o.ram && o.ram[0], '—')}`],
        ['🌡️ Tctl', num(t.Tctl, 1, '°C')],
        ['🌡️ TCcd2', num(t.Tccd2, 1, '°C')],
        ['🌡️ 主板 temp1', num(t.temp1, 1, '°C')],
        ['💾 NVMe 系统盘', num(nv[0] && nv[0].c, 1, '°C')],
        ['💾 NVMe 数据盘', num(nv[1] && nv[1].c, 1, '°C')],
        ['🎛 GPU 温度/占用', `${num(g.temp, 0, '°C')} · ${num(g.util, 0, '%')}`],
        ['⚡ GPU 功耗', num(g.power, 1, ' W')],
        ['🧩 VRAM', vram(g)],
        ['🔧 驱动', or(g.driver, '—')],
        ['📶 网卡', <NetRow net={o.net} />, true],
      ];
    },
    disks: (s) => omen(s).disks,
  },
  {
    id: 'alienware', zone: 'hw', title: 'Alienware laptop', size: 'big', src: (s) => s.alienware,
    dot: (s) => (worstDisk(aw(s).disks) > 90 ? 'warn' : 'ok'),
    /* 11-03 "online" carries no information (the dot already shows online) → main figure = system disk usage (same semantics as the NAS card's main-volume %; dot=worstDisk>90, main figure and dot share one metric) */
    core: (s) => {
      const a = aw(s), root = diskAt(a.disks, '/');
      return { v: <Hl lv={diskLevel(pct(root && root.pct))}>{or(root && root.pct, '—')}</Hl>,
               unit: `系统盘 ${or(root && root.used, '?')}/${or(root && root.size, '?')} · up ${shortUptime(a.uptime)}` };
    },
    subs: (s) => {
      const a = aw(s), g = a.gpu || {}, b = a.batt || {};
      const big = diskEnds(a.disks, 'bigdata'), win = diskBy2(a.disks);
      return [
        <>🎛 3070L <b>{num(g.temp, 0, '°C')} · {num(g.power, 1, 'W')}</b> · 🌡️ CPU {num(a.cpu_temp, 0, '°C')}</>,
        <>💾 bigdata {or(big && big.size, '?')} <b>{or(big && big.pct, '—')}</b> · win-data {or(win && win.size, '?')} {or(win && win.pct, '—')}</>,
        <>🔋 电池 <b>{or(b.cap, '—')}% {or(b.status, '')}</b> · ⚙️ {or(a.load && a.load[0], '—')}</>,
        <>🧠 RAM {or(a.mem && a.mem[1], '—')} / {or(a.mem && a.mem[0], '—')}</>,
      ];
    },
    tip: (s) => {
      const a = aw(s), root = diskAt(a.disks, '/');
      return `🎛 ${num(a.gpu && a.gpu.temp, 0, '°C')} · 💾 系统盘 ${or(root && root.pct, '—')} · 🔋 ${or(a.batt && a.batt.cap, '—')}%`;
    },
    fields: (s) => {
      const a = aw(s), g = a.gpu || {}, b = a.batt || {};
      return [
        ['⏱️ uptime', or(a.uptime, '—'), true],
        ['⚙️ load', (a.load || []).join(' / ') || '—'],
        ['🎛 3070L', `${num(g.temp, 0, '°C')} · ${num(g.util, 0, '%')} · ${num(g.power, 1, 'W')}`, true],
        ['🧩 VRAM', vram(g)],
        ['🌡️ CPU / NVMe', `${num(a.cpu_temp, 0, '°C')} / ${num(a.nvme_temp, 1, '°C')}`],
        ['🌀 风扇 CPU/GPU', `${num(a.fan_cpu, 0)} / ${num(a.fan_gpu, 0)} RPM`],
        ['🧠 内存（用/总）', `${or(a.mem && a.mem[1], '—')} / ${or(a.mem && a.mem[0], '—')}`],
        ['🔋 电池', `${or(b.cap, '—')}% · ${or(b.status, '—')} · ${or(b.health, '—')}`, true],
        ['💾 系统盘 /', diskTxt(diskAt(a.disks, '/'))],
        ['💾 bigdata', diskTxt(diskEnds(a.disks, 'bigdata'))],
        ['💾 win-data', diskTxt(diskBy2(a.disks))],
        ['📶 网卡', <NetRow net={a.net} />, true],
      ];
    },
    disks: (s) => aw(s).disks,
  },
  {
    id: 'nas', zone: 'hw', title: 'Asustor NAS', size: 'small', src: (s) => s.nas,
    dot: (s) => {
      const n = nas(s);
      const vol = (n.volumes || [])[0];
      return (vol && vol.state && vol.state !== 'healthy') || worstDisk(n.disks) > 90 ? 'warn' : 'ok';
    },
    core: (s) => {
      const v = diskAt(nas(s).disks, '/volume1');
      return { v: <Hl lv={diskLevel(pct(v && v.pct))}>{or(v && v.pct, '—')}</Hl>, unit: `主卷 ${or(v && v.used, '?')}/${or(v && v.size, '?')}` };
    },
    subs: (s) => {
      const n = nas(s), u1 = diskEnds(n.disks, 'USB2-1'), u4 = diskEnds(n.disks, 'USB2-4');
      const vol = (n.volumes || [])[0];
      return [
        <>🌡️ CPU <b>{num(n.cpu_temp, 1, '°C')}</b> · ⚙️ {or(n.load && n.load[0], '—')}</>,
        <>💾 USB2-1 <Hl lv={diskLevel(pct(u1 && u1.pct))}>{or(u1 && u1.pct, '—')}</Hl> · USB2-4 <Hl lv={diskLevel(pct(u4 && u4.pct))}>{or(u4 && u4.pct, '—')}</Hl></>,
        <>⏱️ up {shortUptime(n.uptime)} · ✅ <span className={vol && vol.state !== 'healthy' ? 'hl-hot' : undefined}>{or(vol && vol.state, '—')}</span></>,
      ];
    },
    tip: (s) => {
      const n = nas(s), v = diskAt(n.disks, '/volume1');
      return `💾 主卷 ${or(v && v.pct, '—')} · 🌡️ ${num(n.cpu_temp, 1, '°C')}`;
    },
    fields: (s) => {
      const n = nas(s), vol = (n.volumes || [])[0] || {};
      return [
        ['⏱️ uptime', shortUptime(n.uptime)],
        ['⚙️ load', (n.load || []).join(' / ') || '—'],
        ['🌡️ CPU 温度', num(n.cpu_temp, 1, '°C')],
        ['🧠 内存（用/总）', `${or(n.mem && n.mem[1], '—')} / ${or(n.mem && n.mem[0], '—')}`],
        ['✅ 卷状态', `${or(vol.name, '—')} · ${or(vol.state, '—')} · ${or(vol.level, '')} ${or(vol.fstype, '')}`, true],
        ['💾 卷容量', `${or(vol.used, '?')} / ${or(vol.cap, '?')}`],
        ['💾 主卷 /volume1', diskTxt(diskAt(n.disks, '/volume1'))],
        ['💾 USB2-1', diskTxt(diskEnds(n.disks, 'USB2-1'))],
        ['💾 USB2-4', diskTxt(diskEnds(n.disks, 'USB2-4'))],
        ['📶 网卡', <NetRow net={n.net} />, true],
        ['🕒 卷状态采样', or(n.volumes_ts, '—'), true],
      ];
    },
    disks: (s) => nas(s).disks,
  },
  {
    id: 'codex', zone: 'hw', title: 'ChatGPT 额度', size: 'small', src: (s) => s.codex,
    /* Wall-hit metric (§2.4): non-empty reached / offline → red; any window ≥60% → amber. */
    dot: (s) => {
      const c = codex(s);
      if (c.up === false) return 'off';
      if (c.reached) return 'off';
      return quotaLevel(c.primary) === '' && quotaLevel(c.secondary) === '' ? 'ok' : 'warn';
    },
    core: (s) => {
      const c = codex(s);
      return { v: <Hl lv={quotaLevel(c.primary)}>{num(c.primary && c.primary.used_percent, 0, '%')}</Hl>, unit: '5h 窗已用' };
    },
    subs: (s) => {
      const c = codex(s);
      const g = c.gpt_usage || {};
      return [
        <>📈 周窗 <Hl lv={quotaLevel(c.secondary)}>{num(c.secondary && c.secondary.used_percent, 0, '%')}</Hl> · {c.plan || '—'}</>,
        <>⏱️ 重置 <b>{fmtEpoch(c.primary && c.primary.resets_at)}</b> · 周 {fmtEpoch(c.secondary && c.secondary.resets_at)}</>,
        <>📦 GPT 近7d <b>{tok(g.tokens_7d)}</b> · 5h {tok(g.tokens_5h)}</>,
      ];
    },
    tip: (s) => {
      const c = codex(s);
      const g = c.gpt_usage || {};
      return `⏱️ 5h ${num(c.primary && c.primary.used_percent, 0, '%')} · 周 ${num(c.secondary && c.secondary.used_percent, 0, '%')} · ${c.plan || '?'} · 📦 GPT 7d ${tok(g.tokens_7d)}`;
    },
    fields: (s) => {
      const c = codex(s);
      const g = c.gpt_usage || {};
      return [
        ['📋 订阅', c.plan || '—'],
        ['⏱️ 5h 窗已用', <Hl lv={quotaLevel(c.primary)}>{num(c.primary && c.primary.used_percent, 0, '%')}</Hl>],
        ['📈 周窗已用', <Hl lv={quotaLevel(c.secondary)}>{num(c.secondary && c.secondary.used_percent, 0, '%')}</Hl>],
        ['🕒 5h 窗重置', fmtEpoch(c.primary && c.primary.resets_at)],
        ['🕒 周窗重置', fmtEpoch(c.secondary && c.secondary.resets_at)],
        ['🧾 额度快照时间', `${or(c.snap_ts, '—')}（龄 ${or(c.age_min, '—')} 分钟）`, true],
        ['🚧 触牆状态', c.reached ? <span className="hl-crit">{c.reached}</span> : '未触牆', true],
        ['💳 额外积分', c.has_credits ? '有' : '无', true],
        ['📦 GPT 用量 近7d', `本机 ${tok(g.local_7d)} + 远端 ${tok(g.remote_7d)} = ${tok(g.tokens_7d)}`, true],
        ['⏰ GPT 用量 近5h', `${tok(g.tokens_5h)}`, true],
        ['📅 GPT 最后', `${g.last_local ? fmtEpoch(g.last_local) : '—'} · 远端 ${g.last_remote ? fmtEpoch(g.last_remote) : '—'}`, true],
        ['⚙️ GPT 口径', 'state.db session_model_usage（in+out，5h/7d 重叠）· 远端 SSH 30s 缓存'],
      ];
    },
  },
  {
    id: 'printer', zone: 'hw', title: 'HP ENVY 4520', size: 'small', src: (s) => s.printer,
    /* idle/printing are normal working states; disabled/stopped/unknown deserve amber. */
    dot: (s) => (['idle', 'printing'].indexOf(or(prn(s).state, '')) >= 0 ? 'ok' : 'warn'),
    core: (s) => ({ v: <b>{or(prn(s).state, '—')}</b>, unit: 'CUPS 队列' }),
    subs: (s) => {
      const p = prn(s);
      return [<>📶 {or(p.ip, '—')} · 🖨️ cups {or(p.cups, '—')}</>, <>📦 排队作业 <b>{or(p.jobs, '—')}</b></>];
    },
    tip: (s) => `🖨️ ${or(prn(s).state, '—')} · 📦 ${or(prn(s).jobs, '—')} 作业`,
    fields: (s) => {
      const p = prn(s);
      return [
        ['📍 IP', or(p.ip, '—')],
        ['🖨️ CUPS 服务', or(p.cups, '—')],
        ['📥 队列状态', or(p.state, '—')],
        ['📦 排队作业', or(p.jobs, '—')],
        ['⏱️ 状态自', or(p.since, '—'), true],
      ];
    },
  },
  {
    /* Claude Pro quota (replaced the retired Tailscale card on 11-02): window layout is isomorphic with the Codex quota card (§2.13). */
    id: 'claude', zone: 'hw', title: 'Claude 额度', size: 'small', src: (s) => s.claude,
    dot: (s) => {
      const c = s.claude || ({} as Claude);
      if (c.up === false) return 'off';
      const lv = [c.five_hour, c.seven_day, c.seven_day_sonnet, c.seven_day_opus].map(quotaLevel);
      if (lv.indexOf('crit') >= 0) return 'off';
      return lv.indexOf('hot') >= 0 ? 'warn' : 'ok';
    },
    core: (s) => {
      const c = s.claude || ({} as Claude);
      return { v: <Hl lv={quotaLevel(c.five_hour)}>{num(c.five_hour && c.five_hour.used_percent, 0, '%')}</Hl>, unit: '5h 窗已用' };
    },
    subs: (s) => {
      const c = s.claude || ({} as Claude);
      return [
        <>📈 周窗 <Hl lv={quotaLevel(c.seven_day)}>{num(c.seven_day && c.seven_day.used_percent, 0, '%')}</Hl> · {(c.plan || '?').toUpperCase()}</>,
        <>⏱️ 重置 <b>{fmtEpoch(c.five_hour && c.five_hour.resets_at)}</b> · 周 {fmtEpoch(c.seven_day && c.seven_day.resets_at)}</>,
        c.stale ? <>⚠️ <span className="hl-hot">{c.stale}</span></> : <>🧾 {or(c.snap_ts, '—')}</>,
      ];
    },
    tip: (s) => {
      const c = s.claude || ({} as Claude);
      return `⏱️ 5h ${num(c.five_hour && c.five_hour.used_percent, 0, '%')} · 周 ${num(c.seven_day && c.seven_day.used_percent, 0, '%')} · ${(c.plan || '?').toUpperCase()}`;
    },
    fields: (s) => {
      const c = s.claude || ({} as Claude);
      const row = (label: string, w: QuotaWindow | null | undefined): Field =>
        [label, w ? <>已用 <Hl lv={quotaLevel(w)}>{num(w.used_percent, 0, '%')}</Hl> · 重置 {fmtEpoch(w.resets_at)}</> : '—', true];
      return [
        ['📋 订阅', (c.plan || '—').toUpperCase()],
        row('⏱️ 5h 窗', c.five_hour),
        row('📈 7d 全模型', c.seven_day),
        row('🌸 7d Sonnet', c.seven_day_sonnet),
        row('🟣 7d Opus', c.seven_day_opus),
        ['💳 额外用量', c.extra_enabled ? '已开通' : '未开通', true],
        ['🧾 快照时间', `${or(c.snap_ts, '—')}`, true],
        ['⚠️ 陈旧标记', c.stale ? <span className="hl-hot">{c.stale}</span> : '无', true],
      ];
    },
  },

  /* ------------------------------ software ------------------------------ */
  {
    id: 'hermes', zone: 'sw', title: 'Hermes', src: (s) => s.hermes,
    dot: (s) => {
      const g = (s.hermes || ({} as Hermes)).gateway || {};
      /* 11-03 the original call: amber watches restart count in the 24h window (≥3); the NRestarts cumulative value is demoted to reference (§2.7) */
      return g.state === 'active' ? (or(g.starts_24h, 0) >= STARTS_24H_WARN ? 'warn' : 'ok') : 'off';
    },
    core: (s) => ({ v: <b>{or(s.hermes && s.hermes.gateway && s.hermes.gateway.state, '—')}</b>, unit: 'gateway' }),
    subs: (s) => {
      const h = s.hermes || ({} as Hermes), g = h.gateway || {}, se = h.sessions || {};
      return [
        <>🧠 模型 <b>{or(h.model, '—')}</b> @ {portOf(h.model_base)}</>,
        <>💬 会话 {or(se.total, '—')} 总 / 24h 活跃 {or(se.active24h, '—')}</>,
        <>🔄 24h×<Hl lv={or(g.starts_24h, 0) >= STARTS_24H_WARN ? 'hot' : ''}>{or(g.starts_24h, 0)}</Hl> · NRestarts {or(g.restarts, '—')} · PID {or(g.pid, '—')}</>,
      ];
    },
    tip: (s) => `📡 gateway ${or(s.hermes && s.hermes.gateway && s.hermes.gateway.state, '—')} · 🧠 ${or(s.hermes && s.hermes.model, '—')}`,
    fields: (s) => {
      const h = s.hermes || ({} as Hermes), g = h.gateway || {}, se = h.sessions || {};
      return [
        ['📡 gateway', or(g.state, '—')],
        ['🔄 重启 24h/累计 · PID', `${or(g.starts_24h, 0)} / ${or(g.restarts, '—')} · ${or(g.pid, '—')}`],
        ['⏱️ 启动于', or(g.since, '—'), true],
        ['🏷️ 版本', or(h.version, '—'), true],
        ['💬 会话', `总 ${or(se.total, '—')} · 24h 活跃 ${or(se.active24h, '—')} · 最近 ${or(se.last_activity, '—')}`, true],
        ['🧠 主模型', or(h.model, '—')],
        ['🌐 base_url', or(h.model_base, '—'), true],
        ['🔁 fallback', (h.fallback || []).join(' → ') || '—', true],
      ];
    },
  },
  {
    /* Dynamic engine card (§2.8, 11-02): slot id stays 'ninfer' (historical data-card contract);
       title/data drift with Hermes's main engine (Strata/NInfer/llama.cpp), tagged "external" when not main. */
    id: 'ninfer', zone: 'sw', title: 'NInfer · 3090', src: (s) => s.ninfer,
    titleOf: (s) => { const e = activeEngine(s), m = engineModelName(s); return `${m === '—' ? ENGINE_LABEL[e.kind] : m} · 3090${e.main ? '' : ' · 非主'}`; },
    dot: (s) => { const e = activeEngine(s); return engineUp(s, e.kind) ? 'ok' : 'off'; },
    core: (s) => {
      /* 11-03 the original call: big core figure = 1m mean (Strata=session window, Route-A=8124 1m, never fabricate 1m); an empty 1m window = dimmed idle (never falls back to 1h) */
      const e = activeEngine(s), n = s.ninfer || ({} as NInfer);
      const t = speedTps(e.kind === 'strata' ? n.speed_strata : e.kind === 'routea' ? n.speed_routea_1m : n.speed_1m);
      const port = e.kind === 'strata' ? '8080' : e.kind === 'routea' ? '8124' : '8090';
      const model = engineModelName(s);
      return { v: t !== null ? <b>{t}</b> : <b style={{ opacity: 0.45 }}>空闲</b>, unit: `tok/s · ${port} · ${model}` };
    },
    subs: (s) => {
      const e = activeEngine(s), n = s.ninfer || ({} as NInfer), g = n.gpu || {};
      /* 11-27 (§2.8 KPI expansion): Strata busy → the first line becomes the live row "⚡ current X tok/s · N lanes"
         (inst = sum of decoding-slot rates, whole-machine concurrency metric); the 1h mean is demoted to a parenthetical reference; idle keeps the old line. */
      const st = n.speed_strata;
      /* The slots block occasionally lags and stays empty (observed busy=True while slots idle) → when inst is empty, fall back to live.tok_s to show the live rate */
      const cur = st && typeof st.inst === 'number' ? st.inst : (st && typeof st.tok_s === 'number' ? st.tok_s : null);
      const liveRow = e.kind === 'strata' && st && st.busy && cur !== null
        ? <>⚡ 当前 <b>{cur} tok/s</b> · {or(st.running, 1)} 路（1h 均 {or(st.tps_1h, '—')}）</>
        : speedLine(e.kind === 'strata' ? st : e.kind === 'routea' ? n.speed_routea_1h : n.speed_1h, e.kind === 'strata');
      return [
        liveRow,
        <>🎛 启动 {fmtParams(n)}</>,
        <>⏱️ 引擎 {or(n.engine_uptime, '—')}</>,
        <>🧩 VRAM {vram(g)} · ⚡ {num(g.power, 0, 'W')}</>,
        <>🔧 <b>{or(n.task, '待命')}</b></>,
      ];
    },
    tip: (s) => {
      const e = activeEngine(s), n = s.ninfer || ({} as NInfer);
      const w = e.kind === 'strata' ? n.speed_strata
        : e.kind === 'routea' ? (n.speed_routea_1m && typeof n.speed_routea_1m.tps === 'number' ? n.speed_routea_1m : n.speed_routea_1h)
        : (n.speed_1m && typeof n.speed_1m.tps === 'number' ? n.speed_1m : n.speed_1h);
      const port = e.kind === 'strata' ? '8080' : e.kind === 'routea' ? '8124' : '8090';
      const st = e.kind === 'strata' ? or(n.h80 && n.h80.status, 'down')
        : e.kind === 'routea' ? or(n.h124 && n.h124.status, 'down')
        : or(n.h90 && n.h90.status, 'down');
      return `⚡ ${or(speedTps(w), '—')} tok/s · ${port} ${st} · ${engineModelName(s)} · 🔄 ${or(n.task, '待命')}`;
    },
    fields: (s) => {
      const e = activeEngine(s), n = s.ninfer || ({} as NInfer), g = n.gpu || {};
      const winRow = (w: SpeedWin) => (w && typeof w.tps === 'number'
        ? `${w.tps} tok/s · ${or(w.req_done, '—')} req${w.note ? ` · ${w.note}` : ''}`
        : w && w.busy ? `推理中 · ${or(w.phase, 'generating')}（1m 窗无完成请求）`
        : or(w && w.note, '无活动'));
      const st = n.speed_strata;
      const spRow = e.kind === 'strata'
        ? `1m 总吞吐 ${winRow(st)}`
          + (st && typeof st.tps_session === 'number'
            ? ` · 会话窗 ${st.tps_session} tok/s（${or(st.busy_s, '—')}s 活跃 · ${or(st.req_done, '—')} req）` : '')
        : e.kind === 'routea'
          ? `Route-A 1m ${winRow(n.speed_routea_1m)} · 1h 均 ${winRow(n.speed_routea_1h)}`
          : `1m ${winRow(n.speed_1m)} · 1h 均 ${winRow(n.speed_1h)}`;
      return [
        ['✅ 三端口实况', `8124 ${or(n.h124 && n.h124.status, 'down')} · 8090 ${or(n.h90 && n.h90.status, 'down')} · 8080 ${or(n.h80 && n.h80.status, 'down')}`, true],
        ['🌐 Hermes 主引擎', `${ENGINE_LABEL[e.kind]}${e.main ? '' : ' · base_url 指向外部（非主）'}`, true],
        ['🧠 模型', e.kind === 'strata'
          ? `${modelDisplay(n.h80 ? n.h80.model : undefined)} · ${n.h80 && n.h80.max_context ? n.h80.max_context + ' ctx' : '—'} · resident experts`
          : `${or(n.backend, '—')} · ${engineModelName(s)} · ${or(n.ctx, '—')}`, true],
        ['⏱️ 引擎 uptime', or(n.engine_uptime, '—'), true],
        ['🔧 任务', or(n.task, '待命')],
        ['🧠 记忆整理 · consolidation', (() => {
          const c = n.consolidation;
          if (!c) return '—';
          if (c.active) return `整理中 · ${or(c.stage, '')}`;
          if (c.pending) return `排队 ${c.pending}`;
          return or(c.note, '空闲');
        })(), true],
        ['⚡ 速度（空闲不计入均值）', spRow, true],
        /* 11-27 KPI expansion (§2.8): the live block derives four rows — context used / live concurrency sum / cache reuse / speculative accept rate */
        ['📚 上下文占用', (() => {
          if (!st || st.ctx_used == null) return '—';
          const cap = st.ctx_cap;
          const p = cap ? Math.round(st.ctx_used / cap * 100) : null;
          return `${st.ctx_used}${cap ? ' / ' + cap : ''}${p != null ? ' · ' + p + '%' : ''}`
            + (st.reading_pct != null ? ` · 读取 ${st.reading_pct}%` : '');
        })(), true],
        ['⚡ 实时（并发 slot 求和）', (() => {
          if (!st) return '—';
          if (!st.busy) return `无在飞 · 排队 ${or(st.queued, 0)}`;
          const dec = (st.slots || []).filter((x) => x.state === 'decoding' && typeof x.tok_s === 'number')
            .map((x) => num(x.tok_s, 1)).join(' + ');
          return `${or(st.inst, '—')} tok/s（${dec || '—'}）· 在飞 ${or(st.running, 0)} · 排队 ${or(st.queued, 0)} · 等待 ${or(st.waiting, 0)}`;
        })(), true],
        ['🔁 缓存复用', (() => {
          if (!st) return '—';
          const c = st.conv || {};
          const bits: string[] = [];
          if (st.reuse_pct != null) bits.push(`复用 ${st.reuse_pct}%`);
          if (c.parked != null && c.slots != null) bits.push(`会话缓存 ${c.parked}/${c.slots} parked`);
          if (c.evictions != null) bits.push(`驱逐 ${c.evictions}`);
          if (st.prefill != null) bits.push(`prefill ${num(st.prefill, 0)} t/s`);
          return bits.length ? bits.join(' · ') : '—';
        })(), true],
        ['🎯 投机接受率', st && st.spec_pct != null ? `${st.spec_pct}%` : '—', true],
        ['🎛 GPU', `${num(g.temp, 0, '°C')} · ${num(g.util, 0, '%')} · ${num(g.power, 1, 'W')}`, true],
        ['🧩 VRAM', vram(g)],
      ];
    },
    /* 11-13 launch params moved to their own list section, one line per parameter (name + value; valueless flags show only the name),
       no longer stuffing the raw command line into fields as a single row. */
    list: (s) => procParams((s.ninfer || ({} as NInfer)).proc),
    listTitle: '🚀 启动参数',
  },
  {
    /* 3070L engine card (11-14 multi-engine coverage §2.9; 11-27 mode-aware): the daily tier's primary = embedding
       bge-m3@8310, the swarm tier watches MoE@8123, CCORE@8125 is a candidate in both tiers — title/unit/speed/role
       follow the primary dynamically. */
    id: 'qwen35_9b', zone: 'sw', title: '3070L 引擎', src: (s) => s.qwen35_9b,
    titleOf: (s) => { const b = s.qwen35_9b || ({} as Qwen359b); return `${modelDisplay(b.model)} · 3070L`; },
    dot: (s) => {
      const b = s.qwen35_9b || ({} as Qwen359b), sv = b.service || {};
      /* 11-17: all engines down ≠ whole card dead — TTS/imggen services online turn it yellow (side-service state visible);
         the new payload reports status='ok'+engine_down (source online), so the yellow-dot branch must fire before the status check */
      if (b.engine_down) return (b.tts?.state === 'active' || b.sd15?.up) ? 'warn' : 'off';
      if (b.status !== 'ok') return 'off';
      return or(sv.starts_24h, 0) >= STARTS_24H_WARN || (sv.state && sv.state !== 'active') ? 'warn' : 'ok';
    },
    core: (s) => {
      const b = s.qwen35_9b || ({} as Qwen359b), t = speedTps(b.speed_1m);
      /* 11-17: when the engine is down, the core slot shows the side services (TTS/imggen) status; unit no longer pins a dead port */
      if (b.engine_down) {
        const svc = [b.tts && b.tts.status !== 'offline' ? `🔊 ${b.tts.status}` : undefined,
                     b.sd15 && b.sd15.status !== 'offline' ? `🖼 ${b.sd15.status}` : undefined].filter(Boolean);
        return { v: <b style={{ opacity: 0.6 }}>{svc.length ? svc.join(' ') : '引擎下线'}</b>,
               unit: '3070L · 副服务' };
      }
      if (b.engine === 'embed') {
        // §2.9 revision (11-27 the project owner): outside the swarm tier the primary = embedding service bge-m3@8310.
        // Embedding calls are requests, not generation streams — nothing tok/s to show; the core slot shows the online state.
        return { v: <b>在线</b>,
                 unit: `embed · :${or(b.port, '—')} · ${modelDisplay(b.model)}` };
      }
      return { v: t !== null ? <b>{t}</b> : <b style={{ opacity: 0.45 }}>空闲</b>, unit: `tok/s · ${or(b.port, '—')} · ${modelDisplay(b.model)}` };
    },
    subs: (s) => {
      const b = s.qwen35_9b || ({} as Qwen359b), g = b.gpu || {};
      // L2 v55: subs line 2 now shows launch params (ctx · np; missing key = —, so a migration that swaps flags needs no hard-coding)
      const parts = [
        b.ctx != null ? `ctx ${fmtK(b.ctx)}` : undefined,
        b.np != null ? `np ${b.np}` : undefined,
      ].filter(Boolean) as string[];
      // 11-27 daily tier primary = embedding service: no ctx/np; line 2 shows the vector dim (bge-m3 fixed at 1024)
      if (!parts.length && b.embed?.up && b.embed.dim) parts.push(`dim ${b.embed.dim}`);
      return [speedLine(b.speed_1h, false), <>🎛 {parts.length ? parts.join(' · ') : '—'} </>, <>⏱️ 引擎 {or(b.engine_uptime, '—')}</>, <>🧩 VRAM {vram(g)} · ⚡ {num(g.power, 0, 'W')}</>, <>🔧 <b>{or(b.task, '待命')}</b></>];
    },
    tip: (s) => {
      const b = s.qwen35_9b || ({} as Qwen359b);
      const noHost = b.cmd && /\s--no-host\b/.test(b.cmd) ? ' · --no-host（KV 不进主机 RAM）' : '';
      return `🧠 ${modelDisplay(b.model)} · ${or(b.port, '—')} ${or(b.status, '—')} · ${or(b.service && b.service.state, b.engine === 'ninfer' ? 'unit ninfer-27b' : '—')} · 🔄 ${or(b.task, '待命')}${noHost}`;
    },
    fields: (s) => {
      const b = s.qwen35_9b || ({} as Qwen359b), sv = b.service || {}, g = b.gpu || {};
      const winRow = (w: SpeedWin) => w && typeof w.tps === 'number' ? `${w.tps} tok/s · ${or(w.req_done, '—')} req` : or(w && w.note, '无活动');
      const m = b.quant ? ` · ${b.quant}${b.mtp ? ' · MTP' : ''}` : '';
      return [
        ['✅ 服务', `${or(sv.state, '—')} · 24h启 ${or(sv.starts_24h, 0)} / NRestarts ${or(sv.restarts, '—')}`, true],
        ['✅ /health', or(b.status, '—')], ['🌐 端点', or(b.url, '—'), true],
        ['🔌 引擎', b.engine === 'embed' ? 'embed-serve · FastAPI (GPU)' : b.engine === 'ninfer' ? 'ninfer-serve' : b.engine === 'llama' ? 'llama-server' : b.engine === 'llama-moe' ? 'llama-server · MoE (--n-cpu-moe)' : '—'],
        ['🧠 模型', `${modelDisplay(b.model)}${m}`, true],
        ['⏱️ 引擎 uptime', or(b.engine_uptime, '—')],
        ['🔧 任务', or(b.task, '待命')],
        ['🚂 运行中引擎', b.engines?.length ? b.engines.join(' · ') : '无 · 显存空闲', true],
        ['🔊 语音 · TTS (CosyVoice3 @8191)', (() => {
          const t = b.tts;
          if (!t) return '—';
          const svc = `${or(t.state, '—')}${t.restarts ? ` · NRestarts ${t.restarts}` : ''}`;
          return `${or(t.status, '—')}${t.status === 'synthesizing' ? ` · ${svc}` : ''}`;
        })(), true],
        ['🖼 生图 · SD1.5 (ComfyUI)', (() => {
          const d = b.sd15;
          if (!d) return '—';
          return `${or(d.status, '—')}${d.port ? ` · :${d.port}` : ''}`;
        })(), true],
        ['⚡ 速度（空闲不计入均值）', b.engine === 'embed' ? '嵌入服务 · 调用计数未接入（待 /stats）' : `1m ${winRow(b.speed_1m)} · 1h 均 ${winRow(b.speed_1h)}`, true],
        ['🎛 GPU', `${num(g.temp, 0, '°C')} · ${num(g.util, 0, '%')} · ${num(g.power, 1, 'W')}`, true],
        ['🧩 VRAM', vram(g)],
      ];
    },
    /* 11-13 same as the main engine card — launch params, one line each (name + value; valueless flags show only the name). */
    list: (s) => procParams((s.qwen35_9b || ({} as Qwen359b)).cmd),
    listTitle: '🚀 启动参数',
  },

  /* ------------------------------ tasks ------------------------------ */
  {
    id: 'todo', zone: 'task', title: '待办 todo', src: (s) => s.todo,
    dot: () => 'ok',
    core: (s) => ({ v: <b>{asList(s.todo).length}</b>, unit: '项' }),
    subs: (s) => {
      const l = asList<TodoItem>(s.todo);
      return [<>📝 {or(l[0] && l[0].title, '（空）')}{l.length > 1 ? ' / …' : ''}</>];
    },
    tip: (s) => `📝 ${asList(s.todo).length} 项待办`,
    fields: (s) => [['📊 条目数', asList(s.todo).length]],
    list: (s) => asList<TodoItem>(s.todo).map((t, i) => ({
      k: String(i), left: `📝 #${or(t.num, i + 1)} ${or(t.title, '')}`, right: (t.status || '').split(' — ')[0],
    })),
    listTitle: '待办（全部）',
  },
  {
    id: 'todoist', zone: 'task', title: 'Todoist', src: (s) => s.todoist,
    dot: (s) => (s.todoist && s.todoist.ok === false ? 'warn' : 'ok'),
    core: (s) => ({ v: <b>{todoistCount(s.todoist)}</b>, unit: '活跃' }),
    subs: (s) => {
      const it = (s.todoist && s.todoist.items) || [];
      return [<>📋 {it.slice(0, 2).map((t) => or(t.content, '')).join(' / ') || '（空）'}{it.length > 2 ? ' …' : ''}</>];
    },
    tip: (s) => `📋 ${todoistCount(s.todoist)} 项活跃`,
    fields: (s) => [['📊 活跃数', todoistCount(s.todoist)]],
    list: (s) => ((s.todoist && s.todoist.items) || []).map((t, i) => ({
      k: String(i), left: `📋 ${or(t.content, '')} · ${or(t.project, '')}`, right: t.due || '',
    })),
    listTitle: 'Todoist（全部）',
  },
  {
    id: 'cron', zone: 'task', title: '计划任务 cron', src: (s) => s.cron,
    /* A failed last run is the only cron anomaly we can see. Anything not completed/null/ok counts. */
    dot: (s) => (asList<CronJob>(s.cron).some(cronFailed) ? 'warn' : 'ok'),
    core: (s) => ({ v: <b>{asList(s.cron).length}</b>, unit: '任务' }),
    subs: (s) => {
      const l = asList<CronJob>(s.cron), on = l.filter((c) => c.enabled).length, bad = l.filter(cronFailed).length;
      return [
        <>📊 启用 <b>{on}</b> / {l.length}{bad ? <> · <span className="hl-hot">失败 {bad}</span></> : null}</>,
        <>⏰ {or(nextCron(l), '—')}</>,
      ];
    },
    tip: (s) => { const l = asList<CronJob>(s.cron); return `⏰ ${l.length} 任务 · ${l.filter((c) => c.enabled).length} 启用`; },
    fields: (s) => { const l = asList<CronJob>(s.cron); return [['📊 总数 / 启用', `${l.length} / ${l.filter((c) => c.enabled).length}`]]; },
    list: (s) => asList<CronJob>(s.cron).slice(0, 5).map((c, i) => ({
      k: String(i), left: `⏰ ${or(c.name, '?')} · ${or(c.sched, '')}`, right: or(c.last, '未运行'), dim: !c.enabled,
    })),
    listTitle: '任务（前 5）',
  },
];

/* ------------------------------ helpers ------------------------------ */

function diskBy2(d: Disk[] | undefined) { return diskEnds(d, 'win-data') || diskEnds(d, 'windata'); }
function portOf(u?: string) { const m = u && u.match(/:(\d+)/); return m ? m[1] : or(u, '—'); }
function todoistCount(t?: Todoist) { return t ? or(t.count, (t.items || []).length) : 0; }
function cronFailed(c: CronJob) { return !!c.last && ['completed', 'ok', 'success'].indexOf(c.last) < 0; }
function nextCron(l: CronJob[]): string | null {
  const up = l.filter((c) => c.enabled && c.next_).sort((a, b) => Date.parse(a.next_ as string) - Date.parse(b.next_ as string))[0];
  if (!up) return null;
  const d = new Date(up.next_ as string);
  const hm = isNaN(d.getTime()) ? '' : ` @ ${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${d.getMinutes() < 10 ? '0' : ''}${d.getMinutes()}`;
  return `下个 ${or(up.name, '?')}${hm}`;
}

export function ninferUp(s: Snapshot): boolean {
  const n = s.ninfer;
  return !downReason(n) && !!n && !!n.h90 && n.h90.status === 'ok';
}

/*
 * Engine card follows the live engine (§2.8 dynamic engine card, 11-02, * "the card updates from the ninfer title to the strata title, and the data comes from the strata log too").
 * Identity = Hermes base_url (hermes.model_base, already in the payload):
 * :8080 → Strata, :8090 → whatever the 3090 pgrep identifies (NInfer in
 * service; llama.cpp on the backup port), anything else (cloud fallback etc.) → the resident
 * engine as identified by pgrep, marked external. A card must describe the
 * engine that's actually on the 3090 — claiming "main" while base_url
 * points elsewhere would be a lie, hence the external tag.
 */
export type EngineKind = 'strata' | 'ninfer' | 'routea' | 'llama' | 'other';
export const ENGINE_LABEL: Record<EngineKind, string> = {
  strata: 'Strata', ninfer: 'NInfer', routea: 'Bonsai 27B', llama: 'llama.cpp', other: '3090 引擎',
};

export function activeEngine(s: Snapshot): { kind: EngineKind; main: boolean } {
  const base = (s.hermes && s.hermes.model_base) || '';
  const be = (s.ninfer && s.ninfer.backend) || '';
  const resident: EngineKind =
    be === 'Bonsai 27B (Route-A)' ? 'routea'
      : be === 'Strata' ? 'strata'
        : be === 'llama-server' ? 'llama'
          : be === 'NInfer' ? 'ninfer' : 'other';
  if (base.includes(':8124')) return { kind: 'routea', main: true };
  if (base.includes(':8080')) return { kind: 'strata', main: true };
  if (base.includes(':8090')) return { kind: resident === 'llama' ? 'llama' : resident === 'routea' ? 'routea' : 'ninfer', main: true };
  return { kind: resident, main: false };
}

/* 11-13 launch params, one line each — tokenize the command line: a token starting with - is a parameter
 * name; the following non-- token is its value; boolean flags have no value and show only the name. For multi-line
 * proc (Strata's strata-vision helper process + the --serve main process) only the main-process line is taken:
 * a line containing --serve wins, otherwise the longest line (llama/NInfer single-line cases match naturally). */
function procParams(cmd: string | undefined | null): ListRow[] {
  const lines = (cmd || '').split(/\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const main = lines.find((l) => /\s--serve(\s|$)/.test(l))
    || lines.reduce((a, b) => (b.length > a.length ? b : a));
  const toks = main.split(/\s+/);
  const rows: ListRow[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t.startsWith('-')) continue;
    const next = toks[i + 1];
    if (next && !next.startsWith('-')) { rows.push({ k: t, left: t, right: next }); i++; }
    else rows.push({ k: t, left: t, right: '' });
  }
  return rows;
}

/* Engine card's "display model name" (§2.8): the title stays the runtime (NInfer/Strata/llama.cpp);
   below the big core figure, in fields and hover tips, use the human-readable name of the auto-detected real model. Strata's model
   lives in h80.model (the /health endpoint), the rest in n.model — the .ninfer base name or llama's
   MTP string — all beautified and defaulted through modelDisplay. */
export function engineModelName(s: Snapshot): string {
  const e = activeEngine(s), n = s.ninfer || ({} as NInfer);
  const raw = e.kind === 'strata' ? (n.h80 ? n.h80.model : undefined) : n.model;
  return modelDisplay(raw);
}

export function engineUp(s: Snapshot, kind: EngineKind): boolean {
  const n = s.ninfer as NInfer | undefined;
  if (!n || downReason(n)) return false;
  if (kind === 'strata') return !!(n.h80 && n.h80.status === 'ok');
  if (kind === 'routea') return !!(n.h124 && n.h124.status === 'ok');
  return ninferUp(s); /* h90 probe covers NInfer and llama.cpp alike (both 8090) */
}

/*
 * Screen-wide alarm (§4.1 alarm shift): the ACTIVE engine down OR Omen unreachable.
 * Evaluated only on a *real* snapshot. With no data at all (first load still
 * pending) the screen stays calm, and a total fetch failure is the stale
 * banner's job, not the alarm's. Omen hosts the API, so if Omen were truly down
 * we'd get no response at all and the stale banner would show. The pulse fires
 * when the backend answers but its Omen collector or the engine Hermes keys on
 * reports down. Non-main engines (base_url points at a cloud fallback) don't
 * pulse: Hermes is served elsewhere, a local engine outage is not a crisis.
 * Invalidated if: the backend moves off Omen. Then "API unreachable" should
 * probably also pulse.
 */
export function screenAlarm(s: Snapshot | null): string | null {
  if (!s) return null;
  if (downReason(s.omen)) return 'Omen 不可达';
  const eng = activeEngine(s);
  if (eng.main && !engineUp(s, eng.kind)) return `${ENGINE_LABEL[eng.kind]} 宕机`;
  return null;
}

/*
 * Elite frame glow (§4.1 elite card frame): 0..1 from the elite card's GPU draw, linear
 * between idle and full load, clamped. Pure so card and CSS can't disagree; the
 * CSS only ever sees the resulting --glow.
 *
 * NInfer is the sole elite card (converged to the only elite card after the 9B was retired on 11-03) and reads the
 * 3090's real-time power (ninfer.gpu) — whichever engine is on duty, the 3090 is
 * what draws the power, so the glow tracks it. Every "don't know" (engine down,
 * host unreachable, no reading) maps to 0, never a stale or guessed value: a
 * glowing frame claims live load. The .offline class overrides the box-shadow.
 *
 * I considered a sqrt/perceptual curve, since blur radius isn't perceived
 * linearly, and rejected it: SPEC says linear and the project owner tunes by eye on the TV.
 * Invalidated if: the 3090 is swapped (the watt range is per-card).
 */
const ELITE_WATTS: { [id: string]: [idle: number, peak: number] } = {
  ninfer: [30, 350],
  qwen35_9b: [10, 115],
};

export function isElite(id: CardId): boolean { return id in ELITE_WATTS; }

export function eliteGlow(s: Snapshot, id: CardId): number {
  const range = ELITE_WATTS[id];
  if (!range) return 0;
  let gpu: Gpu | undefined;
  if (id === 'ninfer') {
    const e = activeEngine(s);
    if (engineUp(s, e.kind)) gpu = (s.ninfer as NInfer).gpu;
  } else if (id === 'qwen35_9b' && s.qwen35_9b && s.qwen35_9b.status === 'ok' && !downReason(s.alienware)) {
    gpu = aw(s).gpu;
  }
  const w = gpu ? gpu.power : undefined;
  if (typeof w !== 'number' || !isFinite(w)) return 0;
  return Math.min(1, Math.max(0, (w - range[0]) / (range[1] - range[0])));
}
