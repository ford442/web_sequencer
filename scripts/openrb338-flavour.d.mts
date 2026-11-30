import type { Plugin } from 'vite';

export const OPENRB338_FLAVOUR_ENV: 'HYPHON_OPENRB338';
export const OPENRB338_PKG_WASM: string;
export const OPENRB338_DIST_LICENSE: string;
export const OPENRB338_NOTICE_SOURCE: string;
export const OPENRB338_NOTICE_HEADING: string;
export const OPENRB338_VIRTUAL_ID: 'virtual:hyphon-openrb338-wasm';
export const OPENRB338_DEFINE: '__HYPHON_OPENRB338__';

type Env = Record<string, string | undefined>;

export function isOpenrb338Flavour(env?: Env): boolean;
export function resolveOpenrb338Flavour(options?: { env?: Env; root?: string }):
  | { enabled: false; wasmPath: null }
  | { enabled: true; wasmPath: string };
export function writeOpenrb338Notices(root: string, outDir: string): void;
export function hyphonOpenrb338Plugin(options?: { env?: Env; root?: string }): Plugin;
