import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAst } from 'vite';
import { compactNullRuns, packModuleSource } from '../../scripts/pack-json.mjs';
import { minifyShaderLiterals } from '../../scripts/shader-strings.mjs';

const run = (code: string, whitespaceOnly = false) =>
  minifyShaderLiterals(code, parseAst(code), { whitespaceOnly });

describe('shader strings in the build', () => {
  it('drops comments, indentation and blank lines from a shader literal', () => {
    const out = run('const s = `\n    // a comment\n    @fragment fn fs() -> f32 { /* one */\n\n        return 1.0; // two\n    }\n`;');
    expect(out).toBe('const s = `\n@fragment fn fs() -> f32 {\nreturn 1.0;\n}\n`;');
  });

  it('keeps every expression, and a comment that runs into one', () => {
    const out = run('const s = `\n  #include <common>\n  // size ${n} px\n  float x = ${a / 2};\n`;');
    expect(out).toBe('const s = `\n#include <common>\n// size ${n} px\nfloat x = ${a / 2};\n`;');
  });

  it('leaves other template literals alone', () => {
    expect(run('const s = `\n    def f(x):\n        return x  # // python\n`;')).toBeNull();
    expect(run('const s = `https://example.org/${x}`;')).toBeNull();
  });

  it('only touches whitespace in a prebuilt package', () => {
    expect(run('e=`\n    // kept\n    let a = 1;`', true)).toBe('e=`\n// kept\nlet a = 1;`');
  });

  it('handles a literal inside an expression of another one', () => {
    const out = run('const s = `\n  @compute fn f() {}\n  ${on ? `\n    fn g(a: f32) -> f32 { return a; }` : ""}\n  end\n`;');
    expect(out).toBe('const s = `\n@compute fn f() {}\n${on ? `\nfn g(a: f32) -> f32 { return a; }` : ""}\nend\n`;');
  });
});

describe('starter packs in the build', () => {
  // The module source is what ships; evaluate it the way the browser does.
  const evaluate = async (value: unknown): Promise<unknown> =>
    ((await import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(packModuleSource(value))}`)) as { default: unknown }).default;

  it('writes long runs of empty steps as a count', () => {
    expect(compactNullRuns([null, null, null, 1, null, null])).toBe('[...n(3),1,null,null]');
  });

  it.each(fs.readdirSync(path.resolve('src/session/packs/library')).filter((f) => f.endsWith('.json')))('%s is unchanged', async (file) => {
    const pack: unknown = JSON.parse(fs.readFileSync(path.resolve('src/session/packs/library', file), 'utf8'));
    expect(await evaluate(pack)).toEqual(pack);
  });
});
