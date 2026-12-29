/** Every long offline render goes through `keepAwakeWhile`: a locked screen would stall it. */
import { describe, expect, it, vi } from 'vitest';
import { freezeTrack } from '../../audio/audioTracks/freezeTrack';
import { exportVideo } from '../../stage/export/exportVideo';
import { renderSongPreview } from '../aiSongPreview';
import { keepAwakeWhile } from '../screenWakeLock';
import { renderStemFiles } from '../stemExport';

// Holds, and never starts the work: the arguments below are not a real song.
vi.mock('../screenWakeLock', () => ({ keepAwakeWhile: vi.fn(() => Promise.resolve()) }));

describe('renders hold the screen', () => {
    it.each([
        ['stem export', () => renderStemFiles({} as never)],
        ['video export', () => exportVideo({} as never, {} as never)],
        ['track freeze', () => freezeTrack({} as never)],
        ['song preview', () => renderSongPreview({} as never)],
    ])('%s', async (_name, start) => {
        vi.mocked(keepAwakeWhile).mockClear();
        await start();
        expect(keepAwakeWhile).toHaveBeenCalledTimes(1);
    });
});
