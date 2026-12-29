/** The song's modulators in an AI song: `SongModulation` as saved (docs/automation.md, "Modulators"). */

import type { SongModulation } from '../../types';
import { MAX_MOD_DESTINATIONS, MAX_MOD_SOURCES, isModulatable, normalizeModulation } from '../../audio/modulation/model';
import { deepEqual } from './exportSongLosses';
import type { ConversionLog } from './convert/conversionLog';

/** What is wrong with `modulation`, or null: it has to be one the app plays as written. */
export function aiModulationError(modulation: unknown): { field: string; message: string } | null {
  const sources = (modulation as Partial<SongModulation> | null)?.sources;
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_MOD_SOURCES) {
    return { field: 'modulation.sources', message: `modulation needs 1-${MAX_MOD_SOURCES} sources` };
  }
  const played = normalizeModulation(modulation);
  const bad = sources.findIndex((source, i) => !deepEqual(source, played?.sources[i]));
  if (bad >= 0) {
    return {
      field: `modulation.sources[${bad}]`,
      message: `not a modulator: it has a field missing, unknown or out of range, an id used twice, or more than ${MAX_MOD_DESTINATIONS} destinations (docs/automation.md lists the fields)`,
    };
  }
  return deepEqual(modulation, played) ? null : { field: 'modulation.seed', message: 'seed must be an integer 0-4294967295' };
}

/** The modulators of a validated AI song, warning of destinations nothing plays. */
export function songModulationOf(log: ConversionLog, modulation: SongModulation | undefined): { modulation?: SongModulation } {
  if (!modulation) return {};
  modulation.sources.forEach((source, i) => source.destinations.forEach(({ target, parameter }, j) => {
    if (!isModulatable(target, parameter)) {
      log.warn(`modulation.sources[${i}].destinations[${j}]`, `${target}.${parameter} cannot be modulated — the destination does nothing.`);
    }
  }));
  return { modulation };
}
