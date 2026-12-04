import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { T } from '../i18n';
import { eliteGlow, isElite, engineIdle, type CardDef } from '../cards';
import type { Snapshot } from '../types';
import { downReason } from '../format';

export interface CardProps {
  def: CardDef;
  snap: Snapshot;
  interactive: boolean;
  selected: boolean;
  onSelect?: (id: CardDef['id']) => void;
  onTip?: (text: string | null, e?: React.MouseEvent) => void;
}

/*
 * One card = exactly three layers (§4.1 layout rule): name+dot → core value →
 * 2–3 secondary lines. Nothing else goes on a card. Disks/lists/trends live in
 * the panel.
 *
 * Wall vs desktop: the same component and markup. `interactive` only decides
 * whether handlers and the button role get attached. The real interaction kill
 * switch for /wall is CSS (pointer-events:none on the root) plus App never
 * mounting the panel/tip. Not attaching handlers is a second line of defence
 * and keeps the TV's DOM free of focusable elements its remote could land on.
 *
 * Offline: any source the downReason() rules call down renders "offline + reason"
 * with a red border, replacing core/subs entirely. Showing stale partial values
 * next to a red dot would read as live data.
 *
 * Elite frame (§4.1): NInfer (the only elite card) gets `.elite` plus an inline --glow on
 * every snapshot; CSS turns that into blur. An inline custom property rather than
 * an inline box-shadow keeps the look in styles.css and lets the .warn/.offline
 * rules still win the cascade (an inline box-shadow would beat them).
 * `down` differs from `off` on purpose: when the NInfer engine dies, the collector
 * still answers ({h90:null}, no up:false), so downReason is null and dot is 'off'.
 * Without this an elite card would keep its bright blue frame around a dead engine,
 * and SPEC says the red frame takes over. Those cards turn red but keep the normal
 * core/subs, which still say "down". Elite cards only: applying it to every dot
 * 'off' would also redden Hermes, which v53 has no brief to change.
 */
export function Card({ def, snap, interactive, selected, onSelect, onTip }: CardProps) {
  const off = downReason(def.src(snap));
  const dot = off ? 'off' : def.dot(snap);
  const elite = isElite(def.id);
  const down = off || (elite && dot === 'off');
  /* 11-03: engine idle (online but no completed requests in the 1m window) → dim the elite frame; abnormal states (offline/warn) take priority, guarded by CSS :not */
  const idle = elite && !down && engineIdle(snap, def.id);
  /* On crash/offline (.offline) the blue frame goes to zero — the red frame takes over visually; --glow only expresses blue-frame intensity (GPU power ≠ engine running). */
  const style = elite
    ? ({ ['--glow']: String(down ? 0 : eliteGlow(snap, def.id)) } as CSSProperties)
    : undefined;
  const titleTxt = def.titleOf ? def.titleOf(snap) : def.title;
  const cls = ['card', def.size || '', 'z-' + def.zone, elite ? 'elite' : '', down ? 'offline' : '', dot === 'warn' ? 'warn' : '',
    idle ? 'idle' : '', interactive ? 'interactive' : '', selected ? 'selected' : ''].filter(Boolean).join(' ');

  const tipText = () => (off ? '⚠️ ' + off : def.tip(snap));
  const handlers = interactive ? {
    role: 'button' as const,
    tabIndex: 0,
    'aria-pressed': selected,
    onClick: () => onSelect && onSelect(def.id),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (onSelect) onSelect(def.id); }
    },
    onMouseEnter: (e: React.MouseEvent) => onTip && onTip(tipText(), e),
    onMouseMove: (e: React.MouseEvent) => onTip && onTip(tipText(), e),
    onMouseLeave: () => onTip && onTip(null),
  } : {};

  if (off) {
    return (<T>
      <div className={cls} style={style} data-card={def.id} {...handlers}>
        <div className="ch"><span className="dot off" />{titleTxt}</div>
        <div className="cv"><b>离线</b><small>⚠️ {off}</small></div>
      </div>
    </T>);
  }
  const core = def.core(snap);
  return (<T>
    <div className={cls} style={style} data-card={def.id} {...handlers}>
      <div className="ch"><span className={'dot ' + dot} />{titleTxt}</div>
      <div className="cv"><Fade>{core.v}</Fade>{core.unit ? <small>{core.unit}</small> : null}</div>
      <div className="cs">{def.subs(snap).map((s, i) => <span key={i}>{s}</span>)}</div>
    </div>
  </T>);
}

/*
 * 300ms fade when the core value changes (§4.1 "number updates: 300ms fade on change").
 * Only on *change*: the first render doesn't animate, because §4.1 bans card
 * entrance animations. The CSS rule `.wall .fade` scopes it to /wall, since L2
 * has no ambient motion.
 * Change detection compares rendered text content, not the React node, because
 * new JSX objects are created on every poll even when the value is identical.
 */
function Fade({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = ref.current ? ref.current.textContent : null;
    if (prev.current !== null && t !== prev.current) setN((x) => x + 1);
    prev.current = t;
  });
  return <span ref={ref} key={n} className={n ? 'fade' : undefined}>{children}</span>;
}
