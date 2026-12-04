import { useCallback, useState } from 'react';
import { mergeEngineLive, useEngineLive, usePoll } from './api';
import { BANDS, CARDS, screenAlarm, type CardDef } from './cards';
import type { CardId, Snapshot } from './types';
import { Card } from './components/Card';
import { DetailPanel } from './components/DetailPanel';
import { Header, StaleBanner } from './components/Header';
import { Ambient } from './components/Ambient';

import { T } from './i18n';

export type Mode = 'desk' | 'wall';

/*
 * One App, two modes (§4.2 tech-stack decision: "single codebase, dual mode").
 *
 * The layout tree is identical in both modes: same zones, same cards, same CSS
 * classes. §4.2 defines L2 as L1 + interaction, so any visual drift between
 * them would be a bug. Mode only toggles add-ons:
 *   wall: + <Ambient/> canvas, + `.wall` class (status-light breathing, value
 *         fade, cursor hidden, pointer-events:none), − panel/tip/handlers
 *   desk: + handlers, hover tip, detail panel; no ambient motion
 *
 * Considered and rejected: two separate page components sharing a <Grid/>.
 * Cleaner in isolation, but it invites "just one tweak for the wall" divergence.
 * A single tree with additive flags makes divergence visible in review.
 *
 * The board renders BANDS (§4.1 four-row layout, cards.tsx), not zones: four sibling
 * <section>s, with the hw zone split around sw. Each band keeps its zone and
 * cards classes, so zone colours and card widths apply unchanged; the b- class only
 * adds what is specific to the row (flex weight, the unlabelled band's tighter margin).
 *
 * Polling, the stale banner and the screen alarm are mode-independent. The
 * alarm is a signal, not decoration, so it pulses on the desk too.
 */
const EMPTY: Snapshot = {};

export function App({ mode }: { mode: Mode }) {
  const wall = mode === 'wall';
  const poll = usePoll();
  /* 11-27 (§2.8): desk-side engine card gets a 2s fast-poll patch; wall (TV/twin) disabled — batch-payload semantics unchanged */
  const live = useEngineLive(!wall && !!poll.data && !poll.data.demo);
  const snap = poll.data ? (live ? mergeEngineLive(poll.data, live) : poll.data) : EMPTY;
  const [openId, setOpenId] = useState<CardId | null>(null);
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);


  // Same card again = close, another card = switch (decision log 10-28).
  const onSelect = useCallback((id: CardId) => { setOpenId((cur) => (cur === id ? null : id)); setTip(null); }, []);
  const onTip = useCallback((text: string | null, e?: React.MouseEvent) => {
    setTip(text && e ? { text, x: e.clientX, y: e.clientY } : null);
  }, []);
  const close = useCallback(() => setOpenId(null), []);

  const alarm = screenAlarm(poll.data);
  const openDef: CardDef | undefined = openId ? CARDS.filter((c) => c.id === openId)[0] : undefined;

  // The T translation layer wraps the root node: a language switch = LangProvider re-render → App rebuild → T recursively translates the whole subtree.
  return (<T>
    <div className={['root', wall ? 'wall' : 'desk', alarm ? 'alarm' : '', openDef ? 'panel-open' : ''].filter(Boolean).join(' ')}>
      {wall ? <Ambient /> : null}
      <StaleBanner poll={poll} />
      <Header poll={poll} wall={wall} />
      {alarm ? <div className="alarm-tag" role="alert">⚠ {alarm}</div> : null}
      <main className="board">
        {BANDS.map(({ key, z, label, size }) => {
          const cards = CARDS.filter((c) => c.zone === z && (!size || c.size === size));
          return (
            <section key={key} className={'zone z-' + z + ' b-' + key}>
              {label ? <h2>{label}</h2> : null}
              <div className={'cards cards-' + z}>
                {poll.data
                  ? cards.map((c) => (
                    <Card key={c.id} def={c} snap={snap} interactive={!wall} selected={openId === c.id}
                      onSelect={onSelect} onTip={onTip} />
                  ))
                  : cards.map((c) => (
                    <div key={c.id} className={'card ' + (c.size || '') + ' z-' + z + ' pending'}>
                      <div className="ch"><span className="dot" />{c.title}</div>
                      <div className="cv"><small>{poll.error ? '无数据' : '加载中…'}</small></div>
                    </div>
                  ))}
              </div>
            </section>
          );
        })}
      </main>
      {!wall ? (
        <footer className="foot">
          点卡片看详情（再点同卡关闭）· <kbd>Esc</kbd> 关闭 · Omen 趋势区 <kbd>←</kbd><kbd>→</kbd> 切指标 <kbd>1</kbd>–<kbd>4</kbd> 切范围
          · 只读看板 v1
        </footer>
      ) : null}
      {!wall && tip ? <div className="tip" style={{ left: tip.x + 14, top: tip.y + 18 }}>{tip.text}</div> : null}
      {!wall && openDef && poll.data ? <DetailPanel key={openDef.id} def={openDef} snap={snap} onClose={close} /> : null}
    </div>
  </T>);
}
