/**
 * An imported AI song's vocal text reaches the TTS field: each sampler bank's
 * `ttsText` becomes that bank's phrase, so the vocal can be generated without
 * retyping it.
 */
import { describe, expect, it } from 'vitest';
import full from '../../test-fixtures/ai-song/full.json';
import { convertAISong, type AISongData } from '../importers/ai-song';
import { ttsPhrasesFor } from '../importers/ai-song/ttsPhrases';
import { normalizeLoadedSong } from '../hooks/useSongStorage/migrate';

const base = full as unknown as AISongData;

describe('AI song import — TTS phrases', () => {
    it('copies each bank ttsText into ttsPhrases and leaves the others empty', () => {
        const result = convertAISong(base);
        if (!result.success) throw new Error(JSON.stringify(result.error));
        // full.json: bank 0 sings "three four"; bank 3 plays a sample.
        expect(result.song.ttsPhrases).toEqual(['three four', '', '', '', '', '', '', '']);
    });

    it('keeps the phrases through song load', () => {
        const result = convertAISong(base);
        if (!result.success) throw new Error(JSON.stringify(result.error));
        expect(normalizeLoadedSong(result.song, {}).ttsPhrases).toEqual(result.song.ttsPhrases);
    });

    it('carries no phrases when no bank has ttsText', () => {
        const song: AISongData = {
            ...base,
            tracks: { ...base.tracks, sampler: base.tracks!.sampler!.map((bank) => {
                const copy = { ...bank };
                delete copy.ttsText;
                return copy;
            }) },
        };
        const result = convertAISong(song);
        if (!result.success) throw new Error(JSON.stringify(result.error));
        expect(result.song.ttsPhrases).toBeUndefined();
    });

    it('keeps the first text for a bank, trims it, and ignores out-of-range banks', () => {
        expect(ttsPhrasesFor([
            { bankIndex: 2, steps: [], ttsText: '  hold the lantern ' },
            { bankIndex: 2, steps: [], ttsText: 'later' },
            { bankIndex: 9, steps: [], ttsText: 'nowhere' },
        ]).ttsPhrases).toEqual(['', '', 'hold the lantern', '', '', '', '', '']);
    });
});
