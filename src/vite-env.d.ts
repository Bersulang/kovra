/// <reference types="vite/client" />

// Prism's language packs are plain scripts that register themselves on the global `Prism` (src/lib/highlight.worker.ts)
declare module "prismjs/components/*";
