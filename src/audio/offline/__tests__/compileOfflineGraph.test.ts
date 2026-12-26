import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    bounceBuffersThroughOfflineGraph,
    compileOfflineGraph,
} from '../compileOfflineGraph';
import { CLASSIC_ELECTRIBE_GRAPH } from '../../graph/defaultElectribeGraph';
import { applyWamSlotsToGraph } from '../../wam/applySlots';
import { SAMPLE_RATE_STORAGE_KEY } from '../../../utils/audioContextPolicy';
import { WAM2_DEFAULT_PERMISSIONS, type Wam2PackageDescriptor } from '../../wam/types';
import type { Wam2SongPayload } from '../../wam/persist';

/**
 * Offline render context stand-in.
 *
 * Every node records what it connects to, so a test can assert routing without
 * a real audio thread. `startRendering` hands back a buffer of the length the
 * context was constructed with, which is all the loudness stage needs.
 */
function createOfflineContextMock(channels: number, length: number, sampleRate: number) {
    const connections: Array<{ from: string; to: string }> = [];
    let counter = 0;

    const makeNode = (kind: string, extra: Record<string, unknown> = {}) => {
        const id = `${kind}_${counter++}`;
        const node = {
            id,
            connect: vi.fn((dest: { id?: string }) => {
                connections.push({ from: id, to: dest?.id ?? 'destination' });
            }),
            disconnect: vi.fn(),
            ...extra,
        };
        return node;
    };

    const audioParam = () => ({ value: 1, setValueAtTime: vi.fn() });

    const context = {
        currentTime: 0,
        sampleRate,
        length,
        destination: { id: 'destination', connect: vi.fn(), disconnect: vi.fn() },
        createGain: vi.fn(() => makeNode('gain', { gain: audioParam() })),
        createOscillator: vi.fn(() =>
            makeNode('osc', {
                frequency: audioParam(),
                detune: audioParam(),
                start: vi.fn(),
                stop: vi.fn(),
            }),
        ),
        createBufferSource: vi.fn(() =>
            makeNode('bufferSource', { buffer: null, start: vi.fn(), stop: vi.fn() }),
        ),
        createWaveShaper: vi.fn(() => makeNode('waveShaper', { curve: null, oversample: 'none' })),
        createBiquadFilter: vi.fn(() =>
            makeNode('biquad', {
                type: 'lowpass',
                frequency: audioParam(),
                Q: audioParam(),
                gain: audioParam(),
            }),
        ),
        createDynamicsCompressor: vi.fn(() =>
            makeNode('compressor', {
                threshold: audioParam(),
                knee: audioParam(),
                ratio: audioParam(),
                attack: audioParam(),
                release: audioParam(),
            }),
        ),
        createStereoPanner: vi.fn(() => makeNode('panner', { pan: audioParam() })),
        createAnalyser: vi.fn(() =>
            makeNode('analyser', { fftSize: 256, smoothingTimeConstant: 0.5 }),
        ),
        createConvolver: vi.fn(() => makeNode('convolver', { buffer: null })),
        createDelay: vi.fn(() => makeNode('delay', { delayTime: audioParam() })),
        createBuffer: (ch: number, len: number, rate: number) => ({
            numberOfChannels: ch,
            length: len,
            sampleRate: rate,
            duration: len / rate,
            getChannelData: () => new Float32Array(len),
        }),
        startRendering: vi.fn(() =>
            Promise.resolve({
                numberOfChannels: channels,
                length,
                sampleRate,
                duration: length / sampleRate,
                getChannelData: () => new Float32Array(length),
            }),
        ),
    };

    return { context: context as unknown as OfflineAudioContext, connections, raw: context };
}

function trackContexts() {
    const created: Array<{ channels: number; length: number; sampleRate: number }> = [];
    const mocks: ReturnType<typeof createOfflineContextMock>[] = [];
    const factory = (channels: number, length: number, sampleRate: number) => {
        created.push({ channels, length, sampleRate });
        const mock = createOfflineContextMock(channels, length, sampleRate);
        mocks.push(mock);
        return mock.context;
    };
    return { created, mocks, factory };
}

function descriptor(overrides: Partial<Wam2PackageDescriptor>): Wam2PackageDescriptor {
    return {
        id: 'hyphon.tone',
        version: '1.0.0',
        kind: 'effect',
        title: 'Test Package',
        vendor: 'Hyphon',
        license: 'MIT',
        origin: 'bundled',
        params: [{ id: 'gain', label: 'Gain', min: 0, max: 1, defaultValue: 0.8 }],
        integrity: { alg: 'fnv1a32', value: 'test' },
        offline: 'native',
        isolation: 'audio-graph-slot',
        permissions: WAM2_DEFAULT_PERMISSIONS,
        ...overrides,
    };
}

function slotPayload(overrides: Partial<Wam2SongPayload['plugins'][number]> = {}): Wam2SongPayload {
    return {
        schema: 1,
        plugins: [
            {
                slotId: 'wam2-slot-1',
                packageId: 'hyphon.gain',
                version: '1.0.0',
                integrity: { alg: 'fnv1a32', value: 'test' },
                placement: 'masterInsert',
                attachToNodeId: 'masterGain',
                paramState: {},
                ...overrides,
            },
        ],
    };
}

describe('compileOfflineGraph', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    describe('sample rate follows the live policy (#1136 export half)', () => {
        it('uses an explicit rate pref verbatim', async () => {
            const { created, factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 48000,
                contextFactory: factory,
            });

            expect(created[0].sampleRate).toBe(48000);
            expect(compiled.report.sampleRate).toBe(48000);
        });

        it('resolves `native` to the recorded live AudioContext rate', async () => {
            const { created, factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 'native',
                liveSampleRate: 96000,
                contextFactory: factory,
            });

            expect(created[0].sampleRate).toBe(96000);
            expect(compiled.report.liveSampleRate).toBe(96000);
        });

        it('reads the stored pref when the caller passes none', async () => {
            localStorage.setItem(SAMPLE_RATE_STORAGE_KEY, '48000');
            const { created, factory } = trackContexts();
            await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                contextFactory: factory,
            });

            expect(created[0].sampleRate).toBe(48000);
        });

        it('falls back to 44.1 kHz for `native` with no live context', async () => {
            const { created, factory } = trackContexts();
            await compileOfflineGraph({
                durationSeconds: 2,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 'native',
                contextFactory: factory,
            });

            expect(created[0].sampleRate).toBe(44100);
            expect(created[0].length).toBe(88200);
        });
    });

    it('compiles the live patch with the shared compiler, not a private graph', async () => {
        const { factory } = trackContexts();
        const compiled = await compileOfflineGraph({
            durationSeconds: 1,
            patch: CLASSIC_ELECTRIBE_GRAPH,
            wam2: null,
            sampleRatePref: 44100,
            contextFactory: factory,
        });

        expect(compiled.report.patchId).toBe(CLASSIC_ELECTRIBE_GRAPH.id);
        // Every node the patch declares exists in the offline graph, including
        // the master chain the live engine resolves by role.
        for (const node of CLASSIC_ELECTRIBE_GRAPH.nodes) {
            if (node.factory === 'masterLimiter') continue; // worklet: DSP runs post-render
            if (node.factory === 'masterPcf') continue; // built only when the render asks for it
            if (node.factory === 'channelStrip') continue; // neutral: spliced out
            expect(compiled.graph.nodes.has(node.id)).toBe(true);
        }
        expect(compiled.input).toBe(compiled.graph.getNode('masterSaturation'));
        expect(compiled.report.masterPcf).toBe('off');
    });

    describe('master PCF stage', () => {
        const created: Array<{ name: string; options: { processorOptions?: Record<string, unknown> } }> = [];
        class StubWorkletNode {
            readonly id = 'pcfWorklet';
            readonly port = { postMessage: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
            constructor(_ctx: unknown, name: string, options: { processorOptions?: Record<string, unknown> }) {
                created.push({ name, options });
            }
        }
        const withWorklet = (factory: ReturnType<typeof trackContexts>['factory']) =>
            (channels: number, length: number, sampleRate: number) => {
                const context = factory(channels, length, sampleRate);
                (context as unknown as { audioWorklet: unknown }).audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
                return context;
            };

        beforeEach(() => {
            created.length = 0;
            vi.stubGlobal('AudioWorkletNode', StubWorkletNode);
        });
        afterEach(() => {
            vi.unstubAllGlobals();
        });

        it('runs a PCF post-pan with the lanes pre-timed on the render clock', async () => {
            const { factory } = trackContexts();
            const timeline = [{ time: 0, cutoffHz: 200 }, { time: 0.5, cutoffHz: 8000 }];
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: withWorklet(factory),
                masterPcf: { timeline },
            });

            expect(compiled.report.masterPcf).toBe('rendered');
            expect(compiled.graph.nodes.has('masterPcf')).toBe(true);
            expect(created).toHaveLength(1);
            expect(created[0].name).toBe('pcf-processor');
            expect(created[0].options.processorOptions?.timeline).toEqual(timeline);
            const pairs = compiled.graph.connectionLog.map((c) => [c.from, c.to]);
            expect(pairs).toContainEqual(['masterPanner', 'masterPcf']);
            expect(pairs).toContainEqual(['masterPcf', 'destination']);
        });

        it('steps an imported pattern PCF from t=0 at the song tempo', async () => {
            const { factory } = trackContexts();
            await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: withWorklet(factory),
                masterPcf: {
                    settings: {
                        enabled: true, filterType: 'bp', cutoff: 50, resonance: 90, envAmount: 100, decay: 20,
                        pattern: [127, 0, 64, 0], target: { tb303A: true, tb303B: true, drums: true },
                    },
                    tempo: 130,
                },
            });
            const init = created[0].options.processorOptions!;
            expect(init.enabled).toBe(true);
            expect(init.pattern).toEqual([127, 0, 64, 0]);
            expect(init.params).toMatchObject({ filterType: 1, cutoff: 50, resonance: 90 });
            expect(init.transport).toEqual({ playing: true, bpm: 130 });
        });

        it('bridges the stage, and says so, when the worklet cannot load', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory, // no audioWorklet
                masterPcf: { timeline: [{ time: 0, cutoffHz: 200 }] },
            });
            expect(compiled.report.masterPcf).toBe('unavailable');
            expect(compiled.graph.nodes.has('masterPcf')).toBe(false);
            expect(created).toHaveLength(0);
        });

        it('renders a placed PCF node: it steps at the tempo and plays the lanes it follows', async () => {
            const { factory } = trackContexts();
            const timeline = [{ time: 0, cutoffHz: 300 }];
            const patch = {
                ...CLASSIC_ELECTRIBE_GRAPH,
                nodes: [
                    ...CLASSIC_ELECTRIBE_GRAPH.nodes,
                    { id: 'pcf-1', factory: 'pcf' as const, config: { followMasterLanes: true, pattern: [127, 0] } },
                    { id: 'pcf-2', factory: 'pcf' as const, config: { enabled: false } },
                ],
                edges: [
                    ...CLASSIC_ELECTRIBE_GRAPH.edges.filter((e) => !(e.from === 'masterPanner' && e.to === 'masterPcf')),
                    { from: 'masterPanner', to: 'pcf-1' },
                    { from: 'pcf-1', to: 'pcf-2' },
                    { from: 'pcf-2', to: 'masterPcf' },
                ],
            };
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: withWorklet(factory),
                masterPcf: { timeline, tempo: 125 },
            });
            expect(compiled.report.pcfNodes).toEqual([
                { nodeId: 'pcf-1', status: 'rendered', stepping: true, lanes: true },
                { nodeId: 'pcf-2', status: 'rendered', stepping: false, lanes: false },
            ]);
            // Master + two placed PCFs.
            expect(created.filter((c) => c.name === 'pcf-processor')).toHaveLength(3);
            const placed = created.find((c) => (c.options.processorOptions?.pattern as number[] | undefined)?.length === 2);
            expect(placed?.options.processorOptions).toMatchObject({
                enabled: true,
                transport: { playing: true, bpm: 125 },
                timeline,
            });
            const pairs = compiled.graph.connectionLog.map((c) => [c.from, c.to]);
            expect(pairs).toContainEqual(['masterPanner', 'pcf-1']);
            expect(pairs).toContainEqual(['pcf-2', 'masterPcf']);
        });

        it('bridges placed PCF nodes, and says so, when the worklet cannot load', async () => {
            const { factory } = trackContexts();
            const patch = {
                ...CLASSIC_ELECTRIBE_GRAPH,
                nodes: [...CLASSIC_ELECTRIBE_GRAPH.nodes, { id: 'pcf-1', factory: 'pcf' as const }],
                edges: [
                    ...CLASSIC_ELECTRIBE_GRAPH.edges.filter((e) => !(e.from === 'masterPanner' && e.to === 'masterPcf')),
                    { from: 'masterPanner', to: 'pcf-1' },
                    { from: 'pcf-1', to: 'masterPcf' },
                ],
            };
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory, // no audioWorklet
            });
            expect(compiled.report.pcfNodes).toEqual([
                { nodeId: 'pcf-1', status: 'unavailable', stepping: false, lanes: false },
            ]);
            const pairs = compiled.graph.connectionLog.map((c) => [c.from, c.to]);
            expect(pairs).toContainEqual(['masterPanner', 'destination']);
        });

        it('stays off for a render that gives it nothing to do', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: withWorklet(factory),
                masterPcf: { timeline: [] },
            });
            expect(compiled.report.masterPcf).toBe('off');
            expect(created).toHaveLength(0);
        });
    });

    describe('WAM2 slots (ADR 0001)', () => {
        const patchWithSlot = applyWamSlotsToGraph(
            CLASSIC_ELECTRIBE_GRAPH,
            slotPayload().plugins,
        );

        it('bypasses a slot the package cannot render offline and says why', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: patchWithSlot,
                wam2: slotPayload(),
                sampleRatePref: 44100,
                contextFactory: factory,
                resolveDescriptor: () =>
                    Promise.resolve(
                        descriptor({
                            id: 'community.reverb',
                            origin: 'community',
                            offline: 'unsupported',
                        }),
                    ),
            });

            expect(compiled.report.slots).toEqual([
                expect.objectContaining({
                    nodeId: 'wam2-slot-1',
                    status: 'bypassed',
                    reason: 'offline-unsupported',
                    offline: 'unsupported',
                }),
            ]);
            // No substitute: nothing was mounted in its place.
            expect(compiled.slotPlugins.size).toBe(0);
            const ports = compiled.graph.ports.get('wam2-slot-1')?.wamSlot;
            expect(ports?.bypass.gain.value).toBe(1);
            expect(ports?.wet.gain.value).toBe(0);
        });

        it('refuses a community package even if it claims offline support', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: patchWithSlot,
                wam2: slotPayload(),
                sampleRatePref: 44100,
                contextFactory: factory,
                resolveDescriptor: () =>
                    Promise.resolve(
                        descriptor({
                            id: 'community.reverb',
                            origin: 'community',
                            offline: 'native',
                        }),
                    ),
            });

            expect(compiled.report.slots[0].status).toBe('bypassed');
            expect(compiled.slotPlugins.size).toBe(0);
        });

        it('reports a slot whose package is not allowlisted', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: patchWithSlot,
                wam2: slotPayload(),
                sampleRatePref: 44100,
                contextFactory: factory,
                resolveDescriptor: () => Promise.resolve(null),
            });

            expect(compiled.report.slots[0]).toMatchObject({
                status: 'bypassed',
                reason: 'not-allowlisted',
            });
        });

        it('mounts a bundled fixture that declares native offline support', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: patchWithSlot,
                wam2: slotPayload({ packageId: 'hyphon.gain' }),
                sampleRatePref: 44100,
                contextFactory: factory,
                resolveDescriptor: () => Promise.resolve(descriptor({ id: 'hyphon.gain' })),
            });

            expect(compiled.report.slots[0]).toMatchObject({
                status: 'rendered',
                offline: 'native',
            });
            expect(compiled.slotPlugins.get('wam2-slot-1')).toBeDefined();
        });

        it('bypasses an empty slot rather than failing the render', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 1,
                patch: patchWithSlot,
                wam2: { schema: 1, plugins: [] },
                sampleRatePref: 44100,
                contextFactory: factory,
            });

            expect(compiled.report.slots[0]).toMatchObject({
                status: 'bypassed',
                reason: 'no-plugin-in-slot',
            });
        });
    });

    describe('master loudness stage (#1095)', () => {
        it('runs the offline limiter over the rendered mix', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 0.05,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory,
            });

            await compiled.render();

            expect(compiled.report.loudness).not.toBeNull();
            expect(compiled.report.loudness?.limited).toBe(true);
            expect(compiled.report.loudness?.settings.ceilingDbtp).toBe(-1);
        });

        it('measures without touching samples when the limiter is off', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 0.05,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory,
                loudness: { settings: { enabled: false } },
            });

            await compiled.render();
            expect(compiled.report.loudness?.limited).toBe(false);
        });

        it('skips the stage entirely for a dry render', async () => {
            const { factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 0.05,
                patch: CLASSIC_ELECTRIBE_GRAPH,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory,
                loudness: { enabled: false },
            });

            await compiled.render();
            expect(compiled.report.loudness).toBeNull();
        });
    });

    it('bounces source buffers into the patch master input', async () => {
        const { mocks, factory } = trackContexts();
        const source = {
            numberOfChannels: 2,
            length: 4410,
            sampleRate: 44100,
            duration: 0.1,
            getChannelData: () => new Float32Array(4410),
        } as unknown as AudioBuffer;

        const result = await bounceBuffersThroughOfflineGraph({
            buffers: [source],
            durationSeconds: 0.1,
            patch: CLASSIC_ELECTRIBE_GRAPH,
            wam2: null,
            sampleRatePref: 44100,
            contextFactory: factory,
        });

        expect(result.buffer.length).toBe(4410);
        expect(mocks[0].raw.createBufferSource).toHaveBeenCalledTimes(1);
        expect(mocks[0].raw.startRendering).toHaveBeenCalledTimes(1);
    });

    describe('first-party engine nodes (Phase C)', () => {
        const rendered303 = {
            numberOfChannels: 2,
            length: 4410,
            sampleRate: 44100,
            duration: 0.1,
            getChannelData: () => new Float32Array(4410),
        } as unknown as AudioBuffer;

        // The user cabled an insert after the SYNTH B 303's strip, live.
        const patchWithInsert = applyWamSlotsToGraph(CLASSIC_ELECTRIBE_GRAPH, [
            {
                slotId: 'wam2-bass1-insert',
                packageId: 'hyphon.gain',
                version: '1.0.0',
                integrity: { alg: 'fnv1a32', value: 'test' },
                placement: 'trackInsert',
                attachToNodeId: 'masterSaturation',
                interceptFromNodeId: 'bass1Pan',
                paramState: {},
            },
        ]);

        it('feeds a frozen 303 track in at its engine node, so the user cable is in the bounce', async () => {
            const { mocks, factory } = trackContexts();
            const compiled = await compileOfflineGraph({
                durationSeconds: 0.1,
                patch: patchWithInsert,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory,
                loudness: { enabled: false },
            });

            const socket = compiled.engineVoice('open303Voice', 'bass1');
            expect(socket).toBeDefined();
            const source = compiled.context.createBufferSource();
            source.buffer = rendered303;
            socket!.attach(source);

            // Same compiled routing as live: voice → strip → insert → master FX.
            const pairs = compiled.graph.connectionLog.map((c) => `${c.from}->${c.to}`);
            expect(pairs).toContain('bass1Voice->bass1DriveDry');
            expect(pairs).toContain('bass1Pan->wam2-bass1-insert');
            expect(pairs).toContain('wam2-bass1-insert->masterSaturation');
            const sourceId = (source as unknown as { id: string }).id;
            const socketId = (socket!.output as unknown as { id: string }).id;
            expect(mocks[0].connections).toContainEqual({ from: sourceId, to: socketId });

            await compiled.render();
            const voices = compiled.report.engineVoices;
            expect(voices.find((v) => v.voice === 'bass1')?.status).toBe('fed');
            // Nothing boots an engine offline, and nothing stands in for one.
            expect(voices.filter((v) => v.status === 'silent')).toHaveLength(voices.length - 1);
        });

        it('bounces voiceBuffers at their engine node and reports which sockets were fed', async () => {
            const { factory } = trackContexts();
            const result = await bounceBuffersThroughOfflineGraph({
                buffers: [],
                voiceBuffers: [{ buffer: rendered303, factory: 'open303Voice', voice: 'bass1' }],
                durationSeconds: 0.1,
                patch: patchWithInsert,
                wam2: null,
                sampleRatePref: 44100,
                contextFactory: factory,
                loudness: { enabled: false },
            });

            const bass1 = result.report.engineVoices.find(
                (v) => v.factory === 'open303Voice' && v.voice === 'bass1',
            );
            expect(bass1).toEqual({
                nodeId: 'bass1Voice',
                factory: 'open303Voice',
                voice: 'bass1',
                status: 'fed',
            });
            expect(result.report.slots.map((slot) => slot.nodeId)).toContain('wam2-bass1-insert');
        });
    });
});
