import { useEffect, useRef, useState } from 'react';
import { tokenize, useLang, T } from '../i18n';

/*
 * Inference-mode switch (11-18 the project owner; 11-19 revised to two tiers aligned with ~/ai/LOCAL-MODELS.md):
 * the mode bar inside the Hermes card detail panel. Modes = the daily/swarm tiers of
 * switch-inference-mode.sh (backend /api/mode is read-only live state, POST /api/mode/switch
 * ignites apply). Switching stops the serving engine — 45s grace period, several minutes
 * overall — so every click must pass one confirm double-confirmation (aligned with the
 * "dangerous operations need a nod first" rule). Progress detection: backend switching =
 * the subprocess is running or the ~/ai/.engine-maintenance marker is present. DetailPanel
 * is desktop-only (App never mounts this component on /wall), so the TV is unaffected.
 */

interface ModeDef { id: string; label: string; line: string; desc: string }
interface ModeStatus {
  current?: string; switching?: boolean; error?: string;
  log?: string | null; last?: string | null; modes?: ModeDef[];
}

/* 11-19 i18n: backend mode copy is Chinese; in EN mode override label/line/desc with the local matching translations. */
const MODES_EN: Record<string, { label: string; line: string; desc: string }> = {
  daily: {
    label: 'Daily',
    line: '3090 Strata Gyro-S@8080 brain+compression+Hindsight; 3070 bge-m3@8310+reranker@8311 resident, multimedia on-demand',
    desc: 'Daily tier (11-19 decision, replaces the old 4 modes). Gyro-S TQ1_0, 131K window ×2 slots, elastic vision; TTS/CCORE start on use, stop after; rollback engine swift-iq3_xxs.',
  },
  swarm: {
    label: 'Swarm',
    line: '3090 Bonsai27B@8090 brain+Hindsight + 3070 Qwen3.6-35B MoE@8123 sub-agents (ncmoe36, 1 lane); multimedia yields',
    desc: 'Coding/swarm tier: Bonsai PTQ1 — strong concurrency, fast, lower accuracy needs re-correction; sub-agent coding on the laptop (RSS ~13G, mutually exclusive with TTS/CCORE); bge-m3 stays resident.',
  },
};

const CUR: Record<string, string> = {
  daily: '日常 · Strata Gyro-S 主力', swarm: 'Swarm · Bonsai27B 主力',
  switching: '切换中…', unknown: '实况未知',
};

export function ModeSwitch() {
  const [st, setSt] = useState<ModeStatus | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const tick = () => {
      fetch('/api/mode', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d) => { if (alive.current) setSt(d as ModeStatus); })
        .catch(() => { /* retry next round */ });
    };
    tick();
    const t = setInterval(tick, 8000);
    return () => { alive.current = false; clearInterval(t); };
  }, []);

  const cur = st?.current ?? 'unknown';
  const switching = !!st?.switching;

  const doSwitch = async (m: ModeDef) => {
    if (!window.confirm(tokenize(
      `切到「${m.label}」？\n${m.line}\n切换会停当前引擎（约数分钟不可用，45s 宽限期），` +
      `Hermes 会话可能落到后备链。\n点击=明确授权执行。`))) return;
    setBusy(true);
    setOpen(null);
    try {
      const r = await fetch('/api/mode/switch', {
        method: 'POST', cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: m.id }),
      });
      const d = await r.json();
      if (!d.ok) window.alert(tokenize('点火失败：' + (d.error || '未知错误')));
    } catch (e) { /* the 8s poll bar will show switching */ }
    setBusy(false);
  };

  const lang = useLang();
  const vmodes = (st?.modes || []).map((m) => (lang === 'en' && MODES_EN[m.id] ? { ...m, ...MODES_EN[m.id] } : m));
  const curName = CUR[cur] || cur;
  return (<T>
    <section>
      <div className="st">推理模式 · {lang === 'en' ? tokenize(curName) : curName}{switching ? ' · 🔄 切换进行中' : ''}</div>
      <div className="mchips">
        {vmodes.map((m) => (
          <button key={m.id} type="button"
            className={'mchip' + (m.id === cur ? ' on' : '')}
            disabled={busy || switching}
            title={m.desc}
            onClick={() => setOpen(open === m.id ? null : m.id)}>
            {m.id === cur ? '● ' : ''}{m.label}
          </button>
        ))}
      </div>
      {open ? (() => {
        const m = vmodes.find((x) => x.id === open);
        if (!m) return null;
        return (
          <div className="mdesc">
            <div><b>{m.label}</b> — {m.line}</div>
            <div>{m.desc}</div>
            <button type="button" className="mbtn" disabled={busy || switching} onClick={() => doSwitch(m)}>
              {busy ? '点火中…' : switching ? '切换进行中…' : m.id === cur ? '已是当前 · 重新应用' : `切到 ${m.label}`}
            </button>
          </div>
        );
      })() : null}
      {switching && st?.log ? <div className="mnote">切换日志：{st.log}（完成后 8s 内自动转新档位）</div> : null}
      {st?.last ? <div className="mnote">{st.last}</div> : null}
    </section>
  </T>);
}
