/**
 * The AI-song preview bounces the song's automation lanes (#1384).
 *
 * The full fixture's `synthA.filterCutoff` lane rises over bar 1 and falls over
 * bar 2. Live, `AutomationScheduler` plays it into the 303. Offline, a 303 part
 * renders through its offline 303 voice (#1773): the tests record the pattern
 * that voice was given. A 303 part whose voice render fails (or that the voice
 * cannot play) falls back to the generic pattern renderer: those tests make the
 * voice render fail, record the cutoff every synthA hit was rendered with and
 * check it follows the lane.
 *
 * Unit tests have no real `OfflineAudioContext`, so the stub below records
 * what the renderer schedules instead of producing samples. The spectral
 * golden for the 303 engines lives in `offlineAutomation.freeze.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fullSong from '../../../test-fixtures/ai-song/full.json';
import type { AISongData } from '../../importers/ai-song';
import { renderAISongPreview, summarizePreviewSkips } from '../aiSongPreview';
import type { Offline303PatternData } from '../../audio/OfflineRenderer';

/** Every pattern the offline 303 voice was asked to render, in order. */
let rendered303: Offline303PatternData[] = [];
/** Make the offline 303 voice throw, so each 303 part falls back to the generic renderer. */
let fail303 = false;
vi.mock('../../audio/OfflineRenderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/OfflineRenderer')>();
    return {
        ...actual,
        render303FreezeOffline: (_voice: unknown, pattern: Offline303PatternData, options: { sampleRate?: number }) => {
            rendered303.push(pattern);
            if (fail303) return Promise.reject(new Error('test: voice render failed'));
            const frames = Math.ceil(pattern.steps.length * (pattern.stepDurationSec ?? 0.125) * (options.sampleRate ?? 44100));
            return Promise.resolve({ buffer: new Float32Array(frames), latencyMs: 0, threadCount: 1, oversample: 1, job: {} });
        },
    };
});

vi.mock('../../audio/offline/compileOfflineGraph', () => ({
    bounceBuffersThroughOfflineGraph: (opts: { sampleRate: number }) =>
        Promise.resolve({
            buffer: { length: 1, numberOfChannels: 2, sampleRate: opts.sampleRate },
            report: { patchName: 'test', slots: [], engineVoices: [] },
        }),
}));

interface ParamEvent { kind: string; value: number; time: number }
/** Every param any render created, so a test can check all of their events. */
let allParams: RecordingParam[] = [];
class RecordingParam {
    value = 0;
    events: ParamEvent[] = [];
    constructor() { allParams.push(this); }
    private push(kind: string, value: number, time: number) {
        this.events.push({ kind, value, time });
        return this;
    }
    setValueAtTime(v: number, t: number) { return this.push('set', v, t); }
    linearRampToValueAtTime(v: number, t: number) { return this.push('linear', v, t); }
    exponentialRampToValueAtTime(v: number, t: number) { return this.push('exp', v, t); }
}

/** Adds the AudioNode methods to `target` in place, so later property writes stay visible. */
function node<T extends object>(target: T = {} as T) {
    return Object.assign(target, { connect: () => undefined, disconnect: () => undefined, start: () => undefined, stop: () => undefined });
}

/** One synth hit rendered by `renderSynthToBuffer`: which track, and its filter cutoff. */
interface Hit { track: number; cutoff: RecordingParam }

let hits: Hit[] = [];
const originalCtor = globalThis.OfflineAudioContext;
const originalOscillatorNode = globalThis.OscillatorNode;

/**
 * Each track's pattern render opens one stereo context before its per-hit mono
 * ones, so counting stereo contexts tells the tracks apart. synthA renders first.
 */
let track = -1;
function synthAHits(): Hit[] {
    return hits.filter((h) => h.track === 0);
}

class RecordingOfflineContext {
    readonly destination = node();
    readonly length: number;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    private hasOsc = false;
    constructor(channels: number, length: number, sampleRate: number) {
        this.numberOfChannels = channels;
        this.length = length;
        this.sampleRate = sampleRate;
        if (channels === 2) track += 1;
    }
    createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return { length, sampleRate, numberOfChannels: channels, duration: length / sampleRate, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
    }
    createOscillator() {
        this.hasOsc = true;
        return node({ type: 'sine', frequency: new RecordingParam() });
    }
    createBiquadFilter() {
        const filter = { type: 'lowpass', frequency: new RecordingParam(), Q: new RecordingParam() };
        if (this.hasOsc) hits.push({ track, cutoff: filter.frequency });
        return node(filter);
    }
    createGain() { return node({ gain: new RecordingParam() }); }
    createBufferSource() { return node({ buffer: null, loop: false, playbackRate: new RecordingParam() }); }
    startRendering() { return Promise.resolve(this.createBuffer(this.numberOfChannels, this.length, this.sampleRate)); }
}

const STEP_OF_SYNTH_A_NOTE = (fullSong as unknown as AISongData).tracks!.synthA!.notes.map((n) => n.step);
const CUTOFF_LANE = (fullSong as unknown as AISongData).automation!.find(
    (lane) => lane.target === 'synthA' && lane.parameter === 'filterCutoff',
)!.steps as number[];

describe('AI song preview — automation lanes (#1384)', () => {
    // Every test outside the "303 parts" block runs with the 303 voice failing:
    // the generic renderer they check is the fallback route.
    beforeEach(() => {
        hits = [];
        allParams = [];
        rendered303 = [];
        fail303 = true;
        track = -1;
        globalThis.OfflineAudioContext = RecordingOfflineContext as unknown as typeof OfflineAudioContext;
        // renderSynthToBuffer checks `instanceof OscillatorNode`; happy-dom has none.
        globalThis.OscillatorNode = class {} as unknown as typeof OscillatorNode;
    });
    afterEach(() => {
        globalThis.OfflineAudioContext = originalCtor;
        globalThis.OscillatorNode = originalOscillatorNode;
    });

    it('renders each synthA hit at the cutoff the lane holds on that step', async () => {
        await renderAISongPreview(fullSong as unknown as AISongData, { sampleRatePref: 44100 });

        const synthA = synthAHits();
        expect(synthA).toHaveLength(STEP_OF_SYNTH_A_NOTE.length);

        const startCutoffs = synthA.map((h) => h.cutoff.events[0].value);
        // Bar 1 rises with the lane, bar 2 falls with it.
        const bar1 = startCutoffs.filter((_, i) => STEP_OF_SYNTH_A_NOTE[i] <= 16);
        const bar2 = startCutoffs.filter((_, i) => STEP_OF_SYNTH_A_NOTE[i] >= 16);
        for (let i = 1; i < bar1.length; i++) expect(bar1[i]).toBeGreaterThan(bar1[i - 1]);
        for (let i = 1; i < bar2.length; i++) expect(bar2[i]).toBeLessThan(bar2[i - 1]);

        // And the value is the lane's, in the 303's Hz scale (Open303Manager: Hz / 8000).
        STEP_OF_SYNTH_A_NOTE.forEach((step, i) => {
            expect(startCutoffs[i]).toBeCloseTo((CUTOFF_LANE[step] / 127) * 8000, 3);
        });
    });

    it('moves the cutoff inside a held note, one value per step like the live scheduler', async () => {
        await renderAISongPreview(fullSong as unknown as AISongData, { sampleRatePref: 44100 });
        const synthA = synthAHits();
        // The last note (step 28) is two steps long: steps 28 and 29 both land.
        const held = synthA[synthA.length - 1].cutoff.events.filter((e) => e.kind === 'set');
        expect(held.map((e) => e.value)).toEqual([
            (CUTOFF_LANE[28] / 127) * 8000,
            (CUTOFF_LANE[29] / 127) * 8000,
        ].map((v) => expect.closeTo(v, 3) as unknown as number));
        expect(held[1].time).toBeGreaterThan(held[0].time);
    });

    it('lists the lanes it plays and the routed ones it cannot', async () => {
        const song = fullSong as unknown as AISongData;
        const withEnvMod: AISongData = {
            ...song,
            automation: [
                ...song.automation!,
                { target: 'synthB', parameter: 'envMod', steps: Array.from({ length: 32 }, (_, i) => i * 4), interpolation: 'linear' },
            ],
        };
        const result = await renderAISongPreview(withEnvMod, { sampleRatePref: 44100 });
        expect(result.automation.applied).toEqual(['bass2.decay', 'synthA.filterCutoff', 'synthB.filterResonance']);
        expect(result.automation.notRendered.map((s) => s.lane)).toEqual(['synthB.envMod']);
        expect(summarizePreviewSkips(result)).toContain('1 automation lane not rendered');
    });

    it('schedules nothing before time 0 when a note is shorter than its release', async () => {
        // A one-step note at 96 BPM lasts 0.156 s; the imported release is longer,
        // and `duration - release` went negative — a real OfflineAudioContext
        // throws on that, which failed the whole bounce (found by ai-song:render).
        await renderAISongPreview(fullSong as unknown as AISongData, { sampleRatePref: 44100 });
        const times = allParams.flatMap((p) => p.events.map((e) => e.time));
        expect(times.length).toBeGreaterThan(0);
        expect(Math.min(...times)).toBeGreaterThanOrEqual(0);
    });

    it('renders a song without lanes at the knob cutoff', async () => {
        const flat = { ...(fullSong as unknown as AISongData), automation: [] };
        await renderAISongPreview(flat, { sampleRatePref: 44100 });
        const synthA = synthAHits();
        expect(new Set(synthA.map((h) => h.cutoff.events[0].value))).toEqual(new Set([2200]));
    });

    describe('303 parts (#1773)', () => {
        const song = fullSong as unknown as AISongData;
        beforeEach(() => { fail303 = false; });

        it('render every 303 part through its offline voice, not the generic synth', async () => {
            const result = await renderAISongPreview(song, { sampleRatePref: 44100 });
            expect(synthAHits()).toHaveLength(0);
            expect(rendered303).toHaveLength(3);
            expect(result.voices303.map((r) => [r.track, r.route])).toEqual([
                ['partA', '303-offline'], ['partB', '303-offline'], ['bass2', '303-offline'],
            ]);
        });

        it('give SYNTH A the cutoff lane on each note step, rising over bar 1 and falling over bar 2', async () => {
            await renderAISongPreview(song, { sampleRatePref: 44100 });
            const synthA = rendered303[0];
            const cutoffs = STEP_OF_SYNTH_A_NOTE.map((step) => synthA.paramSteps?.[step]?.cutoff);
            cutoffs.forEach((c) => expect(c).toBeTypeOf('number'));
            const bar1 = cutoffs.filter((_, i) => STEP_OF_SYNTH_A_NOTE[i] <= 16) as number[];
            const bar2 = cutoffs.filter((_, i) => STEP_OF_SYNTH_A_NOTE[i] >= 16) as number[];
            for (let i = 1; i < bar1.length; i++) expect(bar1[i]).toBeGreaterThan(bar1[i - 1]);
            for (let i = 1; i < bar2.length; i++) expect(bar2[i]).toBeLessThan(bar2[i - 1]);
        });

        it('play envMod on a 303 part, which the generic renderer cannot', async () => {
            const withEnvMod: AISongData = {
                ...song,
                automation: [
                    ...song.automation!,
                    { target: 'synthB', parameter: 'envMod', steps: Array.from({ length: 32 }, (_, i) => i * 4), interpolation: 'linear' },
                ],
            };
            const result = await renderAISongPreview(withEnvMod, { sampleRatePref: 44100 });
            expect(result.automation.applied).toContain('synthB.envMod');
            expect(result.automation.notRendered).toEqual([]);
        });
    });
});
