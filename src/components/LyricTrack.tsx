import React, { useState } from 'react';

interface LyricTrackProps {
    isVisible: boolean;
    initialText: string;
    isGenerating: boolean;
    onApply: (text: string) => void;
    onClose: () => void;
}

// ⚡ Bolt: Added React.memo to prevent unnecessary re-renders when parent state changes.
export const LyricTrack: React.FC<LyricTrackProps> = React.memo(({
    isVisible,
    initialText,
    isGenerating,
    onApply,
    onClose
}) => {
    const [text, setText] = useState(initialText);
    // Follow the active bank's phrase (edited from the TTS deck or the sampler
    // toolbar) by adjusting this component's own state while it renders, not
    // in an effect. The effect ran in each keystroke's commit and scheduled
    // one more render; while typing, the browser serves keystrokes before that
    // render's task, so every keystroke committed with it still pending and
    // React counted each one toward its nested-update limit until it threw
    // (#185) and the app unmounted.
    const [syncedText, setSyncedText] = useState(initialText);
    if (syncedText !== initialText) {
        setSyncedText(initialText);
        setText(initialText);
    }

    if (!isVisible) return null;

    return (
        <div className="w-full bg-gray-900 border-b border-gray-700 flex items-center p-2 gap-2 h-12 shadow-inner px-4">
            <div className="text-cyan-400 font-orbitron text-xs font-bold whitespace-nowrap px-2">LYRIC TRACK</div>
            <input
                type="text"
                value={text}
                onChange={(e) => setText(e.target.value)}
                className="flex-1 bg-gray-800 border border-gray-700 rounded px-3 py-1 text-white font-mono text-sm focus-visible:border-cyan-500 outline-none"
                id="lyric-track-input" aria-label="Global Lyric Track Input" placeholder="Enter phrase (e.g. 'Hello(C4)') to map or auto-generate notes..."
                disabled={isGenerating}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        onApply(text);
                    }
                }}
            />
            <button type="button"
                onClick={() => onApply(text)}
                disabled={isGenerating || !text.trim()}
                aria-busy={isGenerating}
                aria-label={isGenerating ? "Generating lyrics..." : "Apply lyrics to track"}
                className="px-4 py-1.5 bg-cyan-900 text-cyan-100 border border-cyan-700 rounded hover:bg-cyan-800 disabled:opacity-50 text-xs font-bold font-orbitron whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900"
            >
                {isGenerating ? 'GENERATING...' : 'APPLY TO TRACK'}
            </button>
            <button type="button"
                onClick={onClose}
                className="px-2 py-1.5 text-gray-500 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-900 rounded"
                aria-label="Close Lyric Track"
                title="Close Lyric Track"
            ><span aria-hidden="true">✕</span></button>
        </div>
    );
});
