import { useCallback, useEffect, useRef, useState } from 'react';
import type { NInfer, Snapshot } from './types';

export const INTERVALS = [5, 15, 30, 60] as const;
const LS_KEY = 'hd_poll_interval';
const DEFAULT_INTERVAL = 30;

/*
 * localStorage access has to swallow exceptions. Tizen's browser in private mode
 * (and some kiosk profiles) throws on access. The prototype hit this on the TV.
 */
const store = {
  get(k: string): string | null { try { return window.localStorage.getItem(k); } catch (e) { return null; } },
  set(k: string, v: string) { try { window.localStorage.setItem(k, v); } catch (e) { /* ignore */ } },
};

/*
 * Initial interval: ?interval=N in the URL, then localStorage, then 30s.
 *
 * Why a URL override exists: /wall disables all interaction (spec), so a TV
 * can never touch the selector. Without this the TV is stuck on 30s or whatever
 * localStorage happened to hold. A query param lets the bookmarked TV URL carry
 * its own config. It's read-only (never written back), so a desktop visit to
 * /?interval=5 doesn't overwrite the remembered choice.
 * Invalidated if: we add a settings endpoint on the backend.
 */
export function initialInterval(): number {
  const q = Number(new URLSearchParams(window.location.search).get('interval'));
  if ((INTERVALS as readonly number[]).indexOf(q) >= 0) return q;
  const s = Number(store.get(LS_KEY));
  return (INTERVALS as readonly number[]).indexOf(s) >= 0 ? s : DEFAULT_INTERVAL;
}
export function rememberInterval(n: number) { store.set(LS_KEY, String(n)); }

/*
 * fetch with a hand-rolled timeout. **No AbortController** — it's a Ch66+ built-in,
 * absent on Tizen 4.0 (Ch56); the 10-28 comment assumed the opposite and the TV's
 * first real load crashed on the first poll (ReferenceError → amber banner + all
 * cards show "no data"). Timeout = rejecting timer + done-flag: the hung fetch can't be
 * cancelled and lingers in the background, but the usePoll inflight guard prevents
 * overlap, so it's harmless — the browser reclaims it eventually.
 *
 * Timeout of 25s: the backend's per-source timeouts go up to 20s (laptop ssh
 * handshake after wake, §9#5), and a cold TTL cache makes /api/all wait for the
 * slowest source. 25s lets the worst normal case through but still flags a hung
 * backend well within one 30s cycle.
 */
export function getJSON<T>(url: string, timeoutMs = 25000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    const t = window.setTimeout(() => { if (!done) { done = true; reject(new Error('请求超时')); } }, timeoutMs);
    const finish = (fn: () => void) => { if (!done) { done = true; window.clearTimeout(t); fn(); } };
    fetch(url, { cache: 'no-store', credentials: 'same-origin' })
      .then((r) => {
        if (!r.ok) {
          const e = new Error('HTTP ' + r.status) as Error & { status?: number };
          e.status = r.status;
          finish(() => reject(e));
          return;
        }
        r.json()
          .then((d) => finish(() => resolve(d as T)))
          .catch(() => finish(() => reject(new Error('响应解析失败'))));
      })
      .catch((e) => finish(() => reject(e instanceof Error ? e : new Error('拉取失败'))));
  });
}

export interface PollState {
  data: Snapshot | null;
  lastOk: Date | null;
  error: string | null; // non-null means the shown data is stale
  loading: boolean;
  nextAt: number;       // epoch ms of the next scheduled poll (drives the countdown)
  interval: number;
  setInterval: (n: number) => void;
  refresh: () => void;
}

/*
 * Polling loop for /api/all.
 *
 * Design: a setTimeout chain that arms the next poll only *after* the current
 * one settles, instead of the prototype's setInterval. With a 5s interval and
 * a 20s cold-cache backend, setInterval would stack overlapping requests and
 * their responses could arrive out of order (old data overwriting new).
 * Trade-off: the effective period is interval + latency, not exactly interval.
 * For a 60s-TTL backend that drift is irrelevant.
 *
 * On failure we keep the last good snapshot and only set `error`. The UI shows
 * the amber "stale" banner over the old data (spec: never blank the screen).
 * A response without an `omen` key also counts as a failure. That's the
 * prototype's sanity check, and it protects against a proxy or captive page
 * returning 200 + unrelated JSON.
 *
 * Manual refresh cancels the pending timer and polls right away. The countdown
 * restarts from the new completion time.
 */
export function usePoll(): PollState {
  const [data, setData] = useState<Snapshot | null>(null);
  const [lastOk, setLastOk] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [interval, setIntervalState] = useState<number>(initialInterval);
  const [nextAt, setNextAt] = useState<number>(Date.now());

  const timer = useRef<number | undefined>(undefined);
  const inflight = useRef(false);
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const alive = useRef(true);

  // poll and arm call each other; going through a ref breaks the cycle and keeps both callbacks stable.
  const pollRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const arm = useCallback((delayMs: number) => {
    window.clearTimeout(timer.current);
    setNextAt(Date.now() + delayMs);
    timer.current = window.setTimeout(() => { void pollRef.current(); }, delayMs);
  }, []);

  const poll = useCallback(async () => {
    if (inflight.current) return;
    inflight.current = true;
    window.clearTimeout(timer.current);
    setLoading(true);
    try {
      const d = await getJSON<Snapshot>('/api/all');
      if (!d || typeof d !== 'object' || !('omen' in d)) throw new Error('响应格式异常');
      if (!alive.current) return;
      setData(d);
      setLastOk(new Date());
      setError(null);
    } catch (e) {
      if (!alive.current) return;
      const err = e as Error;
      setError((err && err.message) || '拉取失败');
    } finally {
      inflight.current = false;
      if (alive.current) {
        setLoading(false);
        arm(intervalRef.current * 1000);
      }
    }
  }, [arm]);
  pollRef.current = poll;

  useEffect(() => {
    alive.current = true;
    void poll();
    return () => { alive.current = false; window.clearTimeout(timer.current); };
  }, [poll]);

  const changeInterval = useCallback((n: number) => {
    setIntervalState(n);
    intervalRef.current = n;
    rememberInterval(n);
    if (!inflight.current) arm(n * 1000);
  }, [arm]);

  const refresh = useCallback(() => { void poll(); }, [poll]);

  return { data, lastOk, error, loading, nextAt, interval, setInterval: changeInterval, refresh };
}

/*
 * Engine-card live fast poll (§2.8 11-27, "its real-time responsiveness is great too").
 * /api/engine/live probes only the /metrics live block + nvidia-smi (no journalctl), replies within ~1s;
 * the desk side polls in a 2s chain; wall (TV/twin) disabled → zero changes to TV layout and Ch56 behaviour.
 * Failure/503 (engine absent) → drop the patch, fall back to batch data. merge overrides only ninfer.speed_strata/gpu;
 * task/consolidation etc. still come from the batch payload. Its own setTimeout chain, independent of usePoll, no interference.
 */
export interface EngineLive {
  ts: number;
  engine: string;
  origin?: string;
  speed?: NInfer['speed_strata'];
  gpu?: { temp?: number; util?: number; power?: number };
}

export function mergeEngineLive(d: Snapshot, live: EngineLive): Snapshot {
  const n = d.ninfer;
  if (!n) return d;
  const gpu = live.gpu && n.gpu ? { ...n.gpu, ...live.gpu } : (live.gpu || n.gpu);
  return { ...d, ninfer: { ...n, speed_strata: live.speed !== undefined ? live.speed : n.speed_strata, gpu } };
}

export function useEngineLive(enabled: boolean): EngineLive | null {
  const [live, setLive] = useState<EngineLive | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);

  useEffect(() => {
    if (!enabled) { setLive(null); return; }
    alive.current = true;
    const tick = async () => {
      try {
        const d = await getJSON<EngineLive>('/api/engine/live', 4000);
        if (alive.current) setLive(d);
      } catch {
        if (alive.current) setLive(null);
      }
      if (alive.current) timer.current = window.setTimeout(() => { void tick(); }, 2000);
    };
    void tick();
    return () => { alive.current = false; window.clearTimeout(timer.current); };
  }, [enabled]);

  return live;
}
