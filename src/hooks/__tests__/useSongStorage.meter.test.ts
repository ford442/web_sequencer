import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSongStorage, type SongStorageDeps } from '../useSongStorage';
import { transportMixStore } from '../../stores/transportMixStore';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { SAVED_SONG_DATA_VERSION } from '../../constants';
import { UPDATED_INITIAL_PATTERN } from '../../constants/appDefaults';
import type { SavedSongData } from '../../types';
import { createArrangement } from '../../arrangement/model';

/** Refs get `{ current }`, everything else a spy — enough for save/load of a bare song. */
function makeDeps(): SongStorageDeps {
  const base: Record<string, unknown> = {
    patternRef: { current: UPDATED_INITIAL_PATTERN },
    tempoRef: { current: 120 },
    trackStorageRef: { current: {} },
    activeTrackSlotsRef: { current: {} },
    songStructureRef: { current: [] },
    arrangementRef: { current: createArrangement(32) },
    ambianceUrl: '',
    backgroundImage: '',
    sampleBuffers: [],
    ttsPhrases: [],
    songStorage: [],
    pattern: UPDATED_INITIAL_PATTERN,
    tempo: 120,
    trackStorage: {},
    audioEngine: null,
  };
  return new Proxy(base, {
    get(target, key: string) {
      if (!(key in target)) target[key] = key.endsWith('Ref') ? { current: {} } : vi.fn();
      return target[key];
    },
  }) as unknown as SongStorageDeps;
}

describe('useSongStorage song meter', () => {
  afterEach(() => {
    transportMixStore.reset();
    tempoMapStore.reset();
  });

  it('writes the meter with the current schema version (6)', async () => {
    transportMixStore.setStepCount(24);
    transportMixStore.setTimeSignature([3, 4]);
    transportMixStore.setTrackLength('closedHat', 12);
    transportMixStore.setSwing(62);
    const { result } = renderHook(() => useSongStorage(makeDeps()));
    const data = await result.current.getSongData();
    expect(SAVED_SONG_DATA_VERSION).toBe(8);
    expect(data).toMatchObject({
      version: 8,
      stepCount: 24,
      timeSignature: [3, 4],
      trackLengths: { closedHat: 12 },
      swing: 62,
    });
  });

  it('loads a v3 song as 32 steps, 4/4, straight', async () => {
    transportMixStore.setStepCount(16);
    transportMixStore.setTimeSignature([7, 8]);
    transportMixStore.setSwing(70);
    const { result } = renderHook(() => useSongStorage(makeDeps()));
    const v3 = { version: 3, pattern: UPDATED_INITIAL_PATTERN, tempo: 120 } as unknown as SavedSongData;
    await act(() => result.current.loadCloudData(v3, 'song'));
    expect(transportMixStore.getMeter()).toEqual({ stepCount: 32, timeSignature: [4, 4], trackLengths: {}, swing: 50 });
  });

  it('round-trips a saved meter through load', async () => {
    const { result } = renderHook(() => useSongStorage(makeDeps()));
    const v4 = {
      version: 4, pattern: UPDATED_INITIAL_PATTERN, tempo: 120,
      stepCount: 12, timeSignature: [6, 8], trackLengths: { kick: 8 }, swing: 66,
    } as unknown as SavedSongData;
    await act(() => result.current.loadCloudData(v4, 'song'));
    expect(transportMixStore.getMeter()).toEqual({ stepCount: 12, timeSignature: [6, 8], trackLengths: { kick: 8 }, swing: 66 });
  });

  it('writes no trace of the tempo map for a song without events (#1828)', async () => {
    const { result } = renderHook(() => useSongStorage(makeDeps()));
    const before = JSON.stringify(await result.current.getSongData());
    expect(before).not.toContain('tempoMap');
    expect(JSON.parse(before)).toMatchObject({ version: 8 });
    // Events that came and went leave the same bytes.
    tempoMapStore.set({ tempo: [{ id: 'a', beat: 4, bpm: 90, curve: 'step' }], meter: [] });
    tempoMapStore.set(null);
    expect(JSON.stringify(await result.current.getSongData())).toBe(before);
  });

  it('round-trips tempo and meter events, and a song without them clears them', async () => {
    const { result } = renderHook(() => useSongStorage(makeDeps()));
    const tempoMap: SavedSongData['tempoMap'] = {
      tempo: [{ id: 'a', beat: 16, bpm: 90, curve: 'step' }, { id: 'b', beat: 32, bpm: 90.5, curve: 'ramp' }],
      meter: [{ id: 'm', bar: 4, numerator: 3, denominator: 4 }],
    };
    const v9 = { version: 9, pattern: UPDATED_INITIAL_PATTERN, tempo: 120, tempoMap } as unknown as SavedSongData;
    await act(() => result.current.loadCloudData(v9, 'song'));
    expect(tempoMapStore.getSnapshot()).toEqual(tempoMap);
    expect(await result.current.getSongData()).toMatchObject({ version: 9, tempo: 120, tempoMap });
    const v8 = { version: 8, pattern: UPDATED_INITIAL_PATTERN, tempo: 100 } as unknown as SavedSongData;
    await act(() => result.current.loadCloudData(v8, 'song'));
    expect(tempoMapStore.getSnapshot()).toBeNull();
  });
});
