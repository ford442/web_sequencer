/**
 * openrb338.wasm on the main thread (#1728): fetched and compiled once per
 * page, only when a part selects an openrb voice, and handed to the 303
 * worklet before the model switch. Nothing is requested in the default build.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadOpenrb338Module, openrbModuleUrl, resetOpenrbModuleCache } from '../../audio/openrb/openrbModule';
import { OPENRB338_REQUIRED_EXPORTS, OPENRB338_UNAVAILABLE_REASON } from '../../audio-worklets/openrb338';
import { Openrb338ModuleLink, loadOpenrb338VoiceModule, type Openrb338VoiceModule } from '../Openrb338ModuleLink';
import { Open303Oscillator } from '../Open303Oscillator';
import { postedRecords } from '../../test/helpers/controlPlaneRecords';
import { EventType } from '../../shared/rt/eventLayout';
import { OPENRB338_SLIDE_ARG } from '../../audio-worklets/openrb338';

const URL = '/assets/openrb338-AbCd.wasm';

function uleb(value: number): number[] {
    const out: number[] = [];
    let v = value;
    do {
        let byte = v & 0x7f;
        v >>>= 7;
        if (v !== 0) byte |= 0x80;
        out.push(byte);
    } while (v !== 0);
    return out;
}

/** A minimal valid module exporting `names` as no-op functions. */
function moduleExporting(names: readonly string[]): WebAssembly.Module {
    const section = (id: number, body: number[]) => [id, ...uleb(body.length), ...body];
    const n = names.length;
    const bytes = [
        0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...section(1, [1, 0x60, 0, 0]),
        ...section(3, [...uleb(n), ...names.map(() => 0)]),
        ...section(7, [...uleb(n), ...names.flatMap((name, i) => [...uleb(name.length), ...Buffer.from(name), 0, ...uleb(i)])]),
        ...section(10, [...uleb(n), ...names.flatMap(() => [2, 0, 0x0b])]),
    ];
    return new WebAssembly.Module(new Uint8Array(bytes));
}

const okResponse = () => ({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) }) as unknown as Response;

/** What the voice loader resolves to for a usable module. */
const voiceModule = (module: WebAssembly.Module) => ({ module, bytes: new ArrayBuffer(8), url: URL });
/** What `init-openrb338` carries for it: never the Module itself. */
const posted = { bytes: new ArrayBuffer(8), url: URL };

beforeEach(() => resetOpenrbModuleCache());
afterEach(() => vi.restoreAllMocks());

describe('loadOpenrb338Module', () => {
    it('names no URL in the default build, so it requests nothing', async () => {
        expect(openrbModuleUrl(undefined, null)).toBeNull();
        const fetchImpl = vi.fn();
        const result = await loadOpenrb338Module(null, fetchImpl);
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(result).toEqual({ ok: false, kind: 'not-bundled', reason: OPENRB338_UNAVAILABLE_REASON });
    });

    it('prefers a dev URL over the bundled asset', () => {
        expect(openrbModuleUrl(' /@fs/x/openrb338.wasm ', URL)).toBe('/@fs/x/openrb338.wasm');
        expect(openrbModuleUrl('', URL)).toBe(URL);
    });

    it('fetches and compiles once per page', async () => {
        const fetchImpl = vi.fn(() => Promise.resolve(okResponse()));
        const module = moduleExporting(['a']);
        const compile = vi.fn(() => Promise.resolve(module));
        const first = await loadOpenrb338Module(URL, fetchImpl, compile);
        const second = await loadOpenrb338Module(URL, fetchImpl, compile);
        expect(first).toEqual({ ok: true, module, bytes: new ArrayBuffer(8), url: URL });
        expect(second).toBe(first);
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        expect(compile).toHaveBeenCalledTimes(1);
    });

    it('reports a failed fetch', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const result = await loadOpenrb338Module(URL, vi.fn(() => Promise.resolve({ ok: false, status: 404 } as Response)));
        expect(result).toMatchObject({ ok: false, kind: 'fetch-failed' });
        expect(!result.ok && result.reason).toContain('HTTP 404');
    });

    it('reports a failed compile', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const result = await loadOpenrb338Module(URL, vi.fn(() => Promise.resolve(okResponse())), () => Promise.reject(new Error('bad magic')));
        expect(result).toMatchObject({ ok: false, kind: 'compile-failed' });
        expect(!result.ok && result.reason).toContain('bad magic');
    });
});

describe('loadOpenrb338VoiceModule', () => {
    it('passes a module with the voice exports', async () => {
        const module = moduleExporting(OPENRB338_REQUIRED_EXPORTS);
        expect(await loadOpenrb338VoiceModule(() => Promise.resolve({ ok: true, ...voiceModule(module) }))).toEqual(voiceModule(module));
    });

    it('refuses a module without them (e.g. a low-pass-only build)', async () => {
        const module = moduleExporting(['openrb_lp_version']);
        const data = await loadOpenrb338VoiceModule(() => Promise.resolve({ ok: true, ...voiceModule(module) }));
        expect(data.module).toBeNull();
        expect(data).toHaveProperty('reason', expect.stringContaining('openrb303_create'));
    });

    it('carries the loader reason through', async () => {
        const data = await loadOpenrb338VoiceModule(() => Promise.resolve({ ok: false, kind: 'fetch-failed', reason: 'nope' }));
        expect(data).toEqual({ module: null, reason: 'nope' });
    });
});

describe('Open303Oscillator + Openrb338ModuleLink', () => {
    function setup(data: Openrb338VoiceModule) {
        const oscillator = new Open303Oscillator();
        const postMessage = vi.fn();
        const port = { postMessage } as unknown as MessagePort;
        const internals = oscillator as unknown as {
            workletNode: AudioWorkletNode; isReady: boolean; openrb338: Openrb338ModuleLink;
            events: { open(port: MessagePort, options: { sampleRate: number; sharedMemory: boolean; voiceRing: boolean }): unknown };
        };
        internals.workletNode = { port } as unknown as AudioWorkletNode;
        internals.isReady = true;
        internals.events.open(port, { sampleRate: 44100, sharedMemory: false, voiceRing: false });
        const load = vi.fn(() => Promise.resolve(data));
        internals.openrb338 = new Openrb338ModuleLink(load);
        const types = () => postMessage.mock.calls.map(([m]) => (m as { type?: string }).type).filter((t) => t === 'init-openrb338' || t === 'set-303-model');
        return { oscillator, postMessage, load, types };
    }

    it('loads nothing while the part plays a non-openrb voice', async () => {
        const { oscillator, load, types } = setup(voiceModule(moduleExporting(['x'])));
        oscillator.setModel303('stock-open303');
        oscillator.setModel303('jc303');
        await Promise.resolve();
        expect(load).not.toHaveBeenCalled();
        expect(types()).toEqual(['set-303-model', 'set-303-model']);
    });

    it('late selection: one load, then init-openrb338, then the model switch', async () => {
        const { oscillator, postMessage, load, types } = setup(voiceModule(moduleExporting(['x'])));
        oscillator.setModel303('openrb338-2.0');
        expect(types()).toEqual([]); // nothing until the module is posted
        await vi.waitFor(() => expect(types()).toEqual(['init-openrb338', 'set-303-model']));
        expect(postMessage).toHaveBeenCalledWith({ type: 'init-openrb338', data: posted });
        const switched = postMessage.mock.calls.map(([m]) => m as { type: string; data?: { model?: string; engine?: string } })
            .find((m) => m.type === 'set-303-model');
        expect(switched?.data).toMatchObject({ model: 'openrb338-2.0', engine: 'openrb338' });

        // Vintage ↔ 2.0 and back: no refetch, no second init.
        oscillator.setModel303('openrb338-vintage');
        oscillator.setModel303('stock-open303');
        oscillator.setModel303('openrb338-2.0');
        expect(load).toHaveBeenCalledTimes(1);
        expect(types()).toEqual(['init-openrb338', 'set-303-model', 'set-303-model', 'set-303-model', 'set-303-model']);
    });

    it('without the module it posts the reason, then the model switch (worklet plays stock)', async () => {
        const { oscillator, postMessage, types } = setup({ module: null, reason: OPENRB338_UNAVAILABLE_REASON });
        oscillator.setModel303('openrb338-vintage');
        await vi.waitFor(() => expect(types()).toEqual(['init-openrb338', 'set-303-model']));
        expect(postMessage).toHaveBeenCalledWith({
            type: 'init-openrb338',
            data: { bytes: null, reason: OPENRB338_UNAVAILABLE_REASON },
        });
    });

    it('a superseded selection does not switch back', async () => {
        const { oscillator, postMessage } = setup(voiceModule(moduleExporting(['x'])));
        oscillator.setModel303('openrb338-vintage');
        oscillator.setModel303('jc303');
        const sent = () => postMessage.mock.calls.map(([m]) => m as { type: string; data?: { model?: string } });
        await vi.waitFor(() => expect(sent().some((m) => m.type === 'init-openrb338')).toBe(true));
        const models = sent().filter((m) => m.type === 'set-303-model').map((m) => m.data?.model);
        expect(models.at(-1)).toBe('jc303');
    });

    it('marks a slide note-on with the slide arg (a0), which only the openrb voice reads', () => {
        const { oscillator, postMessage } = setup({ module: null, reason: 'not built' });
        oscillator.noteOn(36, 90, 1.0);
        oscillator.noteOn(43, 120, 1.125, true);
        const ons = postedRecords(postMessage).filter((e) => e.type === EventType.NoteOn);
        expect(ons.map((e) => [e.target, e.a0])).toEqual([[36, 0], [43, OPENRB338_SLIDE_ARG]]);
    });

    it('re-posts the module to a new node without refetching', async () => {
        const load = vi.fn(() => Promise.resolve(voiceModule(moduleExporting(['x']))));
        const link = new Openrb338ModuleLink(load);
        const postB = vi.fn();
        const a = { postMessage: vi.fn() } as unknown as MessagePort;
        const b = { postMessage: postB } as unknown as MessagePort;
        await new Promise<void>((resolve) => link.ensure(a, () => a, resolve));
        link.detach();
        await new Promise<void>((resolve) => link.ensure(b, () => b, resolve));
        expect(load).toHaveBeenCalledTimes(1);
        expect(postB).toHaveBeenCalledWith({ type: 'init-openrb338', data: posted });
    });
});
