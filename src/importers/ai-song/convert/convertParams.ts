/** AI track and bank `params` → Hyphon's knobs, per song and per 303 pattern slot. */

import type { Bass2Params, SamplerParams, SavedSongData, SynthParams } from '../../../types';
import { MAX_TRACK_PATTERN_SLOTS } from '../../../constants';
import { isMacroWaveform, macroEngineForWaveform } from '../../../engines/MacroParams';
import type { ResolvedAISongBlock } from '../songBlock';
import type { AISamplerBankData, AISongTracks, AITrackData } from '../types';
import type { ConversionLog } from './conversionLog';
import { AI_SONG_BASS2_FIXED, AI_SONG_DEFAULT_SAMPLER_BANK, AI_SONG_DEFAULT_SYNTH, AI_SONG_DRUM_PARAMS } from './defaults';

/**
 * Convert AI params to Hyphon params
 */
export function convertParams(log: ConversionLog,
  tracks: AISongTracks,
  samplerBanks = tracks.sampler,
  paths: Partial<Record<'synthA' | 'synthB' | 'bass2' | 'sampler', string>> = {},
): SavedSongData['params'] {
  return {
    synthA: mapSynthParams(log, tracks.synthA, paths.synthA ?? 'tracks.synthA'),
    synthB: mapSynthParams(log, tracks.synthB, paths.synthB ?? 'tracks.synthB'),
    bass2: mapBass2Params(log, tracks.bass2, paths.bass2 ?? 'tracks.bass2'),
    kick: { ...AI_SONG_DRUM_PARAMS.kick },
    snare: { ...AI_SONG_DRUM_PARAMS.snare },
    closedHat: { ...AI_SONG_DRUM_PARAMS.closedHat },
    openHat: { ...AI_SONG_DRUM_PARAMS.openHat },
    sampler: convertSamplerTracks(log, samplerBanks, paths.sampler)
  };
}

function mapSynthParams(log: ConversionLog, trackData?: AITrackData, path = 'tracks.synthA'): SynthParams {
  const defaultSynth = AI_SONG_DEFAULT_SYNTH;
  if (!trackData?.params) return { ...defaultSynth };

  log.mappedParams.push({
    source: 'AI.params',
    target: 'SynthParams',
    value: trackData.params
  });

  const merged: SynthParams = { ...defaultSynth, ...trackData.params };
  // A macro-* id this build does not know would play nothing recognisable:
  // keep the family, take its plainest model, and say so.
  const wf = String(merged.waveform);
  if (wf.startsWith('macro-') && !isMacroWaveform(wf)) {
    log.warn(`${path}.params.waveform`, `Unknown macro model "${wf}" — using "macro-va".`);
    merged.waveform = 'macro-va';
  }
  return merged;
}

function mapBass2Params(log: ConversionLog, trackData?: AITrackData, path = 'tracks.bass2'): Bass2Params {
  const synth = mapSynthParams(log, trackData, path);
  // BASS 2 is a 303 only: a macro model maps through its fallback shape.
  const shape = macroEngineForWaveform(synth.waveform)?.fallback ?? synth.waveform;
  return {
    waveform: shape === '303-sqr' || shape === 'square' ? '303-sqr' : '303-saw',
    pitch: synth.pitch,
    cutoff: synth.filterCutoff,
    resonance: synth.filterResonance,
    filterMode: synth.filterMode ?? 1,
    decay: synth.decay,
    accent: AI_SONG_BASS2_FIXED.accent,
    envMod: AI_SONG_BASS2_FIXED.envMod,
    volume: synth.volume
  };
}

/**
 * Convert sampler bank data to SamplerParams for SavedSongData['params']
 */
function convertSamplerTracks(log: ConversionLog, banks: AISamplerBankData[] | undefined, path = 'tracks.sampler'): SamplerParams {
  const sampler: SamplerParams = Array.from({ length: 8 }, () => ({ ...AI_SONG_DEFAULT_SAMPLER_BANK }));

  if (!banks) {
    return sampler;
  }

  for (const [i, bank] of banks.entries()) {
    if (bank.bankIndex < 0 || bank.bankIndex > 7) {
      log.warn(`${path}[${i}].bankIndex`, `Sampler bank index ${bank.bankIndex} out of range`);
      continue;
    }

    // Note steps live on the Pattern (see convertSamplerToSequences);
    // SamplerBankParams carries voice settings only.
    sampler[bank.bankIndex] = {
      ...sampler[bank.bankIndex],
      ...bank.params,
      sampleName: bank.ttsText || bank.sampleUrl || `bank_${bank.bankIndex}`
    };
  }

  return sampler;
}

/**
 * Sampler bank voice settings are song-wide: the first pattern (in sampler
 * slot order) that defines a bank sets it.
 */
export function collectSamplerBanks(block: ResolvedAISongBlock): AISamplerBankData[] {
  const banks: AISamplerBankData[] = [];
  const seen = new Set<number>();
  for (const id of block.slots.sampler) {
    for (const bank of block.patterns[id].tracks.sampler ?? []) {
      if (seen.has(bank.bankIndex)) continue;
      seen.add(bank.bankIndex);
      banks.push(bank);
    }
  }
  return banks;
}

/**
 * Per-slot 303 knobs, recalled when Song Mode switches slot. Written for a
 * track that plays more than one pattern and declares params in at least
 * one of them; then every slot gets a full snapshot, so moving to a pattern
 * without params returns to the song's (slot 0) params.
 */
export function buildTrackParamStorage(log: ConversionLog,
  block: ResolvedAISongBlock,
  params: SavedSongData['params'],
  label: (id: string) => string,
): SavedSongData['trackParamStorage'] | undefined {
  const empty = () => Array<null>(MAX_TRACK_PATTERN_SLOTS).fill(null);
  const storage: NonNullable<SavedSongData['trackParamStorage']> = {
    synthA: empty(), synthB: empty(), bass2: empty(),
  };
  let written = false;
  for (const track of ['synthA', 'synthB', 'bass2'] as const) {
    const ids = block.slots[track];
    if (ids.length < 2 || !ids.some((id) => block.patterns[id].tracks[track]?.params)) continue;
    ids.forEach((id, slot) => {
      const data = block.patterns[id].tracks[track];
      if (track === 'bass2') {
        storage.bass2[slot] = slot > 0 && data?.params ? mapBass2Params(log, data, `${label(id)}tracks.bass2`) : { ...params.bass2! };
      } else {
        storage[track][slot] = slot > 0 && data?.params ? mapSynthParams(log, data, `${label(id)}tracks.${track}`) : { ...params[track] };
      }
    });
    written = true;
  }
  return written ? storage : undefined;
}
