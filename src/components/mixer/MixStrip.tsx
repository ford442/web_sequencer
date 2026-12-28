/** One channel of the MIX view: mute, solo, fader, meter, pan, sends and EQ. */

import { memo, useCallback } from 'react';
import { isAudioMixTrack } from '../../audio/mixer/model';
import { stripValue } from '../../audio/mixer/mixParams';
import { updateAudioTrack } from '../../arrangement/audioTracks';
import { audioTrackStore } from '../../stores/audioTrackStore';
import { setMixerStrip } from '../../stores/mixerStore';
import { trackMuteSoloStore } from '../../stores/trackMuteSoloStore';
import type { AudioTrack, MixerStrip, MixTrackKey } from '../../types/song';
import { TRACK_COLORS } from '../sequencer/constants';
import { channelName, EQ_BANDS, FADER, PAN, SENDS, stripPatch, type MixControl } from './controls';
import { MixSlider } from './MixSlider';

const AUDIO_COLOR = '#2dd4bf';

/** An audio track keeps its fader and pan in `audioTracks[]`; everything else is the strip's. */
function editSong(track: MixTrackKey, { param }: MixControl, value: number): void {
    if (isAudioMixTrack(track) && (param === 'gainDb' || param === 'pan')) {
        audioTrackStore.set((prev) => updateAudioTrack(prev, track, { [param]: value }));
    } else {
        setMixerStrip(track, stripPatch(param, value));
    }
}

export interface MixStripProps {
    track: MixTrackKey;
    strip: MixerStrip;
    /** The song's audio track in this slot. */
    audioTrack?: AudioTrack;
    audible: boolean;
    showEq: boolean;
    patternIndex: number;
    isCompact: boolean;
    meterRef: (track: MixTrackKey, canvas: HTMLCanvasElement | null) => void;
}

export const MixStrip = memo(function MixStrip({
    track, strip, audioTrack, audible, showEq, patternIndex, isCompact, meterRef,
}: MixStripProps) {
    const isAudio = isAudioMixTrack(track);
    const isEmpty = isAudio && !audioTrack;
    const name = audioTrack?.name ?? channelName(track);
    const setCanvas = useCallback((canvas: HTMLCanvasElement | null) => meterRef(track, canvas), [meterRef, track]);

    const slider = (control: MixControl, vertical = false) => {
        const { param } = control;
        const value = audioTrack && (param === 'gainDb' || param === 'pan') ? audioTrack[param] : stripValue(strip, param);
        return (
            <MixSlider key={param} track={track} channel={name} control={control} value={value} onSongValue={editSong}
                patternIndex={patternIndex} isCompact={isCompact} disabled={isEmpty} vertical={vertical} />
        );
    };
    const pad = `${isCompact ? 'w-11 h-11 text-sm' : 'w-6 h-5 text-[10px]'} shrink-0 font-bold leading-none rounded border disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500`;
    const off = 'border-zinc-700 text-gray-400 hover:bg-zinc-700';

    return (
        <div
            role="group"
            aria-label={isEmpty ? `${name}, no track` : name}
            data-mix-track={track}
            title={isEmpty ? 'The song has no audio track here. Add one in the arrangement.' : undefined}
            className={`${isCompact ? 'w-52' : 'w-36'} shrink-0 flex flex-col gap-1.5 p-2 border-r border-zinc-800 ${isEmpty ? 'opacity-40' : ''}`}
        >
            <span className="shrink-0 font-mono text-[11px] font-bold truncate" style={{ color: isAudio ? AUDIO_COLOR : TRACK_COLORS[track] }} title={name}>
                {name.toUpperCase()}
            </span>
            <div className="flex items-center gap-1">
                {/* A flag left on in an empty slot can still be cleared: a solo there silences the song. */}
                <button type="button" aria-pressed={strip.mute} aria-label={`Mute ${name}`} disabled={isEmpty && !strip.mute}
                    onClick={() => trackMuteSoloStore.toggleMute(track)}
                    className={`${pad} ${strip.mute ? 'bg-amber-600 text-black border-amber-400' : off}`}>M</button>
                <button type="button" aria-pressed={strip.solo} aria-label={`Solo ${name}`} disabled={isEmpty && !strip.solo}
                    onClick={() => trackMuteSoloStore.toggleSolo(track)}
                    className={`${pad} ${strip.solo ? 'bg-lime-500 text-black border-lime-300' : off}`}>S</button>
                {!audible && !isEmpty && <span className="ml-auto font-mono text-[9px] text-gray-400">SILENT</span>}
            </div>
            <div className="flex gap-2">
                <div className="flex gap-1 shrink-0">
                    {!isAudio && <canvas ref={setCanvas} aria-hidden="true" className={`w-2 ${isCompact ? 'h-44' : 'h-32'} mt-3`} />}
                    <div className="w-16">{slider(FADER, true)}</div>
                </div>
                <div className="flex-1 min-w-0 flex flex-col gap-1.5">{[PAN, ...SENDS].map((control) => slider(control))}</div>
            </div>
            {showEq && EQ_BANDS.map(([gain, ...shape]) => (
                <div key={gain.param} className="flex flex-col gap-0.5 pt-1 border-t border-zinc-800">
                    {slider(gain)}
                    <div className="flex flex-col gap-0.5">{shape.map((control) => slider(control))}</div>
                </div>
            ))}
        </div>
    );
});
