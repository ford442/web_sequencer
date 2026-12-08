import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from '../../../types';
import { samplerBanksStore } from '../../../stores/samplerBanksStore';
import { useSamplerBanksState } from '../useSamplerBanksState';

let rendering = false;
const calls: { bank: number; duringRender: boolean }[] = [];
const alignments = [0, 1, 2].map((i) => ({ words: [`bank ${i}`], phonemes: [] }));
const engine = {
    getAlignment: vi.fn((bank: number) => {
        calls.push({ bank, duringRender: rendering });
        return alignments[bank] ?? null;
    }),
} as unknown as AudioEngine;

/** Marks its render, so the engine mock can tell a call made while rendering. */
function Probe() {
    // eslint-disable-next-line react-hooks/globals -- the probe's whole point
    rendering = true;
    useSamplerBanksState(engine);
    // eslint-disable-next-line react-hooks/globals -- the probe's whole point
    rendering = false;
    return null;
}

afterEach(() => {
    act(() => {
        samplerBanksStore.setActiveSamplerBank(0);
        samplerBanksStore.setActiveAlignment(null);
        samplerBanksStore.setTtsPhrases(new Array<string>(8).fill('Hello World'));
    });
    calls.length = 0;
});

describe('useSamplerBanksState', () => {
    it('a phrase edit updates ttsPhrases and leaves the alignment alone', () => {
        render(<Probe />);
        act(() => {
            samplerBanksStore.setTtsPhrases(['Hi there', ...samplerBanksStore.getSnapshot().ttsPhrases.slice(1)]);
        });
        expect(samplerBanksStore.getSnapshot().ttsPhrases[0]).toBe('Hi there');
        expect(calls).toEqual([]);
        expect(samplerBanksStore.getSnapshot().activeAlignment).toBeNull();
    });

    it("a bank change shows that bank's alignment, written after render", () => {
        render(<Probe />);
        act(() => { samplerBanksStore.setActiveSamplerBank(2); });
        expect(samplerBanksStore.getSnapshot().activeAlignment).toBe(alignments[2]);
        expect(calls).toEqual([{ bank: 2, duringRender: false }]);
    });

    it('does not re-read the alignment on mount', () => {
        render(<Probe />);
        expect(calls).toEqual([]);
    });
});
