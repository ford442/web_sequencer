/**
 * The arrangement's audio lanes (#1629): one row per audio track under the
 * pattern lanes, a drop row to add one, and the inspector of a focused audio
 * clip. Clips move and trim with the same pointer and keyboard handlers as
 * pattern clips (`ArrangementView`).
 *
 * A clip block is see-through: its waveform is drawn on the canvas behind
 * the lanes (`AudioWaveformCanvas`). Hovering or selecting it shows three
 * handles on its top edge: the fade-in (left, at the end of the fade), the
 * fade-out (right) and the gain (middle, drag up / down).
 */

import React, { memo, useSyncExternalStore } from 'react';
import type { Arrangement, ArrangementRange, AudioClip, AudioTrack, AudioTrackKey, MediaRef } from '../../types';
import { MAX_AUDIO_TRACKS } from '../../constants';
import { AUDIO_CLIP_GAIN_DB_RANGE } from '../../arrangement/model';
import { AUDIO_TRACK_GAIN_DB_RANGE } from '../../arrangement/audioTracks';
import { peakCache } from '../../audio/media/peakCache';
import type { StepClock } from '../../audio/audioTracks/clipTiming';
import { trackMuteSoloStore, useTrackMuteSolo } from '../../stores/trackMuteSoloStore';
import { fadeWidthsPx } from './clipDrag';
import { ArmButton, RecordingRegion } from './RecordLane';
import { TakeLanes } from './TakeLanes';
import { takeLaneCount } from './takeRows';

export const AUDIO_LANE_COLOR = '#2dd4bf';

export interface AudioClipHandlers {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>, clip: AudioClip) => void;
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: () => void;
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, clip: AudioClip) => void;
    onFocus: (id: string) => void;
    onLanePointerDown: () => void;
    /** Accessible "at 5.1.1, 2 bars". */
    describe: (clip: AudioClip) => string;
}

export interface AudioTrackLanesProps {
    tracks: readonly AudioTrack[];
    media: Readonly<Record<string, MediaRef>>;
    clipsByTrack: ReadonlyMap<string, readonly AudioClip[]>;
    selectedId: string | null;
    rowHeight: number;
    headerWidth: number;
    laneWidth: number;
    pxPerStep: number;
    /** The song clock: where a fade, measured in frames, ends on the grid. */
    clock: StepClock;
    barPx: number;
    loopEnd: number;
    handlers: AudioClipHandlers;
    importing: boolean;
    /** Tracks whose take lanes are folded away. */
    collapsed: ReadonlySet<string>;
    onToggleTakes: (track: string) => void;
    snap: number;
    range: ArrangementRange | undefined;
    onEdit: (updater: (prev: Arrangement) => Arrangement) => void;
}

/** Shown on a clip whose audio this browser does not hold: recorded or imported by someone else in the room. */
const AwayNote = memo(function AwayNote({ mediaId }: { mediaId: string }) {
    const away = useSyncExternalStore((cb) => peakCache.subscribe(cb), () => peakCache.isMissing(mediaId));
    return away ? <span title="Its length is the take's; the audio stays with whoever recorded or imported it"> · audio on another device</span> : null;
});

function mediaName(media: Readonly<Record<string, MediaRef>>, id: string): string {
    return media[id]?.name || 'missing media';
}

/** Hidden until the clip is hovered or selected; still grabbable, like a DAW's corner handles. */
const HANDLE = 'absolute top-0 z-[1] rounded-b-sm bg-white/90 shadow-[0_0_0_1px_rgba(0,0,0,0.6)] transition-opacity';

export const AudioTrackLanes = memo(function AudioTrackLanes({
    tracks, media, clipsByTrack, selectedId, rowHeight, headerWidth, laneWidth, pxPerStep, clock, barPx, loopEnd, handlers, importing,
    collapsed, onToggleTakes, snap, range, onEdit,
}: AudioTrackLanesProps) {
    const { muted, soloed } = useTrackMuteSolo();
    const pad = 'w-[18px] h-4 text-[9px] font-bold leading-none rounded border focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';
    return (
        <>
            {tracks.map((track) => {
                const isMuted = muted.includes(track.id);
                const isSoloed = soloed.includes(track.id);
                const clips = clipsByTrack.get(track.id) ?? [];
                const hasTakes = takeLaneCount(clips) > 0;
                const open = hasTakes && !collapsed.has(track.id);
                return (
                    <React.Fragment key={track.id}>
                    <div className="flex border-b border-gray-900" style={{ height: rowHeight }}>
                        <div className="sticky left-0 z-10 shrink-0 flex flex-col justify-center gap-px px-1.5 bg-[#0b0d10] border-r border-gray-800" style={{ width: headerWidth }}>
                            <span className="font-mono text-[10px] leading-[12px] font-bold tracking-[0.08em] truncate" style={{ color: AUDIO_LANE_COLOR }} title={track.name}>{track.name.toUpperCase()}</span>
                            <span className="flex gap-0.5 shrink-0">
                                <ArmButton track={track} className={pad} />
                                <button type="button" aria-pressed={isMuted} aria-label={`Mute ${track.name}`} onClick={() => trackMuteSoloStore.toggleMute(track.id)}
                                    className={`${pad} ${isMuted ? 'bg-amber-600 text-black border-amber-400' : 'border-zinc-700 text-gray-400 hover:bg-zinc-700'}`}>M</button>
                                <button type="button" aria-pressed={isSoloed} aria-label={`Solo ${track.name}`} onClick={() => trackMuteSoloStore.toggleSolo(track.id)}
                                    className={`${pad} ${isSoloed ? 'bg-lime-500 text-black border-lime-300' : 'border-zinc-700 text-gray-400 hover:bg-zinc-700'}`}>S</button>
                                {hasTakes && (
                                    <button type="button" aria-expanded={open} aria-label={`Take lanes of ${track.name}`} title="Show or hide the takes" onClick={() => onToggleTakes(track.id)}
                                        className={`${pad} border-zinc-700 text-gray-400 hover:bg-zinc-700`}><span aria-hidden="true">{open ? '▾' : '▸'}</span></button>
                                )}
                            </span>
                        </div>
                        <div
                            className="relative"
                            data-audio-track={track.id}
                            style={{
                                width: laneWidth,
                                backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.05) 0 1px, transparent 1px ${barPx}px)`,
                            }}
                            onPointerDown={handlers.onLanePointerDown}
                        >
                            <div className="absolute inset-y-0 right-0 bg-black/40 pointer-events-none" style={{ left: loopEnd * pxPerStep }} />
                            <RecordingRegion track={track.id} pxPerStep={pxPerStep} />
                            {clips.map((clip) => {
                                const isSelected = clip.id === selectedId;
                                const name = mediaName(media, clip.mediaId);
                                const ref = media[clip.mediaId] ?? null;
                                const missing = !ref;
                                const width = Math.max(4, clip.lengthSteps * pxPerStep);
                                const fades = fadeWidthsPx(clip, ref, clock, pxPerStep);
                                // Fade handles sit at the end of their fade, clear of the trim edges.
                                const fadeInX = Math.min(Math.max(6, fades.fadeIn - 4), width - 22);
                                const fadeOutX = Math.max(Math.min(width - 14, width - fades.fadeOut - 4), 14);
                                const handles = !missing && width >= 40;
                                const shown = isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100';
                                return (
                                    <div
                                        key={clip.id}
                                        role="button"
                                        tabIndex={0}
                                        data-clip-id={clip.id}
                                        aria-pressed={isSelected}
                                        aria-label={`${track.name} audio clip, ${name}, ${handlers.describe(clip)}${clip.gainDb ? `, ${clip.gainDb} dB` : ''}`}
                                        className={`group absolute top-[3px] bottom-[3px] rounded-[4px] border overflow-hidden select-none touch-none cursor-grab active:cursor-grabbing focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 ${isSelected ? 'ring-1 ring-white/70' : ''}`}
                                        style={{
                                            left: clip.startStep * pxPerStep,
                                            width,
                                            background: missing
                                                ? 'repeating-linear-gradient(135deg, rgba(239,68,68,0.25) 0 4px, transparent 4px 8px)'
                                                : `linear-gradient(180deg, ${AUDIO_LANE_COLOR}2e, ${AUDIO_LANE_COLOR}12)`,
                                            borderColor: isSelected ? '#fff' : `${AUDIO_LANE_COLOR}aa`,
                                        }}
                                        onPointerDown={(e) => handlers.onPointerDown(e, clip)}
                                        onPointerMove={handlers.onPointerMove}
                                        onPointerUp={handlers.onPointerUp}
                                        onPointerCancel={handlers.onPointerCancel}
                                        onDoubleClick={(e) => e.stopPropagation()}
                                        onKeyDown={(e) => handlers.onKeyDown(e, clip)}
                                        onFocus={() => handlers.onFocus(clip.id)}
                                    >
                                        <span className="absolute left-1.5 top-0.5 max-w-[calc(100%-12px)] truncate rounded-sm bg-black/45 px-1 font-mono text-[10px] font-bold leading-[13px] text-white/90 pointer-events-none">
                                            ♪ {name}{clip.gainDb ? ` ${clip.gainDb > 0 ? '+' : ''}${clip.gainDb} dB` : ''}
                                            {clip.takes && clip.takes.length > 1 ? ` · ${clip.takes.length} takes` : ''}
                                            {ref && <AwayNote mediaId={clip.mediaId} />}
                                        </span>
                                        <span className="absolute inset-y-0 left-0 w-[6px] cursor-ew-resize" aria-hidden="true" />
                                        <span className="absolute inset-y-0 right-0 w-[6px] cursor-ew-resize bg-white/10" aria-hidden="true" />
                                        {handles && (
                                            <>
                                                <span data-handle="fadeIn" aria-hidden="true" title="Fade in" className={`${HANDLE} ${shown} w-2 h-2 cursor-ew-resize`} style={{ left: fadeInX }} />
                                                <span data-handle="gain" aria-hidden="true" title="Clip gain (drag up / down)" className={`${HANDLE} ${shown} w-3 h-1.5 cursor-ns-resize`} style={{ left: width / 2 - 6 }} />
                                                <span data-handle="fadeOut" aria-hidden="true" title="Fade out" className={`${HANDLE} ${shown} w-2 h-2 cursor-ew-resize`} style={{ left: fadeOutX }} />
                                            </>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                    {open && (
                        <TakeLanes track={track} clips={clips} rowHeight={rowHeight} headerWidth={headerWidth} laneWidth={laneWidth}
                            pxPerStep={pxPerStep} snap={snap} range={range} onEdit={onEdit} />
                    )}
                    </React.Fragment>
                );
            })}
            {tracks.length < MAX_AUDIO_TRACKS && (
                <div className="flex border-b border-gray-900" style={{ height: rowHeight }}>
                    <div className="sticky left-0 z-10 shrink-0 flex items-center px-2 bg-[#0b0d10] border-r border-gray-800 font-mono text-[9px] text-gray-500" style={{ width: headerWidth }}>
                        + AUDIO
                    </div>
                    <div
                        className="relative flex items-center pl-3 font-mono text-[10px] text-gray-500 border border-dashed border-gray-800"
                        data-audio-drop="new"
                        style={{ width: laneWidth }}
                    >
                        {importing ? 'Importing…' : 'Drop a WAV, FLAC, MP3, Ogg or AAC file here (or on any lane) to add an audio track'}
                    </div>
                </div>
            )}
        </>
    );
});

export interface AudioClipInspectorProps {
    clip: AudioClip;
    track: AudioTrack | null;
    media: MediaRef | null;
    position: string;
    onClipPatch: (patch: Partial<Pick<AudioClip, 'gainDb' | 'lengthSteps' | 'fadeInFrames' | 'fadeOutFrames' | 'offsetFrames'>>) => void;
    onTrackStrip: (id: AudioTrackKey, patch: Partial<Pick<AudioTrack, 'gainDb' | 'pan'>>) => void;
    onSplit: () => void;
    onDelete: () => void;
    buttonClass: string;
}

function numberField(value: string, min: number, max: number, onValue: (n: number) => void): number | null {
    const n = Number(value);
    if (!Number.isFinite(n) || value.trim() === '') return null;
    const clamped = Math.min(max, Math.max(min, n));
    onValue(clamped);
    return clamped;
}

/** Frames as milliseconds at `rate`, to 0.1 ms. */
function framesToMs(frames: number, rate: number): number {
    return Math.round((frames / rate) * 10000) / 10;
}

function msToFrames(ms: number, rate: number): number {
    return Math.max(0, Math.round((ms / 1000) * rate));
}

export const AudioClipInspector = memo(function AudioClipInspector({
    clip, track, media, position, onClipPatch, onTrackStrip, onSplit, onDelete, buttonClass,
}: AudioClipInspectorProps) {
    const input = 'w-14 bg-zinc-900 border border-zinc-700 rounded px-1 py-0.5 text-cyan-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';
    const seconds = media ? (media.frames / media.sampleRate).toFixed(1) : null;
    // Fades and slip are in source frames; without the media's rate they cannot be shown in time.
    const msField = (id: string, label: string, frames: number, max: number, onFrames: (frames: number) => void) => media && (
        <label htmlFor={id} className="flex items-center gap-1">
            {label}
            <input id={id} type="number" step={1} min={0} max={framesToMs(max, media.sampleRate)} value={framesToMs(frames, media.sampleRate)}
                onChange={(e) => numberField(e.target.value, 0, framesToMs(max, media.sampleRate), (ms) => onFrames(Math.min(max, msToFrames(ms, media.sampleRate))))}
                className={input} />
            ms
        </label>
    );
    return (
        <>
            <span className="font-bold text-gray-200">{track?.name ?? clip.track} @ {position}</span>
            <span className={media ? 'text-gray-300' : 'text-red-400'} title={clip.mediaId}>
                {media ? `${media.name} · ${seconds} s · ${media.sampleRate / 1000} kHz · ${media.channels === 1 ? 'mono' : 'stereo'}` : 'media missing from this browser'}
            </span>
            <label htmlFor="arr-audio-gain" className="flex items-center gap-1">
                CLIP
                <input id="arr-audio-gain" type="number" step={0.5} min={AUDIO_CLIP_GAIN_DB_RANGE[0]} max={AUDIO_CLIP_GAIN_DB_RANGE[1]} value={clip.gainDb}
                    onChange={(e) => numberField(e.target.value, AUDIO_CLIP_GAIN_DB_RANGE[0], AUDIO_CLIP_GAIN_DB_RANGE[1], (gainDb) => onClipPatch({ gainDb }))} className={input} />
                dB
            </label>
            <label htmlFor="arr-audio-length" className="flex items-center gap-1">
                LENGTH
                <input id="arr-audio-length" type="number" min={1} value={clip.lengthSteps}
                    onChange={(e) => numberField(e.target.value, 1, 1 << 20, (n) => onClipPatch({ lengthSteps: Math.round(n) }))} className={input} />
                steps
            </label>
            {msField('arr-audio-fade-in', 'FADE IN', clip.fadeInFrames ?? 0, media?.frames ?? 0, (fadeInFrames) => onClipPatch({ fadeInFrames }))}
            {msField('arr-audio-fade-out', 'FADE OUT', clip.fadeOutFrames ?? 0, media?.frames ?? 0, (fadeOutFrames) => onClipPatch({ fadeOutFrames }))}
            {msField('arr-audio-slip', 'SLIP', clip.offsetFrames, media?.frames ?? 0, (offsetFrames) => onClipPatch({ offsetFrames }))}
            {track && (
                <>
                    <label htmlFor="arr-audio-fader" className="flex items-center gap-1">
                        TRACK
                        <input id="arr-audio-fader" type="number" step={0.5} min={AUDIO_TRACK_GAIN_DB_RANGE[0]} max={AUDIO_TRACK_GAIN_DB_RANGE[1]} value={track.gainDb}
                            onChange={(e) => numberField(e.target.value, AUDIO_TRACK_GAIN_DB_RANGE[0], AUDIO_TRACK_GAIN_DB_RANGE[1], (gainDb) => onTrackStrip(track.id, { gainDb }))} className={input} />
                        dB
                    </label>
                    <label htmlFor="arr-audio-pan" className="flex items-center gap-1">
                        PAN
                        <input id="arr-audio-pan" type="number" step={0.1} min={-1} max={1} value={track.pan}
                            onChange={(e) => numberField(e.target.value, -1, 1, (pan) => onTrackStrip(track.id, { pan }))} className={input} />
                    </label>
                </>
            )}
            <button type="button" onClick={onSplit} title="Split at the playhead, or in the middle (S)" className={`${buttonClass} bg-zinc-800 text-gray-400 border-zinc-700 hover:bg-zinc-700 hover:text-gray-200`}>
                SPLIT
            </button>
            <button type="button" onClick={onDelete} className={`${buttonClass} text-red-400 border-red-900/60 bg-red-950/30 hover:bg-red-900/40`}>
                DELETE
            </button>
        </>
    );
});
