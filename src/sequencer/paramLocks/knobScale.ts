/**
 * Knob position (0–1) ↔ patch value, per instrument: the one place the panel's
 * scales live. A knob move (`useSynthParamHandlers`) and a parameter lock both
 * convert here, so a lock at 0.4 plays what the knob plays at 0.4.
 *
 * The parameters listed are the ones a step can lock. Selectors that change
 * the voice itself (BASS 2's WAVE) are left out on purpose.
 */

import type { TrackKey } from '../../types';
import type { InstrumentKey } from '../../stores/instrumentStore';
import { MACRO_AUTOMATION_PARAMS, MACRO_AUTOMATION_TARGETS, isMacroAutomationParam, macroControlValue } from '../../engines/MacroParams';

/** The instrument a part's locks belong to. */
export const TRACK_INSTRUMENT: Readonly<Record<TrackKey, InstrumentKey>> = {
    partA: 'synthA', partB: 'synthB', bass2: 'bass2', kick: 'kick', snare: 'snare',
    closedHat: 'closedHat', openHat: 'openHat', sampler: 'sampler',
};

export const INSTRUMENT_TRACK: Readonly<Record<InstrumentKey, TrackKey>> = {
    synthA: 'partA', synthB: 'partB', bass2: 'bass2', kick: 'kick', snare: 'snare',
    closedHat: 'closedHat', openHat: 'openHat', sampler: 'sampler',
};

type Scale = (knob: number) => number;
const times = (span: number, base = 0): Scale => (v) => v * span + base;
const same: Scale = (v) => v;
const semitones: Scale = (v) => Math.floor(v * 48 - 24);

const SYNTH: Readonly<Record<string, Scale>> = {
    attack: same, decay: times(2), sustain: same, release: times(2), length: times(2),
    filterCutoff: times(8000), filterResonance: times(20), filterMode: Math.round,
    pitch: semitones, drive: same, volume: same, delayMix: same, delayTime: same,
};
const BASS2: Readonly<Record<string, Scale>> = {
    cutoff: times(8000), resonance: times(20), filterMode: Math.round, decay: times(2),
    accent: same, envMod: same, pitch: semitones, drive: same, volume: same,
};
const HAT: Readonly<Record<string, Scale>> = { pitch: times(12000), decay: same, volume: same };

const SCALES: Readonly<Record<InstrumentKey, Readonly<Record<string, Scale>>>> = {
    synthA: SYNTH,
    synthB: SYNTH,
    bass2: BASS2,
    kick: { pitch: times(130, 20), decay: same, tone: same, volume: same },
    snare: { tone: times(300, 100), noise: times(7000, 1000), decay: times(0.5), volume: same },
    closedHat: HAT,
    openHat: HAT,
    sampler: {
        volume: same, playbackSpeed: times(4), filterCutoff: times(20000), filterResonance: times(20),
        drive: same, delaySend: same, glitchChance: same,
    },
};

/** SYNTH A / B have no ENV MOD or ACCENT knob, but their 303 voice takes both, so a lock may set them. */
const VOICE_ONLY: ReadonlySet<string> = new Set(['envMod', 'accent']);

const isSynth = (instrument: InstrumentKey): boolean => instrument === 'synthA' || instrument === 'synthB';
const own = (table: object, key: string): boolean => Object.prototype.hasOwnProperty.call(table, key);

/** Automation-lane spellings of a knob, by instrument. Locks are stored under the knob's own id. */
const ALIASES: Partial<Record<InstrumentKey, Readonly<Record<string, string>>>> = {
    synthA: { cutoff: 'filterCutoff', resonance: 'filterResonance' },
    synthB: { cutoff: 'filterCutoff', resonance: 'filterResonance' },
    bass2: { filterCutoff: 'cutoff', filterResonance: 'resonance' },
};

/** The knob id `parameter` names on `instrument` (`filterCutoff` on BASS 2 is its `cutoff`). */
export function lockParam(instrument: InstrumentKey, parameter: string): string {
    const table = ALIASES[instrument];
    return table && own(table, parameter) ? table[parameter] : parameter;
}

export function isLockable(instrument: InstrumentKey, parameter: string): boolean {
    if (own(SCALES[instrument], parameter)) return true;
    return isSynth(instrument) && (isMacroAutomationParam(parameter) || VOICE_ONLY.has(parameter));
}

/** Every parameter a step can lock on `instrument`, by knob id. */
export function lockableParams(instrument: InstrumentKey): string[] {
    const knobs = Object.keys(SCALES[instrument]);
    return isSynth(instrument) ? [...knobs, ...VOICE_ONLY, ...MACRO_AUTOMATION_PARAMS] : knobs;
}

/** The patch value knob `parameter` sets at position `knob`; an unlisted parameter takes it as it is. */
export function knobToPatch(instrument: InstrumentKey, parameter: string, knob: number): number {
    const table = SCALES[instrument];
    return own(table, parameter) ? table[parameter](knob) : knob;
}

/**
 * `patch` with every lock in `values` on it, as the knobs would set them.
 * `patch` itself when there is nothing to change.
 */
export function lockedPatch<T extends object>(instrument: InstrumentKey, patch: T, values: Readonly<Record<string, number>> | null | undefined): T {
    if (!values) return patch;
    let out: Record<string, unknown> | null = null;
    for (const key in values) {
        const param = lockParam(instrument, key);
        out ??= { ...patch } as Record<string, unknown>;
        if (isSynth(instrument) && isMacroAutomationParam(param)) {
            out.macro = { ...(out.macro as object | undefined), [MACRO_AUTOMATION_TARGETS[param].field]: macroControlValue(param, values[key]) };
        } else if (own(SCALES[instrument], param)) {
            out[param] = knobToPatch(instrument, param, values[key]);
        }
    }
    return out ? out as T : patch;
}
