import type { PcfEffect } from '../engines/PcfEffect';
import type { Open303Manager } from '../engines/Open303Manager';
/**
 * AutomationScheduler.test.ts
 *
 * Unit tests for the AutomationScheduler class and its helper functions.
 *
 * Tests cover:
 *  - resolveTrakDeltas()  — delta-tick → absolute-tick conversion
 *  - normaliseTrakValue() — raw 0–127 → normalised 0–1 mapping
 *  - trakCtrlToTargetParam() (via scheduleFromTrakEvents integration)
 *  - scheduleFromLanes()  — step-indexed lane scheduling
 *  - scheduleFromTrakEvents() — tick-indexed TRAK event scheduling
 *  - cancelAll()          — drops the PCF changes the lookahead already sent
 *
 * @see Issue #669 — automation foundation
 * @see Issue #671 — RBS TRAK events
 * @see Issue #(this) — AutomationScheduler + Open303 wiring
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AutomationScheduler,
  resolveTrakDeltas,
  normaliseTrakValue,
} from '../audio/automation/AutomationScheduler';
import {
  TB303_TRAK_CONTROLLER,
  PCF_TRAK_CONTROLLER,
} from '../importers/rbs/trakControllers';
import { TRAK_TRACK_INDEX } from '../importers/rbs/types';

const TB303_1 = TRAK_TRACK_INDEX.TB303_1;
const TB303_2 = TRAK_TRACK_INDEX.TB303_2;
const PCF_TRACK = TRAK_TRACK_INDEX.PCF;
import { automationStore, generateLaneId, resetLaneIdCounter } from '../stores/automationStore';
import type { UnifiedAutomationLane } from '../types';
import { ROUTED_AUTOMATION, laneDispatchGap } from '../audio/automation/laneResolver';
import { VALID_PARAMETERS_BY_TARGET } from '../importers/ai-song/automation';

// ---------------------------------------------------------------------------
// Minimal AudioContext mock
// ---------------------------------------------------------------------------

function makeAudioContext(currentTime = 0): AudioContext {
  return { currentTime } as unknown as AudioContext;
}

// ---------------------------------------------------------------------------
// Minimal Open303Manager mock
// ---------------------------------------------------------------------------

function makeOpen303Manager() {
  return {
    isBass1Ready: vi.fn(() => true),
    isBass2Ready: vi.fn(() => true),
    isLead303Ready: vi.fn(() => true),
    scheduleParamAtTime: vi.fn(),
    scheduleParamRamp: vi.fn(),
    scheduleSlideAtTime: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// Lane factory (mirrors automationStore.test.ts style)
// ---------------------------------------------------------------------------

function makeLane(overrides?: Partial<UnifiedAutomationLane>): UnifiedAutomationLane {
  return {
    id: generateLaneId(),
    target: 'synthA',
    parameter: 'filterCutoff',
    name: 'Test Lane',
    points: [{ step: 0, value: 0.5 }],
    interpolation: 'linear',
    source: 'recorded',
    scope: 'pattern',
    patternIndex: 0,
    enabled: true,
    ...overrides,
  };
}

function makePcfEffect() {
  return {
    setAutomationCutoff: vi.fn(),
    setAutomationResonance: vi.fn(),
    setAutomationEnvAmount: vi.fn(),
    cancelScheduledAutomation: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers();
  automationStore.reset();
  resetLaneIdCounter();
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Helper: resolveTrakDeltas
// ---------------------------------------------------------------------------

describe('resolveTrakDeltas', () => {
  it('converts an empty array to an empty array', () => {
    expect(resolveTrakDeltas([])).toEqual([]);
  });

  it('accumulates delta ticks into absolute ticks', () => {
    const deltas = [
      { deltaTick: 0, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 64 },
      { deltaTick: 6, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 80 },
      { deltaTick: 6, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 100 },
    ];
    const resolved = resolveTrakDeltas(deltas);
    expect(resolved).toEqual([
      { tick: 0, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 64, eventKind: undefined },
      { tick: 6, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 80, eventKind: undefined },
      { tick: 12, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 100, eventKind: undefined },
    ]);
  });

  it('handles a single event at tick 0', () => {
    const resolved = resolveTrakDeltas([{ deltaTick: 0, trackIndex: TB303_1, ctrlId: 5, value: 127 }]);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].tick).toBe(0);
  });

  it('preserves trackIndex, ctrlId and value unchanged', () => {
    const resolved = resolveTrakDeltas([
      { deltaTick: 24, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 99 },
    ]);
    expect(resolved[0].trackIndex).toBe(TB303_1);
    expect(resolved[0].ctrlId).toBe(TB303_TRAK_CONTROLLER.CUTOFF);
    expect(resolved[0].value).toBe(99);
  });
});

// ---------------------------------------------------------------------------
// Helper: normaliseTrakValue
// ---------------------------------------------------------------------------

describe('normaliseTrakValue', () => {
  const CUTOFF_CTRL = TB303_TRAK_CONTROLLER.CUTOFF;
  const UNKNOWN_CTRL = 0xff;

  it('maps 0 to 0', () => {
    expect(normaliseTrakValue(TB303_1, CUTOFF_CTRL, 0)).toBe(0);
  });

  it('maps 127 to 1', () => {
    expect(normaliseTrakValue(TB303_1, CUTOFF_CTRL, 127)).toBeCloseTo(1, 5);
  });

  it('maps 64 to approximately 0.5', () => {
    expect(normaliseTrakValue(TB303_1, CUTOFF_CTRL, 64)).toBeCloseTo(64 / 127, 5);
  });

  it('clamps above 127 to 1 for known params', () => {
    expect(normaliseTrakValue(TB303_1, CUTOFF_CTRL, 255)).toBe(1);
  });

  it('applies identity mapping (0–127) for unknown ctrl IDs', () => {
    expect(normaliseTrakValue(TB303_1, UNKNOWN_CTRL, 63)).toBeCloseTo(63 / 127, 5);
  });
});

// ---------------------------------------------------------------------------
// AutomationScheduler: construction
// ---------------------------------------------------------------------------

describe('AutomationScheduler — construction', () => {
  it('constructs without error with no manager', () => {
    const ctx = makeAudioContext();
    expect(() => new AutomationScheduler(ctx)).not.toThrow();
  });

  it('accepts a manager and config', () => {
    const ctx = makeAudioContext();
    const mgr = makeOpen303Manager();
    expect(() =>
      new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { lookaheadSeconds: 0.2, rampDuration: 0.1, ppq: 24 })
    ).not.toThrow();
  });

  it('setOpen303Manager replaces the manager', () => {
    const ctx = makeAudioContext();
    const scheduler = new AutomationScheduler(ctx, null);
    const mgr = makeOpen303Manager();
    expect(() => scheduler.setOpen303Manager(mgr as unknown as Open303Manager)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AutomationScheduler: cancelAll
// ---------------------------------------------------------------------------

describe('AutomationScheduler.cancelAll', () => {
  it('drops the PCF changes the lookahead already sent (the worklet holds them until their frame)', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const lane = makeLane({
      target: 'master',
      parameter: 'pcfCutoff',
      points: [{ step: 0, value: 0.5 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0.1);
    expect(pcf.setAutomationCutoff).toHaveBeenCalledWith(expect.any(Number), 0.1);
    scheduler.cancelAll();
    expect(pcf.cancelScheduledAutomation).toHaveBeenCalledOnce();
    // Nothing is left on a main-thread timer.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can be called multiple times without error', () => {
    const ctx = makeAudioContext();
    const scheduler = new AutomationScheduler(ctx);
    expect(() => {
      scheduler.cancelAll();
      scheduler.cancelAll();
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// AutomationScheduler: scheduleFromLanes
// ---------------------------------------------------------------------------

describe('AutomationScheduler.scheduleFromLanes', () => {
  it('leaves note FX lanes to the step handler (#1345)', () => {
    const ctx = makeAudioContext();
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    const lane = makeLane({
      target: 'synthA',
      parameter: 'noteFx.arp.rate',
      points: [{ step: 0, value: 0.75 }],
    });
    automationStore.addLane(lane);
    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0.1);
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
    expect(mgr.scheduleParamRamp).not.toHaveBeenCalled();
  });

  it('routes macro knob lanes to MacroManager on their audio time, never to the 303', () => {
    const ctx = makeAudioContext();
    const mgr = makeOpen303Manager();
    const macro = { scheduleParamAtTime: vi.fn() };
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setMacroManager(macro as never);
    const lane = makeLane({ target: 'synthB', parameter: 'macroTimbre', points: [{ step: 0, value: 0.75 }] });
    automationStore.addLane(lane);
    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0.1);
    expect(macro.scheduleParamAtTime).toHaveBeenCalledOnce();
    const [part, param, value, time] = macro.scheduleParamAtTime.mock.calls[0] as [string, string, number, number];
    expect([part, param, value]).toEqual(['partB', 'macroTimbre', 0.75]);
    expect(time).toBeGreaterThanOrEqual(0.1);
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
    expect(mgr.scheduleParamRamp).not.toHaveBeenCalled();
  });

  it('does nothing when passed an empty lanes array', () => {
    const ctx = makeAudioContext();
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    expect(() => scheduler.scheduleFromLanes([], 0, 1, 0.5, 0)).not.toThrow();
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
  });

  it('does nothing for a disabled lane', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({ enabled: false, points: [{ step: 0, value: 0.7 }] });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
  });

  it('schedules a synthA cutoff value directly on the Open303 audio clock', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({ target: 'synthA', parameter: 'filterCutoff', points: [{ step: 0, value: 0.75 }] });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith(
      'lead303',
      'setCutoff',
      expect.any(Number),
      0,
    );
  });

  it('schedules a synthB resonance for the bass1 voice', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({ target: 'synthB', parameter: 'filterResonance', points: [{ step: 0, value: 0.4 }] });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith('bass1', 'setResonance', expect.any(Number), expect.any(Number));
  });

  it('schedules a bass2 decay for the bass2 voice', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({ target: 'bass2', parameter: 'decay', points: [{ step: 0, value: 0.6 }] });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith('bass2', 'setDecay', expect.any(Number), expect.any(Number));
  });

  it('schedules a synthA live A/B blend (abMix) on the lead303 voice', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({ target: 'synthA', parameter: 'abMix', points: [{ step: 0, value: 0.25 }] });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith('lead303', 'setAbMix', 0.25, expect.any(Number));
  });

  it('ignores originalRange — the lane value is already normalised', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({
      target: 'synthA',
      parameter: 'filterCutoff',
      points: [{ step: 0, value: 0.5 }],
      originalRange: [0, 2],
      source: 'rbs',
    });

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    // originalRange is display metadata: the applied value stays 0.5.
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith('lead303', 'setCutoff', 0.5, expect.any(Number));
  });

  it('does not schedule when no manager is attached', () => {
    const ctx = makeAudioContext(0);
    const scheduler = new AutomationScheduler(ctx, null);

    const lane = makeLane({ target: 'synthA', parameter: 'filterCutoff', points: [{ step: 0, value: 0.5 }] });

    expect(() => scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0)).not.toThrow();
    vi.runAllTimers();
    // No-op: no manager → no calls
  });

  it('calls scheduleParamAtTime with setAccent for an accent lane', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({
      target: 'synthA',
      parameter: 'accent',
      points: [{ step: 0, value: 0.8 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith(
      'lead303', 'setAccent', expect.closeTo(0.8, 3), expect.any(Number)
    );
  });

  it('calls scheduleSlideAtTime with enabled=true when slide lane value >= 0.5', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({
      target: 'synthA',
      parameter: 'slide',
      points: [{ step: 0, value: 1.0 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(mgr.scheduleSlideAtTime).toHaveBeenCalledWith('lead303', true, expect.any(Number));
  });

  it('calls scheduleSlideAtTime with enabled=false when slide lane value < 0.5', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const lane = makeLane({
      target: 'synthA',
      parameter: 'slide',
      points: [{ step: 0, value: 0.0 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(mgr.scheduleSlideAtTime).toHaveBeenCalledWith('lead303', false, expect.any(Number));
  });
});

// ---------------------------------------------------------------------------
// AutomationScheduler: scheduleFromTrakEvents
// ---------------------------------------------------------------------------

describe('AutomationScheduler.scheduleFromTrakEvents', () => {
  it('does nothing with an empty events array', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    expect(() => scheduler.scheduleFromTrakEvents([], 120, 0, 0, 96)).not.toThrow();
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
  });

  it('skips events outside the fromTick–toTick window', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const events = [
      { tick: 0, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 64 },
      { tick: 200, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 100 },
    ];

    scheduler.scheduleFromTrakEvents(events, 120, 0, 96, 192);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
  });

  it('schedules a TB-303 #1 cutoff event at the correct audio time', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });

    const tempo = 120;
    const events = [{ tick: 24, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 64 }];

    scheduler.scheduleFromTrakEvents(events, tempo, 0, 0, 96);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith(
      'lead303',
      'setCutoff',
      expect.closeTo(64 / 127, 3),
      expect.any(Number)
    );
  });

  it('schedules a TB-303 #2 cutoff event for the voice the notes go to (bass2 by default)', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });

    const events = [{ tick: 6, trackIndex: TB303_2, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 100 }];

    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith('bass2', 'setCutoff', expect.any(Number), expect.any(Number));
  });

  it('ignores pattern-select events (does not call setCutoff with pattern index)', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });

    const events = [
      { tick: 0, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.PATTERN_SELECT, value: 3 },
      { tick: 48, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 90 },
    ];

    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).toHaveBeenCalledTimes(1);
    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith(
      'lead303',
      'setCutoff',
      expect.closeTo(90 / 127, 3),
      expect.any(Number),
    );
  });

  it('ignores events whose ctrlId has no mapping on that track', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);

    const UNKNOWN_CTRL = 0xff;
    const events = [{ tick: 10, trackIndex: TB303_1, ctrlId: UNKNOWN_CTRL, value: 64 }];

    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();
    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// AutomationScheduler: PCF parameter automation
// ---------------------------------------------------------------------------

/** Mirror of AutomationScheduler.pcfMidiNormToHz for test assertions. */
const testPcfMidiNormToHz = (norm: number) => 20 * Math.pow(1000, norm);

describe('AutomationScheduler PCF automation via scheduleFromLanes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    automationStore.clearAllLanes?.();
    resetLaneIdCounter();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls setAutomationCutoff on pcfEffect for a master pcfCutoff lane', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const lane = makeLane({
      target: 'master',
      parameter: 'pcfCutoff',
      points: [{ step: 0, value: 0.5 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    // value 0.5 → pcfMidiNormToHz(0.5) ≈ 632 Hz, on the step's audio time
    expect(pcf.setAutomationCutoff).toHaveBeenCalledWith(expect.any(Number), 0);
    const actualHz = (pcf.setAutomationCutoff as ReturnType<typeof vi.fn>).mock.calls[0][0] as number;
    expect(actualHz).toBeCloseTo(testPcfMidiNormToHz(0.5), 1);
  });

  it('calls setAutomationResonance on pcfEffect for a master pcfResonance lane', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const lane = makeLane({
      target: 'master',
      parameter: 'pcfResonance',
      points: [{ step: 0, value: 1.0 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(pcf.setAutomationResonance).toHaveBeenCalledWith(
      expect.closeTo(127, 1), 0
    );
  });

  it('calls setAutomationEnvAmount on pcfEffect for a master pcfEnvAmount lane', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const lane = makeLane({
      target: 'master',
      parameter: 'pcfEnvAmount',
      points: [{ step: 0, value: 0.75 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(pcf.setAutomationEnvAmount).toHaveBeenCalledWith(
      expect.closeTo(0.75, 3), 0
    );
  });

  it('does not call PCF methods when no pcfEffect is attached', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    // intentionally NOT calling setPcfEffect

    const lane = makeLane({
      target: 'master',
      parameter: 'pcfCutoff',
      points: [{ step: 0, value: 0.5 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();

    expect(pcf.setAutomationCutoff).not.toHaveBeenCalled();
  });

  it('sends nothing for a pcfCutoff lane parked at 0 (it would be a 20 Hz low-pass of the mix)', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const parked = makeLane({
      target: 'master',
      parameter: 'pcfCutoff',
      points: [{ step: 0, value: 0 }, { step: 8, value: 0 }],
    });
    automationStore.addLane(parked);
    for (let step = 0; step < 16; step++) scheduler.scheduleFromLanes([parked], step, 1, 0.5, 0);
    vi.runAllTimers();
    expect(pcf.setAutomationCutoff).not.toHaveBeenCalled();

    // A sweep that starts at 0 still plays its 0 (20 Hz) and the rest.
    const sweep = makeLane({
      target: 'master',
      parameter: 'pcfCutoff',
      points: [{ step: 0, value: 0 }, { step: 15, value: 1 }],
    });
    scheduler.scheduleFromLanes([sweep], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(pcf.setAutomationCutoff).toHaveBeenCalledWith(expect.closeTo(20, 6), 0);
  });
});

describe('AutomationScheduler PCF automation via scheduleFromTrakEvents', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    automationStore.clearAllLanes?.();
    resetLaneIdCounter();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes PCF frequency TRAK event on PCF track to setAutomationCutoff', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const events = [{ tick: 24, trackIndex: PCF_TRACK, ctrlId: PCF_TRAK_CONTROLLER.FREQUENCY, value: 64 }];
    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    // tick 24 at 120 BPM, 24 PPQ: one beat in, 0.5 s
    expect(pcf.setAutomationCutoff).toHaveBeenCalledWith(expect.any(Number), 0.5);
    const actualHz = (pcf.setAutomationCutoff as ReturnType<typeof vi.fn>).mock.calls[0][0] as number;
    expect(actualHz).toBeCloseTo(testPcfMidiNormToHz(64 / 127), 1);
  });

  it('routes PCF resonance TRAK event on PCF track to setAutomationResonance', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const events = [{ tick: 12, trackIndex: PCF_TRACK, ctrlId: PCF_TRAK_CONTROLLER.RESONANCE, value: 100 }];
    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(pcf.setAutomationResonance).toHaveBeenCalledWith(expect.closeTo(100, 0), 0.25);
  });

  it('routes PCF amount TRAK event on PCF track to setAutomationEnvAmount', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const events = [{ tick: 6, trackIndex: PCF_TRACK, ctrlId: PCF_TRAK_CONTROLLER.AMOUNT, value: 64 }];
    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(pcf.setAutomationEnvAmount).toHaveBeenCalledWith(expect.closeTo(64 / 127, 3), 0.125);
  });

  it('does not call PCF methods when pcfEffect is null', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });
    scheduler.setPcfEffect(null);

    const events = [{ tick: 6, trackIndex: PCF_TRACK, ctrlId: PCF_TRAK_CONTROLLER.FREQUENCY, value: 64 }];
    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(pcf.setAutomationCutoff).not.toHaveBeenCalled();
  });

  it('does not break 303 scheduling when PCF events are present alongside 303 events', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const pcf = makePcfEffect();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager, { ppq: 24 });
    scheduler.setPcfEffect(pcf as unknown as PcfEffect);

    const events = [
      { tick: 6, trackIndex: TB303_1, ctrlId: TB303_TRAK_CONTROLLER.CUTOFF, value: 80 },
      { tick: 12, trackIndex: PCF_TRACK, ctrlId: PCF_TRAK_CONTROLLER.FREQUENCY, value: 64 },
    ];
    scheduler.scheduleFromTrakEvents(events, 120, 0, 0, 96);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).toHaveBeenCalledWith(
      'lead303', 'setCutoff', expect.any(Number), expect.any(Number)
    );
    expect(pcf.setAutomationCutoff).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Acceptance: a lane sweeping 0 → 1 must reach the applier as a varying value
// ---------------------------------------------------------------------------

describe('AutomationScheduler lane sweep (acceptance)', () => {
  /** Collect the value handed to the Open303 applier for each scheduled step. */
  function sweepValues(lane: UnifiedAutomationLane, steps: number): number[] {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, steps, 0.125, 0);
    vi.runAllTimers();

    return (mgr.scheduleParamAtTime as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[2] as number,
    );
  }

  function makeSweepLane(overrides?: Partial<UnifiedAutomationLane>): UnifiedAutomationLane {
    return makeLane({
      target: 'synthA',
      parameter: 'filterCutoff',
      interpolation: 'linear',
      source: 'rbs',
      points: [
        { step: 0, value: 0 },
        { step: 8, value: 1 },
      ],
      ...overrides,
    });
  }

  it('applies a varying cutoff across a 0 → 1 sweep (not pinned at min or max)', () => {
    const values = sweepValues(makeSweepLane({ originalRange: [0, 127] }), 9);

    expect(values).toHaveLength(9);

    // Not pinned: the applied values must actually move across the sweep.
    expect(Math.min(...values)).toBeLessThan(0.05);
    expect(Math.max(...values)).toBeGreaterThan(0.95);

    // Distinct intermediate values — a sweep, not a two-state jump.
    const intermediates = values.filter((v) => v > 0.05 && v < 0.95);
    expect(new Set(intermediates).size).toBeGreaterThanOrEqual(3);

    // Monotonically rising, matching the 0 → 1 ramp.
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeGreaterThan(values[i - 1]);
    }

    // The applied value is the lane's normalised value — originalRange is display
    // metadata and must not scale it.
    expect(values[4]).toBeCloseTo(0.5, 5);
  });

  it('applies the same sweep whether or not originalRange is present', () => {
    const withRange = sweepValues(makeSweepLane({ originalRange: [0, 127] }), 9);
    automationStore.reset();
    const withoutRange = sweepValues(makeSweepLane(), 9);

    expect(withRange).toEqual(withoutRange);
  });

  it('rejects out-of-range point values instead of scheduling them (dev assertion)', () => {
    const ctx = makeAudioContext(0);
    const mgr = makeOpen303Manager();
    const scheduler = new AutomationScheduler(ctx, mgr as unknown as Open303Manager);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const lane = makeLane({
      target: 'synthA',
      parameter: 'filterCutoff',
      points: [{ step: 0, value: 12000 }],
    });
    automationStore.addLane(lane);

    scheduler.scheduleFromLanes([lane], 0, 1, 0.125, 0);
    vi.runAllTimers();

    expect(mgr.scheduleParamAtTime).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// ROUTED_AUTOMATION ↔ _scheduleParam dispatch
// ---------------------------------------------------------------------------

/** A scheduler with every engine attached, and the calls each one received. */
function makeFullyAttachedScheduler() {
  const mgr = makeOpen303Manager();
  const [prophecy, macro] = [{ scheduleParamAtTime: vi.fn() }, { scheduleParamAtTime: vi.fn() }];
  const pcf = makePcfEffect();
  const mixer = { automate: vi.fn(), release: vi.fn() };
  const scheduler = new AutomationScheduler(makeAudioContext(), mgr as unknown as Open303Manager);
  scheduler.setProphecyManager(prophecy as never);
  scheduler.setMacroManager(macro as never);
  scheduler.setPcfEffect(pcf as unknown as PcfEffect);
  scheduler.setMixerHost(mixer as never);
  // Dispatches only: `is*Ready()` is the scheduler asking, not an engine being set.
  const dispatchers = [mgr, prophecy, macro, pcf, mixer].flatMap((engine) => Object.entries(engine))
    .filter(([name]) => !/^is[A-Z]/.test(name));
  const calls = () => dispatchers.reduce((n, [, fn]) => n + (fn as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  return { scheduler, calls };
}

describe('ROUTED_AUTOMATION — the importer and the scheduler share one list', () => {
  const routed = Object.entries(ROUTED_AUTOMATION).flatMap(([target, entry]) =>
    entry.parameters.map((parameter) => [target, parameter] as const));

  it('lists the targets the scheduler switch routes', () => {
    expect(Object.keys(ROUTED_AUTOMATION).sort()).toEqual(['bass2', 'closedHat', 'kick', 'master', 'openHat', 'sampler', 'snare', 'synthA', 'synthB']);
  });

  it.each(routed)('%s.%s has a dispatch case that reaches an engine', (target, parameter) => {
    const { scheduler, calls } = makeFullyAttachedScheduler();
    const lane = makeLane({
      target: target as UnifiedAutomationLane['target'],
      parameter,
      points: [{ step: 0, value: 0.5 }],
    });
    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    expect(calls()).toBeGreaterThan(0);
  });

  // The other direction: a lane the importer calls a gap really is silent. Both
  // lists would drift together if only the table was ever checked against the switch.
  const gaps = (Object.entries(VALID_PARAMETERS_BY_TARGET) as Array<[string, readonly string[]]>)
    .flatMap(([target, parameters]) => parameters.map((parameter) => [target, parameter] as const))
    .filter(([target, parameter]) => laneDispatchGap(target as UnifiedAutomationLane['target'], parameter) !== null);

  it('has gaps to check (the AI vocabulary is wider than what is routed)', () => {
    expect(gaps.length).toBeGreaterThan(0);
  });

  it.each(gaps)('%s.%s is a gap and the scheduler plays nothing for it', (target, parameter) => {
    const { scheduler, calls } = makeFullyAttachedScheduler();
    const lane = makeLane({
      target: target as UnifiedAutomationLane['target'],
      parameter,
      points: [{ step: 0, value: 0.5 }],
    });
    scheduler.scheduleFromLanes([lane], 0, 1, 0.5, 0);
    vi.runAllTimers();
    // master.pcf* is the one routed-but-unattached entry; it is not an AI parameter.
    expect(calls()).toBe(0);
  });
});
