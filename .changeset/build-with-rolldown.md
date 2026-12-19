---
'livekit-client': minor
---

Build the package with Rolldown instead of Rollup. Each entry now has one bundled declaration file at the path it had before (`dist/src/index.d.ts`, `dist/core/types/src/core.d.ts`). The per-module declaration files below `dist/src` are no longer published
