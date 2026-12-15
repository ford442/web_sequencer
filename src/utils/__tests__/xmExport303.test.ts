/**
 * An XM export builds its SYNTH A / SYNTH B / BASS 2 instruments from the
 * part's selected 303 voice where the part is a 303 (render303XmOneShot), and
 * from the generic one-shot everywhere else, and returns a row per 303 part.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Xm303OneShot, Xm303OneShotRequest } from '../xm303OneShot';

const oneShot = vi.hoisted(() => vi.fn<(request: Xm303OneShotRequest) => Promise<Xm303OneShot>>());
vi.mock('../xm303OneShot', () => ({ render303XmOneShot: (request: Xm303OneShotRequest) => oneShot(request) }));

const fakeBuffer = (length: number) => {
    const data = new Float32Array(length).fill(0.1);
    return { sampleRate: 48_000, length, duration: length / 48_000, numberOfChannels: 1, getChannelData: () => data };
};
const renderSynthToBuffer = vi.hoisted(() => vi.fn());
vi.mock('../renderAudio', () => ({
    renderSynthToBuffer: (...args: unknown[]) => renderSynthToBuffer(...args) as Promise<unknown>,
    renderDrumToBuffer: () => Promise.resolve(fakeBuffer(32)),
}));

import { buildSongXM } from '../xmExport';

const params = {
    synthA: { waveform: 'sawtooth', attack: 0.01, decay: 0.1 },
    synthB: { waveform: '303-saw', attack: 0.01, decay: 0.2, model303: 'openrb338-vintage' },
    bass2: { waveform: '303-sqr', decay: 0.3, model303: 'stock-open303' },
    kick: {}, snare: {}, closedHat: {}, openHat: {}, sampler: [],
};

afterEach(() => {
    oneShot.mockReset();
    renderSynthToBuffer.mockReset();
});

describe('XM export: 303 instruments in the selected voice', () => {
    it('renders the 303 parts through their voice and only the rest through the generic synth', async () => {
        renderSynthToBuffer.mockImplementation(() => Promise.resolve(fakeBuffer(64)));
        oneShot.mockImplementation((request) => Promise.resolve(request.track === 'partA'
            ? { route: 'generic-synth', report: null }
            : {
                route: '303-offline',
                samples: new Float32Array(100).fill(0.2),
                report: { track: request.track, voice: String(request.params.model303), route: '303-offline', renderedBy: String(request.params.model303), degraded: false, notes: [] },
            }));

        const result = await buildSongXM([], {} as never, params as never, 128, undefined, undefined, undefined, { sampleRatePref: 48_000 } as never);

        expect(oneShot.mock.calls.map(([r]) => [r.track, r.tempo, r.sampleRate])).toEqual([
            ['partA', 128, 48_000], ['partB', 128, 48_000], ['bass2', 128, 48_000],
        ]);
        // The generic one-shot's length is still the one the 303 one-shot starts from.
        expect(oneShot.mock.calls[1][0].durationSeconds).toBe(1);
        expect(renderSynthToBuffer).toHaveBeenCalledTimes(1);
        expect(renderSynthToBuffer.mock.calls[0][0]).toBe(params.synthA);
        expect(result.voices303.map((r) => [r.track, r.renderedBy])).toEqual([
            ['partB', 'openrb338-vintage'], ['bass2', 'stock-open303'],
        ]);
        expect(result.bytes.length).toBeGreaterThan(0);
    });

    it('a 303 part that falls back renders the generic one-shot and keeps its row', async () => {
        renderSynthToBuffer.mockImplementation(() => Promise.resolve(fakeBuffer(64)));
        oneShot.mockImplementation((request) => Promise.resolve({
            route: 'generic-synth',
            report: request.track === 'bass2'
                ? { track: 'bass2', voice: 'stock-open303', route: 'generic-synth', renderedBy: 'generic-synth', degraded: true, notes: ['the 303 render failed: boom'] }
                : null,
        }));

        const result = await buildSongXM([], {} as never, params as never, 120, undefined, undefined, undefined, { sampleRatePref: 48_000 } as never);

        expect(renderSynthToBuffer).toHaveBeenCalledTimes(3);
        // BASS 2's generic one-shot is still the 303 params projected onto a synth.
        expect(renderSynthToBuffer.mock.calls[2][0]).toMatchObject({ waveform: '303-sqr', decay: 0.3, sustain: 0 });
        expect(result.voices303).toEqual([expect.objectContaining({ track: 'bass2', route: 'generic-synth', notes: ['the 303 render failed: boom'] })]);
    });
});
