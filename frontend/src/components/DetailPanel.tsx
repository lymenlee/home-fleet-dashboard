import { useEffect, useState } from 'react';
import type { CardDef } from '../cards';
import type { Disk, Snapshot } from '../types';
import { diskLevel, downReason, or, pct } from '../format';
import { Trend } from './Trend';
import { ModeSwitch } from './ModeSwitch';
import { T } from '../i18n';

/*
 * Right-side detail panel (desktop only; App never mounts it on /wall).
 *
 * Open/close semantics live in App (same card again = close, other card = switch).
 * This component is a pure view of (card, snapshot), so a poll arriving while
 * it's open updates the fields in place instead of freezing the open-time copy.
 * The prototype rebuilt the panel HTML once on click, so its open panel went
 * stale until re-clicked.
 *
 * `key={def.id}` (set by App) remounts on switch. That resets the disk
 * expansion and the trend state per card, matching the prototype, where each
 * open started collapsed and the trend started at Tctl/24h.
 */
export function DetailPanel({ def, snap, onClose }: { def: CardDef; snap: Snapshot; onClose: () => void }) {
  const [raw, setRaw] = useState(false);
  const src = def.src(snap);
  const titleTxt = def.titleOf ? def.titleOf(snap) : def.title;
  const off = downReason(src);
  const fields = off ? [['✅ 状态', '离线'], ['⚠️ 原因', off, true]] as ReturnType<CardDef['fields']> : def.fields(snap);
  const disks = !off && def.disks ? def.disks(snap) : undefined;
  const list = !off && def.list ? def.list(snap) : undefined;

  /* Esc peels one layer at a time: the modal first, then the panel. Same order as the prototype. */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (raw) setRaw(false); else onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [raw, onClose]);

  return (<T>
    <>
      <aside className="panel" aria-label="详情面板">
        <div className="ph">
          <span className={'dot ' + (off ? 'off' : def.dot(snap))} />
          {titleTxt}
          <button onClick={onClose} title="关闭 (Esc)" aria-label="关闭">×</button>
        </div>
        <div className="pbody">
          <section>
            <div className="st">全字段</div>
            <div className="fgrid">
              {fields.map(([k, v, w], i) => (
                <div key={i} className={w ? 'w' : undefined}><span>{k}</span><b>{v}</b></div>
              ))}
            </div>
          </section>
          {def.id === 'omen' && !off && !snap.demo ? <Trend suspended={raw} /> : null}
          {def.id === 'hermes' && !off && !snap.demo ? <ModeSwitch /> : null}
          {disks && disks.length ? <Disks disks={disks} /> : null}
          {list ? (
            <section>
              <div className="st">{or(def.listTitle, '列表')}</div>
              <div className="tlist">
                {list.length ? list.map((r) => (
                  <div key={r.k} className="ti"><span>{r.left}</span><b className={r.dim ? 'dn' : undefined}>{r.right}</b></div>
                )) : <div className="ti"><span className="dn">（空）</span></div>}
              </div>
            </section>
          ) : null}
          <div className="pfoot"><button onClick={() => setRaw(true)}>查看本卡原始快照（JSON）</button></div>
        </div>
      </aside>
      {raw ? <RawModal title={titleTxt} data={src} onClose={() => setRaw(false)} /> : null}
    </>
  </T>);
}

/*
 * Disk section: a one-line summary that expands to bars. Rows over 90% are red
 * and ≥80% amber (format.ts diskLevel). The worst level is also echoed on the
 * collapsed summary line, so a >90% disk is visible without expanding. That's
 * an addition to the prototype, which only showed severity after expanding,
 * and "only anomalies light up" argues for surfacing it.
 */
function Disks({ disks }: { disks: Disk[] }) {
  const [open, setOpen] = useState(false);
  return (<T>
    <section>
      <div className="st">💾 磁盘 × {disks.length}</div>
      <button className={'dsum' + (open ? ' exp' : '')} onClick={() => setOpen(!open)} aria-expanded={open}>
        {disks.map((x, i) => {
          const lv = diskLevel(pct(x.pct));
          return <span key={i}><b>{or(x.target, '?')}</b> <span className={lv ? 'hl-' + lv : undefined}>{or(x.pct, '—')}</span>{i < disks.length - 1 ? ' ·' : ''}</span>;
        })}
        <span className="arr">▾</span>
      </button>
      {open ? (
        <div className="dlist" onClick={() => setOpen(false)}>
          {disks.map((x, i) => {
            const p = pct(x.pct), lv = diskLevel(p);
            return (
              <div key={i} className="drow">
                <span className="tgt">{or(x.target, '?')}</span>
                <div className="dbar"><i className={lv} style={{ width: Math.max(p || 0, 1.5) + '%' }} /></div>
                <span className={'pct ' + lv}>{or(x.used, '?')}/{or(x.size, '?')} · {or(x.pct, '—')}</span>
                <span className="dev">{or(x.dev, '')}</span>
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  </T>);
}

function RawModal({ title, data, onClose }: { title: string; data: unknown; onClose: () => void }) {
  return (<T>
    <div className="modal" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="mbox" role="dialog" aria-label="原始快照">
        <div className="mh">原始快照 · {title}<button onClick={onClose} aria-label="关闭">×</button></div>
        <pre>{JSON.stringify(data === undefined ? null : data, null, 2)}</pre>
      </div>
    </div>
  </T>);
}
