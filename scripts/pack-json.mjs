import fs from 'node:fs';

/** A run shorter than this is written out: `...n(2)` is no shorter than `null,null`. */
const MIN_RUN = 3;

/**
 * JSON as a JS expression in which a run of `null`s in an array is `...n(count)`.
 * A step row is mostly empty steps, so this is about a fifth of a starter pack.
 * Every array is still its own fresh array.
 * @param {unknown} value
 * @returns {string}
 */
export function compactNullRuns(value) {
  if (Array.isArray(value)) {
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < value.length; ) {
      let run = 0;
      while (value[i + run] === null) run++;
      if (run >= MIN_RUN) {
        out.push(`...n(${run})`);
        i += run;
      } else {
        out.push(compactNullRuns(value[i]));
        i++;
      }
    }
    return `[${out.join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([key, v]) => `${JSON.stringify(key)}:${compactNullRuns(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** @param {unknown} value */
export function packModuleSource(value) {
  return `const n=(k)=>Array(k).fill(null);\nexport default ${compactNullRuns(value)};\n`;
}

/** Ships the starter session packs (`*.hyphonpack.json`) in the compact form. @returns {import('vite').Plugin} */
export function hyphonPackJsonPlugin() {
  return {
    name: 'hyphon-pack-json',
    apply: 'build',
    enforce: 'post',
    transform(_code, id) {
      const file = id.split('?')[0];
      if (!file.endsWith('.hyphonpack.json')) return null;
      return { code: packModuleSource(JSON.parse(fs.readFileSync(file, 'utf8'))), map: null };
    },
  };
}
