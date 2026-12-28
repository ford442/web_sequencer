/**
 * The mixer, the drum level knobs and the kit in the exported `.rbs` (#1815).
 * Byte positions are RBS42's; `openrb338/tests/rbs_export.rs` checks the same
 * file with OpenRB-338's parser.
 */
import { describe, expect, it } from 'vitest';
import { RbsExporter, hyphonSongFromSavedData, pickTb303BSource } from '../importers/rbs/RbsExporter';
import { RbsParser } from '../importers/rbs/RbsParser';
import { drumLevelByte, levelByte, panByte, sendByte } from '../importers/rbs/mixerExport';
import type { SavedSongData } from '../types';
import { lane, rackSong, sequence } from './rbs/rackSong';

function exportSong(data: SavedSongData, drumKit: '808' | '909' = '808', mode: 'song' | 'pattern' = 'song') {
    const song = hyphonSongFromSavedData(data, { isSongModeActive: mode === 'song', drumKit });
    return new RbsExporter().exportToBytes(song, { mode, tb303BSource: pickTb303BSource(song).source });
}

/** The payload of the DEVL chunk `id` (the second one for `303 ` with `nth` 1). */
function chunk(bytes: Uint8Array, id: string, nth = 0): Uint8Array {
    const text = new TextDecoder('latin1').decode(bytes);
    let at = text.indexOf('DEVL');
    for (let i = 0; i <= nth; i++) at = text.indexOf(id, at + 4);
    const length = new DataView(bytes.buffer, bytes.byteOffset + at + 4).getUint32(0, false);
    return bytes.subarray(at + 8, at + 8 + length);
}

/** `[enabled, level, pan, delay send, dist]` of mixer channel 0..3. */
const channel = (bytes: Uint8Array, c: number) => [...chunk(bytes, 'MIXR').subarray(16 + 12 * c, 21 + 12 * c)];

async function moves(bytes: Uint8Array, trackIndex: number, controllerId: number) {
    const parsed = await new RbsParser().parseBytes(bytes, { filename: 'x.rbs' });
    if (!parsed.success || !parsed.data?.songData) throw new Error('not a song');
    let tick = 0;
    return parsed.data.songData.tracks[trackIndex].events.flatMap((ev) => {
        tick += ev.deltaTicks;
        return ev.controllerId === controllerId ? [[tick, ev.value] as [number, number]] : [];
    });
}

const strip = (patch: Record<string, unknown>) => ({ gainDb: 0, pan: 0, delaySend: 0, ...patch });

describe('knob laws', () => {
    it('puts unity on the values of a new ReBirth song and follows the engine curves', () => {
        expect(levelByte(0)).toBe(100);
        // A mixer step is 23/24 of the next one up.
        expect(levelByte(20 * Math.log10((23 / 24) ** 10))).toBe(90);
        expect(levelByte(-60)).toBe(0);
        expect(levelByte(6)).toBe(116);
        expect([panByte(-1), panByte(0), panByte(1)]).toEqual([0, 64, 127]);
        expect([sendByte(0), sendByte(1), sendByte(0.5)]).toEqual([0, 127, 111]);
        // A drum instrument's amplitude is the square of its knob.
        expect(drumLevelByte(0.25, 0)).toBe(50);
        expect(drumLevelByte(1, -12.0412)).toBe(50);
    });
});

describe('the mixer', () => {
    function mixed(): SavedSongData {
        const data = rackSong();
        data.params.synthA = { ...data.params.synthA, pan: -1, drive: 0.5 };
        data.params.synthB = { ...data.params.synthB, distortionSource: 'native' };
        data.mixer = {
            partA: strip({ gainDb: -6, delaySend: 0.5 }),
            partB: strip({ pan: 1 }),
            kick: strip({ gainDb: -12.0412 }),
        } as unknown as SavedSongData['mixer'];
        return data;
    }

    it('writes level, pan, delay send and the distortion switch of both 303s', () => {
        const { bytes, warnings } = exportSong(mixed());
        expect(channel(bytes, 0)).toEqual([1, 84, 0, 111, 1]);
        expect(channel(bytes, 1)).toEqual([1, 100, 127, 0, 1]);
        expect(warnings.join('\n')).not.toMatch(/SYNTH [AB] (pan|mixer|delay send)/);
    });

    it('opens the song on the same values, which is what song mode plays', async () => {
        const { bytes } = exportSong(mixed());
        expect(await moves(bytes, 0, 6)).toEqual([[0, 84]]);
        expect(await moves(bytes, 0, 13)).toEqual([[0, 127]]);
    });

    it('turns a drum fader into that instrument\'s level knob, not the machine\'s', () => {
        const { bytes } = exportSong(mixed());
        expect(channel(bytes, 2)).toEqual([1, 100, 64, 0, 0]);
        expect(chunk(bytes, '808 ')[3]).toBe(50);
        expect(chunk(bytes, '808 ')[6]).toBe(100);
    });

    it('pans the drum machine when every drum that plays agrees', () => {
        const data = rackSong();
        const panned = strip({ pan: 1, delaySend: 0.5 });
        data.mixer = { kick: panned, snare: panned, closedHat: panned, openHat: panned } as unknown as SavedSongData['mixer'];
        const { bytes, warnings } = exportSong(data);
        expect(channel(bytes, 2)).toEqual([1, 100, 127, 111, 0]);
        expect(warnings.join('\n')).not.toContain('KICK');
    });

    it('leaves it alone, and says so, when they do not', () => {
        const data = rackSong();
        data.mixer = { snare: strip({ pan: 1 }) } as unknown as SavedSongData['mixer'];
        const { bytes, warnings } = exportSong(data);
        expect(channel(bytes, 2)).toEqual([1, 100, 64, 0, 0]);
        expect(warnings).toContain('SNARE pan is not exported: ReBirth has one pan for the whole TR-808.');
    });
});

describe('the drum kit', () => {
    it('writes a 909 song to the TR-909, patterns, mixer channel and levels', () => {
        const data = rackSong();
        data.mixer = { snare: strip({ gainDb: -12.0412 }) } as unknown as SavedSongData['mixer'];
        const { bytes, warnings } = exportSong(data, '909');
        const hits = (id: string, offset: number) => chunk(bytes, id)[offset];
        // Pattern 1, step 1: bass drum at column 1.
        expect(hits('909 ', 31 + 2 + 1)).toBe(1);
        expect(hits('808 ', 30 + 2 + 1)).toBe(0);
        expect(chunk(bytes, '909 ')[7]).toBe(50);
        expect(warnings.join('\n')).not.toContain('909 kit');
    });

    it('says when the TR-909\'s one hat level cannot hold both hats', () => {
        const data = rackSong();
        data.mixer = { openHat: strip({ gainDb: -6 }) } as unknown as SavedSongData['mixer'];
        expect(exportSong(data, '909').warnings).toContain(
            'OPEN HAT level is not exported: the TR-909 has one level for both hats.',
        );
    });
});

describe('mixer lanes', () => {
    it.each([
        ['synthA', 'mixGain', 6],
        ['synthA', 'mixPan', 7],
        ['synthA', 'mixDelaySend', 8],
        ['synthA', 'drive', 9],
        ['synthB', 'mixGain', 12],
        ['synthB', 'mixPan', 13],
    ] as const)('writes a %s %s lane to mixer controller %i', async (target, parameter, controllerId) => {
        const data = rackSong(1, { automationLanes: [lane(target, parameter, [[0, 0], [8, 1]])] });
        const events = await moves(exportSong(data).bytes, 0, controllerId);
        expect(events.map(([tick]) => tick)).toEqual([0, 8 * 48]);
    });

    it('writes a kick level lane to the drum track, and puts the knob back after a clip', async () => {
        const data = rackSong(1, { automationLanes: [lane('kick', 'mixGain', [[0, 0]])] });
        expect(await moves(exportSong(data).bytes, 3, 3)).toEqual([[0, 0]]);
        expect(await moves(exportSong(data, '909').bytes, 4, 3)).toEqual([[0, 0]]);
    });

    it('needs every playing drum to share a drum-machine pan lane', async () => {
        const one = exportSong(rackSong(1, { automationLanes: [lane('kick', 'mixPan')] }));
        expect(one.warnings.join('\n')).toContain('KICK mixPan (ReBirth has one such knob for KICK, SNARE, CLOSED HAT, OPEN HAT');
        const lanes = (['kick', 'snare', 'closedHat', 'openHat'] as const).map((t) => lane(t, 'mixPan', [[0, 1]]));
        const all = exportSong(rackSong(1, { automationLanes: lanes }));
        expect(all.warnings.join('\n')).not.toContain('mixPan');
        expect(await moves(all.bytes, 0, 19)).toEqual([[0, 127]]);
    });

    it('writes a lane of a part that plays alone on its machine', async () => {
        const data = rackSong(1);
        const silent = sequence(16, []);
        for (const track of ['snare', 'closedHat', 'openHat'] as const) {
            data.pattern[track] = silent;
            (data.trackStorage as Record<string, unknown[]>)[track] = [silent];
        }
        data.automationLanes = [lane('kick', 'mixPan', [[0, 0]])];
        expect(await moves(exportSong(data).bytes, 0, 19)).toEqual([[0, 0]]);
    });
});
