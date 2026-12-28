/**
 * The MIX view: one strip per mixer channel, over the strips the song already
 * has (docs/audio-engine/mixer.md#mix-view). It only reads until a control is
 * moved, so opening it brings no strip into the audio graph.
 */

import { memo, useState } from 'react';
import { isChannelAudible, MIX_TRACK_KEYS } from '../../audio/mixer/model';
import { redoHuman, undoHuman, useUndoAvailability } from '../../collab/liveProject';
import { audioTrackStore } from '../../stores/audioTrackStore';
import { mixerStore } from '../../stores/mixerStore';
import { useValueStore } from '../../stores/valueStore';
import type { TrackAnalysers } from '../../types';
import { MixStrip } from './MixStrip';
import { useMixMeters } from './useMixMeters';

export interface MixViewProps {
    analysers: TrackAnalysers | undefined;
    /** The pattern whose lanes are playing. */
    patternIndex: number;
    isCompact: boolean;
    onClose: () => void;
}

const MixView = memo(function MixView({ analysers, patternIndex, isCompact, onClose }: MixViewProps) {
    const mixer = useValueStore(mixerStore);
    const { tracks } = useValueStore(audioTrackStore);
    const { canUndo, canRedo } = useUndoAvailability();
    const [showEq, setShowEq] = useState(true);
    const meterRef = useMixMeters(analysers);

    const button = `${isCompact ? 'min-h-11 min-w-11' : ''} px-2.5 py-1 text-[10px] font-bold rounded-md border transition-colors disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500`;
    const idle = 'bg-zinc-800 text-gray-400 border-zinc-700 hover:bg-zinc-700 hover:text-gray-200';
    return (
        <section
            aria-label="Mixer"
            // Above the bottom bar, and on a phone above the transport dock too.
            className={`fixed inset-x-0 z-[41] flex flex-col bg-[#0a0c0f] border-t border-cyan-900/40 shadow-[0_-8px_32px_rgba(0,0,0,0.6)] max-h-[60vh] ${isCompact ? 'bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+4rem)]' : 'bottom-[var(--hyphon-bottom-bar-h,2.5rem)]'}`}
        >
            <div className="flex items-center gap-2 px-4 py-2 border-b border-cyan-900/30 bg-[#0d1014] shrink-0">
                <h2 className="font-orbitron font-bold text-cyan-400 tracking-[0.18em] text-sm mr-2">MIX</h2>
                <button type="button" aria-pressed={showEq} aria-label="Show the EQ" onClick={() => setShowEq(!showEq)}
                    className={`${button} ${showEq ? 'bg-cyan-900/50 text-cyan-300 border-cyan-600' : idle}`}>EQ</button>
                <div className="flex-1" />
                <button type="button" onClick={undoHuman} disabled={!canUndo} aria-label="Undo your last edit (Ctrl/Cmd+Z)" className={`${button} ${idle}`}>UNDO</button>
                <button type="button" onClick={redoHuman} disabled={!canRedo} aria-label="Redo your last undone edit (Ctrl/Cmd+Shift+Z)" className={`${button} ${idle}`}>REDO</button>
                <button type="button" onClick={onClose} aria-label="Close the mixer" className={`${button} ${idle}`}>✕</button>
            </div>
            <div className="flex overflow-auto overscroll-contain">
                {MIX_TRACK_KEYS.map((track) => (
                    <MixStrip
                        key={track}
                        track={track}
                        strip={mixer[track]}
                        audioTrack={tracks.find((t) => t.id === track)}
                        audible={isChannelAudible(mixer, track)}
                        showEq={showEq}
                        patternIndex={patternIndex}
                        isCompact={isCompact}
                        meterRef={meterRef}
                    />
                ))}
            </div>
        </section>
    );
});

export default MixView;
