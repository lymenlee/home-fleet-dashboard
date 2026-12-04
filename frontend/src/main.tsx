import { createRoot } from 'react-dom/client';
import { App, type Mode } from './App';
import { TwinPage } from './twin/TwinPage';
import { LangProvider, type Lang } from './i18n';
import './styles.css';

/*
 * Routing = pathname checks (no react-router; see vite.config.ts).
 * '/twin' → L3 3D twin (independent component tree, §4.3);
 * '/wall' (and anything below it) → wall mode; everything else → desk.
 * The SPA fallback (Vite appType 'spa' in dev/preview, FastAPI StaticFiles+fallback
 * in prod) has to serve index.html for these routes.
 * Assumption: the app is mounted at the origin root (base '/'). Invalidated if
 * FastAPI mounts dist under a sub-path. Then set `base` and strip it here.
 */
const path = window.location.pathname;
const root = createRoot(document.getElementById('root') as HTMLElement);
if (/^\/twin(\/|$)/.test(path)) {
  document.documentElement.className = 'twin';
  root.render(<TwinPage />);
} else {
  const mode: Mode = /^\/wall(\/|$)/.test(path) ? 'wall' : 'desk';
  document.documentElement.className = mode;
  // LangProvider uses a render-prop: a language change re-renders the whole App tree directly, and the translation layer (T) takes effect at the root.
  root.render(<LangProvider>{(_lang: Lang) => <App mode={mode} />}</LangProvider>);
}

/*
 * After a successful mount, remove the ES5 diagnostic box from index.html (for debugging black screens on the old TV).
 * Only removed when "root actually rendered content"; if React crashed, root stays empty and the diagnostic box remains, showing the error.
 */
setTimeout(() => {
  const r = document.getElementById('root');
  const diag = document.getElementById('diag');
  if (r && r.childNodes.length > 0 && diag) diag.remove();
}, 1500);
