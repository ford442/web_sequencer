/**
 * The offline renderer, on demand. Every `import()` carries the hashed names of all the chunks it
 * needs, and here they are many: one place for them, not one in each lazy chunk that renders.
 */
export const loadStemExport = () => import('./stemExport');
