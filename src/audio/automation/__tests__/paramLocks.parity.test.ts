/**
 * Parameter locks against automation lanes, live and offline (docs/automation.md,
 * "Parameter locks"): the lock wins for the length of its step, and a frozen or
 * exported 303 part plays the same values the live scheduler sends (#1773).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Note, PartSequence, SynthParams, UnifiedAutomationLane } from '@/types';
import type { Open303Manager } from '@/engines/Open303Manager';
import { lockedPatch } from '@/sequencer/paramLocks/knobScale';
import { locksAt, setLocks } from '@/sequencer/paramLocks/locks';
import { render303FreezeOffline } from '@/audio/OfflineRenderer';
import { resolveOffline303Automation, resolveSynthLaneAutomation } from '@/audio/offline/offlineLaneAutomation';
import { createStem303Renderer, part303OfflineParams } from '@/utils/stemExport303';
import { noteToMidi } from '@/utils/musicTheory';
import { AutomationScheduler } from '../AutomationScheduler';

const STEPS = 16;
const TEMPO = 120;
const STEP = 60 / TEMPO / 4;
const RATE = 44100;
const PATCH = {
  waveform: '303-saw', pitch: 0, filterCutoff: 1600, filterResonance: 10, filterMode: 0, attack: 0.01, decay: 0.4,
  sustain: 0, release: 0.1, length: STEP, volume: 0.8, delayTime: 0, delayFeedback: 0, delayMix: 0, model303: 'stock-open303',
} as SynthParams;

const line: PartSequence = {
  steps: Array.from({ length: STEPS }, (_, i): Note | null => (i % 4 === 3 ? null : { note: i % 2 ? 'C2' : 'G1', velocity: 0.7, length: 1 })),
};
/** The issue's pattern: cutoff locks on steps 1, 5 and 9 (counted from 1). */
const LOCKED = setLocks('partB', line, 'filterCutoff', [[0, 0.9], [4, 0.1], [8, 0.65]]);

const lane = (parameter: string, points: Array<[number, number]>): UnifiedAutomationLane => ({
  id: `lane-${parameter}`, target: 'synthB', parameter, name: parameter, points: points.map(([step, value]) => ({ step, value })),
  interpolation: 'step', source: 'recorded', scope: 'song', enabled: true,
});

/** Cutoff / resonance the live voice stands at on each step: what each note re-sends, then what the scheduler sends. */
function liveSteps(sequence: PartSequence, lanes: UnifiedAutomationLane[]) {
  const sent: Array<{ func: string; value: number; time: number }> = [];
  const manager = {
    isBass1Ready: () => true, isBass2Ready: () => true, isLead303Ready: () => true,
    scheduleParamAtTime: vi.fn((voice: string, func: string, value: number, time: number) => {
      expect(voice).toBe('bass1');
      sent.push({ func, value, time });
    }),
    scheduleParamRamp: vi.fn(), scheduleSlideAtTime: vi.fn(),
  };
  const scheduler = new AutomationScheduler({ currentTime: 0 } as AudioContext, manager as unknown as Open303Manager);
  let now = { cutoff: PATCH.filterCutoff / 8000, resonance: PATCH.filterResonance / 20 };
  const out: Array<typeof now> = [];
  for (let step = 0; step < STEPS; step++) {
    const locks = locksAt(sequence, step);
    if (sequence.steps[step]) {
      const patch = lockedPatch('synthB', PATCH, locks);
      now = { cutoff: patch.filterCutoff / 8000, resonance: patch.filterResonance / 20 };
    }
    const from = sent.length;
    scheduler.scheduleStep(lanes, [{ target: 'synthB', patch: PATCH, locks }], step, STEP, step * STEP);
    for (const { func, value, time } of sent.slice(from)) {
      expect(time).toBeCloseTo(step * STEP, 9);
      if (func === 'setCutoff') now = { ...now, cutoff: value };
      if (func === 'setResonance') now = { ...now, resonance: value };
    }
    out.push(now);
  }
  return { steps: out, sent, scheduler };
}

const timeline = { totalSteps: STEPS, stepCount: STEPS, songMode: false } as const;

function offlineSteps(sequence: PartSequence, lanes: UnifiedAutomationLane[]) {
  const { paramSteps, report } = resolveOffline303Automation(lanes, timeline, 'synthB', { part: { patch: PATCH, sequence } });
  let now = { cutoff: PATCH.filterCutoff / 8000, resonance: PATCH.filterResonance / 20 };
  const steps = Array.from({ length: STEPS }, (_, step) => {
    if (sequence.steps[step]) now = { cutoff: PATCH.filterCutoff / 8000, resonance: PATCH.filterResonance / 20 };
    const { cutoff = now.cutoff, resonance = now.resonance } = paramSteps?.[step] ?? {};
    now = { cutoff, resonance };
    return now;
  });
  return { steps, report };
}

const cutoffs = (steps: Array<{ cutoff: number }>) => steps.map((s) => Number(s.cutoff.toFixed(6)));

describe('lock over lane, for the length of its step', () => {
  const song = lane('filterCutoff', [[0, 0.5]]); // one point: 0.5 on every step

  it('live: the lock on its steps, the lane on all others', () => {
    const { steps } = liveSteps(LOCKED, [song]);
    expect(cutoffs(steps)).toEqual([0.9, 0.5, 0.5, 0.5, 0.1, 0.5, 0.5, 0.5, 0.65, ...Array<number>(7).fill(0.5)]);
  });

  it('live: without a lane the patch comes back on the step after, a rest included', () => {
    const rest = { ...LOCKED, steps: LOCKED.steps.map((s, i) => (i === 1 ? null : s)) };
    expect(cutoffs(liveSteps(rest, []).steps)).toEqual([0.9, 0.2, 0.2, 0.2, 0.1, 0.2, 0.2, 0.2, 0.65, ...Array<number>(7).fill(0.2)]);
  });

  it('a lock takes every lane that drives the same engine parameter, and no other', () => {
    const { steps, sent } = liveSteps(LOCKED, [lane('cutoff', [[0, 0.5]]), lane('filterResonance', [[0, 0.7]])]);
    expect(steps[4]).toEqual({ cutoff: 0.1, resonance: 0.7 });
    expect(sent.filter((s) => s.time === 4 * STEP && s.func === 'setCutoff')).toHaveLength(1);
  });

  it('stopping the transport on a locked step puts the patch back', () => {
    const { sent, scheduler } = liveSteps(setLocks('partB', line, 'filterCutoff', [[STEPS - 1, 0.9]]), []);
    sent.length = 0;
    scheduler.cancelAll();
    expect(sent).toEqual([expect.objectContaining({ func: 'setCutoff', value: 0.2 })]);
    sent.length = 0;
    scheduler.cancelAll();
    expect(sent).toEqual([]);
  });

  it.each([
    ['no lanes', []],
    ['a held lane', [song]],
    ['a moving lane and a second parameter', [
      { ...lane('filterCutoff', [[2, 0.2], [12, 0.9]]), interpolation: 'linear' as const }, lane('resonance', [[5, 0.3], [7, 0.8]]),
    ]],
  ])('offline resolves the same value on every step as live: %s', (_name, lanes) => {
    const locked = setLocks('partB', LOCKED, 'filterResonance', [[5, 0.95], [15, 0.05]]);
    const live = liveSteps(locked, lanes).steps;
    const offline = offlineSteps(locked, lanes);
    live.forEach((value, step) => {
      expect(offline.steps[step].cutoff, `cutoff ${step}`).toBeCloseTo(value.cutoff, 9);
      expect(offline.steps[step].resonance, `resonance ${step}`).toBeCloseTo(value.resonance, 9);
    });
    expect(offline.report.applied).toEqual(expect.arrayContaining(['synthB.filterCutoff', 'synthB.filterResonance']));
  });
});

describe('the exported 303 part plays the locks', () => {
  // No worker answers here: the freeze renderer then runs in-process.
  beforeEach(() => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OfflineAudioContext', class {
      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return { length, sampleRate, numberOfChannels: channels, duration: length / sampleRate, getChannelData: (ch: number) => data[ch] };
      }
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function stem(sequence: PartSequence, lanes: UnifiedAutomationLane[] = []) {
    const renderer = createStem303Renderer({ tempo: TEMPO, sampleRate: RATE, lanes, laneTimeline: timeline });
    const buffer = await renderer.render({
      track: 'partB', params: PATCH, sequence, noteFxActive: false,
      generic: () => Promise.reject(new Error('the generic synth was used')),
    });
    return { samples: buffer.getChannelData(0), automation: renderer.automation.get('synthB') };
  }

  it('sample for sample what the live values render to', async () => {
    const live = liveSteps(LOCKED, []).steps;
    const expected = await render303FreezeOffline({ model303: PATCH.model303 }, {
      steps: LOCKED.steps.map((n) => (n ? { note: noteToMidi(n.note)!, velocity: Math.round(n.velocity * 127) } : { note: 0, rest: true })),
      tempo: TEMPO, stepDurationSec: STEP, exactStepTiming: true,
      params: part303OfflineParams('partB', PATCH),
      paramSteps: live,
    }, { sync: true, sampleRate: RATE });
    const { samples, automation } = await stem(LOCKED);
    expect(automation?.applied).toEqual(['synthB.filterCutoff']);
    const frames = Math.min(samples.length, expected.buffer.length);
    let worst = 0;
    for (let i = 0; i < frames; i++) worst = Math.max(worst, Math.abs(samples[i] - expected.buffer[i]));
    expect(worst).toBeLessThan(1e-6);
    expect(samples).not.toEqual((await stem(line)).samples);
  });

  it('a TUNE lock transposes its step only', async () => {
    const tuned = await stem(setLocks('partB', line, 'pitch', [[4, 1]]));
    const plain = await stem(line);
    const at = (s: Float32Array, step: number) => s.slice(Math.round(step * STEP * RATE), Math.round((step + 1) * STEP * RATE));
    expect(at(tuned.samples, 1)).toEqual(at(plain.samples, 1));
    expect(at(tuned.samples, 4)).not.toEqual(at(plain.samples, 4));
    expect(tuned.automation?.applied).toContain('synthB.pitch');
  });
});

describe('locks on the other voices', () => {
  it('reach the pattern renderer as lanes, and are reported as played', () => {
    const sequence = setLocks('partB', setLocks('partB', line, 'filterCutoff', [[4, 0.1]]), 'attack', [[4, 0.5]]);
    const { byTarget, report } = resolveSynthLaneAutomation([lane('filterCutoff', [[0, 0.5]])], timeline, [
      { target: 'synthB', waveform: 'sawtooth', patch: { ...PATCH, waveform: 'sawtooth' }, sequence },
    ]);
    expect(byTarget.synthB?.filterCutoff?.slice(3, 6)).toEqual([4000, 800, 4000]);
    expect(report.applied).toEqual(expect.arrayContaining(['synthB.filterCutoff', 'synthB.attack']));
    expect(report.notRendered).toEqual([]);
  });
});
