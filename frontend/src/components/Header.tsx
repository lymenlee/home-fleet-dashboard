import { useContext, useEffect, useState } from 'react';
import { T } from '../i18n';
import { INTERVALS, type PollState } from '../api';
import { clock } from '../format';

import { LangSetCtx, useLang } from '../i18n';

/*
 * Top bar: title, last-success time, interval selector, manual refresh and the
 * next-refresh countdown (top right, as in the prototype).
 *
 * The 1-second countdown tick lives here as local state, so only the header
 * re-renders every second. Putting `now` in App would re-render all 12 cards
 * once a second on the TV for nothing.
 *
 * On /wall the controls render as static text, not disabled controls. No
 * focusable elements means the TV remote pointer has nothing to land on, and
 * CSS pointer-events:none covers the rest.
 */
export function Header({ poll, wall }: { poll: PollState; wall: boolean }) {
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const setLang = useContext(LangSetCtx);
  const lang = useLang();
  const left = Math.max(0, Math.ceil((poll.nextAt - now) / 1000));

  return (<T>
    <header className="hdr">
      <h1>HOME <em>DASHBOARD</em><span className="mode">{wall ? 'WALL · L1' : 'DESK · L2'}{poll.data?.demo ? ' · Demo Data' : ''}</span></h1>
      <div className="hdr-r">
        <span className={'meta ' + (poll.error ? 'bad' : poll.lastOk ? 'ok' : '')}>
          {poll.lastOk ? '更新 ' + clock(poll.lastOk) : '等待首次数据'}
        </span>
        {wall ? (
          <span className="meta">刷新 {poll.interval}s</span>
        ) : (
          <label className="rctrl">
            <span className="meta">刷新</span>
            <select value={poll.interval} onChange={(e) => poll.setInterval(Number(e.target.value))} title="轮询间隔（记忆于本浏览器）">
              {INTERVALS.map((s) => <option key={s} value={s}>{s}s</option>)}
            </select>
          </label>
        )}
        {!wall ? (
          <button className="rbtn" onClick={poll.refresh} disabled={poll.loading} title="立即刷新">
            {poll.loading ? '…' : '⟳'}
          </button>
        ) : null}

        {/* Wall mode follows the saved language without exposing controls. */}
        {!wall ? (
          <button className="rbtn lang" onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
            title={lang === 'zh' ? 'Switch to English' : 'Switch to Chinese'}>
            {lang === 'zh' ? 'EN' : 'ZH'}
          </button>
        ) : null}
        <span className="cd" title="下次刷新倒计时">{poll.loading ? '拉取中' : `${left}s`}</span>
      </div>
    </header>
  </T>);
}

/* Amber "stale data" banner pinned to the top (§4.1). The last snapshot stays on screen underneath. */
export function StaleBanner({ poll }: { poll: PollState }) {
  if (!poll.error) return null;
  return (<T>
    <div className="stale" role="status">
      ⚠ 数据陈旧 · {poll.error}
      {poll.lastOk ? ` · 显示 ${clock(poll.lastOk)} 的最后一次数据` : ' · 尚无可用数据'}
      {' · 将在下个周期自动重试'}
    </div>
  </T>);
}
