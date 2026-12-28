/** What REC does (#1812): notes as before, or the armed audio track and nothing else. */
import { act, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from '@/types';
import type { SessionLaunchEngine } from '@/session/SessionLaunchEngine';
import { patchTimelineRecord, timelineRecordHost, timelineRecordStore } from '@/stores/timelineRecordStore';

const recorder = vi.hoisted(() => ({ toggle: vi.fn(() => Promise.resolve()), dispose: vi.fn() }));
vi.mock('@/audio/recording/timeline/timelineRecorder.live', () => ({ timelineRecorder: recorder }));
vi.mock('@/audio/runtime/AudioRuntime', () => ({ ensureRunning: vi.fn(() => Promise.resolve()), audioRuntime: {} }));

import { useTimelineRecord } from '../useTimelineRecord';

const setSchedPlaying = vi.fn();
const setSongMode = vi.fn();
const songModeRef = { current: false };
const session = { current: null as SessionLaunchEngine | null };
const audioEngine = { context: {} } as unknown as AudioEngine;

function setup() {
    return renderHook(() => {
        const [notes, setNotes] = useState(false);
        const rec = useTimelineRecord({
            audioEngine, isRecording: notes, setIsRecording: setNotes, setSchedPlaying,
            isSongModeActiveRef: songModeRef, setIsSongModeActive: setSongMode, sessionEngineRef: session,
        });
        return { notes, rec };
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    songModeRef.current = false;
    session.current = null;
});
afterEach(() => timelineRecordStore.reset());

describe('useTimelineRecord', () => {
    it('records notes while no track is armed', () => {
        const { result } = setup();
        act(() => result.current.rec.setIsRecording(true));
        expect(result.current).toMatchObject({ notes: true, rec: { isRecording: true } });
        expect(recorder.toggle).not.toHaveBeenCalled();
    });

    it('records the armed track instead, and no notes', async () => {
        const { result } = setup();
        act(() => patchTimelineRecord({ armed: 'audio-1', phase: 'ready' }));
        act(() => result.current.rec.setIsRecording(true));
        await waitFor(() => expect(recorder.toggle).toHaveBeenCalledOnce());
        expect(result.current).toMatchObject({ notes: false, rec: { isRecording: false } });
        act(() => patchTimelineRecord({ phase: 'waiting' }));
        expect(result.current).toMatchObject({ notes: false, rec: { isRecording: true } });
    });

    it('switches a running note recording off first, armed or not', () => {
        const { result } = setup();
        act(() => result.current.rec.setIsRecording(true));
        act(() => patchTimelineRecord({ armed: 'audio-1', phase: 'ready' }));
        act(() => result.current.rec.setIsRecording(false));
        expect(result.current.notes).toBe(false);
        expect(recorder.toggle).not.toHaveBeenCalled();
    });

    it('plays the arrangement for the recorder, and says why it cannot over session clips', async () => {
        setup();
        const host = timelineRecordHost.current;
        await act(() => host?.playSong());
        expect(songModeRef.current).toBe(true);
        expect(setSongMode).toHaveBeenCalledWith(true);
        expect(setSchedPlaying).toHaveBeenCalledWith(true);
        expect(host?.blocked()).toBeNull();
        session.current = { hasPlaying: () => true } as SessionLaunchEngine;
        expect(host?.blocked()).toContain('session clips');
    });

    it('drops the recorder with the engine', async () => {
        const { unmount } = setup();
        act(() => patchTimelineRecord({ armed: 'audio-1', phase: 'ready' }));
        unmount();
        expect(timelineRecordHost.current).toBeNull();
        await waitFor(() => expect(recorder.dispose).toHaveBeenCalled());
    });
});
