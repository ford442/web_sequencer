import { afterEach, describe, expect, it, vi } from 'vitest';
import { TRACK_KEYS } from '../../../constants';
import { hintsForSong, keyPorts, resolveRoutes, sanitizeHints, sanitizeOverrides } from '../routing';
import { midiPortManager } from '../../MidiPortManager';
import { MIDI_OUT_STORAGE_KEY, midiOutStore } from '../../../stores/midiOutStore';

describe('MIDI out routing', () => {
    afterEach(() => {
        localStorage.clear();
        midiOutStore.reset();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('defaults every track to internal, drums on the General MIDI notes', () => {
        const routes = resolveRoutes({}, {});
        expect(TRACK_KEYS.every((t) => routes[t].destination === 'internal')).toBe(true);
        expect([routes.kick, routes.snare, routes.closedHat, routes.openHat].map((r) => r.note)).toEqual([36, 38, 42, 46]);
    });

    it('lets this machine override the song\'s hint', () => {
        const routes = resolveRoutes({ kick: { channel: 3 } }, { kick: { channel: 11, note: 35 } });
        expect(routes.kick).toMatchObject({ channel: 3, note: 35 });
    });

    it('saves only channels and drum notes that differ from the defaults', () => {
        expect(hintsForSong(resolveRoutes({ partA: { destination: 'midi', port: 'x' } }, {}))).toBeUndefined();
        expect(hintsForSong(resolveRoutes({ partA: { channel: 7 }, snare: { note: 40 } }, {})))
            .toEqual({ partA: { channel: 7 }, snare: { note: 40 } });
    });

    it('drops bad values from songs and storage', () => {
        expect(sanitizeHints({ kick: { channel: 99, note: -1, destination: 'midi' }, nope: {} })).toEqual({});
        expect(sanitizeOverrides({ partA: { destination: 'x', channel: 0, ccs: [{ param: 'volume', cc: 123 }] } }))
            .toEqual({ partA: { ccs: [] } });
    });

    it('numbers ports that share a name', () => {
        expect(keyPorts([{ id: '1', name: 'Synth' }, { id: '2', name: 'Synth' }]).map((p) => p.key))
            .toEqual(['Synth', 'Synth #2']);
    });

    it('asks for MIDI access only once a track is routed to MIDI', () => {
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { requestMIDIAccess: vi.fn() }));
        const access = vi.spyOn(midiPortManager, 'ensureAccess').mockResolvedValue(null);
        midiOutStore.reset();
        midiOutStore.setRoute('partA', { channel: 5 });
        expect(midiOutStore.active).toBe(false);
        expect(access).not.toHaveBeenCalled();

        midiOutStore.setRoute('partA', { destination: 'midi', port: 'x' });
        expect(midiOutStore.active).toBe(true);
        expect(access).toHaveBeenCalled();
        const stored = JSON.parse(localStorage.getItem(MIDI_OUT_STORAGE_KEY)!) as { tracks: Record<string, unknown> };
        expect(stored.tracks.partA)
            .toEqual({ channel: 5, destination: 'midi', port: 'x' });
    });
});
