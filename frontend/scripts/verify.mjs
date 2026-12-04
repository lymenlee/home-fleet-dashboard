#!/usr/bin/env node
/*
 * Behavioural smoke test: drives a real headless Chromium against a running
 * `vite preview` and checks the interaction contract from the internal task brief.
 *
 *   node scripts/verify.mjs [baseUrl] [chromePath]
 *
 * Why CDP over --remote-debugging-pipe, hand-rolled: Playwright/Puppeteer would
 * be the obvious tool, but they're heavy dev dependencies (the brief says
 * near-zero deps and every addition needs justification), and the debugging
 * *port* variant opens another listening port, which the brief forbids beyond
 * temporary preview. The pipe needs no port and no package. The cost is ~80
 * lines of protocol plumbing.
 *
 * Fault injection: /api/all responses are intercepted with Fetch.* to simulate
 * "NInfer down" (expect the screen-wide amber pulse) and "backend failing"
 * (expect the stale banner with the last data still on screen), so neither
 * production service has to be touched.
 * Assumption: Chromium path = Playwright's cached build (present on this box).
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.argv[2] || 'http://localhost:8799';
const OUT = new URL('../.verify/', import.meta.url).pathname;
mkdirSync(OUT, { recursive: true });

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
  '--remote-debugging-pipe', '--user-data-dir=' + join(OUT, 'profile'), 'about:blank',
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

/* Poll a page condition instead of fixed sleeps: real /api/all latency varies 0–20s with the backend's 60s TTL cache. */
const waitFor = async (expr, ms = 30000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(250); }
  return false;
};

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

let S; // session id
const ev = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, S)).result.value;
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }, S); writeFileSync(join(OUT, name + '.png'), Buffer.from(r.data, 'base64')); };
const click = async (sel) => {
  const r = await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return null; const b=e.getBoundingClientRect(); return [b.x+b.width/2,b.y+b.height/2];})()`);
  if (!r) throw new Error('no element ' + sel);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
    await send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 }, S);
  await sleep(250);
};
const key = async (k, code) => {
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: k, code: code || k, windowsVirtualKeyCode: { ArrowRight: 39, ArrowLeft: 37, Escape: 27 }[k] || k.charCodeAt(0) }, S);
  await sleep(250);
};

/* interception mode: 'pass' | 'ninfer-down' | 'fail' */
let mode = 'pass';
listeners.push(async (m) => {
  if (m.method !== 'Fetch.requestPaused') return;
  const { requestId, request } = m.params;
  if (mode === 'pass' || !request.url.includes('/api/all')) return send('Fetch.continueRequest', { requestId }, m.sessionId);
  if (mode === 'fail') return send('Fetch.fulfillRequest', { requestId, responseCode: 502, responseHeaders: [], body: '' }, m.sessionId);
  // Node resolves 'localhost' to ::1 first, but preview binds 127.0.0.1
  const r = await fetch(request.url.replace('//localhost', '//127.0.0.1')); const j = await r.json();
  j.ninfer = { status: 'unreachable', reason: '模拟：8090 无响应' };
  /* Dynamic engine card (§2.8): pin base_url to the 8090 anchor so the NInfer-down mock doesn't depend on live engine state */
  j.hermes = Object.assign({}, j.hermes, { model_base: 'http://localhost:8090/v1' });
  return send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(j)).toString('base64') }, m.sessionId);
});

async function open(path, w, h) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  ({ sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true }));
  await send('Page.enable', {}, S);
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, S);
  await send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] }, S);
  await send('Page.navigate', { url: BASE + path }, S);
  for (let i = 0; i < 80; i++) { await sleep(250); if (await ev(`!!document.querySelector('.card:not(.pending)')`)) break; }
  await sleep(400);
  // 11-27: clear localStorage before each card open (previous runs remember lang/poll and pollute later assertions), then reload
  await ev('localStorage.clear()');
  await send('Page.navigate', { url: BASE + path + (path.includes('?') ? '&' : '?') + 'v=' + Date.now() }, S);
  for (let i = 0; i < 80; i++) { await sleep(250); if (await ev(`!!document.querySelector('.card:not(.pending)')`)) break; }
  await sleep(400);
  return targetId;
}

try {
  /* ---------------- desk ---------------- */
  let t = await open('/', 1920, 1080);
  check('desk: 12 cards rendered', (await ev(`document.querySelectorAll('.card').length`)) === 12);
  check('desk: zone order hw→sw→task', (await ev(`[...document.querySelectorAll('.zone h2')].map(e=>e.textContent).join('|')`)).startsWith('硬件'));
  check('desk: no ambient layer', !(await ev(`!!document.querySelector('.ambient')`)));
  check('desk: countdown visible', /^\d+s$|拉取中/.test(await ev(`document.querySelector('.cd').textContent`)));
  check('desk: interval selector 5/15/30/60', (await ev(`[...document.querySelectorAll('.hdr select option')].map(o=>o.value).join(',')`)) === '5,15,30,60');
  await shot('desk-1920');

  await click('[data-card="omen"]');
  check('click Omen → panel opens', await ev(`!!document.querySelector('.panel')`));
  check('Omen panel has trend section', await ev(`[...document.querySelectorAll('.panel .st')].some(e=>e.textContent==='趋势下钻')`));
  for (let i = 0; i < 20 && (await ev(`/加载中/.test(document.querySelector('.ph-box, .chartwrap').textContent)`)); i++) await sleep(250);
  const trendTxt = await ev(`document.querySelector('.panel .chartwrap').textContent`);
  check('trend: honest P1.5 placeholder (history 404), no synthetic curve', /时序未接入（P1\.5）/.test(trendTxt) && !(await ev(`!!document.querySelector('.chartwrap path[stroke="#38BDF8"]')`)), trendTxt.slice(0, 60));
  await key('ArrowRight');
  check('→ switches metric (tctl→tccd2)', (await ev(`document.querySelector('.panel select').value`)) === 'tccd2');
  await key('ArrowLeft'); await key('ArrowLeft');
  check('← wraps to last metric (load)', (await ev(`document.querySelector('.panel select').value`)) === 'load');
  await key('1');
  check('"1" selects 1h range', (await ev(`document.querySelector('.rbtns .on').textContent`)) === '1h');
  await key('4');
  check('"4" selects 7d range', (await ev(`document.querySelector('.rbtns .on').textContent`)) === '7d');
  await click('.panel .dsum');
  check('disk summary expands', await ev(`!!document.querySelector('.panel .dlist .drow')`));
  await shot('desk-omen-panel');
  await click('.panel .pfoot button');
  check('raw JSON modal shows Omen snapshot', /"temps"/.test(await ev(`document.querySelector('.modal pre').textContent`)));
  await key('Escape');
  check('Esc closes modal first, panel stays', !(await ev(`!!document.querySelector('.modal')`)) && (await ev(`!!document.querySelector('.panel')`)));

  await click('[data-card="omen"]');
  check('click same card again → panel closes', !(await ev(`!!document.querySelector('.panel')`)));
  await click('[data-card="nas"]');
  await click('[data-card="cron"]');
  check('click other card → switches panel', /cron/.test(await ev(`document.querySelector('.panel .ph').textContent`)));
  check('cron panel: top-5 list ≤5 rows', (await ev(`document.querySelectorAll('.panel .tlist .ti').length`)) <= 5 && (await ev(`document.querySelectorAll('.panel .tlist .ti').length`)) > 0);
  await key('Escape');
  check('Esc closes panel', !(await ev(`!!document.querySelector('.panel')`)));

  await click('[data-card="alienware"]');
  check('Alienware: disks section present', await ev(`!!document.querySelector('.panel .dsum')`));
  await key('Escape');

  // hover preview
  const r = await ev(`(()=>{const b=document.querySelector('[data-card="ninfer"]').getBoundingClientRect();return [b.x+20,b.y+20]})()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0], y: r[1] }, S); await sleep(200);
  check('hover → preview tip', /tok\/s/.test(await ev(`(document.querySelector('.tip')||{}).textContent||''`)));

  // Dynamic engine card (§2.8): live title/core follow the Hermes main engine (model_base decides it; engine not hardcoded).
  const realApi = await (await fetch('http://127.0.0.1:8790/api/all')).json();
  const mb = ((realApi.hermes || {}).model_base) || '';
  const mbPort = (mb.match(/:(8124|8080|8090)/) || [])[1] || '';
  const chTitle = await ev(`document.querySelector('[data-card="ninfer"] .ch').textContent`);
  const cvUnit = await ev(`document.querySelector('[data-card="ninfer"] .cv').textContent`);
  check('live: engine title is the 3090 engine', /· 3090/.test(chTitle), chTitle);
  if (mbPort) {
    // Title now shows the auto-detected model name (engineModelName shares its source with the core unit):
    // the tail segment of the core unit is the model the page actually renders — avoids re-doing the frontend modelDisplay mapping in the test.
    const modelInCore = cvUnit.split(' · ').slice(-1)[0].trim();
    check(`live: engine title = ${modelInCore} · 3090（镜像模型名）`,
      chTitle.startsWith(modelInCore + ' · 3090'), {chTitle, modelInCore});
    check(`live: core unit port = model_base port (${mbPort})`, cvUnit.includes('· ' + mbPort + ' ·'), cvUnit);
  }
  check('live: core shows speed (tok/s) or idle', /tok\/s|空闲|idle/.test(cvUnit), cvUnit);
  check('live: alarm silent while main engine up', !(await ev(`document.querySelector('.root').classList.contains('alarm')`)));

  /* L2 v55 (11-11): both elite cards show startup params. Assert value "shape" only, never specific
     flags (param swaps on engine migration stay green); conditions hang on API data being present
     (proc/state) — skip, don't false-fail, when the engine is down and data falls back to '—'. */
  {
    /* 3090 line: same source as the `or(n.proc,'—')` rendering — proc present means params present (up/idle render alike; '—' only when down with no proc) */
    const nLive = realApi.ninfer && typeof realApi.ninfer.proc === 'string' && realApi.ninfer.proc.length > 20;
    const ninierSub = await ev(`document.querySelector('[data-card="ninfer"] .cs')?.textContent.replace(/\s+/g,' ')`);
    // 11-14: Strata GSQ shape has no --fit (renders nc·cap·quant·pec) — assert fit only when proc
    // contains --fit (the shape-not-flag principle unchanged)
    const fitOk = !/--fit\b/.test(realApi.ninfer.proc || '') || /fit \d+k/.test(ninierSub);
    check('live: 3090 启动参数 subs（nc·fit·cap；宕机态 — 不挂）',
      nLive
        ? /nc \d+/.test(ninierSub) && fitOk && /cap \d+k/.test(ninierSub)
        : true,
      nLive ? ninierSub : 'skip (main engine down)');
    if (realApi.qwen35_9b && realApi.qwen35_9b.status === 'ok') {
      const qr = await ev(`(() => { const c = document.querySelector('[data-card="qwen35_9b"]'); const b = c.getBoundingClientRect(); return [b.x + 20, b.y + 20]; })()`);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: qr[0], y: qr[1] }, S);
      await sleep(200);
      const qSub = await ev(`document.querySelector('[data-card="qwen35_9b"] .cs')?.textContent.replace(/\s+/g,' ')`);
      const qTip = await ev(`(document.querySelector('.tip')||{}).textContent||''`);
      // 11-14 multi-engine coverage: ctx·np parseable on every engine; --no-host asserted only for the 9B llama variant
      // 11-27 mode-aware: daily-mode main = embedding service (no ctx/np, shows dim); assert ctx·np only in swarm mode
      const qNoHostOk = realApi.qwen35_9b.model !== 'bonsai2-9b' || /--no-host/.test(qTip);
      const qShape = realApi.qwen35_9b.engine_down
        ? /引擎下线/.test(qTip)
        : realApi.qwen35_9b.engine === 'embed'
          ? /dim \d+/.test(qSub) && /bge-m3/.test(qTip)
          : /ctx \d+k/.test(qSub) && /np \d+/.test(qSub);
      check('live: 3070L 引擎卡 subs（ctx·np / embed dim）+ tip（模型·端口）',
        qShape && qNoHostOk,
        [qSub, qTip]);
    }
  }

  // offline device rendering (whatever is offline live, e.g. tab)
  const offl = await ev(`[...document.querySelectorAll('.card.offline')].map(e=>e.dataset.card+':'+e.querySelector('.cv').textContent)`);
  check('offline cards render offline+reason (live)', offl.every((s) => /离线|offline/.test(s)), JSON.stringify(offl));

  // interval persistence
  await ev(`(()=>{const s=document.querySelector('.hdr select'); const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set; set.call(s,'15'); s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await sleep(200);
  check('interval choice saved to localStorage', (await ev(`localStorage.getItem('hd_poll_interval')`)) === '15');
  await send('Page.reload', {}, S); await sleep(2500);
  check('interval restored after reload', (await ev(`document.querySelector('.hdr select').value`)) === '15');
  await ev(`localStorage.removeItem('hd_poll_interval')`);

  // stale banner
  mode = 'fail';
  await waitFor(`!document.querySelector('.rbtn').disabled`);
  await click('.rbtn'); await waitFor(`!!document.querySelector('.stale')`, 10000);
  check('fetch failure → amber stale banner', /数据陈旧/.test(await ev(`(document.querySelector('.stale')||{}).textContent||''`)));
  check('stale: last data kept on screen', (await ev(`document.querySelectorAll('.card:not(.pending)').length`)) === 12);
  await shot('desk-stale');

  // screen-wide alarm
  mode = 'ninfer-down';
  await waitFor(`!document.querySelector('.rbtn').disabled`);
  await click('.rbtn'); await waitFor(`document.querySelector('.root').classList.contains('alarm')`);
  check('NInfer down → .alarm pulse on root', await ev(`document.querySelector('.root').classList.contains('alarm')`));
  check('down mock: engine title pinned back to NInfer · 3090', /NInfer · 3090/.test(await ev(`document.querySelector('[data-card="ninfer"] .ch').textContent`)));
  check('down mock: alarm tag names the main engine', /NInfer 宕机/.test(await ev(`(document.querySelector('.alarm-tag')||{}).textContent||''`)));
  check('alarm: card bg animation = pulse-*', /pulse-/.test(await ev(`getComputedStyle(document.querySelector('.card.z-sw')).animationName`)));
  await waitFor(`!document.querySelector('.stale')`, 8000);
  check('alarm: stale banner cleared on success', !(await ev(`!!document.querySelector('.stale')`)));
  await shot('desk-alarm');
  mode = 'pass';
  // the real /api/all may hit a cold 60s collector cache (ssh sources up to ~20s): wait for the poll to settle instead of a fixed sleep
  await waitFor(`!document.querySelector('.rbtn').disabled`);
  await click('.rbtn');
  await waitFor(`!document.querySelector('.root').classList.contains('alarm')`);
  check('recovery → alarm auto-clears', !(await ev(`document.querySelector('.root').classList.contains('alarm')`)));
  await send('Target.closeTarget', { targetId: t });

  /* ---------------- wall ---------------- */
  t = await open('/wall', 1536, 748);
  check('wall: 12 cards, same layout classes', (await ev(`document.querySelectorAll('.card').length`)) === 12 && (await ev(`document.querySelectorAll('.cards-hw .card.big').length`)) === 2);
  /* v53: was `.amb-dot >= 20` only, stale since the 10-29 switch to Canvas 2D (§4.1): dots now render only when
     getContext fails, so this failed on the pre-v53 HEAD too (39/40, reproduced). Accepts either real implementation. */
  check('wall: ambient layer present (canvas, or CSS dot fallback)', await ev(`(()=>{const c=document.querySelector('.ambient canvas.amb-canvas');return (!!c&&c.width>0&&c.height>0)||document.querySelectorAll('.amb-dot').length>=20})()`));
  check('wall: root pointer-events none', (await ev(`getComputedStyle(document.querySelector('.root')).pointerEvents`)) === 'none');
  check('wall: no interactive cards / no controls', (await ev(`document.querySelectorAll('.card.interactive, .hdr select, .rbtn').length`)) === 0);
  await click('[data-card="omen"]');
  check('wall: click does nothing (no panel)', !(await ev(`!!document.querySelector('.panel')`)));
  check('wall: online dot breathes', (await ev(`getComputedStyle(document.querySelector('.dot.ok')).animationName`)) === 'breathe');
  const offDot = await ev(`(()=>{const d=document.querySelector('.dot.off'); return d? getComputedStyle(d).animationName : 'n/a';})()`);
  check('wall: offline dot steady (no animation)', offDot === 'none' || offDot === 'n/a', offDot);
  check('wall @1536×748 (Tizen viewport): fits one screen, no scroll', (await ev(`document.documentElement.scrollHeight <= innerHeight + 1 && Math.max(...[...document.querySelectorAll('.card')].map(c=>c.getBoundingClientRect().bottom)) <= innerHeight`)));
  check('fonts: self-hosted Orbitron loaded', await ev(`document.fonts.ready.then(()=>document.fonts.check('600 20px Orbitron'))`));
  check('no requests to external font hosts', !(await ev(`performance.getEntriesByType('resource').some(e=>/fonts\\.googleapis|gstatic/.test(e.name))`)));
  await shot('wall-1536x748');
  await send('Target.closeTarget', { targetId: t });
} catch (e) {
  check('verify script crashed', false, e.message);
} finally {
  proc.kill();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
