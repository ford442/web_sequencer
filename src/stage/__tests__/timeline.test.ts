import { describe, expect, it } from 'vitest';
import type { Note } from '@/types';
import type { UnifiedAutomationLane } from '@/types/automation';
import { defaultNoteFxChain } from '@/sequencer/noteFx/types';
import { createFlashGuard, pickFlashes, FLASHES_PER_SECOND } from '../flashLimit';
import { drawScene, STAGE_SCENES } from '../scenes';
import { createSceneFrame, type SceneView } from '../scenes/draw';
import { testSong } from '../testSong';
import { CLICK_TEMPO_MAP, expectedStepSeconds } from '@/arrangement/__tests__/clickTrack';
import { createModSource } from '@/audio/modulation/model';
import type { ModSource } from '@/types';
import { bpmAt, buildStageTimeline, laneAt, lastAt, secondsAt, stepAt, patternAsSong, patternPeriod, type StageSong } from '../timeline';
import type { StagePhrase } from '../words';

const SONG = testSong({ tempo: 120, measures: 2, kick: 'x---', snare: '----x---', lead: [['C3', 0.6, false], ['G3', 1, true]] });
const song = (audio = SONG, extra: Partial<StageSong> = {}): StageSong => ({ audio, phrases: [], seed: 1, ...extra });
const STEP = 0.125;

describe('buildStageTimeline', () => {
  it('puts every event at the time its step has in the bounced audio', () => {
    const tl = buildStageTimeline(song());
    expect(tl.stepSeconds).toBe(STEP);
    expect(tl.duration).toBe(64 * STEP);
    expect(tl.hits.kick.map((h) => h.t)).toEqual(Array.from({ length: 16 }, (_, i) => i * 4 * STEP));
    expect(tl.hits.snare.map((h) => h.t)).toEqual(Array.from({ length: 8 }, (_, i) => (i * 8 + 4) * STEP));
    expect(tl.notes.partA).toHaveLength(64);
    expect(tl.notes.partA[2]).toMatchObject({ t: 2 * STEP, end: 3 * STEP, midi: 48 });
  });

  it('marks slides with the pitch they leave, and accents that stand out', () => {
    const [low, high] = buildStageTimeline(song()).notes.partA;
    expect(low).toMatchObject({ from: null, accent: 0 });
    expect(high.from).toBe(48);
    expect(high.accent).toBeGreaterThan(0.5);
  });

  it('is pure: the same input gives the same timeline, and is not changed', () => {
    const before = JSON.stringify(SONG);
    // The compiled map holds functions: compared by what it says.
    const said = ({ map, ...data }: ReturnType<typeof buildStageTimeline>) => ({ ...data, bar3: map.barStartStep(3), seconds: map.beatToSeconds(7) });
    expect(said(buildStageTimeline(song()))).toEqual(said(buildStageTimeline(song())));
    expect(JSON.stringify(SONG)).toBe(before);
  });

  it('leaves out what is muted', () => {
    const tl = buildStageTimeline(song({ ...SONG, isTrackAudible: (track) => track !== 'kick' }));
    expect(tl.hits.kick).toEqual([]);
    expect(tl.hits.snare).toHaveLength(8);
    // The flash follows what sounds.
    expect(tl.flashes.map((f) => f.t)).toEqual(tl.hits.snare.map((h) => h.t));
  });

  it('moves with the song\'s modulators', () => {
    const lfo = { ...createModSource('lfo', 'a'), destinations: [{ target: 'synthA', parameter: 'filterCutoff', depth: 0.2 }] } as ModSource;
    const still = buildStageTimeline(song(SONG));
    const tl = buildStageTimeline(song({ ...SONG, modulation: { seed: 1, sources: [lfo] } }));
    const knob = laneAt(still, 'partA', 'cutoff', 0);
    expect(laneAt(tl, 'partA', 'cutoff', 4 * STEP)).toBeCloseTo(knob + 0.2);
    expect(laneAt(tl, 'partA', 'cutoff', 12 * STEP)).toBeCloseTo(knob - 0.2);
    expect(tl.lanes.partB).toEqual(still.lanes.partB);
  });

  it('follows the filter lane, between the steps too', () => {
    const lane = {
      id: 'a', name: 'Cutoff', target: 'synthA', parameter: 'filterCutoff', enabled: true, scope: 'song', mode: 'linear',
      points: [{ step: 0, value: 0 }, { step: 32, value: 1 }],
    } as unknown as UnifiedAutomationLane;
    const tl = buildStageTimeline(song({ ...SONG, automationLanes: [lane] }));
    expect(laneAt(tl, 'partA', 'cutoff', 0)).toBeCloseTo(0);
    expect(laneAt(tl, 'partA', 'cutoff', 16 * STEP)).toBeCloseTo(0.5, 1);
    expect(laneAt(tl, 'partA', 'cutoff', 16.5 * STEP)).toBeGreaterThan(laneAt(tl, 'partA', 'cutoff', 16 * STEP));
    expect(laneAt(tl, 'partB', 'cutoff', 0)).toBe(laneAt(tl, 'partB', 'cutoff', 4));
  });

  it('draws the notes that note FX make', () => {
    const chain = defaultNoteFxChain();
    chain.chord.enabled = true;
    const plain = buildStageTimeline(song()).notes.partA.length;
    expect(buildStageTimeline(song({ ...SONG, noteFx: { partA: chain } })).notes.partA.length).toBeGreaterThan(plain);
  });

  it('starts a section where other patterns sound', () => {
    const arrangement = SONG.arrangement!;
    const clips = arrangement.clips.map((c) => (c.track === 'kick' ? { ...c, startStep: 32, lengthSteps: 32 } : c));
    const tl = buildStageTimeline(song({ ...SONG, arrangement: { ...arrangement, clips } }));
    expect(tl.sections).toEqual([{ t: 0, end: 32 * STEP, id: 0 }, { t: 32 * STEP, end: 64 * STEP, id: 1 }]);
    expect(tl.hits.kick[0].t).toBe(32 * STEP);
  });
});

describe('patternPeriod', () => {
  it('runs until all track loops meet, and stays bounded', () => {
    expect(patternPeriod({ stepCount: 32, trackLengths: {} })).toBe(32);
    expect(patternPeriod({ stepCount: 32, trackLengths: { partA: 12 } })).toBe(96);
    expect(patternPeriod({ stepCount: 31, trackLengths: { partA: 29, partB: 23, kick: 19 } })).toBeLessThanOrEqual(4096);
  });

  it('repeats a short track inside the long loop', () => {
    const audio = patternAsSong({ ...SONG, trackLengths: { kick: 6 } }, 96);
    expect(buildStageTimeline(song(audio)).hits.kick.slice(0, 4).map((h) => h.t / STEP)).toEqual([0, 4, 6, 10]);
  });
});

describe('words', () => {
  const sung = (phrase: Partial<StagePhrase>, notes: Record<number, Partial<Note>>) => {
    const bank = { steps: Array.from({ length: 32 }, (_, i) => (notes[i] ? { note: 'C4', velocity: 1, length: 8, ...notes[i] } : null)) };
    const sampler = Array.from({ length: 8 }, (_, i) => (i === 0 ? bank : { steps: [] }));
    const audio = patternAsSong({ ...SONG, currentPattern: { ...SONG.currentPattern, sampler } as never }, 32);
    return buildStageTimeline(song(audio, { phrases: [{ text: 'say hello', alignment: null, mode: 'stretch', slices: false, speed: 1, ...phrase }] })).words;
  };
  const text = (word: { letters: { char: string }[] }) => word.letters.map((l) => l.char).join('');

  it('fits the phrase to a stretched note and gives each letter its sound', () => {
    const words = sung({}, { 4: {} });
    expect(words.map(text)).toEqual(['SAY', 'HELLO']);
    expect(words[0].t).toBeCloseTo(4 * STEP);
    expect(words[1].letters.at(-1)?.end).toBeCloseTo(12 * STEP);
    expect(words[0].letters.map((l) => l.kind)).toEqual(['fricative', 'vowel', 'vowel']);
    expect(words[0].letters.every((l, i, all) => i === 0 || l.t >= all[i - 1].t)).toBe(true);
  });

  it('uses the aligned phoneme times', () => {
    const alignment = { duration: 2, phonemes: [{ phoneme: 'S', start: 0, end: 1.5 }, { phoneme: 'EY', start: 1.5, end: 1.8 }, { phoneme: 'Y', start: 1.8, end: 2 }] } as unknown as StagePhrase['alignment'];
    const [word] = sung({ text: 'say', alignment, mode: 'natural' }, { 0: {} });
    expect(word.letters.map((l) => l.t)).toEqual([0, 1.5, 1.8].map((t) => expect.closeTo(t, 5) as number));
  });

  it('a new note takes over from the word before it', () => {
    const words = sung({ text: 'hold' }, { 0: { length: 16 }, 4: { note: 'E4' } });
    expect(words[0].end).toBeCloseTo(4 * STEP);
    expect(words[1].pitch).toBe(4);
  });

  it('shows one phoneme for a slice note', () => {
    const [word] = sung({ slices: true }, { 0: { sliceIndex: 0 } });
    expect(text(word)).toBe('S');
  });
});

describe('pickFlashes', () => {
  const hits = Array.from({ length: 200 }, (_, i) => ({ t: i * 0.0625, velocity: i % 3 === 0 ? 1 : 0.6, drum: i % 4 === 0 ? 'kick' : 'snare' }));

  it('never leaves more than three in any one second', () => {
    const flashes = pickFlashes(hits);
    expect(flashes.length).toBeGreaterThan(20);
    for (const { t } of flashes) expect(flashes.filter((f) => f.t >= t && f.t <= t + 1).length).toBeLessThanOrEqual(FLASHES_PER_SECOND);
  });

  it('holds across the seam of a loop, whatever its length', () => {
    for (let period = 0.5; period < 6; period += 0.17) {
      const flashes = pickFlashes(hits.filter((h) => h.t < period), period);
      const played = [0, 1, 2, 3].flatMap((pass) => flashes.map((f) => f.t + pass * period));
      expect(flashes.length).toBeGreaterThan(0);
      for (const t of played) expect(played.filter((other) => other >= t && other <= t + 1).length).toBeLessThanOrEqual(FLASHES_PER_SECOND);
    }
  });

  it('gives the kick the first choice', () => {
    expect(pickFlashes([{ t: 0, velocity: 1, drum: 'snare' }, { t: 0.1, velocity: 0.5, drum: 'kick' }])).toEqual([{ t: 0.1, power: 0.5 }]);
  });
});

describe('createFlashGuard', () => {
  const flashes = [{ t: 0, power: 1 }, { t: 0.5, power: 1 }];
  const guard = () => {
    const may = createFlashGuard();
    return (time: number, ms: number) => may(flashes[lastAt(flashes, time)], time, ms);
  };

  it('shows every flash of the list, pass after pass', () => {
    const may = guard();
    for (let ms = 0; ms < 5000; ms += 16) expect(may((ms / 1000) % 1, ms)).toBe(true);
  });

  it('leaves out one that a restart or a jump brings too soon', () => {
    const restarted = guard();
    const shown = Array.from({ length: 10 }, (_, i) => i).filter((i) => restarted(0.1 - i / 100, i * 100));
    expect(shown).toEqual([0, 4, 8]);
    const jumped = guard();
    expect(jumped(0.1, 0)).toBe(true);
    expect(jumped(0.5, 100)).toBe(false);
    expect(jumped(0.6, 200)).toBe(false);
    expect(jumped(0, 600)).toBe(true);
  });
});

describe('the scenes', () => {
  const glyphs = { chars: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', advance: new Array<number>(36).fill(0.7) };
  const view = (change: Partial<SceneView> = {}): SceneView => ({ aspect: 16 / 9, calm: false, flashes: true, glyphs, ...change });
  const phrases: StagePhrase[] = [{ text: 'go', alignment: null, mode: 'natural', slices: false, speed: 1 }];
  const tl = buildStageTimeline(song(SONG, { phrases }));
  const draw = (id: (typeof STAGE_SCENES)[number]['id'], t: number, change?: Partial<SceneView>) => {
    const frame = createSceneFrame();
    drawScene(id, tl, t, view(change), frame);
    return { list: frame.base.data.slice(0, frame.base.count * 16), glow: frame.glow.count, camera: frame.camera, exposure: frame.exposure };
  };

  it.each(STAGE_SCENES.map((s) => s.id))('%s depends on nothing but song and time', (id) => {
    const first = draw(id, 1.27);
    draw(id, 3);
    expect(draw(id, 1.27)).toEqual(first);
    expect(first.list.every(Number.isFinite)).toBe(true);
    for (const t of [-1, 0, tl.duration, tl.duration + 5]) expect(draw(id, t).list.every(Number.isFinite)).toBe(true);
    for (const aspect of [1, 9 / 16]) expect(draw(id, 1, { aspect }).list.length).toBeGreaterThan(0);
  });

  it.each(STAGE_SCENES.map((s) => s.id))('%s is dark and still before the first beat', (id) => {
    expect(draw(id, -1)).toMatchObject({ glow: 0, exposure: 1 });
  });

  it.each(STAGE_SCENES.map((s) => s.id))('%s calm has no flash and no camera', (id) => {
    const kick = tl.flashes[2].t;
    expect(draw(id, kick).exposure).toBeGreaterThan(1.2);
    expect(draw(id, kick, { flashes: false }).exposure).toBe(1);
    for (let t = 0; t < 4; t += 0.07) expect(draw(id, t, { calm: true })).toMatchObject({ exposure: 1, camera: [0, 0, 1, 0] });
  });

  it('finds the last event by time', () => {
    expect(lastAt(tl.hits.kick, -0.1)).toBe(-1);
    expect(lastAt(tl.hits.kick, 0.5)).toBe(1);
    expect(lastAt(tl.hits.kick, 99)).toBe(15);
  });
});

describe('a song whose tempo and meter change (#1828)', () => {
  const audio = { ...testSong({ tempo: 120, measures: 8, kick: 'x---', lead: [['C3', 1, false]] }), timeSignature: [4, 4] as [number, number], tempoMap: {
    ...CLICK_TEMPO_MAP, meter: [{ id: 'm', bar: 2, numerator: 3, denominator: 4 }],
  } };
  const at = expectedStepSeconds(256);

  it('puts every hit, note and section where the bounced audio has them', () => {
    const tl = buildStageTimeline(song(audio));
    tl.hits.kick.forEach((hit, i) => expect(hit.t).toBeCloseTo(at[i * 4], 9));
    tl.notes.partA.forEach((note, i) => expect([note.t, note.end]).toEqual([expect.closeTo(at[i], 9), expect.closeTo(at[i + 1], 9)]));
    expect(tl.duration).toBeCloseTo(at[256], 9);
    expect(tl.sections.at(-1)!.end).toBeCloseTo(at[256], 9);
  });

  it('knows step, tempo and bar at every moment, and draws all of it', () => {
    const tl = buildStageTimeline(song(audio));
    for (const step of [0, 63.5, 64, 100, 150.25, 200]) expect(stepAt(tl, secondsAt(tl, step))).toBeCloseTo(step, 6);
    expect([bpmAt(tl, at[10]), bpmAt(tl, at[70]), bpmAt(tl, at[160])]).toEqual([120, 90, expect.closeTo(105, 6)]);
    expect(tl.map.gridAt(32 + 13)).toMatchObject({ bar: 3, startStep: 44, stepsPerBar: 12 });
    const glyphs = { chars: 'BPM0123456789', advance: new Array<number>(13).fill(0.7) };
    const view: SceneView = { aspect: 1.5, calm: false, flashes: true, glyphs };
    for (const scene of STAGE_SCENES) {
      for (const step of [0, 45, 70, 150, 255]) {
        const frame = createSceneFrame();
        drawScene(scene.id, tl, secondsAt(tl, step), view, frame);
        expect(frame.base.data.slice(0, frame.base.count * 16).every(Number.isFinite)).toBe(true);
      }
    }
  });

  it('a pattern plays at the song tempo, without its map', () => {
    expect(buildStageTimeline(song(patternAsSong(audio, 32))).duration).toBe(32 * STEP);
  });
});
