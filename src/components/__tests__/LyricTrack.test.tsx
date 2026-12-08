import '@testing-library/jest-dom';
import { Profiler } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LyricTrack } from '../LyricTrack';

function renderTrack(initialText: string, onCommit: () => void) {
    return (
        <Profiler id="lyric" onRender={onCommit}>
            <LyricTrack isVisible initialText={initialText} isGenerating={false} onApply={vi.fn()} onClose={vi.fn()} />
        </Profiler>
    );
}

describe('LyricTrack', () => {
    it("follows the active bank's phrase in the same render, scheduling no follow-up update", () => {
        // The phrase is typed in the TTS deck; this input mirrors it. A
        // follow-up update per keystroke fed React's nested-update limit (#185).
        const onCommit = vi.fn();
        const { rerender } = render(renderTrack('Hello', onCommit));
        onCommit.mockClear();

        act(() => { rerender(renderTrack('Hello W', onCommit)); });

        expect(screen.getByLabelText('Global Lyric Track Input')).toHaveValue('Hello W');
        expect(onCommit).toHaveBeenCalledTimes(1);
    });

    it('keeps a local edit until the phrase changes underneath it', () => {
        const onCommit = vi.fn();
        const { rerender } = render(renderTrack('Hello', onCommit));
        const input = screen.getByLabelText('Global Lyric Track Input');

        fireEvent.change(input, { target: { value: 'Hello(C4)' } });
        rerender(renderTrack('Hello', onCommit));
        expect(input).toHaveValue('Hello(C4)');

        rerender(renderTrack('Goodbye', onCommit));
        expect(input).toHaveValue('Goodbye');
    });
});
