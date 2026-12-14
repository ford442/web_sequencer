/**
 * The 303 instruments of an XM export are one-shots of the part's selected
 * voice (xm303OneShot.ts). An openrb-338 instrument is, bit for bit, the first
 * note of the stem the same part renders; a part the 303 cannot play, or a
 * render that fails, keeps the generic one-shot and says why.
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadVoiceModule = vi.hoisted(() => vi.fn());
vi.mock('../../engines/Openrb338ModuleLink', () => ({ loadOpenrb338VoiceModule: loadVoiceModule }));
type Freeze303 = (...args: unknown[]) => Promise<unknown>;
const render303 = vi.hoisted(() => vi.fn<(actual: Freeze303, ...args: unknown[]) => Promise<unknown>>());
vi.mock('../../audio/OfflineRenderer', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../audio/OfflineRenderer')>();
    return { ...actual, render303FreezeOffline: (...args: unknown[]) => render303(actual.render303FreezeOffline as Freeze303, ...args) };
});

import type { Bass2Params, Note, PartSequence, SynthParams } from '../../types';
import type { Offline303PatternData } from '../../audio/OfflineRenderer';
import { resetOfflineOpenrb338 } from '../../audio/offline/OfflineOpenrb338Engine';
import { renderOffline303Pattern } from '../../audio/offline/OfflineOpen303Engine';
import type { LaneTimeline } from '../../audio/automation/laneResolver';
import { OPENRB_WASM } from '../../audio-worklets/__tests__/open303ProcessorHarness';
import { createStem303Renderer } from '../stemExport303';
import { XM_303_FORMAT_NOTE, XM_303_MIN_SECONDS, render303XmOneShot, trimTrailingSilence } from '../xm303OneShot';

const RATE = 44100;
const TEMPO = 120;
const STEP = 60 / TEMPO / 4;

const SYNTH = {
    waveform: '303-saw', pitch: 0, filterCutoff: 2400, filterResonance: 14, attack: 0.01, decay: 0.55, sustain: 0,
    release: 0.1, length: STEP, volume: 0.9, delayTime: 0, delayFeedback: 0, delayMix: 0,
    model303: 'openrb338-vintage',
} as SynthParams;

const BASS2 = {
    waveform: '303-sqr', pitch: 0, cutoff: 1600, resonance: 12, decay: 0.4, accent: 0.7, envMod: 0.6, drive: 0,
    volume: 0.8, pan: 0, filterMode: 'lp', model303: 'stock-open303',
} as unknown as Bass2Params;

/** Node has no OfflineAudioContext: the stem buffer only needs channels to hold samples. */
function stubOfflineAudioContext(): void {
    vi.stubGlobal('OfflineAudioContext', function (channels: number, length: number, sampleRate: number) {
        return {
            length,
            sampleRate,
            numberOfChannels: channels,
            createBuffer: (ch: number, len: number, rate: number) => {
                const data = Array.from({ length: ch }, () => new Float32Array(len));
                return { length: len, sampleRate: rate, numberOfChannels: ch, getChannelData: (c: number) => data[c] } as unknown as AudioBuffer;
            },
        };
    });
}

function useRealRender(): void {
    render303.mockImplementation((actual, ...args) => actual(...args));
}

/** The Open303-family engines on this thread (the export's worker pool has no place in a unit test). */
function useInlineStockRender(): void {
    render303.mockImplementation((_actual, _voice, pattern, options) => Promise.resolve({
        buffer: renderOffline303Pattern('stock-open303', pattern as Offline303PatternData, { sampleRate: (options as { sampleRate: number }).sampleRate }),
    }));
}

function useRealOpenrb(): void {
    loadVoiceModule.mockResolvedValue({ module: new WebAssembly.Module(readFileSync(OPENRB_WASM)) });
}

const peak = (x: Float32Array): number => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

/** The pattern the one-shot handed the 303 renderer. */
function renderedPattern(): Offline303PatternData {
    return render303.mock.calls[0][2] as Offline303PatternData;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    render303.mockReset();
    loadVoiceModule.mockReset();
    resetOfflineOpenrb338();
});

describe.skipIf(!existsSync(OPENRB_WASM))('an openrb-338 instrument (real openrb338.wasm)', () => {
    async function stemOfOneNote(params: SynthParams, steps: number): Promise<Float32Array> {
        const sequence: PartSequence = {
            steps: [{ note: 'C4', length: 1 } as Note, ...Array<Note | null>(steps - 1).fill(null)],
        };
        const renderer = createStem303Renderer({
            tempo: TEMPO,
            sampleRate: RATE,
            lanes: [],
            laneTimeline: { totalSteps: steps, stepCount: steps, songMode: false } as LaneTimeline,
        });
        const buffer = await renderer.render({
            track: 'partB', params, sequence, noteFxActive: false,
            generic: () => Promise.reject(new Error('the generic synth was used')),
        });
        expect(renderer.reports[0]).toMatchObject({ route: '303-offline', renderedBy: params.model303 });
        return buffer.getChannelData(0);
    }

    it.each([
        ['at TUNE 0', SYNTH],
        ['with TUNE +5', { ...SYNTH, pitch: 5 }],
    ])('is bit for bit the first note of the stem the same part renders, %s', async (_name, params) => {
        useRealRender();
        useRealOpenrb();
        stubOfflineAudioContext();
        const oneShot = await render303XmOneShot({ track: 'partB', params, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(oneShot.route).toBe('303-offline');
        if (oneShot.route !== '303-offline') return;
        expect(oneShot.report).toMatchObject({ track: 'partB', voice: 'openrb338-vintage', renderedBy: 'openrb338-vintage', degraded: false });
        expect(oneShot.report.notes).toContain(XM_303_FORMAT_NOTE);

        // One note for a step, then rests: as many steps as the 2 s floor needs.
        const pattern = renderedPattern();
        expect(pattern.steps).toHaveLength(XM_303_MIN_SECONDS / STEP);
        expect(pattern.steps[0]).toEqual({ note: 60 + params.pitch, velocity: 102 });
        expect(pattern.steps.slice(1).every((s) => s.rest === true)).toBe(true);

        resetOfflineOpenrb338();
        const stem = await stemOfOneNote(params, pattern.steps.length);
        const { samples } = oneShot;
        let firstDiff = -1;
        for (let i = 0; i < samples.length && firstDiff < 0; i++) if (!Object.is(samples[i], stem[i])) firstDiff = i;
        expect(firstDiff).toBe(-1);
        // Only silence was cut.
        expect(trimTrailingSilence(stem).length).toBe(samples.length);
        expect(peak(samples)).toBeGreaterThan(0.05);
    });

    it('sounds like the voice selected: two openrb-338 voices give two samples', async () => {
        useRealRender();
        useRealOpenrb();
        const vintage = await render303XmOneShot({ track: 'partA', params: SYNTH, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        resetOfflineOpenrb338();
        const v20 = await render303XmOneShot({ track: 'partA', params: { ...SYNTH, model303: 'openrb338-2.0' }, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(vintage.route).toBe('303-offline');
        expect(v20.route).toBe('303-offline');
        if (vintage.route !== '303-offline' || v20.route !== '303-offline') return;
        expect(v20.report.renderedBy).toBe('openrb338-2.0');
        expect(Array.from(v20.samples)).not.toEqual(Array.from(vintage.samples));
    });
});

describe('an instrument on an engine with no gate', () => {
    it('BASS 2 on Stock Open303 is one song step of the held note, faded', async () => {
        useInlineStockRender();
        const oneShot = await render303XmOneShot({ track: 'bass2', params: BASS2, durationSeconds: 3, tempo: TEMPO, sampleRate: RATE });
        expect(oneShot.route).toBe('303-offline');
        if (oneShot.route !== '303-offline') return;
        expect(oneShot.report).toMatchObject({ track: 'bass2', voice: 'stock-open303', renderedBy: 'stock-open303', degraded: false });
        const pattern = renderedPattern();
        expect(pattern.steps).toEqual([{ note: 60, velocity: 102 }]);
        expect(pattern.stepDurationSec).toBe(STEP);
        expect(pattern.params).toMatchObject({ waveform: 1, cutoff: 1600 / 8000, resonance: 12 / 20, accent: 0.7, envMod: 0.6 });
        expect(oneShot.report.notes.join(' ')).toMatch(/no gate offline/);
        const { samples } = oneShot;
        expect(samples.length).toBe(Math.round(STEP * RATE));
        expect(peak(samples)).toBeGreaterThan(0.01);
        // The held note fades to zero over the last 5 ms, and is untouched before.
        const plain = renderOffline303Pattern('stock-open303', pattern, { sampleRate: RATE });
        const fade = Math.round(0.005 * RATE);
        expect(Array.from(samples.subarray(0, samples.length - fade))).toEqual(Array.from(plain.subarray(0, samples.length - fade)));
        expect(samples[samples.length - 1]).toBe(0);
    });

    it('openrb-338 without its module is Stock Open303, and says so', async () => {
        useInlineStockRender();
        loadVoiceModule.mockResolvedValue({ module: null, reason: 'no module here' });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const oneShot = await render303XmOneShot({ track: 'partA', params: SYNTH, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(oneShot.report).toMatchObject({ route: '303-offline', renderedBy: 'stock-open303', degraded: true });
        expect(oneShot.report?.notes.join(' ')).toMatch(/openrb-338 module is unavailable/);
        expect(renderedPattern().steps).toHaveLength(1);
    });
});

describe('what keeps the generic one-shot', () => {
    it('a SYNTH part off the 303 waveforms, with no report row', async () => {
        const oneShot = await render303XmOneShot({ track: 'partA', params: { ...SYNTH, waveform: 'sawtooth' }, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(oneShot).toEqual({ route: 'generic-synth', report: null });
        expect(render303).not.toHaveBeenCalled();
    });

    it('a filter or distortion stage the 303 voice has none of', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const oneShot = await render303XmOneShot({
            track: 'partA', params: { ...SYNTH, model303: 'stock-open303', filterType: 'hp' } as SynthParams, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE,
        });
        expect(oneShot.route).toBe('generic-synth');
        expect(oneShot.report).toMatchObject({ route: 'generic-synth', renderedBy: 'generic-synth', degraded: true });
        expect(oneShot.report?.notes[0]).toMatch(/filter type hp/);
        expect(render303).not.toHaveBeenCalled();
    });

    it('a render that throws, or one that is silent', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        render303.mockRejectedValueOnce(new Error('boom'));
        const thrown = await render303XmOneShot({ track: 'bass2', params: BASS2, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(thrown.report?.notes[0]).toBe('the 303 render failed: boom');

        render303.mockResolvedValueOnce({ buffer: new Float32Array(100) });
        const silent = await render303XmOneShot({ track: 'bass2', params: BASS2, durationSeconds: 1, tempo: TEMPO, sampleRate: RATE });
        expect(silent.route).toBe('generic-synth');
        expect(silent.report?.notes[0]).toBe('the 303 render failed: the render is silent');
        expect(warn).toHaveBeenCalledTimes(2);
    });
});

describe('trimTrailingSilence', () => {
    it('cuts only the trailing samples under the floor', () => {
        expect(Array.from(trimTrailingSilence(new Float32Array([0, 0.5, 0, -0.2, 0, 0])))).toEqual([0, 0.5, 0, expect.closeTo(-0.2, 6)]);
        const whole = new Float32Array([0.1, 0.2]);
        expect(trimTrailingSilence(whole)).toBe(whole);
    });
});
