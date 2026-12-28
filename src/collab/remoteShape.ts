/**
 * Whether a song field that came from another machine has the shape the app
 * expects (#1597 P3; docs/collab.md, "What a malicious peer can send").
 *
 * The provider makes sure an update is a sound Yjs update from somebody who
 * may edit. It says nothing about what the edit wrote: `tempo: "x"` is a
 * perfectly good update. The runtime asks here before it puts a field into a
 * store, and leaves the store alone when the answer is no.
 *
 * The checks cover what the app reads without looking: types, the array
 * lengths it indexes with, and sizes that would freeze the page. Whether a
 * value is a good idea stays the editor's business, and a field this build
 * does not know passes when it is plain, small data. Fields a binding
 * normalises itself (arrangement, tempo map, audio tracks, note FX, patch bay) are
 * checked for size only.
 */

import {
    DEFAULT_BASS2_PARAMS,
    DEFAULT_CLOSED_HAT_PARAMS,
    DEFAULT_KICK_PARAMS,
    DEFAULT_OPEN_HAT_PARAMS,
    DEFAULT_SNARE_PARAMS,
    DEFAULT_SYNTH_PARAMS_A,
    DEFAULT_SYNTH_PARAMS_B,
    TRACK_KEYS,
} from '@/constants';
import { INITIAL_SAMPLER_PARAMS } from '@/constants/appDefaults';
import { DEFAULT_EQ4, MIX_TRACK_KEYS } from '@/audio/mixer/model';
import { LAUNCH_QUANTIZATIONS } from '@/session/types';
import { MAX_STEPS, MIN_STEPS, isRepresentableTimeSignature, isValidStepCount } from '@/utils/songMeter';
import { MAX_TRACK_PATTERN_SLOTS } from '@/utils/trackStorageUtils';
import type { SongField } from './binding';

type Check = (value: unknown) => boolean;

export const MIN_REMOTE_TEMPO = 30;
export const MAX_REMOTE_TEMPO = 300;
const BANKS = 8;
/** No parameter, step position or length is near this. */
const MAX_NUMBER = 1e7;
const MAX_STEPS_PER_PART = 512;
const MAX_MEASURES = 2048;
const MAX_CLIPS = 10_000;
const MAX_LANES = 1000;
const MAX_POINTS = 50_000;
const MAX_ROWS = 256;

const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

const num = (min = -MAX_NUMBER, max = MAX_NUMBER): Check => (v) => typeof v === 'number' && v >= min && v <= max;
const int = (min: number, max: number): Check => (v) => Number.isInteger(v) && num(min, max)(v);
const text = (max = 256): Check => (v) => typeof v === 'string' && v.length <= max;
const flag: Check = (v) => typeof v === 'boolean';
const oneOf = (values: readonly unknown[]): Check => (v) => values.includes(v);
const orNull = (check: Check): Check => (v) => v === null || check(v);
const list = (item: Check, max: number, min = 0): Check => (v) =>
    Array.isArray(v) && v.length >= min && v.length <= max && v.every(item);

/** Plain JSON of bounded depth and size: something this build only passes on. */
function plain(value: unknown, depth = 6): boolean {
    if (value === null || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'string') return value.length <= 10_000;
    if (depth === 0 || typeof value !== 'object') return false;
    const items: unknown[] = Array.isArray(value) ? value : Object.values(value);
    return items.length <= 10_000 && items.every((item) => plain(item, depth - 1));
}
const passedOn: Check = (v) => plain(v);

/**
 * An object with every key of `required`, and any of `optional` (null counts as
 * absent there). Every other key must pass `rest`.
 */
function shape(required: Record<string, Check>, optional: Record<string, Check> = {}, rest: Check = passedOn): Check {
    const needed = Object.keys(required);
    return (value) => {
        if (!isObject(value) || !needed.every((key) => Object.hasOwn(value, key))) return false;
        return Object.entries(value).every(([key, item]) => {
            if (Object.hasOwn(required, key)) return required[key](item);
            return item === null || (Object.hasOwn(optional, key) ? optional[key] : rest)(item);
        });
    };
}

const byTrack = (item: Check): Check => shape(Object.fromEntries(TRACK_KEYS.map((key) => [key, item])));

/** The same types as `template`, key by key; a missing key is left to the app's defaults. */
function like(template: unknown): Check {
    if (typeof template === 'number') return num();
    if (typeof template === 'string') return text();
    if (typeof template === 'boolean') return flag;
    if (isObject(template)) {
        return shape({}, Object.fromEntries(
            Object.entries(template).filter(([, v]) => v !== undefined && v !== null).map(([key, v]) => [key, like(v)]),
        ));
    }
    return passedOn;
}

// ---- patterns ----

const numbers = list(num(), 4096);
const note = shape(
    { note: text(16), velocity: num() },
    {
        chord: list(text(16), 32),
        slideType: text(16),
        reverbType: text(16),
        slide: flag,
        slideFormant: flag,
        isHarmonyVoice: flag,
        reverse: flag,
        dynamicChops: flag,
        formantLfoSync: flag,
        freezeLfoSync: flag,
        formantEnvSync: flag,
        customLfoShape: numbers,
        customWindowShape: numbers,
        customGrainEnvelope: numbers,
        phonemes: list(shape({ id: text(), symbol: text(16), start: num(), end: num(), pitchBend: num() }, {}, num()), 1024),
    },
    // Everything else a note carries is a number; a newer build may add a switch or a name.
    (v) => num()(v) || flag(v) || text()(v),
);
const rest = shape({ note: text(16), velocity: num(), length: num() }, { slide: flag });
const lockLane = shape({ values: list(orNull(num(0, 1)), MAX_STEPS_PER_PART) }, { smooth: flag });
const part = shape({ steps: list(orNull(note), MAX_STEPS_PER_PART) }, {
    automation: shape({}, {}, list(orNull(num()), MAX_STEPS_PER_PART)),
    locks: shape({}, {}, lockLane),
    rests: list(orNull(rest), MAX_STEPS_PER_PART),
});
const banks = list(part, BANKS, BANKS);
const slots = (item: Check): Check => list(orNull(item), MAX_TRACK_PATTERN_SLOTS);

const parts = Object.fromEntries(TRACK_KEYS.map((key) => [key, key === 'sampler' ? banks : part]));
const storage = Object.fromEntries(TRACK_KEYS.map((key) => [key, slots(key === 'sampler' ? banks : part)]));

// ---- knobs ----

const params = shape({
    synthA: like(DEFAULT_SYNTH_PARAMS_A),
    synthB: like(DEFAULT_SYNTH_PARAMS_B),
    bass2: like(DEFAULT_BASS2_PARAMS),
    kick: like(DEFAULT_KICK_PARAMS),
    snare: like(DEFAULT_SNARE_PARAMS),
    closedHat: like(DEFAULT_CLOSED_HAT_PARAMS),
    openHat: like(DEFAULT_OPEN_HAT_PARAMS),
    sampler: list(like(INITIAL_SAMPLER_PARAMS[0]), BANKS, BANKS),
});

// ---- mixer (#1796) ----

const unit = num(0, 1);
/** Ranges are clamped by `normalizeMixer`; a channel or field this build lacks is only passed on. */
const strip = shape({}, {
    gainDb: num(),
    pan: num(),
    eq: like(DEFAULT_EQ4),
    reverbSend: unit,
    delaySend: unit,
    mute: flag,
    solo: flag,
});
const mixer = shape({}, Object.fromEntries(MIX_TRACK_KEYS.map((key) => [key, strip])));

// ---- session, automation ----

const clip = shape({
    id: text(),
    name: text(),
    slotIndex: int(0, MAX_TRACK_PATTERN_SLOTS - 1),
    launchMode: text(16),
    followAction: text(16),
    followRepeatN: num(),
    empty: flag,
});
const session = shape({
    quantization: oneOf(LAUNCH_QUANTIZATIONS),
    columns: byTrack(shape({ track: text(16), clips: list(clip, MAX_ROWS, 1) })),
    scenes: list(shape({ id: text(), name: text(), clipIds: shape({}, {}, text()) }), MAX_ROWS),
});
const lane = shape({
    id: text(),
    target: text(32),
    parameter: text(),
    name: text(),
    points: list(shape({ step: num(), value: num() }), MAX_POINTS),
}, { interpolation: text(16), source: text(16), scope: text(16), patternIndex: num() });

// ---- arrangement ----

/** Steps an arrangement covers, or null when it is not one. */
function arrangementSteps(value: unknown): number | null {
    if (!isObject(value) || !int(0, MAX_NUMBER)(value.lengthSteps) || !Array.isArray(value.clips)) return null;
    if (value.clips.length > MAX_CLIPS) return null;
    let end = value.lengthSteps as number;
    for (const item of value.clips as unknown[]) {
        if (!plain(item) || !isObject(item)) return null;
        if (!int(0, MAX_NUMBER)(item.startStep) || !int(0, MAX_NUMBER)(item.lengthSteps)) return null;
        end = Math.max(end, (item.startStep as number) + (item.lengthSteps as number));
    }
    // The loop braces are drawn, and a recording can follow them past the song's end.
    if (value.range !== undefined) {
        const { range } = value;
        if (!plain(range) || !isObject(range) || !int(0, MAX_NUMBER)(range.startStep) || !int(0, MAX_NUMBER)(range.endStep)) return null;
        end = Math.max(end, range.endStep as number);
    }
    return end;
}

/** Song Mode draws a row of cells for each measure, so their number is bounded. */
const fewMeasures = (steps: number, stepCount: number): boolean => steps / stepCount <= MAX_MEASURES;

type ReadField = (field: SongField) => unknown;

const FIELD_CHECKS: Partial<Record<SongField, (value: unknown, read: ReadField) => boolean>> = {
    pattern: shape(parts),
    trackStorage: shape({}, storage),
    activeTrackSlots: byTrack(int(0, MAX_TRACK_PATTERN_SLOTS - 1)),
    params,
    ttsPhrases: list(text(10_000), BANKS, BANKS),
    tempo: num(MIN_REMOTE_TEMPO, MAX_REMOTE_TEMPO),
    swing: num(0, 100),
    stepCount: (value, read) => {
        if (!isValidStepCount(value)) return false;
        const steps = arrangementSteps(read('arrangement'));
        // An arrangement that is refused itself does not count.
        return steps === null || !fewMeasures(steps, MAX_STEPS) || fewMeasures(steps, value);
    },
    timeSignature: isRepresentableTimeSignature,
    trackLengths: shape({}, Object.fromEntries(TRACK_KEYS.map((key) => [key, isValidStepCount]))),
    ambianceUrl: text(4096),
    arrangement: (value, read) => {
        const steps = arrangementSteps(value);
        const stepCount = read('stepCount');
        return steps !== null && fewMeasures(steps, isValidStepCount(stepCount) ? stepCount : MIN_STEPS);
    },
    mixer,
    session,
    automationLanes: list(lane, MAX_LANES),
    audioGraph: (value) => plain(value, 10) && (!isObject(value) || !isObject(value.graph)
        || (list(passedOn, 256)(value.graph.nodes) && list(passedOn, 1024)(value.graph.edges))),
};

/** True when `value` may go into the store that owns `field`. `read` gives the doc's other fields. */
export function fitsSongField(field: SongField, value: unknown, read: ReadField): boolean {
    const check = FIELD_CHECKS[field];
    return check ? check(value, read) : plain(value, 10);
}
