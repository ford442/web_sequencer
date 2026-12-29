import { describe, expect, it } from 'vitest';
import type { UnifiedAutomationLane } from '@/types/automation';
import type { LfoSource, ModDestination, ModSource, SongModulation } from '@/types/modulation';
import type { ResolvedLaneValue } from '../../automation/laneResolver';
import { createModSource, isModulatable, normalizeModulation } from '../model';
import { ModulationLayer, type ModStep } from '../ModulationLayer';

const CUTOFF: ModDestination = { target: 'synthA', parameter: 'filterCutoff', depth: 0.5 };
const lfo = (destinations: ModDestination[], over: Partial<LfoSource> = {}): LfoSource =>
    ({ ...createModSource('lfo', 'a') as LfoSource, destinations, ...over });
const song = (...sources: ModSource[]): SongModulation => ({ seed: 1, sources });

const LENGTH = 0.125;
const stepAt = (pos: number, over: Partial<ModStep> = {}): ModStep => ({
    pos, seconds: pos * LENGTH, length: LENGTH, stepsPerBar: 16, step: pos % 16, noteOn: () => false, ...over,
});
const lane = (parameter: string, target: UnifiedAutomationLane['target'] = 'synthA'): UnifiedAutomationLane => ({
    id: `${target}-${parameter}`, target, parameter, name: parameter, points: [], interpolation: 'step', source: 'manual', scope: 'song', enabled: true,
});
const layerOf = (level = 0, deferFollowed = false) => new ModulationLayer({ level: () => level, deferFollowed });
const knob = (value: number | null) => () => value;

describe('ModulationLayer', () => {
    it('hands back the very same entries when nothing is modulated', () => {
        const entries: ResolvedLaneValue[] = [{ lane: lane('filterCutoff'), value: 0.3 }];
        for (const modulation of [null, song(), song(lfo([{ ...CUTOFF, depth: 0 }])), song(lfo([CUTOFF], { enabled: false }))]) {
            const layer = layerOf();
            layer.advance(modulation, stepAt(0));
            expect(layer.apply(entries, knob(0.5))).toBe(entries);
        }
    });

    it('moves the lane\'s value when there is one, else the knob\'s, and leaves other lanes alone', () => {
        const layer = layerOf();
        layer.advance(song(lfo([CUTOFF])), stepAt(4)); // a triangle's top
        const other = { lane: lane('decay'), value: 0.2 };
        const withLane = layer.apply([other, { lane: lane('filterCutoff'), value: 0.3 }], knob(0.9));
        expect(withLane[0]).toBe(other);
        expect(withLane[1].value).toBeCloseTo(0.8, 6);
        const [byKnob] = layer.apply([], knob(0.25));
        expect(byKnob.value).toBeCloseTo(0.75, 6);
        expect(byKnob.lane).toMatchObject({ target: 'synthA', parameter: 'filterCutoff' });
    });

    it('takes the spelling that sounds last as the base when two lanes name one parameter', () => {
        const layer = layerOf();
        layer.advance(song(lfo([CUTOFF])), stepAt(0));
        const out = layer.apply([{ lane: lane('filterCutoff'), value: 0.1 }, { lane: lane('cutoff'), value: 0.6 }], knob(0));
        expect(out).toHaveLength(1);
        expect(out[0].value).toBeCloseTo(0.6, 6);
    });

    it('sums its sources and clamps to 0–1', () => {
        const square = (id: string, depth: number) => ({ ...lfo([{ ...CUTOFF, depth }], { shape: 'square' }), id });
        const layer = layerOf();
        layer.advance(song(square('a', 0.3), square('b', -0.1)), stepAt(0));
        expect(layer.value('synthA', 'cutoff', 0.5)).toBeCloseTo(0.7, 6);
        expect(layer.value('synthA', 'cutoff', 0.95)).toBe(1);
        expect(layer.value('synthA', 'cutoff', 0.5, 1)).toBeCloseTo(0.7, 6);
        layer.advance(song(square('a', 0.3), square('b', -0.1)), stepAt(8));
        expect(layer.value('synthA', 'cutoff', 0.1)).toBe(0);
    });

    it('spaces a step\'s points evenly and shares a voice\'s records between its parameters', () => {
        const pointsOf = (parameters: string[], target: ModDestination['target'] = 'synthA') => {
            const layer = layerOf();
            layer.advance(song(lfo(parameters.map((parameter) => ({ target, parameter, depth: 0.2 })))), stepAt(0));
            return layer.apply([], knob(0.5)).map((entry) => entry.points!);
        };
        const [alone] = pointsOf(['filterCutoff']);
        expect(alone[0].at).toBe(0);
        expect(alone[1].at * LENGTH).toBeGreaterThanOrEqual(64 / 48000 - 1e-9);
        // In flight at the longest lookahead: under the 256 records a voice holds, with room for notes.
        const inFlight = (points: ReadonlyArray<readonly unknown[]>) => points.reduce((n, p) => n + p.length, 0) * (0.15 + LENGTH) / LENGTH;
        expect(inFlight([alone])).toBeLessThanOrEqual(160);
        const four = pointsOf(['filterCutoff', 'filterResonance', 'decay', 'envMod']);
        expect(four).toHaveLength(4);
        expect(inFlight(four)).toBeLessThanOrEqual(160);
        // A strip glides between points on the audio graph: fewer, and no budget.
        expect(pointsOf(['mixGain'], 'kick')[0]).toHaveLength(12);
    });

    it('sends a value that holds once a step', () => {
        const layer = layerOf();
        layer.advance(song(lfo([CUTOFF], { shape: 'square' })), stepAt(3));
        expect(layer.apply([], knob(0.4))[0].points).toEqual([{ at: 0, value: 0.9 }]);
    });

    it('puts a parameter back once when its modulator goes, unless a lane plays it', () => {
        const layer = layerOf();
        const step = (modulation: SongModulation | null, entries: ResolvedLaneValue[], pos: number) => {
            layer.advance(modulation, stepAt(pos));
            return layer.apply(entries, knob(0.4));
        };
        step(song(lfo([CUTOFF])), [], 0);
        expect(step(null, [], 1)).toMatchObject([{ value: 0.4, released: true }]);
        expect(step(null, [], 2)).toEqual([]);
        step(song(lfo([CUTOFF])), [], 3);
        const entries = [{ lane: lane('cutoff'), value: 0.1 }];
        expect(step(null, entries, 4)).toEqual(entries);
        step(song(lfo([CUTOFF])), [], 5);
        expect(layer.release(knob(0.4))).toMatchObject([{ value: 0.4, released: true }]);
        expect(layer.release(knob(0.4))).toEqual([]);
    });

    it('restarts an LFO on the pattern or on a track\'s note', () => {
        const run = (over: Partial<LfoSource>, noteAt = -1) => {
            const layer = layerOf();
            const modulation = song(lfo([CUTOFF], { shape: 'saw', division: '1/2', ...over }));
            return Array.from({ length: 12 }, (_, pos) => {
                layer.advance(modulation, stepAt(pos, { step: pos % 6, noteOn: (track) => track === 'kick' && pos === noteAt }));
                return Number(layer.value('synthA', 'filterCutoff', 0.5).toFixed(6));
            });
        };
        const pattern = run({ reset: 'pattern' });
        expect(pattern.slice(6)).toEqual(pattern.slice(0, 6));
        const note = run({ reset: 'note', resetTrack: 'kick' }, 5);
        expect(note.slice(5, 11)).toEqual(run({ reset: 'free' }).slice(0, 6));
    });

    it('leaves what a follower moves to the player when asked, and says where it is', () => {
        const follower: ModSource = { ...createModSource('follower', 'f'), destinations: [{ target: 'bass2', parameter: 'mixGain', depth: -0.5 }] };
        const live = layerOf(0.5, true);
        live.advance(song(follower), stepAt(0, { time: 10 }));
        expect(live.apply([], knob(0.8))).toEqual([]);
        expect(live.followed().map((r) => r.parameter)).toEqual(['mixGain']);
        expect(live.valueAtTime('bass2', 'mixGain', 10.01)).toBeCloseTo(0.55, 6);
        expect(live.valueAtTime('bass2', 'mixGain', 9)).toBeNull();
        const offline = layerOf(0.5);
        offline.advance(song(follower), stepAt(0));
        expect(offline.apply([], knob(0.8))[0].points).toEqual([{ at: 0, value: 0.55 }]);
    });
});

describe('normalizeModulation', () => {
    it('keeps a valid song as it is, through JSON', () => {
        const modulation = song(
            lfo([CUTOFF], { shape: 'custom', customLfoShape: [0, 0.5, 1] }),
            { ...createModSource('follower', 'f') },
            { ...createModSource('random', 'r') },
        );
        expect(normalizeModulation(JSON.parse(JSON.stringify(modulation)))).toEqual(modulation);
    });

    it('bounds what a file or a peer sends', () => {
        const wild = normalizeModulation({
            seed: -4,
            sources: Array.from({ length: 12 }, () => ({
                kind: 'lfo', id: 'same', rateHz: 1e9, phase: NaN, shape: 'noise', division: '9/4', resetTrack: 'nope',
                destinations: Array.from({ length: 9 }, (_, i) => ({ target: 'synthA', parameter: `p${i}`, depth: 7 })),
            })),
        })!;
        expect(wild.seed).toBe(0);
        expect(wild.sources).toHaveLength(8);
        expect(new Set(wild.sources.map((s) => s.id)).size).toBe(8);
        expect(wild.sources[0]).toMatchObject({ rateHz: 40, phase: 0, shape: 'triangle', division: '1 bar', resetTrack: 'partA' });
        expect(wild.sources[0].destinations).toHaveLength(4);
        expect(wild.sources[0].destinations[0].depth).toBe(1);
        for (const nothing of [undefined, null, 4, {}, { sources: [] }, { sources: [{ kind: 'laser' }] }]) {
            expect(normalizeModulation(nothing)).toBeUndefined();
        }
    });
});

describe('isModulatable', () => {
    it('is what a lane plays, but for note FX, slide and WAM', () => {
        expect(isModulatable('synthA', 'macroTimbre')).toBe(true);
        expect(isModulatable('master', 'pcfCutoff')).toBe(true);
        expect(isModulatable('kick', 'mixPan')).toBe(true);
        for (const [target, parameter] of [['synthA', 'slide'], ['synthA', 'noteFx.arp.rate'], ['wam', 'slot/gain'], ['kick', 'tone'], ['bass2', 'vowel']] as const) {
            expect(isModulatable(target, parameter)).toBe(false);
        }
    });
});
