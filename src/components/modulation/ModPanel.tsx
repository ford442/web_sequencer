/**
 * The MOD panel: the song's modulators, a row each (docs/automation.md,
 * "Modulators"). While one is being assigned the panel folds into a bar, so
 * the knobs it is to be given are in reach.
 */

import { memo, useEffect, useRef } from 'react';
import { MAX_MOD_SOURCES } from '../../audio/modulation/model';
import { redoHuman, undoHuman, useUndoAvailability } from '../../collab/liveProject';
import { modAssignStore, type ModAssign } from '../../sequencer/modAssign';
import { addModSource, modulationStore } from '../../stores/modulationStore';
import { useValueStore } from '../../stores/valueStore';
import type { ModSource } from '../../types';
import { paramLabel, targetLabel } from '../../utils/paramLabels';
import { depthText, SOURCE_KINDS, sourceName } from './labels';
import { ModSourceRow } from './ModSourceRow';

export interface ModPanelProps {
    isCompact: boolean;
    onClose: () => void;
}

const stopAssigning = () => modAssignStore.set(null);

const ModPanel = memo(function ModPanel({ isCompact, onClose }: ModPanelProps) {
    const sources = useValueStore(modulationStore)?.sources ?? [];
    const assign = useValueStore(modAssignStore);
    const { canUndo, canRedo } = useUndoAvailability();
    const armed = sources.findIndex((source) => source.id === assign?.sourceId);
    // The panel closing, or its source going away, ends the gesture.
    useEffect(() => stopAssigning, []);

    const button = `${isCompact ? 'min-h-11 min-w-11' : ''} px-2.5 py-1 text-[10px] font-bold rounded-md border transition-colors disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500`;
    const idle = 'bg-zinc-800 text-gray-400 border-zinc-700 hover:bg-zinc-700 hover:text-gray-200';
    // Above the bottom bar, and on a phone above the transport dock too.
    const place = `fixed inset-x-0 z-[42] ${isCompact ? 'bottom-[calc(var(--hyphon-bottom-bar-h,2.5rem)+4rem)]' : 'bottom-[var(--hyphon-bottom-bar-h,2.5rem)]'}`;

    if (assign && armed >= 0) {
        return <AssignBar assign={assign} name={sourceName(sources[armed], armed)} place={place} button={`${button} ${idle}`} />;
    }
    const full = sources.length >= MAX_MOD_SOURCES;
    return (
        <section aria-label="Modulators" className={`${place} flex flex-col bg-[#0a0c0f] border-t border-pink-900/50 shadow-[0_-8px_32px_rgba(0,0,0,0.6)] max-h-[50vh]`}>
            <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-pink-900/40 bg-[#0d1014] shrink-0">
                <h2 className="font-orbitron font-bold text-pink-400 tracking-[0.18em] text-sm mr-2">MOD</h2>
                {SOURCE_KINDS.map(({ kind, label, title }) => (
                    <button key={kind} type="button" disabled={full} aria-label={`Add ${label}`}
                        title={full ? `A song has ${MAX_MOD_SOURCES} modulators at most` : title}
                        onClick={() => addModSource(kind)} className={`${button} ${idle}`}>+ {label}</button>
                ))}
                <span className="font-mono text-[10px] text-gray-400">{sources.length} / {MAX_MOD_SOURCES}</span>
                <div className="flex-1" />
                <button type="button" onClick={undoHuman} disabled={!canUndo} aria-label="Undo your last edit (Ctrl/Cmd+Z)" className={`${button} ${idle}`}>UNDO</button>
                <button type="button" onClick={redoHuman} disabled={!canRedo} aria-label="Redo your last undone edit (Ctrl/Cmd+Shift+Z)" className={`${button} ${idle}`}>REDO</button>
                <button type="button" onClick={onClose} aria-label="Close the modulators" className={`${button} ${idle}`}>✕</button>
            </div>
            <div className="flex flex-col overflow-auto overscroll-contain">
                {sources.length === 0 && (
                    <p className="px-4 py-4 font-mono text-[11px] text-gray-400">
                        Nothing moves on its own yet. Add a source, press ASSIGN on it, and turn a knob: how far you turn it is how far the source moves it.
                    </p>
                )}
                {sources.map((source: ModSource, i) => (
                    <ModSourceRow key={source.id} source={source} name={sourceName(source, i)} isCompact={isCompact} button={button} idle={idle} />
                ))}
            </div>
        </section>
    );
});

export default ModPanel;

function AssignBar({ assign, name, place, button }: { assign: ModAssign; name: string; place: string; button: string }) {
    const doneRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        doneRef.current?.focus({ preventScroll: true });
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            stopAssigning();
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, []);
    const { set, refused } = assign;
    return (
        <section aria-label={`Assign ${name}`} data-testid="mod-assign-bar"
            className={`${place} flex flex-wrap items-center gap-3 px-4 py-2 bg-[#160a12] border-t-2 border-pink-500 shadow-[0_-8px_32px_rgba(0,0,0,0.6)]`}>
            <span className="font-orbitron font-bold text-pink-300 tracking-[0.12em] text-xs">ASSIGN {name}</span>
            <span role="status" className={`font-mono text-[11px] ${refused ? 'text-amber-300' : 'text-gray-200'}`}>
                {refused ?? (set
                    ? `${targetLabel(set.target)} ${paramLabel(set.parameter)} ${depthText(set.depth)}`
                    : 'Turn a knob: how far you turn it is how far this moves it. The knob itself stays put.')}
            </span>
            <div className="flex-1" />
            <button ref={doneRef} type="button" onClick={stopAssigning} className={button}>DONE</button>
        </section>
    );
}
