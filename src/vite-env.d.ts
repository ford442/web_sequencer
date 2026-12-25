/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />
/// <reference types="vitest/globals" />

declare module '*.wasm?init' {
  const initWasm: (options?: WebAssembly.Imports) => Promise<WebAssembly.Instance>;
  export default initWasm;
}

declare module '*.wasm' {
  const value: unknown;
  export default value;
}

declare module '*.wasm?url' {
  const url: string;
  export default url;
}

/**
 * Build-time define (scripts/openrb338-flavour.mjs): true in a build that can
 * load openrb338.wasm. The worklet project declares it in
 * src/audio-worklets/openrb338Flavour.d.ts (excluded from this program).
 */
declare const __HYPHON_OPENRB338__: boolean | undefined;

/**
 * openrb338.wasm's hashed asset URL (bundled by default), `null` in a
 * `HYPHON_OPENRB338=0` stub build (scripts/openrb338-flavour.mjs).
 */
declare module 'virtual:hyphon-openrb338-wasm' {
  const url: string | null;
  export default url;
}

interface ImportMetaEnv {
  /**
   * Opt-in URL of a locally built openrb338.wasm (GPL-3.0-only; see
   * docs/audio-engine/openrb-lowpass.md), for private development builds. It
   * overrides the bundled URL. Unset in every published build, which plays
   * the bundled module.
   */
  readonly VITE_OPENRB338_WASM_URL?: string;
  /** `wss:` address of the collab signalling relay (tools/collab-signal). Unset: no rooms, except in dev. */
  readonly VITE_COLLAB_SIGNAL_URL?: string;
  /** JSON array of RTCIceServer, in place of the default STUN servers (docs/adr/0002-collab-transport.md). */
  readonly VITE_COLLAB_ICE_SERVERS?: string;
}
