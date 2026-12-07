/**
 * The Pyodide distortion's Python half (#1663), run on real CPython + NumPy + SciPy.
 *
 * The browser runs `hyphon_engine.py` in Pyodide; this test runs the same file in the
 * host's `python3` and holds `generate_distortion_bank()` to what it claims to be — the
 * `scipy.special.erf` waveshaper — against CPython's own `math.erf` (an independent
 * implementation), against the TS mirror the bridge tests stand in for it (so the two
 * halves agree), and against the properties the audio graph relies on. Skipped (with
 * the reason) where python3 / numpy / scipy are not installed; CI that vendors them runs it.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    GPU_DISTORTION_CURVE_COUNT,
    GPU_DISTORTION_DRIVE_STEPS,
    GPU_DISTORTION_TABLE_SIZE,
} from '../../engines/backends/gpuDistortion';
import { PYODIDE_DISTORTION_MAX_GAIN, pyodideDistortionShape } from '../../engines/backends/pyodideDistortion';

const engine = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../hyphon_engine.py');

function runPython(script: string): { ok: boolean; out: string; err: string } {
    // `-I`: isolated, so nothing in the working directory shadows a module.
    const r = spawnSync('python3', ['-I', '-c', script, engine], { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return { ok: r.status === 0, out: r.stdout ?? '', err: `${r.stderr ?? ''}${r.error ? String(r.error) : ''}` };
}

const available = runPython('import numpy, scipy').ok;

const PRELUDE = `
import sys, json, math
import numpy as np
ns = {}
exec(open(sys.argv[1]).read(), ns)
STEPS, SIZE, MAXG = ${GPU_DISTORTION_DRIVE_STEPS}, ${GPU_DISTORTION_TABLE_SIZE}, ${PYODIDE_DISTORTION_MAX_GAIN}
`;

function json(r: { ok: boolean; out: string; err: string }): Record<string, number | boolean | number[] | string> {
    expect(r.err).toBe('');
    expect(r.ok).toBe(true);
    return JSON.parse(r.out.trim().split('\n').pop()!) as Record<string, number | boolean | number[] | string>;
}

describe.skipIf(!available)('hyphon_engine.py distortion (real NumPy / SciPy)', () => {
    it('is a flat float32 bank of (steps + 1) curves of `size` samples', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG)
print(json.dumps({'n': int(b.size), 'dtype': str(b.dtype), 'ndim': int(b.ndim), 'finite': bool(np.all(np.isfinite(b)))}))
`));
        expect(v.n).toBe(GPU_DISTORTION_CURVE_COUNT * GPU_DISTORTION_TABLE_SIZE);
        expect(v.dtype).toBe('float32');
        expect(v.ndim).toBe(1);
        expect(v.finite).toBe(true);
    });

    it('is erf(k g x) / erf(k g) with scipy.special.erf: it matches CPython\'s math.erf to float32 precision, at every drive step', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
k = math.sqrt(math.pi) / 2
worst = 0.0
for c in range(STEPS + 1):
    g = 1 + (c / STEPS) * (MAXG - 1)
    for i in range(0, SIZE, 7):
        x = -1 + 2 * i / (SIZE - 1)
        want = math.erf(k * g * x) / math.erf(k * g)
        worst = max(worst, abs(float(b[c, i]) - want))
print(json.dumps({'worst': worst}))
`));
        expect(v.worst as number).toBeLessThan(1e-6);
    });

    it('agrees with the TS mirror the bridge tests use, so the two halves are the same curve', () => {
        const picks = [[0, 1000], [10, 123], [40, 2048 + 77], [40, 4000], [73, 2048 + 5], [100, 2048 + 300], [100, 60]];
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
print(json.dumps({'vals': [float(b[c, i]) for c, i in ${JSON.stringify(picks)}]}))
`));
        (v.vals as number[]).forEach((got, n) => {
            const [c, i] = picks[n];
            const x = -1 + (2 * i) / (GPU_DISTORTION_TABLE_SIZE - 1);
            expect(got).toBeCloseTo(pyodideDistortionShape(x, c / GPU_DISTORTION_DRIVE_STEPS), 6);
        });
    });

    it('every curve is exactly odd-symmetric, reaches ∓1 at its ends, is exactly 0 in the middle, and never decreases', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
print(json.dumps({
    'odd': bool(np.all(b == -b[:, ::-1])),
    'lo': float(np.max(np.abs(b[:, 0] + 1))), 'hi': float(np.max(np.abs(b[:, -1] - 1))),
    'mid': float(np.max(np.abs(b[:, SIZE // 2]))),
    'mono': bool(np.all(np.diff(b, axis=1) >= 0)),
    'bound': float(np.max(np.abs(b))),
}))
`));
        expect(v.odd).toBe(true);
        expect(v.lo).toBe(0);
        expect(v.hi).toBe(0);
        expect(v.mid).toBe(0);
        expect(v.mono).toBe(true);
        expect(v.bound as number).toBeLessThanOrEqual(1);
    });

    it('more drive thickens a quiet sine without making it louder than full scale', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
t = np.arange(4800) / 4800.0
x = 0.3 * np.sin(2 * np.pi * 10 * t)
def shaped(c):
    pos = (x + 1) / 2 * (SIZE - 1)
    return np.interp(pos, np.arange(SIZE), b[c])
rms = lambda a: float(np.sqrt(np.mean(a * a)))
print(json.dumps({'dry': rms(x), 'lo': rms(shaped(10)), 'hi': rms(shaped(90)), 'peak': float(np.max(np.abs(shaped(100))))}))
`));
        expect(v.lo as number).toBeGreaterThan(v.dry as number);
        expect(v.hi as number).toBeGreaterThan(v.lo as number);
        expect(v.hi as number).toBeGreaterThan(0.9); // approaches a square wave
        expect(v.peak as number).toBeLessThanOrEqual(1);
    });

    it('adds odd harmonics only: a sine through any curve has no even harmonics and no DC', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
n = 8192
t = np.arange(n) / n
x = 0.8 * np.sin(2 * np.pi * 16 * t)
out = {}
for c in (20, 60, 100):
    y = np.interp((x + 1) / 2 * (SIZE - 1), np.arange(SIZE), b[c])
    s = np.abs(np.fft.rfft(y)) / (n / 2)
    h = lambda k: float(s[16 * k])
    out[str(c)] = {'dc': float(abs(np.mean(y))), 'h1': h(1), 'h2': h(2), 'h3': h(3), 'h4': h(4), 'h5': h(5)}
print(json.dumps(out))
`)) as unknown as Record<string, Record<string, number>>;
        for (const c of ['20', '60', '100']) {
            const h = v[c];
            expect(h.dc).toBeLessThan(1e-6);
            expect(h.h2).toBeLessThan(1e-5);
            expect(h.h4).toBeLessThan(1e-5);
            expect(h.h3).toBeGreaterThan(1e-3); // and it does distort
            expect(h.h1).toBeGreaterThan(h.h3);
        }
    });

    it('is not the tanh curve: its knee is tighter (more linear, then harder), which is what it is for', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](STEPS, SIZE, MAXG).reshape(STEPS + 1, SIZE)
c = 50
g = 1 + 0.5 * (MAXG - 1)
x = np.linspace(-1, 1, SIZE)
tanh = np.tanh(g * x) / np.tanh(g)
print(json.dumps({'maxdiff': float(np.max(np.abs(b[c] - tanh))),
                  'near_rail_erf': float(1 - b[c, SIZE // 2 + (SIZE // 2) // 4]),
                  'near_rail_tanh': float(1 - tanh[SIZE // 2 + (SIZE // 2) // 4])}))
`));
        expect(v.maxdiff as number).toBeGreaterThan(0.01);
        expect(v.near_rail_erf as number).toBeLessThan(v.near_rail_tanh as number);
    });

    it('serves the extremes of its shape: one drive step, the smallest curve', () => {
        const v = json(runPython(`${PRELUDE}
b = ns['generate_distortion_bank'](1, 3, 24.0)
print(json.dumps({'vals': [float(a) for a in b]}))
`));
        const vals = v.vals as number[];
        expect(vals).toHaveLength(6);
        expect(vals.slice(0, 3)).toEqual([-1, 0, 1]);
        expect(vals.slice(3)).toEqual([-1, 0, 1]);
    });

    it('refuses a shape it does not serve, with a reason the bridge can report', () => {
        const r = runPython(`${PRELUDE}
bad = []
for args in ((0, SIZE, MAXG), (STEPS, 4096, MAXG), (STEPS, 1, MAXG), (STEPS, SIZE, 0.5), (STEPS, SIZE, float('nan'))):
    try:
        ns['generate_distortion_bank'](*args)
        bad.append(str(args))
    except ValueError as e:
        pass
print(json.dumps({'accepted': bad}))
`);
        expect(json(r).accepted).toEqual([]);
    });
});
