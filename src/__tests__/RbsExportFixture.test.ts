// @vitest-environment node
/**
 * The files `openrb338/tests/rbs_export.rs` reads with OpenRB-338's own parser
 * (#1815): Hyphon reading back what Hyphon wrote is not proof of the format.
 * This test keeps the committed files equal to what the exporter writes now;
 * after a deliberate change, rewrite them with `UPDATE_RBS_FIXTURES=1`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RbsExporter, hyphonSongFromSavedData, pickTb303BSource } from '../importers/rbs/RbsExporter';
import type { SavedSongData } from '../types';
import { lane, rackSong } from './rbs/rackSong';

/** One of everything the export writes. The Rust test states the values it expects back. */
function fullRackSong(): SavedSongData {
    const data = rackSong(2);
    data.params.synthA = { ...data.params.synthA, pan: -0.5, drive: 0.5 };
    const drum = { gainDb: 0, pan: 0.5, delaySend: 0.25 };
    data.mixer = {
        partA: { gainDb: -6, pan: 0, delaySend: 0.5 },
        partB: { gainDb: 0, pan: 1, delaySend: 0 },
        kick: { ...drum, gainDb: -12.0412 },
        snare: drum,
        closedHat: drum,
        openHat: drum,
    } as unknown as SavedSongData['mixer'];
    data.automationLanes = [
        lane('synthA', 'filterCutoff', [[0, 0], [8, 1]]),
        lane('synthB', 'mixPan', [[0, 0], [8, 1]]),
        lane('snare', 'mixGain', [[0, 60 / 66], [8, 0]]),
    ];
    return data;
}

function exportBytes(data: SavedSongData, drumKit: '808' | '909'): Uint8Array {
    const song = hyphonSongFromSavedData(data, { isSongModeActive: true, drumKit });
    return new RbsExporter().exportToBytes(song, { mode: 'song', tb303BSource: pickTb303BSource(song).source }).bytes;
}

describe('the .rbs fixtures OpenRB-338 reads', () => {
    it.each(['808', '909'] as const)('full_rack_%s.rbs is what the exporter writes', (kit) => {
        const path = resolve(__dirname, `../../openrb338/tests/fixtures/full_rack_${kit}.rbs`);
        const bytes = exportBytes(fullRackSong(), kit);
        if (process.env.UPDATE_RBS_FIXTURES) writeFileSync(path, bytes);
        expect(existsSync(path)).toBe(true);
        expect(Buffer.from(bytes).equals(readFileSync(path))).toBe(true);
    });
});
