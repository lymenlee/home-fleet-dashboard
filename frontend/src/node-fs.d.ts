// Minimal ambient node:fs declaration — used only by the binary-raw-base64 plugin in
// vite.config.ts at build time (read GLB binary → inline as base64); the runtime
// bundle never references node:fs. The zero-dependency rule skips @types/node, so the
// one API we use is declared by hand here.
declare module 'node:fs' {
  export function readFileSync(path: string): { toString(encoding: 'base64'): string };
}
