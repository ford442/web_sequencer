/**
 * Recording onto an audio track (#1812), as the arrangement shows it: the arm
 * button in the track's header, the region that grows while a take runs, and
 * the recorder's message. The recorder loads when a track is first armed.
 */
import { memo, useEffect, useRef } from 'react';
import type { AudioTrack, AudioTrackKey } from '@/types/song';
import { arrangementPlayhead } from '@/arrangement/playhead';
import { patchTimelineRecord, timelineRecordStore } from '@/stores/timelineRecordStore';
import { useValueStore } from '@/stores/valueStore';

function armTrack(track: AudioTrackKey | null): void {
    void import('@/audio/recording/timeline/timelineRecorder.live')
        .then((m) => m.timelineRecorder.arm(track))
        .catch(() => patchTimelineRecord({ message: 'The recorder did not load. Reload the page.' }));
}

export const ArmButton = memo(function ArmButton({ track, className }: { track: AudioTrack; className: string }) {
    const { armed, phase } = useValueStore(timelineRecordStore);
    const on = armed === track.id;
    const busy = phase === 'waiting' || phase === 'recording' || phase === 'placing';
    return (
        <button
            type="button"
            aria-pressed={on}
            aria-label={`Arm ${track.name} for recording`}
            title={on ? 'Armed: REC records the audio input onto this track' : 'Arm this track: REC then records the audio input onto it'}
            disabled={busy}
            onClick={() => armTrack(on ? null : track.id)}
            className={`${className} ${on ? `bg-red-600 text-white border-red-400 ${phase === 'off' ? 'animate-pulse' : ''}` : 'border-zinc-700 text-red-400 hover:bg-zinc-700'} disabled:cursor-not-allowed`}
        >
            R
        </button>
    );
});

/** The part of `track`'s lane the running pass has covered. Follows the playhead without a render. */
export const RecordingRegion = memo(function RecordingRegion({ track, pxPerStep }: { track: AudioTrackKey; pxPerStep: number }) {
    const { armed, phase, fromStep, pass } = useValueStore(timelineRecordStore);
    const ref = useRef<HTMLDivElement>(null);
    const active = armed === track && phase === 'recording';
    useEffect(() => {
        if (!active) return;
        const place = (step: number) => {
            if (ref.current) ref.current.style.width = `${Math.max(0, step + 1 - fromStep) * pxPerStep}px`;
        };
        place(arrangementPlayhead.get());
        return arrangementPlayhead.subscribe(place);
    }, [active, fromStep, pxPerStep]);
    if (!active) return null;
    return (
        <div
            ref={ref}
            data-testid="recording-region"
            className="absolute top-[3px] bottom-[3px] z-[2] overflow-hidden rounded-[4px] border border-red-500 bg-red-600/25 pointer-events-none"
            style={{ left: fromStep * pxPerStep }}
        >
            <span className="absolute left-1.5 top-0.5 font-mono text-[10px] font-bold leading-[13px] text-red-200">{pass > 1 ? `TAKE ${pass}` : 'REC'}</span>
        </div>
    );
});

const PHASE_TEXT = { off: 'Opening the input…', ready: 'Armed', waiting: 'Waiting for the bar…', recording: 'Recording', placing: 'Placing the take…' } as const;

export const RecordStatus = memo(function RecordStatus({ tracks }: { tracks: readonly AudioTrack[] }) {
    const { armed, phase, message } = useValueStore(timelineRecordStore);
    const name = tracks.find((t) => t.id === armed)?.name;
    // The armed track was deleted, here or by someone else in the room.
    const gone = armed !== null && !name && phase === 'ready';
    useEffect(() => {
        if (gone) armTrack(null);
    }, [gone]);
    if (!armed && !message) return null;
    return (
        <span role="status" className="font-mono text-[10px] text-red-300">
            {armed && `${PHASE_TEXT[phase]}${name ? ` · ${name}` : ''}`}{armed && message ? ' · ' : ''}{message}
        </span>
    );
});
