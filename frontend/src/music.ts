/*
 * BGM (the original call, 10-29): soothing ambient loop for /wall and desk.
 *
 * 3 CC-BY 4.0 tracks (Kevin MacLeod, incompetech.com — attribution kept in
 * DECISIONS.md / README), re-encoded 96kbps mono to keep dist small, served
 * statically by the same FastAPI catch-all as the app shell (/music/*.mp3).
 *
 * Behavior:
 *   - Default ON, volume fixed 0.25. Track ends → next track (cyclic).
 *   - Autoplay policy: Ch56 (the TV, Tizen 4.0) predates Chromium's
 *     gesture-required autoplay policy (landed Ch66) → /wall plays on load.
 *     Modern desktop browsers block first play until a user gesture → we
 *     auto-start on the first pointerdown/keydown (L2 is interactive, so
 *     one happens). The header 🔊/🔇 toggle also forces start-on-click.
 *   - Preference persists in localStorage (key hd-music: 'on'|'off').
 *
 * Ch56 constraint (see Ambient.tsx header): no AbortController/padStart/
 * Array.from/lookbehind regex etc. .play() returns a promise in Ch56.
 */
const TRACKS = ['/music/track1.mp3', '/music/track2.mp3', '/music/track3.mp3'];
const VOLUME = 0.25;
const LS_KEY = 'hd-music';

type Listener = (on: boolean, playing: boolean) => void;

let audio: HTMLAudioElement | null = null;
let idx = 0;
let on = true;
let playing = false;
let gestureBound = false;
const listeners: Listener[] = [];

function emit() {
  for (let i = 0; i < listeners.length; i++) listeners[i](on, playing);
}

function setPlaying(v: boolean) {
  if (v !== playing) { playing = v; emit(); }
}

function bindGestureOnce() {
  if (gestureBound) return;
  gestureBound = true;
  const go = function () {
    window.removeEventListener('pointerdown', go);
    window.removeEventListener('keydown', go);
    if (on) start();
  };
  window.addEventListener('pointerdown', go);
  window.addEventListener('keydown', go);
}

export function start() {
  if (!on) return;
  if (!audio) {
    audio = new Audio();
    audio.volume = VOLUME;
    audio.addEventListener('ended', function () {
      idx = (idx + 1) % TRACKS.length;
      start();
    });
  }
  if (audio.src !== TRACKS[idx]) audio.src = TRACKS[idx];
  const p: Promise<void> = audio.play();
  p.then(function () { setPlaying(true); })
   .catch(function () { setPlaying(false); bindGestureOnce(); });
}

export function pause() {
  if (audio) audio.pause();
  setPlaying(false);
}

export function toggleMusic() {
  on = !on;
  try { localStorage.setItem(LS_KEY, on ? 'on' : 'off'); } catch (e) { /* private mode */ }
  if (on) { start(); } else { pause(); }
  emit();
}

export function musicState(): { on: boolean; playing: boolean } {
  return { on, playing };
}

export function onMusicChange(cb: Listener): () => void {
  listeners.push(cb);
  cb(on, playing); // sync immediately
  return function () {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}

/** Call once at app mount. */
export function initMusic() {
  let pref: string | null = null;
  try { pref = localStorage.getItem(LS_KEY); } catch (e) { /* ignore */ }
  on = pref !== 'off';
  if (on) start();
  emit();
}
