/**
 * Build-time minifier for shader source that ships as template literals.
 *
 * The JS minifier must leave template literals alone, so every comment and
 * every column of indentation in a WGSL / GLSL string reaches the user. This
 * removes them: line and block comments (only in literals that are clearly
 * shader source), trailing blanks, indentation and blank lines. A newline is
 * always kept where one was, so `#define` lines and `//` comments that run into
 * a `${…}` keep their meaning.
 *
 * Only whitespace and comments go.
 */

/** Modules whose template literals may be shader source. */
const OWN_SOURCE = /[\\/]src[\\/].*\.[cm]?[jt]sx?$/;
const SHADER_PACKAGES = /[\\/]node_modules[\\/](?:three|three-stdlib|@react-three[\\/][^\\/]+)[\\/]/;
/** onnxruntime-web is prebuilt: its multi-line literals are all WGSL, but split into small pieces. */
const ORT_PACKAGE = /[\\/]node_modules[\\/]onnxruntime-web[\\/]/;

const SHADER_MARK =
  /@(?:vertex|fragment|compute|group|binding|location|builtin)\b|\bgl_(?:Position|FragColor|FragCoord)\b|\bvoid\s+main\s*\(|#include\s*<|\b(?:uniform|varying|attribute)\s+(?:(?:low|medium|high)p\s+)?(?:float|vec[234]|mat[234]|sampler)|\bfn\s+\w+\s*\([^)]*\)\s*(?:->|\{)|\bvec[234]<?f?>?\s*\(/;

/** @param {string} text cooked-or-raw text of a whole literal */
export function looksLikeShader(text) {
  return text.includes('\n') && SHADER_MARK.test(text);
}

/**
 * Collapse indentation; `text` is the raw source of one quasi.
 * @param {string} text
 */
export function collapseIndent(text) {
  return text.replace(/[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*/g, '\n');
}

/**
 * Remove comments that both start and end inside `text`. One that runs into a
 * `${…}` stays, because its end is not visible here.
 * @param {string} text
 */
export function stripShaderComments(text) {
  return text.replace(/\/\*[^]*?\*\//g, ' ').replace(/\/\/[^\n]*(?=\n)/g, '');
}

/** @param {unknown} node @param {(n: any) => void} visit */
function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit);
    return;
  }
  const n = /** @type {Record<string, unknown>} */ (node);
  if (typeof n.type === 'string') visit(n);
  for (const key in n) {
    const child = n[key];
    if (child && typeof child === 'object') walk(child, visit);
  }
}

/**
 * @param {string} code @param {unknown} ast ESTree program of `code`
 * @param {{ whitespaceOnly?: boolean }} [options]
 */
export function minifyShaderLiterals(code, ast, { whitespaceOnly = false } = {}) {
  /** @type {{ start: number, end: number, text: string }[]} */
  const edits = [];
  walk(ast, (node) => {
    if (node.type !== 'TemplateLiteral') return;
    const raws = node.quasis.map((/** @type {any} */ q) => q.value.raw);
    if (!whitespaceOnly && !looksLikeShader(raws.join(' x '))) return;
    let from = node.start + 1;
    raws.forEach((/** @type {string} */ raw, /** @type {number} */ i) => {
      // Quasi offsets differ between parsers (with or without the delimiters), so find the text.
      const start = code.indexOf(raw, from);
      if (start < 0) throw new Error('shader-strings: template literal text not found in its module');
      from = node.expressions[i] ? node.expressions[i].end + 1 : start + raw.length;
      const text = collapseIndent(whitespaceOnly ? raw : stripShaderComments(raw));
      if (text !== raw) edits.push({ start, end: start + raw.length, text });
    });
  });
  if (edits.length === 0) return null;
  edits.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const e of edits) {
    out += code.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + code.slice(at);
}

/** @returns {import('vite').Plugin} */
export function hyphonShaderStringsPlugin() {
  let sourcemap = false;
  return {
    name: 'hyphon-shader-strings',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      sourcemap = Boolean(config.build.sourcemap);
    },
    transform(code, id) {
      // A debugging build keeps the shaders readable, and its maps exact.
      if (sourcemap || !code.includes('`')) return null;
      const file = id.split('?')[0];
      const whitespaceOnly = ORT_PACKAGE.test(file);
      if (!whitespaceOnly) {
        if (!SHADER_PACKAGES.test(file) && !(OWN_SOURCE.test(file) && !file.includes('node_modules'))) return null;
        if (!SHADER_MARK.test(code)) return null;
      }
      const out = minifyShaderLiterals(code, this.parse(code), { whitespaceOnly });
      return out === null ? null : { code: out, map: null };
    },
  };
}
