// Chromium 56 ignores module scripts. Use a classic deferred script for
// the single Vite bundle, and keep defer so React mounts after HTML parsing.
// Revisit this strategy if the build adds entry points or dynamic imports.
import { readFileSync, writeFileSync } from 'node:fs';

const html = readFileSync('dist/index.html', 'utf8');

// Reject module statements before changing the HTML tag.
const jsMatch = html.match(/<script[^>]+src="([^"]+\.js)"/);
if (!jsMatch) throw new Error('de-module: no main script tag in index.html');
const jsPath = 'dist' + jsMatch[1];
const js = readFileSync(jsPath, 'utf8');
const bad = js.match(/^(?:import|export)[\s{]/m);
if (bad) throw new Error('de-module: module statement in classic bundle: ' + bad[0].trim());

const out = html.replace(
  /<script type="module" crossorigin src=/g,
  '<script defer src='
);
if (out === html) throw new Error('de-module: no matching module script tag; check the Vite output');
writeFileSync('dist/index.html', out);
console.log('de-module: converted the module tag to a classic deferred script');
