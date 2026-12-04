/// <reference types="vite/client" />
// vite/client provides the `*?raw` module declaration (file inlined as a string) — furniture OBJ/MTL batches use this path.
// ?glbraw (v42.1): binary assets inlined losslessly as base64 (provided by the Vite plugin binary-raw-base64, see vite.config.ts)
declare module '*?glbraw' {
  const content: string;
  export default content;
}
