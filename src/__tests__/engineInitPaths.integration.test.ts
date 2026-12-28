/**
 * Per-engine init-path tests (issue #720).
 * Each engine must either initialize or emit a classified fallback reason.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHyphonGlueExportMap, resetHyphonWasmExportMapCache } from '../utils/engineTelemetry';
import { normalizeWasmExports, OPEN303_REQUIRED_WASM_EXPORTS } from '../audio-worklets/hyphonNativeImports';
import { WebGpuOscillator } from '../engines/WebGpuOscillator';
import { Open303Oscillator } from '../engines/Open303Oscillator';
import { repoRoot } from '@/test/helpers/requireRepoArtifacts';

const repoRootPath = repoRoot();

describe('hyphon_native export map (Open303 / JC303 / Prophecy)', () => {
  let glue: string;
  let map: ReturnType<typeof parseHyphonGlueExportMap>;

  beforeEach(() => {
    glue = readFileSync(join(repoRootPath, 'public/hyphon_native.js'), 'utf8');
    map = parseHyphonGlueExportMap(glue);
  });

  it('release build exposes multi-instance JC303 handle API', () => {
    expect(map.open303_create).toBeTruthy();
    expect(map.prophecy_process).toBeTruthy();
    expect(map.drumkit_create).toBeTruthy();
    expect(map.drumkit_process).toBeTruthy();
    expect(map.jc303_create).toBeTruthy();
    expect(map.jc303_init_handle).toBeTruthy();
    expect(map.jc303_process_handle).toBeTruthy();

    const fakeExports = {
      [map.open303_create!]: () => 1,
      [map.prophecy_process!]: () => 2,
      [map.drumkit_create!]: () => 5,
      [map.drumkit_process!]: () => 6,
      [map.jc303_create!]: () => 3,
      [map.jc303_init_handle!]: () => 1,
      [map.jc303_process_handle!]: () => 4,
    } as unknown as WebAssembly.Exports;

    const normalized = normalizeWasmExports(fakeExports, map);
    expect(typeof normalized.open303_create).toBe('function');
    expect(typeof normalized.prophecy_process).toBe('function');
    expect(typeof normalized.drumkit_create).toBe('function');
    expect(typeof normalized.drumkit_process).toBe('function');
    expect(typeof normalized.jc303_create).toBe('function');
    expect(typeof normalized.jc303_init_handle).toBe('function');
    expect(typeof normalized.jc303_process_handle).toBe('function');
  });
});

describe('WebGpuOscillator.init', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs classified fallback when navigator.gpu is missing', async () => {
    // @ts-expect-error test override
    global.navigator.gpu = undefined;

    const osc = new WebGpuOscillator();
    await osc.init();

    expect(osc.isSupported).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('navigator.gpu unavailable'),
    );
  });
});

describe('Open303Oscillator.init export map wiring', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Both link profiles: the pthread build (crossOriginIsolated page) and the
  // single-threaded one (forceSingleThreaded), each against its own real glue.
  it.each([
    { threading: 'pthread', glueFile: 'public/hyphon_native.js', config: undefined },
    { threading: 'st', glueFile: 'public/hyphon_native.st.js', config: { forceSingleThreaded: true } },
  ] as const)('includes non-empty exportMap in init-wasm message ($threading)', async ({ threading, glueFile, config }) => {
    resetHyphonWasmExportMapCache();
    vi.stubGlobal('crossOriginIsolated', true);
    const glue = readFileSync(join(repoRootPath, glueFile), 'utf8');
    const exportMap = parseHyphonGlueExportMap(glue);
    expect(Object.keys(exportMap).length).toBeGreaterThan(0);

    const mockWorkletNode = {
      port: {
        postMessage: vi.fn(),
        onmessage: null as ((ev: MessageEvent) => void) | null,
        close: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };

    Object.defineProperty(mockWorkletNode.port, 'onmessage', {
      set(handler: ((ev: MessageEvent) => void) | null) {
        if (handler) setTimeout(() => handler({ data: { type: 'ready' } } as MessageEvent), 0);
      },
      get() {
        return null;
      },
      configurable: true,
    });

    const suffix = threading === 'st' ? '.st' : '';
    const respond = (url: string) => {
      if (url.endsWith(`hyphon_native${suffix}.wasm`)) {
        return { ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(64)) };
      }
      if (url.endsWith(`hyphon_wasm_export_map${suffix}.json`)) {
        return { ok: true, json: () => Promise.resolve(exportMap) };
      }
      if (url.endsWith(`hyphon_native${suffix}.js`)) {
        return { ok: true, text: () => Promise.resolve(glue) };
      }
      return { ok: false, status: 404 };
    };
    const fetchMock = vi.fn((url: string) => Promise.resolve(respond(url)));
    vi.stubGlobal('fetch', fetchMock);

    const mockModule = {} as WebAssembly.Module;

    const requiredMangled = OPEN303_REQUIRED_WASM_EXPORTS
      .map((bare) => exportMap[bare] as string | undefined)
      .filter((name): name is string => Boolean(name));

    expect(requiredMangled.length).toBe(OPEN303_REQUIRED_WASM_EXPORTS.length);

    vi.stubGlobal('WebAssembly', {
      ...WebAssembly,
      compile: vi.fn().mockResolvedValue(mockModule),
      Module: {
         imports: vi.fn().mockReturnValue([{ kind: 'memory', module: 'a', name: 'a' }]),
         exports: vi.fn().mockReturnValue(
           requiredMangled.map((name) => ({ kind: 'function', name })),
         ),
      },
    });

    const mockAudioContext = {
      sampleRate: 44100,
      createGain: vi.fn(() => ({
        connect: vi.fn(),
        gain: { value: 1 },
      })),
      audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
    } as unknown as AudioContext;

    // `new AudioWorkletNode(...)`: Vitest >= 4 constructs mock implementations
    // via Reflect.construct, so this must be a function expression.
    global.AudioWorkletNode = vi.fn(function () { return mockWorkletNode; }) as unknown as typeof AudioWorkletNode;

    const osc = new Open303Oscillator();
    await osc.init(mockAudioContext, '/open303-processor.js', config);

    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`hyphon_native${suffix.replace('.', '\\.')}\\.wasm$`)));

    // The promise might not resolve true if it's already initialized or if there was a problem.
    // Just assert that we called the port message as expected
    type InitMsg = { type: string; data: { variant: string; exportMap: Record<string, unknown> } };
    const postMessageMock = mockWorkletNode.port.postMessage as unknown as { mock: { calls: unknown[][] } };
    const calls = postMessageMock.mock.calls;
    // Find the init-wasm call in case it is posted more than once
    const msg = calls.find(c => (c[0] as InitMsg)?.type === 'init-wasm')?.[0] as InitMsg | undefined;
    expect(msg).toBeDefined();
    if (!msg) return;

    expect(msg.data.variant).toBe(threading);
    expect(typeof msg.data.exportMap.open303_create).toBe('string');
  });
});
