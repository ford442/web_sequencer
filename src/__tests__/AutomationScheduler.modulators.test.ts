/**
 * What the live scheduler sends for the song's modulators (docs/automation.md,
 * "Modulators"), engine by engine, and that every engine gets its knob back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationScheduler } from '../audio/automation/AutomationScheduler';
import type { ModBase, ModStep } from '../audio/modulation/ModulationLayer';
import { createModSource } from '../audio/modulation/model';
import { liveModulationStore, modulationStore } from '../stores/modulationStore';
import type { AutomationTarget, LfoSource, SongModulation, SynthParams } from '../types';

const STEP = 0.125;
const PATCH = { filterCutoff: 4000, filterResonance: 5 } as SynthParams;
const knobs: ModBase = () => 0.5;

/** A sawtooth over the bar, so every point differs from the last. */
const moving = (target: AutomationTarget, ...parameters: string[]): SongModulation => ({
    seed: 1,
    sources: [{
        ...createModSource('lfo', 'a') as LfoSource, shape: 'saw', division: '1 bar',
        destinations: parameters.map((parameter) => ({ target, parameter, depth: 0.4 })),
    }],
});

function attach() {
    const context = { currentTime: 0 };
    const open303 = {
        isBass1Ready: () => true, isBass2Ready: () => true, isLead303Ready: () => true,
        scheduleParamAtTime: vi.fn(), scheduleSlideAtTime: vi.fn(),
    };
    const macro = { scheduleParamAtTime: vi.fn(), scheduleParamPoints: vi.fn() };
    const pcf = {
        setAutomationCutoff: vi.fn(), setAutomationResonance: vi.fn(), setAutomationEnvAmount: vi.fn(),
        cancelScheduledAutomation: vi.fn(),
    };
    const mixer = { automate: vi.fn(), release: vi.fn(), releaseParam: vi.fn(), tap: vi.fn(() => null) };
    const scheduler = new AutomationScheduler(context as AudioContext, open303 as never);
    scheduler.setMacroManager(macro as never);
    scheduler.setPcfEffect(pcf as never);
    scheduler.setMixerHost(mixer);
    const play = (pos: number, at = pos * STEP) => {
        const step: ModStep & { time: number } = { pos, step: pos % 32, seconds: pos * STEP, length: STEP, stepsPerBar: 16, time: at, noteOn: () => false };
        const layer = scheduler.beginStep(step, knobs);
        scheduler.scheduleStep([], [{ target: 'synthA', patch: PATCH, locks: null }], pos % 32, STEP, at);
        return layer;
    };
    return { context, open303, macro, pcf, mixer, scheduler, play };
}

const cutoffs = (fn: ReturnType<typeof vi.fn>) => (fn.mock.calls as [string, string, number, number][]).map(([, , value, time]) => [value, time]);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    modulationStore.set(null);
    liveModulationStore.set(null);
    vi.useRealTimers();
});

describe('a 303 parameter', () => {
    it('gets frame-stamped points through the step, and its knob back once the modulator is gone', () => {
        const { open303, play } = attach();
        modulationStore.set(moving('synthA', 'filterCutoff'));
        play(0);
        const sent = cutoffs(open303.scheduleParamAtTime);
        expect(sent.length).toBeGreaterThan(40);
        expect(sent[0][1]).toBe(0);
        for (const [, time] of sent) expect(time).toBeLessThan(STEP);
        for (let i = 1; i < sent.length; i++) expect(sent[i][1]).toBeGreaterThan(sent[i - 1][1]);

        open303.scheduleParamAtTime.mockClear();
        modulationStore.set(null);
        play(1);
        expect(cutoffs(open303.scheduleParamAtTime)).toEqual([[0.5, STEP]]);
        open303.scheduleParamAtTime.mockClear();
        play(2);
        expect(open303.scheduleParamAtTime).not.toHaveBeenCalled();
    });

    it('fits the voice\'s event ring with four parameters on it and the clock 150 ms ahead', () => {
        const { open303, play } = attach();
        modulationStore.set(moving('synthA', 'filterCutoff', 'filterResonance', 'decay', 'envMod'));
        play(0);
        play(1);
        expect(open303.scheduleParamAtTime.mock.calls.filter(([, , , time]) => time < 0.15).length).toBeLessThan(200);
    });

    it('leaves out the points a late step has missed, but for the one in force', () => {
        const { context, open303, play } = attach();
        modulationStore.set(moving('synthA', 'filterCutoff'));
        context.currentTime = 0.06;
        play(0);
        const times = cutoffs(open303.scheduleParamAtTime).map(([, time]) => time);
        expect(times[0]).toBeLessThanOrEqual(0.06);
        expect(times[1]).toBeGreaterThan(0.06);
    });

    it('goes back to its knob on stop, after the last step\'s points', () => {
        const { open303, play, scheduler } = attach();
        modulationStore.set(moving('synthA', 'filterCutoff'));
        play(0);
        open303.scheduleParamAtTime.mockClear();
        scheduler.cancelAll();
        expect(cutoffs(open303.scheduleParamAtTime)).toEqual([[0.5, STEP]]);
        // Nothing is left to undo.
        scheduler.cancelAll();
        expect(open303.scheduleParamAtTime).toHaveBeenCalledTimes(1);
    });
});

describe('the other engines', () => {
    it('sends a macro voice one message per step', () => {
        const { macro, play } = attach();
        modulationStore.set(moving('synthA', 'macroTimbre'));
        play(0);
        expect(macro.scheduleParamAtTime).not.toHaveBeenCalled();
        expect(macro.scheduleParamPoints).toHaveBeenCalledTimes(1);
        const [part, param, points] = macro.scheduleParamPoints.mock.calls[0] as [string, string, Array<{ time: number; value: number }>];
        expect([part, param]).toEqual(['partA', 'macroTimbre']);
        expect(points.length).toBeGreaterThan(40);
    });

    it('moves a strip at the rate it glides, and lets it go', () => {
        const { mixer, play } = attach();
        modulationStore.set(moving('kick', 'mixGain'));
        play(0);
        expect(mixer.automate).toHaveBeenCalledTimes(12);
        expect(mixer.automate.mock.calls[0].slice(0, 2)).toEqual(['kick', 'gainDb']);
        modulationStore.set(null);
        play(1);
        expect(mixer.releaseParam).toHaveBeenCalledWith('kick', 'gainDb', STEP);
    });

    it('moves the master PCF, and clears the override at the end', () => {
        const { pcf, play } = attach();
        modulationStore.set(moving('master', 'pcfCutoff'));
        play(0);
        const moved = pcf.setAutomationCutoff.mock.calls.length;
        expect(moved).toBeGreaterThan(40);
        modulationStore.set(null);
        play(1);
        expect(pcf.setAutomationCutoff.mock.calls.slice(moved)).toEqual([[undefined, STEP]]);
    });
});

describe('what the knobs\' dots read', () => {
    it('is the value at the context\'s time, while a modulated step plays', () => {
        const { context, play, scheduler } = attach();
        expect(liveModulationStore.getSnapshot()).toBeNull();
        play(0);
        expect(liveModulationStore.getSnapshot()).toBeNull();
        modulationStore.set(moving('synthA', 'filterCutoff'));
        const layer = play(1);
        play(2); // scheduled ahead
        context.currentTime = 1.5 * STEP;
        const { read } = liveModulationStore.getSnapshot()!;
        expect(read('synthA', 'filterCutoff')).toBeCloseTo(layer!.valueAtTime('synthA', 'cutoff', 1.5 * STEP)!, 9);
        expect(read('synthA', 'filterResonance')).toBeNull();
        scheduler.cancelAll();
        expect(liveModulationStore.getSnapshot()).toBeNull();
    });
});
