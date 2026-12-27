/** App state → what the stage timeline and the offline render both read. */
import type { AppState } from '@/contexts/AppStateContext';
import { NUM_STEPS, TRACK_KEYS } from '@/constants';
import { lastClipEnd } from '@/arrangement/model';
import { chainIsActive } from '@/sequencer/noteFx/types';
import { automationStore } from '@/stores/automationStore';
import { noteFxStore } from '@/stores/noteFxStore';
import { samplerBanksStore } from '@/stores/samplerBanksStore';
import { trackMuteSoloStore } from '@/stores/trackMuteSoloStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { hasVocalPhrase } from '@/hooks/appState/vocalPriors';
import type { Pattern, TrackKey } from '@/types';
import type { StemExportInput } from '@/utils/stemExportTypes';
import { mixSeed } from '@/sequencer/noteFx/chain';
import { buildStageTimeline, patternAsSong, patternPeriod, type StageSong, type StageTimeline } from './timeline';
import type { StagePhrase } from './words';

export const STAGE_STATE_KEYS = [
  'songStructure', 'arrangement', 'trackStorage', 'pattern', 'tempo',
  'synthA', 'synthB', 'bass2', 'kick', 'snare', 'closedHat', 'openHat', 'sampler',
  'audioEngine', 'pyodide', 'sampleBuffers', 'isHarmonizeActive', 'currentScale',
  'isSongModeActive', 'sessionPlayingSlots',
] as const;
export type StageState = Pick<AppState, (typeof STAGE_STATE_KEYS)[number]>;

/** The offline render's input, with the store values it would read by itself written out. */
export function stageAudioInput(s: StageState): StemExportInput {
  const meter = transportMixStore.meterRef.current;
  return {
    songStructure: s.songStructure,
    arrangement: s.arrangement,
    trackStorage: s.trackStorage,
    currentPattern: s.pattern,
    tempo: s.tempo,
    stepCount: meter.stepCount,
    trackLengths: meter.trackLengths,
    params: {
      synthA: s.synthA, synthB: s.synthB, bass2: s.bass2,
      kick: s.kick, snare: s.snare, closedHat: s.closedHat, openHat: s.openHat, sampler: s.sampler,
    },
    engines: { webGpuEngine: s.audioEngine?.webGpuEngine, wasmEngine: s.audioEngine?.wasmEngine, pyodide: s.pyodide },
    sampleBuffers: s.sampleBuffers,
    harmonizerActive: s.isHarmonizeActive,
    vocal: { alignments: s.sampler.map((_, bank) => s.audioEngine?.getAlignment?.(bank) ?? null), tuning: s.currentScale },
    isTrackAudible: (track: TrackKey) => trackMuteSoloStore.isAudible(track),
    noteFx: noteFxStore.exportChains(),
    automationLanes: automationStore.getState().playbackEnabled ? automationStore.exportLanes() : [],
  };
}

export function hasSong(input: StemExportInput): boolean {
  return !!input.arrangement && lastClipEnd(input.arrangement) > 0;
}

/** The lyric of each sampler bank that has one. */
function phrasesOf(input: StemExportInput): (StagePhrase | null)[] {
  return samplerBanksStore.getSnapshot().ttsPhrases.map((text, bank) => {
    const params = input.params.sampler[bank];
    if (!hasVocalPhrase(text) || !params) return null;
    return {
      text,
      alignment: input.vocal?.alignments?.[bank] ?? null,
      mode: params.mode === 'stretch' ? 'stretch' : 'natural',
      slices: params.sliceMode === 'phoneme',
      speed: Math.max(0.05, params.playbackSpeed || 1),
    };
  });
}

/** One seed per song, from its name-free content: the same song always sparkles the same way. */
function seedOf(input: StemExportInput): number {
  return mixSeed(Math.round(input.tempo * 100), input.stepCount ?? NUM_STEPS, input.arrangement?.clips.length ?? 0);
}

/** The song for `input`, whose arrangement is what sounds (see `patternAsSong`). */
export function stageSongOf(input: StemExportInput): StageSong {
  return { audio: input, phrases: phrasesOf(input), seed: seedOf(input) };
}

/** What the transport is playing: the song, the session's clips, or the pattern's own loop. */
export function liveTimeline(s: StageState): StageTimeline {
  const input = stageAudioInput(s);
  if (s.isSongModeActive && hasSong(input)) return buildStageTimeline(stageSongOf(input));
  if (TRACK_KEYS.some((key) => s.sessionPlayingSlots[key] !== null)) {
    const pattern = {} as Record<TrackKey, unknown>;
    for (const key of TRACK_KEYS) {
      const slot = s.sessionPlayingSlots[key];
      pattern[key] = (slot === null ? null : s.trackStorage[key][slot]) ?? (key === 'sampler' ? [] : { steps: [] });
    }
    input.currentPattern = pattern as unknown as Pattern;
  }
  // Tracks with loops of their own drift apart; the timeline runs until they meet
  // again. Note FX re-roll on every pass, so they get a few passes too.
  const passes = Object.values(input.noteFx ?? {}).some(chainIsActive) ? 4 : 1;
  return buildStageTimeline(stageSongOf(patternAsSong(input, patternPeriod(input) * passes)));
}
