// esbuild lowers syntax but does not polyfill runtime APIs. Check the final
// single-entry bundle for APIs that fail on Chromium 56. If the build emits
// multiple chunks, extend this check to cover all of them.
import { readFileSync, writeFileSync } from 'node:fs';

const html = readFileSync('dist/index.html', 'utf8');
const m = html.match(/<script[^>]+src="([^"]+\.js)"/);
if (!m) throw new Error('legacy-api: no main script tag in index.html');
const path = 'dist' + m[1];
let js = readFileSync(path, 'utf8');

// Use the legacy aliases before scanning.
const repl = [
  [/\btrimStart\s*\(/g, 'trimLeft('],
  [/\btrimEnd\s*\(/g, 'trimRight('],
];
for (const [re, to] of repl) {
  const n = (js.match(re) || []).length;
  if (n) console.log(`legacy-api: ${re.source} → ${to} ×${n}`);
  js = js.replace(re, to);
}

// Fail the build if any listed unsupported APIs remain.
const banned = [
  ['Object.fromEntries', /Object\.fromEntries\b/],
  ['String#replaceAll', /\.replaceAll\s*\(/],
  ['Array#flat/flatMap', /\bflat(?:Map)?\s*\(/],
  ['Array#at', /\.at\s*\(\s*-?\d/],
  ['Promise.allSettled', /Promise\.allSettled\b/],
  ['globalThis', /\bglobalThis\b/],
  ['String#matchAll', /\.matchAll\s*\(/],
  ['trimStart (remaining)', /\btrimStart\s*\(/],
  ['trimEnd (remaining)', /\btrimEnd\s*\(/],
];
// React guards queueMicrotask with typeof and falls back to setTimeout.
const hits = [];
for (const [name, re] of banned) {
  const mm = js.match(re);
  if (mm) hits.push(`${name} ×${mm.length}`);
}
if (hits.length) {
  writeFileSync(path, js); // Leave the rewritten bundle available for inspection.
  throw new Error('legacy-api: unsupported APIs in the Chromium 56 bundle: ' + hits.join(', '));
}
writeFileSync(path, js);
console.log('legacy-api: compatibility checks passed');
