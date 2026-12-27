import type { Plugin } from 'vite';

export function looksLikeShader(text: string): boolean;
export function collapseIndent(text: string): string;
export function stripShaderComments(text: string): string;
export function minifyShaderLiterals(code: string, ast: unknown, options?: { whitespaceOnly?: boolean }): string | null;
export function hyphonShaderStringsPlugin(): Plugin;
