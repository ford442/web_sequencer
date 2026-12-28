/**
 * Everything a song holds is either in the exported `.rbs` or named in a
 * warning (#1815).
 */
import { describe, expect, it } from 'vitest';
import { ROUTED_AUTOMATION } from '../audio/automation/laneResolver';
import { GLOBAL_ARM_PARAMS } from '../hooks/appState/constants';
import { NOTE_FX_AUTOMATION_PARAMS } from '../sequencer/noteFx/params';
import { VALID_PARAMETERS_BY_TARGET } from '../importers/ai-song/automation';
import { VALID_PARAMETERS_BY_TARGET as VALIDATOR_PARAMETERS } from '../importers/ai-song/automationParameters';
import { setClipLanes } from '../arrangement/model';
import { RbsExporter, hyphonSongFromSavedData, pickTb303BSource } from '../importers/rbs/RbsExporter';
import { RbsParser } from '../importers/rbs/RbsParser';
import { laneTargetLabel } from '../importers/rbs/exportLabels';
import type { AutomationTarget, SavedSongData } from '../types';
import { lane, rackSong, sequence } from './rbs/rackSong';

function exportSong(data: SavedSongData, mode: 'song' | 'pattern' = 'song', drumKit?: '808' | '909') {
    const song = hyphonSongFromSavedData(data, { isSongModeActive: mode === 'song', drumKit });
    return new RbsExporter().exportToBytes(song, { mode, tb303BSource: pickTb303BSource(song).source });
}

/** The knob moves of one TRAK track as `[tick, value]`, tick-0 openers included. */
async function moves(bytes: Uint8Array, trackIndex: number, controllerId: number) {
    const parsed = await new RbsParser().parseBytes(bytes, { filename: 'x.rbs' });
    if (!parsed.success || !parsed.data?.songData) throw new Error('not a song');
    let tick = 0;
    return parsed.data.songData.tracks[trackIndex].events.flatMap((ev) => {
        tick += ev.deltaTicks;
        return ev.controllerId === controllerId ? [[tick, ev.value] as [number, number]] : [];
    });
}

const CUTOFF = 3;
const BAR = 768;
const STEP = 48;

function everyAutomatableParameter(): Array<[AutomationTarget, string]> {
    const found = new Map<string, [AutomationTarget, string]>();
    const add = (target: string, parameter: string) =>
        found.set(`${target}:${parameter}`, [target as AutomationTarget, parameter]);
    for (const [target, routed] of Object.entries(ROUTED_AUTOMATION)) routed.parameters.forEach((p) => add(target, p));
    for (const table of [VALID_PARAMETERS_BY_TARGET, VALIDATOR_PARAMETERS]) {
        for (const [target, parameters] of Object.entries(table)) (parameters as readonly string[]).forEach((p) => add(target, p));
    }
    for (const { target, param } of GLOBAL_ARM_PARAMS) add(target, param);
    for (const parameter of NOTE_FX_AUTOMATION_PARAMS) {
        for (const target of ['synthA', 'synthB', 'bass2', 'sampler']) add(target, parameter.id);
    }
    for (let bank = 0; bank < 8; bank++) add(`sampler${bank}`, 'volume');
    add('wam', 'slot-1/cutoff');
    return [...found.values()];
}

describe('every automation lane is in the file or in a warning', () => {
    const baseline = exportSong(rackSong()).bytes;
    const parameters = everyAutomatableParameter();

    it('covers a useful set of parameters', () => {
        expect(parameters.length).toBeGreaterThan(150);
    });

    it.each(parameters)('song mode: %s %s', (target, parameter) => {
        const { bytes, warnings } = exportSong(rackSong(2, { automationLanes: [lane(target, parameter)] }));
        const written = !Buffer.from(bytes).equals(Buffer.from(baseline));
        const named = warnings.some((w) => w.startsWith('Automation') && w.includes(`${laneTargetLabel(target)} ${parameter}`));
        expect({ written, named }).not.toEqual({ written: false, named: false });
    });

    it.each(parameters)('pattern mode names %s %s', (target, parameter) => {
        const { warnings } = exportSong(rackSong(1, { automationLanes: [lane(target, parameter)] }), 'pattern');
        expect(warnings.join('\n')).toContain(`Automation not exported: ${laneTargetLabel(target)} ${parameter} `);
    });
});

describe('lanes move the knob where they move it in Hyphon', () => {
    it('repeats a pattern lane in every bar', async () => {
        const { bytes } = exportSong(rackSong(2, { automationLanes: [lane('synthA', 'filterCutoff', [[0, 0], [8, 1]])] }));
        expect(await moves(bytes, 1, CUTOFF)).toEqual([[0, 0], [8 * STEP, 127], [BAR, 0], [BAR + 8 * STEP, 127]]);
    });

    it('reads a song-timeline lane at the song position', async () => {
        const data = rackSong(2, { automationLanes: [lane('synthA', 'filterCutoff', [[0, 0], [16, 1]], { timeline: 'song' })] });
        expect(await moves(exportSong(data).bytes, 1, CUTOFF)).toEqual([[0, 0], [BAR, 127]]);
    });

    it('writes a clip lane over its clip only, then puts the knob back', async () => {
        const data = rackSong(2);
        const clip = data.arrangement!.clips.find((c) => c.kind !== 'audio' && c.track === 'partA' && c.startStep === 16)!;
        data.arrangement = setClipLanes(data.arrangement!, clip.id, [lane('synthA', 'filterCutoff', [[0, 1]])]);
        const events = await moves(exportSong(data).bytes, 1, CUTOFF);
        expect(events.map(([tick]) => tick)).toEqual([0, BAR]);
        expect(events[1][1]).toBe(127);
        expect(events[0][1]).not.toBe(127);
    });

    it('does not write a lane that is switched off', () => {
        const off = lane('synthA', 'filterCutoff', undefined, { enabled: false });
        const { bytes, warnings } = exportSong(rackSong(2, { automationLanes: [off] }));
        expect(bytes).toEqual(exportSong(rackSong(2)).bytes);
        expect(warnings).toContain('Automation not exported: SYNTH A filterCutoff (the lane is switched off).');
    });

    it('keeps preserved TRAK events, and lets a new lane take over its own knob', async () => {
        const rbsTrakEvents = [
            { tick: 0, trackIndex: 1, ctrlId: CUTOFF, value: 10 },
            { tick: 0, trackIndex: 1, ctrlId: 4, value: 20 },
        ];
        const kept = exportSong(rackSong(1, { rbsTrakEvents })).bytes;
        expect(await moves(kept, 1, CUTOFF)).toEqual([[0, 10]]);
        const data = rackSong(1, { rbsTrakEvents, automationLanes: [lane('synthA', 'filterCutoff', [[0, 1]])] });
        const { bytes } = exportSong(data);
        expect(await moves(bytes, 1, CUTOFF)).toEqual([[0, 127]]);
        expect(await moves(bytes, 1, 4)).toEqual([[0, 20]]);
    });

    it("does not lay a lane the import derived over the imported file's own knob moves", async () => {
        const rbsTrakEvents = [
            { tick: 0, trackIndex: 1, ctrlId: CUTOFF, value: 10 },
            { tick: 96, trackIndex: 1, ctrlId: CUTOFF, value: 99 },
        ];
        const derived = lane('synthA', 'filterCutoff', [[0, 1]], { source: 'rbs', name: 'PCF → SYNTH A Filter' });
        const { bytes, warnings } = exportSong(rackSong(1, { rbsTrakEvents, automationLanes: [derived] }));
        expect(await moves(bytes, 1, CUTOFF)).toEqual([[0, 10], [96, 99]]);
        expect(warnings).toContain("Automation not exported: SYNTH A filterCutoff (the imported file's own knob moves are written instead).");
    });

    it('leaves out the step flag lanes an .rbs import derives, without a warning', () => {
        const flags = lane('synthA', 'accent', [[0, 1], [1, 0.5]], { source: 'rbs', name: 'SYNTH A Accent' });
        const { bytes, warnings } = exportSong(rackSong(2, { automationLanes: [flags] }));
        expect(bytes).toEqual(exportSong(rackSong(2)).bytes);
        expect(warnings.some((w) => w.includes('accent'))).toBe(false);
    });
});

describe('settings the file cannot hold', () => {
    const COMPRESSOR = "The master compressor is not exported: ReBirth's compressor is left off.";

    it('says only that about a song with nothing but notes and 303 knobs', () => {
        expect(exportSong(rackSong()).warnings).toEqual([COMPRESSOR]);
        expect(exportSong(rackSong(), 'pattern').warnings).toEqual([COMPRESSOR]);
    });

    it('names mixer, part, note and device settings', () => {
        const data = rackSong();
        data.params.synthA = { ...data.params.synthA, pan: -0.5, drive: 0.4, distortionSource: 'native' };
        data.params.synthB = { ...data.params.synthB, waveform: 'sawtooth', delayMix: 0.5 };
        data.params.kick = { ...data.params.kick, decay: 0.9 };
        data.mixer = {
            kick: { gainDb: -6, pan: 0.5, delaySend: 0.3, reverbSend: 0.2, mute: false, solo: false, eq: { lowGain: 3 } },
            snare: { mute: true },
        } as unknown as SavedSongData['mixer'];
        const hat = sequence(16, [2, 6], { probability: 0.5 });
        hat.steps[6]!.velocity = 1;
        hat.automation = { vowel: [1, null] };
        data.trackStorage = { ...data.trackStorage, closedHat: [hat] } as SavedSongData['trackStorage'];
        data.pattern.closedHat = hat;
        data.noteFx = { partA: { arp: { enabled: true, mode: 'up', rate: 1, octaves: 1, gate: 0.5 } } } as never;
        data.audioTracks = [{ id: 'audio-1', name: 'Vox', gainDb: 0, pan: 0 }] as never;
        data.arrangement!.clips.push({ id: 'a1', kind: 'audio', track: 'audio-1', startStep: 0, lengthSteps: 16 } as never);
        data.audioGraph = { schemaVersion: 1, presetId: 'other' };
        data.wam2 = { schema: 'x', plugins: [{ packageId: 'acme.fuzz' }] } as never;
        data.pcfFilter = {
            enabled: true, filterType: 'hp', cutoff: 64, resonance: 64, envAmount: 64, decay: 64,
            pattern: [1, 0], target: { tb303A: true, tb303B: true, drums: false },
        };
        const text = exportSong(data, 'song', '909').warnings.join('\n');
        for (const expected of [
            "SYNTH A distortion is written as ReBirth's on/off switch", "SYNTH B plays Hyphon's sawtooth synth", 'SYNTH B delay',
            'KICK decay', 'KICK pan is not exported: ReBirth has one pan', 'KICK EQ', 'KICK delay send', 'KICK reverb send',
            'SNARE is muted', 'CLOSED HAT per-step probability', 'CLOSED HAT per-step velocity', 'CLOSED HAT per-step vowel',
            'SYNTH A note effects', 'Audio track "Vox"', 'Patch bay changes', 'Plugin "acme.fuzz"', 'high-pass',
            'one device', 'PCF step pattern',
        ]) {
            expect(text).toContain(expected);
        }
    });

    it('says what a 32-step pattern loses', () => {
        const long = sequence(32, [0, 1, 8]);
        const data = rackSong(1, { stepCount: 32 });
        data.pattern.partA = long;
        data.trackStorage = { ...data.trackStorage, partA: [long] } as SavedSongData['trackStorage'];
        const { warnings } = exportSong(data, 'pattern');
        expect(warnings).toContain(
            "32-step patterns are squeezed into ReBirth's 16 steps, so each plays in half the time; 1 note(s) on the odd steps are dropped.",
        );
    });

    it('names the knobs a pattern slot recalls', () => {
        const data = rackSong(2, {
            trackParamStorage: { synthA: [{ filterCutoff: 123 }], synthB: [], bass2: [] },
        });
        expect(exportSong(data).warnings.join('\n')).toContain('SYNTH A knob settings of pattern slot(s) 1');
    });

    it('says when written PCF moves are not heard', () => {
        const { warnings } = exportSong(rackSong(1, { automationLanes: [lane('master', 'pcfCutoff')] }));
        expect(warnings.join('\n')).toContain("ReBirth's PCF is not switched to a device");
    });
});
