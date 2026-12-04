#!/usr/bin/env node
/*
 * v53.0 acceptance: four-row layout + elite frames, against a running `vite preview`.
 *
 *   node scripts/v53-check.mjs [baseUrl] [chromePath]
 *
 * Same CDP-pipe skeleton as verify.mjs and for the same reason (no Playwright
 * dependency, no extra listening port).
 *
 * Every /api/all is served from memory here: one real snapshot is fetched up front,
 * and each scenario applies a mutation before fulfilling. That differs from verify's
 * pass-through on purpose. The glow check needs to know exactly which payload the
 * page rendered, and a pass-through can change between our read and the page's. It
 * also makes a page load instant instead of hitting the backend's 0–20s collectors.
 * The "live" scenario is the unmodified real snapshot.
 *
 * glowOf() below restates the formula instead of importing eliteGlow: it's the
 * independent oracle, so a wrong constant in cards.tsx fails here. If the project owner
 * retunes the wattage range, change both.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.argv[2] || 'http://localhost:8799';
/* Temp dir, not .verify/ like verify.mjs: .verify/profile is tracked in git, so every run there dirties the tree. */
const TMP = mkdtempSync(join(tmpdir(), 'v53-check-'));
const ROOT = new URL('../../', import.meta.url).pathname;

function findChrome() {
  if (process.argv[3]) return process.argv[3];
  const root = join(process.env.HOME, '.cache/ms-playwright');
  /* 11-03: prefer the headless shell (Playwright's headless-equivalent binary). Full chromium's
   * --headless=new has a bug on this machine: navigation to 127.0.0.1 pages hangs forever
   * (loopback connections never complete; external sites work), confirmed while debugging the
   * v53 regression hang on 11-03; the headless shell passes the same URL instantly. */
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    const p = join(root, d, 'chrome-headless-shell-linux64/chrome-headless-shell');
    if (d.startsWith('chromium_headless_shell-') && existsSync(p)) return p;
  }
  for (const d of existsSync(root) ? readdirSync(root) : []) {
    const p = join(root, d, 'chrome-linux64/chrome');
    if (d.startsWith('chromium-') && existsSync(p)) return p;
  }
  throw new Error('no chromium found; pass path as argv[3]');
}

const proc = spawn(findChrome(), [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  '--remote-debugging-pipe', '--user-data-dir=' + join(TMP, 'profile'), 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const wr = proc.stdio[3], rd = proc.stdio[4];

let seq = 0, buf = '';
const pending = new Map(), listeners = [];
rd.on('data', (chunk) => {
  buf += chunk.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result); }
    else for (const l of listeners) l(msg);
  }
});
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej });
  wr.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

let S;
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, S);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception.description);
  return r.result.value;
};

/* Current scenario: real snapshot → what the page receives. */
let real, payload;
listeners.push(async (m) => {
  if (m.method !== 'Fetch.requestPaused') return;
  const { requestId, request } = m.params;
  if (!request.url.includes('/api/all')) return send('Fetch.continueRequest', { requestId }, m.sessionId);
  return send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(payload)).toString('base64') }, m.sessionId);
});

/* Waits past the .9s box-shadow transition so computed values are final. */
async function open(path, w, h, mutate) {
  payload = JSON.parse(JSON.stringify(real));
  if (mutate) mutate(payload);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true }));
  await send('Page.enable', {}, S);
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, S);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] }, S);
  await send('Page.navigate', { url: BASE + path }, S);
  for (let i = 0; i < 80; i++) { await sleep(250); if (await ev(`!!document.querySelector('.card:not(.pending)')`)) break; }
  await ev(`document.fonts.ready.then(()=>1)`);
  await sleep(1300);
  return () => send('Target.closeTarget', { targetId });
}

const EXPECTED_ROWS = [['omen', 'alienware'], ['hermes', 'ninfer', 'qwen35_9b'], ['nas', 'codex', 'printer', 'claude'], ['todo', 'todoist', 'cron']];
const css = (id, prop) => ev(`getComputedStyle(document.querySelector('[data-card="${id}"]')).getPropertyValue(${JSON.stringify(prop)})`);
const glow = async (id) => parseFloat(await css(id, '--glow'));

async function checkLayout(tag) {
  const g = await ev(`(()=>{
    const cards=[...document.querySelectorAll('.card')].map(c=>{const r=c.getBoundingClientRect();return {id:c.dataset.card,top:c.offsetTop,left:c.offsetLeft,
      bot:r.bottom,t:r.top,cl:r.left,cr:r.right,clip:c.scrollHeight-c.clientHeight};});
    const foot=document.querySelector('.foot');
    return {cards,scrollH:document.documentElement.scrollHeight,vh:innerHeight,footTop:foot?foot.getBoundingClientRect().top:null,
      h2:[...document.querySelectorAll('.zone h2')].map(e=>({t:e.getBoundingClientRect().top,b:e.getBoundingClientRect().bottom,l:e.getBoundingClientRect().left,r:e.getBoundingClientRect().right})),
      h2n:document.querySelectorAll('.zone h2').length,bands:document.querySelectorAll('.zone').length};
  })()`);
  const tops = [...new Set(g.cards.map((c) => c.top))].sort((a, b) => a - b);
  const rows = tops.map((t) => g.cards.filter((c) => c.top === t).sort((a, b) => a.left - b.left));
  const ids = rows.map((r) => r.map((c) => c.id));
  check(`${tag}: rows by offsetTop`, JSON.stringify(ids) === JSON.stringify(EXPECTED_ROWS), JSON.stringify(ids));
  const gaps = rows.slice(1).map((r, i) => Math.round(Math.min(...r.map((c) => c.t)) - Math.max(...rows[i].map((c) => c.bot))));
  check(`${tag}: adjacent rows don't overlap`, gaps.every((x) => x >= 0), 'gaps(px)=' + gaps.join(','));
  const bottom = Math.max(...g.cards.map((c) => c.bot));
  check(`${tag}: no scroll, bottom card inside viewport`, g.scrollH <= g.vh + 1 && bottom <= g.vh, `scrollH=${g.scrollH} vh=${g.vh} bottom=${Math.round(bottom)}`);
  const clipped = g.cards.filter((c) => c.clip > 0).map((c) => c.id + ':' + c.clip);
  check(`${tag}: no card content clipped`, clipped.length === 0, clipped.join(' '));
  /* v54: zone labels moved vertical, beside the band's left edge (same height, offset horizontally): the
   check is now real 2D rect overlap (vertical AND horizontal intersection). The old vertical-only check
   mis-flagged labels as "touched by a card"; h2.r < card.cl means no overlap. */
  const hit = g.h2.some((h) => g.cards.some((c) => c.t < h.b && c.bot > h.t && c.cl < h.r && c.cr > h.l));
  check(`${tag}: 3 zone labels beside 4 bands, none overlapping a card`, g.h2n === 3 && g.bands === 4 && !hit);
  if (g.footTop !== null) check(`${tag}: cards clear of footer`, bottom <= g.footTop, `bottom=${Math.round(bottom)} foot=${Math.round(g.footTop)}`);
}

const clamp01 = (x) => Math.min(1, Math.max(0, x));
function glowOf(s, id) {
  if (id === 'ninfer') {
    const n = s.ninfer || {};
    /* §2.8 dynamic engine card restated: active = base_url port → engine; on 8090, NInfer/llama share the h90 probe */
    const base = ((s.hermes || {}).model_base) || '';
    const be = n.backend || '';
    const resident = be === 'Strata' ? 'strata' : be === 'llama-server' ? 'llama'
      : be === 'NInfer' ? 'ninfer' : be.includes('Route-A') ? 'routea' : 'other';
    /* kind must match cards.tsx activeEngine: on 8090 pick by resident identity (llama/routea/ninfer). */
    const kind = base.includes(':8124') ? 'routea' : base.includes(':8080') ? 'strata'
      : base.includes(':8090') ? (resident === 'llama' ? 'llama' : resident === 'routea' ? 'routea' : 'ninfer') : resident;
    const alive = kind !== 'other' && n.up !== false && n.status !== 'unreachable'
      && (kind === 'strata' ? (n.h80 && n.h80.status === 'ok')
        : kind === 'routea' ? (n.h124 && n.h124.status === 'ok')
        : (n.h90 && n.h90.status === 'ok'));
    const p = n.gpu && n.gpu.power;
    return alive && typeof p === 'number' ? clamp01((p - 30) / 320) : 0;
  }
  return 0;
}

/* Scenarios force the "other" preconditions healthy so a real outage during the run can't flip them.
   After §2.8 dynamization, pin base_url=8090: NInfer engine scenarios must pin the NInfer view
   (the live base may be Strata@8080). */
const healthy = (j) => {
  j.ninfer = Object.assign({}, j.ninfer, { h90: { status: 'ok', version: 'sim' }, gpu: Object.assign({}, (j.ninfer || {}).gpu) });
  delete j.ninfer.up; delete j.ninfer.status;
  j.alienware = Object.assign({}, j.alienware, { up: true, gpu: Object.assign({}, (j.alienware || {}).gpu) });
  delete j.alienware.status;
   j.hermes = Object.assign({}, j.hermes, { model_base: 'http://localhost:8090/v1' });
};
const power = (nin) => (j) => { healthy(j); if (nin !== null) j.ninfer.gpu.power = nin; };

const glowTable = [];
async function scenario(tag, mutate, fn) {
  const close = await open('/wall', 1536, 748, mutate);
  await fn(tag);
  await close();
}
const recordGlow = async () => {
  const row = { ninfer: await glow('ninfer') };
  glowTable.push(row);
  return row;
};

try {
  real = await (await fetch(BASE.replace('//localhost', '//127.0.0.1') + '/api/all')).json();
  console.log(`live: ninfer.gpu.power=${real.ninfer && real.ninfer.gpu && real.ninfer.gpu.power}W`);

  /* ---------------- layout, both modes, both viewports ---------------- */
  for (const [path, w, h, shotName] of [['/wall', 1536, 748, 'wall-1536x748-v53.png'], ['/wall', 1920, 1080, 'wall-1920x1080-v53.png'], ['/', 1536, 748], ['/', 1920, 1080]]) {
    const tag = `${path === '/' ? 'desk' : 'wall'} @${w}×${h}`;
    const close = await open(path, w, h);
    await checkLayout(tag);
    if (shotName) writeFileSync(join(ROOT, shotName), Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, S)).data, 'base64'));
    if (path === '/') { const ids = await ev(`[...document.querySelectorAll('.card.elite')].map(c=>c.dataset.card)`); check(`${tag}: elite cards = NInfer+9B(3070L)`, ids.length === 2 && ['ninfer','qwen35_9b'].every(i => ids.includes(i)) && (await css('ninfer','border-top-width')) === '3px', ids.join(',')); }
    await close();
  }

  /* ---------------- glow mapping (NInfer + Qwen3.5-9B·3070L = two elite cards) ---------------- */
  await scenario('live snapshot', null, async () => {
    const r = await recordGlow();
    const want = glowOf(payload, 'ninfer');
    check('glow live ninfer = formula ±.01', Math.abs(r.ninfer - want) <= 0.01, `css=${r.ninfer} formula=${want.toFixed(4)}`);
    /* frame visuals, in the same page */
    const others = await ev(`[...document.querySelectorAll('.card:not(.elite)')].map(c=>c.dataset.card+':'+getComputedStyle(c).borderTopWidth)`);
    check('frame: ninfer elite 3px (v53.1)', (await css('ninfer', 'border-top-width')) === '3px');
    check('frame: the other 10 cards stay 1px', others.length === 10 && others.every((x) => x.endsWith(':1px')), others.filter((x) => !x.endsWith(':1px')).join(' '));
    check('frame: no --glow on other cards', (await css('hermes', '--glow')).trim() === '');
    const tr = await css('ninfer', 'transition-property');
    check('frame: transition on box-shadow, no keyframe animation', /box-shadow/.test(tr) && (await css('ninfer', 'animation-name')) === 'none', tr);
  });
  await scenario('ninfer 348W', (j) => {
    power(348)(j);
    /* 11-14 fix: this scenario pins the 8090 NInfer shape (healthy() sets model_base→8090). Idle
       detection reads speed_1m — in the real fixture 8090 is stopped (Strata is the main engine) so the
       window is always empty, the card falls into the 11-03 idle dim layer, and the 37.8px dynamic-glow
       assertion is hollowed out. 348W = full load, semantically it must have 1m inference activity, so
       inject a busy window explicitly to keep the scenario self-consistent. */
    j.ninfer.speed_1m = { tps: 30.0, req_done: 4 };
  }, async () => {
    const r = await recordGlow();
    check('glow ninfer 348W ≥ .98', r.ninfer >= 0.98, String(r.ninfer));
    const sh = await css('ninfer', 'box-shadow');
    check('dynamic shadow blur follows --glow (≈37.8px (v53.1a))', /\b37\.\d+px/.test(sh), sh);
    writeFileSync('/tmp/wall-1536x748-v53-fullload.png', Buffer.from((await send('Page.captureScreenshot', { format: 'png' }, S)).data, 'base64'));
  });
  await scenario('ninfer 30W', power(30), async () => {
    const r = await recordGlow();
    check('glow ninfer 30W ≤ .02 (floor)', r.ninfer <= 0.02, String(r.ninfer));
  });
  await scenario('ninfer 400W', power(400), async () => {
    const r = await recordGlow();
    check('glow ninfer clamps 400W → 1', r.ninfer === 1, JSON.stringify(r));
  });

  /* ---------------- cascade: anomalies beat the elite frame ---------------- */
  const RED = /^rgba?\(248, 113, 113/;
  await scenario('ninfer unreachable', (j) => { power(348)(j); j.ninfer = { status: 'unreachable', reason: '模拟：8090 无响应' }; }, async () => {
    const r = await recordGlow();
    const bc = await css('ninfer', 'border-top-color'), sh = await css('ninfer', 'box-shadow');
    check('ninfer offline → red border (.offline wins)', RED.test(bc), bc);
    check('ninfer offline → --glow 0', r.ninfer === 0, String(r.ninfer));
    check('ninfer offline → glow replaced by red shadow', RED.test(sh) && !/56, 189, 248/.test(sh), sh);
    check('ninfer offline: frame stays 3px (v53.1)', (await css('ninfer', 'border-top-width')) === '3px');
  });
  /* The real outage shape: the collector still answers, probe null, no up:false → downReason null.
     The 8090 shape must pin the 8090 identity as NInfer — otherwise a live payload's backend is Route-A,
     activeEngine resolves routea (h124 still ok) and never turns red. The h124 shape (current deployment:
     Route-A @8124 stopped) has its own case below. */
  await scenario('ninfer engine dead (h90 null, 200W)', (j) => {
    power(200)(j); j.ninfer.h90 = null;
    j.ninfer.backend = 'NInfer'; j.ninfer.model = 'NInfer 1.4.3';
    /* 11-03: engine down → the collector can't produce speed windows (no inference activity); null both windows */
    j.ninfer.speed_1m = null; j.ninfer.speed_1h = null;
  }, async () => {
    const r = await recordGlow();
    const bc = await css('ninfer', 'border-top-color');
    check('engine dead (no downReason) → red border, glow 0', RED.test(bc) && r.ninfer === 0, `${bc} glow=${r.ninfer}`);
    check('engine dead: core shows idle (speed window empty)', /空闲|idle/.test(await ev(`document.querySelector('[data-card="ninfer"] .cv').textContent`)));
  });
  await scenario('route-a engine dead (h124 null, 200W)', (j) => {
    power(200)(j);
    /* Pin the 8124 view; h124 is Route-A's probe (not 8090's h90); speed windows switch to speed_routea_* */
    j.hermes = Object.assign({}, j.hermes, { model_base: 'http://localhost:8124/v1' });
    j.ninfer.h124 = null;
    j.ninfer.speed_routea_1m = null; j.ninfer.speed_routea_1h = null;
  }, async () => {
    const r = await recordGlow();
    const bc = await css('ninfer', 'border-top-color');
    check('route-a dead (no downReason) → red border, glow 0', RED.test(bc) && r.ninfer === 0, `${bc} glow=${r.ninfer}`);
    check('route-a dead: core shows idle', /空闲|idle/.test(await ev(`document.querySelector('[data-card="ninfer"] .cv').textContent`)));
  });
  /* Non-elite cards must not inherit the elite-only red rule. */
  await scenario('hermes gateway inactive', (j) => { healthy(j); j.hermes = Object.assign({}, j.hermes, { gateway: { state: 'inactive' } }); }, async () => {
    check('non-elite dot off: Hermes unchanged, no .offline', !(await ev(`document.querySelector('[data-card="hermes"]').classList.contains('offline')`)));
  });

  /* ---------------- narrow screen: four bands still stack ---------------- */
  {
    const close = await open('/', 800, 1000);
    const m = await ev(`(()=>{const z=[...document.querySelectorAll('.zone')].map(e=>e.getBoundingClientRect());
      const c=[...document.querySelectorAll('.card')].map(e=>e.getBoundingClientRect());
      return {stack:z.every((r,i)=>!i||r.top>=z[i-1].bottom-1),contained:[...document.querySelectorAll('.zone')].every(e=>{const b=e.getBoundingClientRect();return [...e.querySelectorAll('.card')].every(x=>x.getBoundingClientRect().bottom<=b.bottom+1)}),
        flex:[...document.querySelectorAll('.zone')].map(e=>getComputedStyle(e).flexGrow+'/'+getComputedStyle(e).flexShrink).join(),
        h:[...document.querySelectorAll('.card')].every(e=>e.scrollHeight<=e.clientHeight),foot:document.querySelector('.foot').getBoundingClientRect().top>=Math.max(...c.map(r=>r.bottom))};})()`);
    check('narrow @800: bands stack, flex none, cards contained, footer last', m.stack && m.contained && m.foot && m.h && m.flex === '0/0,0/0,0/0,0/0', JSON.stringify(m));
    await close();
  }
} catch (e) {
  check('v53-check crashed', false, e.message);
} finally {
  proc.kill();
  await sleep(300);
  rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
}

console.log('\n--glow table');
for (const r of glowTable) console.log(`  glow ninfer=${String(r.ninfer).slice(0, 7)}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
