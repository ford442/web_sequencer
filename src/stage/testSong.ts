/** Small songs for the STAGE tests: the unit tests, and `tests/stage.spec.ts` through `e2eHook.ts`. */
import { NUM_STEPS, TRACK_KEYS } from '@/constants';
import * as D from '@/constants/instrumentDefaults';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { patternAsSong } from './timeline';

export interface TestSong {
  tempo: number;
  measures: number;
  /** One character per step, repeated: `x` is a hit. */
  kick: string;
  snare?: string;
  /** [note, velocity, slide] per step, repeated. */
  lead?: [string, number, boolean][];
}

/** A pattern repeated for some measures, with every parameter at its default. */
export function testSong({ tempo, measures, kick, snare = '-', lead = [] }: TestSong): StemExportInput {
  const steps = <T>(at: (i: number) => T | null): { steps: (T | null)[] } => ({ steps: Array.from({ length: NUM_STEPS }, (_, i) => at(i)) });
  const drum = (hits: string) => steps((i) => (hits[i % hits.length] === 'x' ? { note: 'C3', velocity: 1, length: 1 } : null));
  const line = steps((i) => {
    if (lead.length === 0) return null;
    const [note, velocity, slide] = lead[i % lead.length];
    return { note, velocity, slide, length: 1 };
  });
  const empty = steps(() => null);
  const pattern = Object.fromEntries(TRACK_KEYS.map((key) => [key, empty]));
  return patternAsSong({
    songStructure: [], trackStorage: {}, tempo, stepCount: NUM_STEPS, engines: {}, sampleBuffers: [], automationLanes: [], modulation: null, noteFx: {},
    currentPattern: { ...pattern, partA: line, kick: drum(kick), snare: drum(snare), sampler: Array.from({ length: 8 }, () => empty) },
    params: {
      synthA: D.DEFAULT_SYNTH_PARAMS_A, synthB: D.DEFAULT_SYNTH_PARAMS_B, bass2: D.DEFAULT_BASS2_PARAMS, sampler: D.DEFAULT_SAMPLER_PARAMS,
      kick: D.DEFAULT_KICK_PARAMS, snare: D.DEFAULT_SNARE_PARAMS, closedHat: D.DEFAULT_CLOSED_HAT_PARAMS, openHat: D.DEFAULT_OPEN_HAT_PARAMS,
    },
  } as unknown as StemExportInput, measures * NUM_STEPS);
}
