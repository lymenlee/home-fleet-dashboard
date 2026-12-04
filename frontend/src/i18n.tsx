import { createContext, createElement, Fragment, isValidElement, useContext, useState } from 'react';
import type { ReactNode } from 'react';

/*
 * Bilingual zh/en layer (11-18 "make the web UI Chinese + English, with one toggle on the page").
 *
 * Design: zero changes to the UI source — Chinese literals stay exactly as-is; rendering passes through a
 * "translated-tree transform":
 *   · Phrase dictionary: exact full-literal match first (long footer sentences, button copy, etc.);
 *   · Token table: longest-first word-by-word replacement as fallback for template-composed strings and backend data strings
 *     (Chinese words such as task/tts/sd statuses converted to English on the spot; word-by-word replacement does not reorder the sentence —
 *     English in Chinese word order is readable, which is good enough); pure ASCII text passes through at zero cost;
 *   · Element title/placeholder/aria-label attributes go through the token table too.
 * Language state lives in LangProvider's render-prop: switching language = the whole App tree re-renders,
 * no per-component hook subscription needed. localStorage remembers the choice. The TV wall (/wall) passes through the
 * translation layer too, but has no toggle there (interaction-immunity red line); language follows the browser's memory.
 */

export type Lang = 'zh' | 'en';
const LS_KEY = 'dashboard.lang';

export const LangCtx = createContext<Lang>('en');
export const useLang = () => useContext(LangCtx);
export const LangSetCtx = createContext<(l: Lang) => void>(() => undefined);

/* Module-level current language: the translation layer (tx/tokenize) is not a hook context, so it reads the language from here;
 * LangProvider syncs it on every render (including the initial localStorage read); in zh the layer passes through. */
let CUR_LANG: Lang = 'en';
export function setCurLang(l: Lang) { CUR_LANG = l; }

export function LangProvider({ children }: { children: (lang: Lang) => ReactNode }) {
  let init: Lang = 'en';
  try { if (localStorage.getItem(LS_KEY) === 'zh') init = 'zh'; } catch { /* ignore in private mode */ }
  const [lang, set] = useState<Lang>(init);
  document.documentElement.lang = lang;
  setCurLang(lang);  // sync the module-level language during render (idempotent assignment, no side-effect risk)
  return (
    <LangSetCtx.Provider value={(l: Lang) => {
      try { localStorage.setItem(LS_KEY, l); } catch { /* ignore */ }
      set(l);
    }}>
      <LangCtx.Provider value={lang}>{children(lang)}</LangCtx.Provider>
    </LangSetCtx.Provider>
  );
}

/* ------------------------------------------------------------- translation table */
// Full phrases and tokens share one table; replace in descending length order (longest first, so a short token never swallows a longer one — e.g. a bare label vs "label (first 5)").
const PHRASES: Record<string, string> = {
  // ---- header / generic controls
  '等待首次数据': 'waiting for first data',
  '下次刷新倒计时': 'next refresh countdown',
  '轮询间隔（记忆于本浏览器）': 'poll interval (remembered in this browser)',
  '关闭背景音乐（点击即奏）': 'turn BGM off (plays on click)',
  '开启背景音乐（点击即奏）': 'start BGM (plays on click)',
  '关闭背景音乐': 'stop BGM', '开启背景音乐': 'start BGM',
  '立即刷新': 'refresh now', '数据陈旧': 'stale data',
  '最后更新': 'last updated', '已响应': 'responded',
  '显示': 'showing', '的最后一次数据': 'last data',
  '尚无可用数据': 'no data yet', '将在下个周期自动重试': 'will auto-retry next cycle',
  '拉取中': 'fetching…', '加载中…': 'loading…', '加载中': 'loading',
  '刷新': 'refresh', '更新': 'updated', '无数据': 'no data',
  '点卡片看详情（再点同卡关闭）': 'click a card for details (click again to close)',
  '关闭': 'close', '关闭 (Esc)': 'close (Esc)',
  '切指标': 'switch metric', '切范围': 'switch range', '快捷键': 'shortcut',
  '只读看板': 'read-only dashboard', '趋势下钻': 'trend drill-down',
  '全览': 'full view', '跳到首次越限 →': 'jump to first breach →',
  '阈值': 'threshold', '暂无样本': 'no samples',
  '尚无数据点': 'no data points', '时序未接入（P1.5）': 'time series not wired (P1.5)',
  '已响应，但': 'responded, but', '真实曲线': 'real curves',
  '不渲染合成数据': 'no synthetic data rendered',
  '次越限': ' breaches', '当前范围内无越限': 'no breaches in current range',
  '查看本卡原始快照（JSON）': 'view raw snapshot (JSON)',
  '原始快照': 'raw snapshot', '全字段': 'all fields', '列表': 'list', '详情面板': 'card details',
  // ---- card titles / zones
  '硬件': 'Hardware', '软件': 'Software', '任务': 'Tasks',
  'ChatGPT 额度': 'ChatGPT quota', 'Claude 额度': 'Claude quota',
  '待办 todo': 'Todo', '计划任务 cron': 'Cron jobs',
  '引擎': 'engine',
  // ---- status words
  '切换进行中': 'switching…', '切换中…': 'switching…', '切换中': 'switching',
  '切换日志': 'switch log',
  '完成后 8s 内自动转新档位': 'new mode shows within 8s of completion',
  '已是当前 · 重新应用': 'current · re-apply', '点火中…': 'igniting…',
  '点火失败：': 'ignite failed: ', '未知错误': 'unknown error',
  '实况未知': 'mode unknown',
  '推理模式': 'inference mode',
  '切换会停当前引擎（约数分钟不可用，45s 宽限期），':
    'switching stops the serving engine (~minutes offline, 45s grace), ',
  '会话可能落到后备链': 'Hermes sessions may fall back to backup chain',
  '点击=明确授权执行': 'click = explicit authorization',
  '宽限期': 'grace period',
  // ---- row labels
  '运行中引擎': 'running engines', '显存空闲': 'VRAM idle',
  '记忆整理 · consolidation': 'memory consolidation', '记忆整理': 'consolidation',
  '整理中 ·': 'consolidating ·', '整理中': 'consolidating', '排队': 'queued',
  '语音 · TTS': 'voice · TTS', '生图 · SD1.5': 'imggen · SD1.5',
  '生成中': 'generating', '离线 · 近期用过': 'offline · used recently',
  '近期用过': 'used recently', '主引擎': 'main engine', '主模型': 'main model',
  '端点': 'endpoint', '非主': 'external', '会话窗': 'session window',
  '启动参数': 'launch params', '全命令行': 'full cmdline',
  '启动于': 'started', '启动参数（前 5）': 'launch params (first 5)',
  '引擎 uptime': 'engine uptime', '状态自': 'state since',
  '无请求完成': 'no requests completed', '空闲不计入均值': 'idle excluded from mean',
  '单请求均': 'per-req avg', '总吞吐': 'total throughput', '均': 'avg',
  '均值': 'avg', '活跃': 'active', '空闲': 'idle', '无活动': 'no activity',
  /* 11-27 Strata KPI expansion (§2.8) */
  '实时（并发 slot 求和）': 'live (concurrency slot sum)', '实时': 'live',
  '大字=实时': 'main = live', '上下文占用': 'context used', '读取': 'read',
  '缓存复用': 'cache reuse', '复用': 'reuse', '会话缓存': 'conversation cache',
  '驱逐': 'evicted', '投机接受率': 'speculative accept',
  '无在飞': 'nothing in-flight', '在飞': 'in-flight', '等待': 'waiting',
  '最近': 'last', '内': 'in', '启': 'starts', '次': '', '路': 'lanes',
  '在线且': 'online &', '在线但': 'online, but', '在线': 'online',
  '离线': 'offline', '宕机': 'down', '待命': 'standby', '待机': 'standby',
  '嵌入服务': 'embedding service', '嵌入': 'embedding', '调用计数未接入': 'call counter not wired',
  '不可达': 'unreachable', '不可用': 'unavailable',
  '任务（前 5）': 'tasks (first 5)',
  '作业': 'jobs', '排队作业': 'queued jobs', '启用': 'enabled', '下个': 'next',
  '（待 /stats）': ' (requires /stats)',
  '额外积分': 'extra credits', 'GPT 用量': 'GPT usage',
  '（龄 ': ' (age ', ' min）': ' min)',
  'state.db session_model_usage（in+out，5h/7d 重叠）· 远端 SSH 30s 缓存': 'Session usage (input + output; 5h and 7d overlap) · remote SSH cached for 30s',
  '远端': 'remote',
  '总数 / 启用': 'total / enabled', '条目数': 'entries', '活跃数': 'active',
  '项活跃': 'items active', '项待办': 'todo items', '待办': 'todo',
  '订阅': 'subscriptions', '项': 'items',
  '近': 'last ', '最后': 'last', '开通': 'activated',
  '未开通': 'not activated', '已开通': 'activated',
  '额度快照时间': 'quota snapshot time', '快照时间': 'snapshot time',
  '会话': 'sessions', '总数': 'total', '本机': 'local',
  '口径': 'accounting', '负载均值': 'load avg',
  '磁盘': 'disks', '主卷': 'main volume', '系统盘': 'system disk',
  '数据盘': 'data disk', '卷容量': 'volume size', '卷状态': 'volume status',
  '卷状态采样': 'volume status sampled', '主卷 /volume1': 'main volume /volume1',
  '已用': 'used', '已充满': 'full', '总': 'total', '用/总': 'used/total',
  '未触牆': 'no wall hit', '触牆状态': 'wall-hit status', '触牆': 'wall hit',
  '网卡': 'NIC', '温度': 'temp', '主板 temp1': 'board temp1',
  '风扇 CPU/GPU': 'fans CPU/GPU', '功耗': 'power', '占用': 'util',
  '内存（用/总）': 'RAM (used/total)', '内存': 'RAM', '显存': 'VRAM',
  '占用（显存）': 'VRAM used', '版本': 'version',
  '端点 404': 'endpoint 404', '请求失败': 'request failed', '请求超时': 'request timeout',
  '失败': 'failed', '原因': 'reason', '陈旧标记': 'stale flag',
  '服务': 'service', '状态': 'status', '驱动': 'driver',
  '驱动离线': 'driver offline', '服务离线': 'service offline',
  '重启 24h/累计 · PID': 'restarts 24h/total · PID',
  '重启': 'restarts', '启动': 'starts',
  '三端口实况': '3 ports live', '端口': 'ports',
  '未运行': 'not running', '运行中': 'running',
  '有': 'yes', '无': 'none', '空': 'empty',
  '语音': 'voice', '生图': 'imggen', '队列状态': 'queue status',
  '队列': 'queue', '电池': 'battery', '打印机': 'printer',
  '速度': 'speed', '请求': 'requests', '窗口': 'window',
  '分钟': 'min', '天': 'd', '周': 'wk',
  '全部': 'all', '前 5': 'first 5', '前5': 'first 5',
  '引擎全下线': 'all engines down', '引擎下线': 'engine down',
  '引擎在跑': 'engine running', '引擎空闲': 'engine idle',
  '副服务': 'side services', '无 · 显存空闲': 'none · VRAM idle',
  '（空）': '(empty)', '（0 req）': '(0 req)',
  '点按打开详情': 'click for details',
  '待办（全部）': 'todo (all)', 'Todoist（全部）': 'Todoist (all)',
  'CUPS 队列': 'CUPS queue', 'CUPS 服务': 'CUPS service',
  'NVMe 数据盘': 'NVMe data disk', 'NVMe 系统盘': 'NVMe system disk',
  '主板': 'board', '日常 · Strata Gyro-S 主力': 'Daily · Strata Gyro-S main',
  'Swarm · Bonsai27B 主力': 'Swarm · Bonsai27B main',
  '切到': 'switch to',
  '趋势区': 'trend zone', '模型': 'model', '重置': 'reset',
  '窗': 'window', '数据': 'data', '系统': 'system',
};
const TOKENS = Object.entries(PHRASES).sort((a, b) => b[0].length - a[0].length);
const CJK_ANY = /[\u4e00-\u9fff\u5263]/;

export function tokenize(s: string): string {
  if (CUR_LANG === 'zh') return s;
  let out = s;
  for (const [zh, en] of TOKENS) {
    if (out.indexOf(zh) >= 0) out = out.split(zh).join(en);
    if (!CJK_ANY.test(out)) break;
  }
  return out;
}

function translateText(s: string): string {
  if (CUR_LANG === 'zh') return s;   // zh passes through (11-27 fix: previously, exact tokens had EN mappings, so the zh tier got translated too)
  if (!CJK_ANY.test(s)) return s;
  const exact = PHRASES[s.trim()];
  if (exact !== undefined) return exact;
  return tokenize(s);
}

const TR_PROPS = ['title', 'placeholder', 'aria-label', 'alt'];

/* Tree transform: strings → translated; arrays recursed; elements recursed over children + translate title/placeholder etc. */
export function T(props: { children: ReactNode }): ReactNode {
  return tx(props.children);
}

function tx(node: ReactNode): ReactNode {
  if (typeof node === 'string') return translateText(node);
  if (Array.isArray(node)) return node.map((n, i) => <Fragment key={i}>{tx(n)}</Fragment>);
  if (isValidElement(node)) {
    const el = node as any;
    const props: any = {};
    let changed = false;
    for (const k of TR_PROPS) {
      if (typeof el.props?.[k] === 'string' && CJK_ANY.test(el.props[k])) {
        props[k] = tokenize(el.props[k]); changed = true;
      }
    }
    const kids = el.props?.children;
    if (kids !== undefined && kids !== null) {
      const tk = tx(kids);
      if (changed) return createElement(el.type, { ...el.props, ...props }, tk);
      if (tk !== kids) return createElement(el.type, el.props, tk);
      return el;
    }
    return changed ? createElement(el.type, { ...el.props, ...props }) : el;
  }
  return node;
}
