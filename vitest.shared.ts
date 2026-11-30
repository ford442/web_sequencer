import react from '@vitejs/plugin-react';
import type { UserConfig } from 'vite';
import { hyphonOpenrb338Plugin } from './scripts/openrb338-flavour.mjs';

/** Shared Vite/Vitest plugins and resolve options for all test tiers. */
export const vitestSharedConfig: UserConfig = {
  base: './',
  // The openrb-338 flavour (#1727): `virtual:hyphon-openrb338-wasm` and
  // `__HYPHON_OPENRB338__` for every tier, so the default answers (null / false)
  // are what tests and the default build see.
  plugins: [react(), hyphonOpenrb338Plugin()],
  resolve: {
    alias: {
      '@': '/src',
    },
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web', 'emsdk'],
  },
  // Workers and AudioWorklets (`?worker&url`) are emitted as ES modules.
  // vite-plugin-wasm / vite-plugin-top-level-await are gone since Vite 8: every
  // .wasm the app loads goes through Vite's native `?init` / `?url` handling or
  // a runtime fetch, and Vite 8's default build target
  // ('baseline-widely-available') supports top-level await natively.
  worker: {
    format: 'es',
  },
};

export const vitestCommonExclude = [
  '**/node_modules/**',
  '**/dist/**',
  '**/cypress/**',
  '**/.{idea,git,cache,output,temp}/**',
  '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*',
  'tests/**',
  'emsdk/**',
];
