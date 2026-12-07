// Build-time define (scripts/openrb338-flavour.mjs): true in a build that bundles
// openrb338.wasm (GPL-3.0-only) — the default; false with HYPHON_OPENRB338=0. Absent
// under Vitest, so read it through `typeof` (see isOpenrb338ModuleBundled).
// Declared here so both the worklet and the app tsconfig see it.
declare const __HYPHON_OPENRB338__: boolean | undefined;
