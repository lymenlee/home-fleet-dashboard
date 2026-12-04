import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

/*
 * Build / serve configuration.
 *
 * Dependencies — why there is no @vitejs/plugin-react:
 *   Vite's built-in esbuild already compiles TSX with the automatic JSX runtime
 *   (picked up from tsconfig "jsx": "react-jsx"). The plugin would only add
 *   Babel-based Fast Refresh in dev, so it isn't worth pulling the Babel tree in
 *   under the "near-zero deps" rule. The only cost is that dev edits do a full reload.
 *   Invalidated if: we need HMR state preservation, or a Babel-only transform
 *   (e.g. React Compiler).
 *
 * Why there is no react-router:
 *   There are exactly two routes ('/' and '/wall'), no links between them and no
 *   nested layouts. Reading location.pathname once in main.tsx is a few lines and
 *   adds no runtime code that might use post-ES2019 built-ins (see the target note
 *   below). I considered react-router v6/v7 and rejected it because it's ~15KB gz
 *   with nothing to route. Invalidated if: L2/L3 grows real navigation (per-device
 *   pages, /twin inside the SPA).
 *
 * build.target = es2015 / cssTarget = chrome56:
 *   TV user-agent measured in person (diagnostic box, 10-28): Tizen 4.0 = **Chrome/56.0.2924.0** (§8#4 previously
 *   estimated Chromium 69 from the "official spec" — wrong). Ch56 supports all of ES2015 (incl. async/await since Ch55),
 *   but does not support: ES modules (Ch61) → the build must emit IIFE/CJS-compatible syntax (achieved via es2015);
 *   CSS grid (Ch57) → layout uses flexbox throughout; variable fonts (Ch66) → fonts use static-weight woff2;
 *   flexbox gap (Ch84) / inset (Ch87) / clamp (Ch79) avoided as before.
 *   esbuild lowers syntax only and does not polyfill built-ins: the source hand-avoids Object.fromEntries/Array#at/
 *   replaceAll/queueMicrotask (Ch71)/globalThis (Ch71) etc. (dist scanned — all zero).
 *   React 18.3's official output is itself ES5-style, and queueMicrotask/MessageChannel both have typeof
 *   guards (10-28 audit of node_modules source), so Ch56 can run it.
 *   Invalidated if: the wall switches to an HDMI kiosk Chromium (Plan B) → target can be relaxed.
 *
 * Proxy:
 *   Both dev and preview forward /api to the existing FastAPI backend on loopback
 *   8790. In production dist/ is served by FastAPI itself (same origin), so the
 *   proxy only exists for the toolchain servers, and the frontend always uses
 *   relative '/api/...' URLs — no base-URL config, no CORS.
 */
const API = 'http://127.0.0.1:8790';
const proxy = { '/api': { target: API, changeOrigin: false } };

// ?glbraw (v42.1 Blender track): binary assets (GLB etc.) inlined losslessly as base64.
// Vite's built-in ?raw cannot be used: the file is decoded to a string as UTF-8, which is lossy for binary bytes
// (invalid sequences → U+FFFD), breaking the GLB's JSON chunk and making runtime GLTFLoader throw
// "Unexpected non-whitespace character after JSON" (first casualty: 10-31 poc_blob).
// base64 is pure ASCII and safe inside JS strings; decoded at runtime via atob (available in Ch56).
const binaryRawPlugin: Plugin = {
  name: 'binary-raw-base64',
  enforce: 'pre',
  load(id) {
    if (!id.endsWith('?glbraw')) return;
    const file = id.split('?')[0];
    return `export default ${JSON.stringify(readFileSync(file).toString('base64'))};`;
  },
};

export default defineConfig({
  base: '/',
  plugins: [binaryRawPlugin],
  appType: 'spa', // SPA history fallback: GET /wall → index.html in dev AND preview
  build: {
    target: 'es2015',
    cssTarget: 'chrome56',
    outDir: 'dist',
    assetsInlineLimit: 0, // keep woff2 as real files (cacheable, visible in dist/)
    // Ch56 has no ES modules (Ch61): do not rely on rollupOptions (Vite's HTML entry silently ignores iife);
    // instead, after build, scripts/de-module.mjs strips type="module" down to a classic script
    // (single-entry bundle with no module statements; assertion checks guard against regressions). See that script's header comment.
  },
  server: { host: '127.0.0.1', proxy },
  preview: { host: '127.0.0.1', proxy },
});
