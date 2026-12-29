import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import type { Pattern, SynthParams, KickParams, SnareParams, HatParams, SamplerParams, Bass2Params } from '../types';
import type { TrackKey } from '../constants/appDefaults';
import {
    exportStemsDownload,
    masterNeedsAnnouncement,
    type StemExportOptions,
    type StemExportReport,
    type StemMasterChain,
} from '../utils/stemExport';
import {
    getStoredSampleRatePref,
    resolveExportSampleRate,
    SAMPLE_RATE_PREFS,
    type SampleRatePref,
} from '../utils/audioContextPolicy';
import type { WavBitDepth } from '../utils/audioExport';
import type { RenderSynthEngines } from '../utils/renderAudio';
import type { StemVocalInput } from '../utils/stemExportVocal';
import { resolveSongTimeline } from '../utils/songTimeline';
import {
    OFFLINE_VOCAL_GAP_LABELS,
    describeOfflineVocalSupport,
    formatOfflineVocalWarning,
} from '../audio/offline/vocalOfflineSupport';
import { tempoMapStore } from '../stores/tempoMapStore';
import { transportMixStore } from '../stores/transportMixStore';
import { formatTruePeak } from '../utils/stemMasterGuard';

export interface ExportModalProps {
    isOpen: boolean;
    onClose: () => void;
    onShowToast: (message: string, type?: 'success' | 'error' | 'info') => void;
    songStructure: { [key in TrackKey]: number | null }[];
    /** Linear arrangement (#1342); song-mode export walks its clips. */
    arrangement?: import('../types').Arrangement;
    trackStorage: Record<TrackKey, (import('../types').PartSequence | import('../types').PartSequence[] | null)[]>;
    currentPattern: Pattern;
    tempo: number;
    params: {
        synthA: SynthParams;
        synthB: SynthParams;
        bass2: Bass2Params;
        kick: KickParams;
        snare: SnareParams;
        closedHat: HatParams;
        openHat: HatParams;
        sampler: SamplerParams;
    };
    engines?: RenderSynthEngines;
    sampleBuffers: (AudioBuffer | null)[];
    /** Preferred sample rate from the live AudioContext when available. */
    preferredSampleRate?: number;
    /** Live HARM state; harmony layers cannot be bounced yet. */
    harmonizerActive?: boolean;
    /** Alignments + tuning for stretch banks, rendered through the offline Rubber Band host. */
    vocal?: StemVocalInput;
}

/** `confirm`: rendered, not yet downloaded — the user is reading what the master is. */
type ExportPhase = 'idle' | 'exporting' | 'confirm' | 'done' | 'cancelled' | 'error';

/** Success toast: what the ZIP actually contains. */
function describeExport(report: StemExportReport | null): string {
    if (!report) return 'Stem ZIP downloaded';
    const master = report.routing === 'live-patch' ? 'live-patch master' : 'dry master';
    const shape = report.master.channels === 1 ? 'mono' : 'stereo';
    const peak = formatTruePeak(report.master.encoded.truePeakDbtp);
    return `Stem ZIP downloaded · ${report.sampleRate} Hz · ${master} · ${shape} · ${peak}`;
}

/** Follow-up toast for anything the bounce could not honour. */
function describeExportWarning(report: StemExportReport | null): string | null {
    if (!report) return null;
    const vocal = formatOfflineVocalWarning(report.vocalOffline);
    const master = describeMasterWarning(report) ?? describeUnlimitedWarning(report);
    const lanes = describeAutomationWarning(report);
    const voices = describeVoiceWarning(report);
    return [vocal, master, lanes, voices].filter(Boolean).join(' ') || null;
}

const PART_303_LABELS = { partA: 'SYNTH A', partB: 'SYNTH B', bass2: 'BASS 2' } as const;

/** A 303 part that did not sound through the voice it selected: said here, with the reason in metadata.json. */
function describeVoiceWarning(report: StemExportReport): string | null {
    const degraded = report.voices303?.filter((part) => part.degraded) ?? [];
    if (degraded.length === 0) return null;
    const parts = degraded.map((part) => {
        const label = `${PART_303_LABELS[part.track]} (${part.voice})`;
        return part.route === 'generic-synth' ? `${label} used the generic synth` : `${label} rendered as ${part.renderedBy}`;
    });
    return `${degraded.length} 303 part${degraded.length === 1 ? ' was' : 's were'} not rendered through the selected voice: `
        + `${parts.join(', ')} — see metadata.json.`;
}

function describeAutomationWarning(report: StemExportReport): string | null {
    const skipped = report.automation?.notRendered ?? [];
    if (skipped.length === 0) return null;
    return `${skipped.length} automation lane${skipped.length === 1 ? '' : 's'} could not be rendered `
        + `(${skipped.map((skip) => skip.lane).join(', ')}) — see metadata.json.`;
}

/** A deliberate unlimited master that is hot enough to clip in the file. */
function describeUnlimitedWarning(report: StemExportReport): string | null {
    const { ceilingDbtp, encoded } = report.master;
    if (ceilingDbtp !== null || encoded.clippedSamples === 0) return null;
    return `The unlimited dry master peaks at ${formatTruePeak(encoded.truePeakDbtp)}; `
        + `${encoded.clippedSamples.toLocaleString('en-US')} samples are clipped in master.wav.`;
}

function describeMasterWarning(report: StemExportReport): string | null {
    // A dry fallback was announced before the download; it is not repeated after.
    if (report.routing === 'dry-exclusive-fallback') return null;

    const bypassed = report.offlineGraph?.slots.filter((slot) => slot.status === 'bypassed') ?? [];
    if (bypassed.length === 0) return null;
    const names = bypassed.map((slot) => slot.packageId ?? slot.nodeId).join(', ');
    return `${bypassed.length} WAM2 insert${bypassed.length === 1 ? '' : 's'} cannot render offline and `
        + `${bypassed.length === 1 ? 'was' : 'were'} bypassed in the master bounce: ${names}`;
}

export const ExportModal = React.memo(function ExportModal({
    isOpen,
    onClose,
    onShowToast,
    songStructure,
    arrangement,
    trackStorage,
    currentPattern,
    tempo,
    params,
    engines,
    sampleBuffers,
    preferredSampleRate,
    harmonizerActive = false,
    vocal,
}: ExportModalProps) {
    const [phase, setPhase] = useState<ExportPhase>('idle');
    const [progress, setProgress] = useState(0);
    const [statusLabel, setStatusLabel] = useState('');
    const [useSongMode, setUseSongMode] = useState(true);
    // The export follows the same sample-rate policy the live context does
    // (#1136 / #1233): `native` means "whatever the running engine came up
    // with", not a second, silently different rate.
    const [sampleRatePref, setSampleRatePref] = useState<SampleRatePref>(() =>
        getStoredSampleRatePref(),
    );
    const [bitDepth, setBitDepth] = useState<WavBitDepth>(16);
    const [masterChain, setMasterChain] = useState<StemMasterChain>('live-patch');
    const sampleRate = resolveExportSampleRate(sampleRatePref, preferredSampleRate);
    const abortRef = useRef<AbortController | null>(null);
    // The master announcement waiting on the user (see `beforeDownload`).
    const [announcement, setAnnouncement] = useState<StemExportReport | null>(null);
    const answerRef = useRef<((proceed: boolean) => void) | null>(null);
    const modalRef = useFocusTrap(isOpen, onClose);

    // Sampler banks the bounce cannot render as heard (live vocal chain only).
    const vocalOffline = useMemo(() => {
        if (!isOpen) return [];
        const meter = transportMixStore.meterRef.current;
        const timeline = resolveSongTimeline(songStructure, trackStorage, currentPattern, useSongMode, meter, arrangement);
        return describeOfflineVocalSupport({
            sampler: params.sampler,
            sequences: timeline.sequences.sampler,
            harmonizerActive,
        });
    }, [isOpen, songStructure, arrangement, trackStorage, currentPattern, useSongMode, params.sampler, harmonizerActive]);

    const answerAnnouncement = useCallback((proceed: boolean) => {
        const answer = answerRef.current;
        answerRef.current = null;
        setAnnouncement(null);
        if (proceed) {
            setPhase('exporting');
            setStatusLabel('Creating ZIP…');
        }
        answer?.(proceed);
    }, []);

    useEffect(() => {
        if (!isOpen) {
            answerRef.current?.(false);
            answerRef.current = null;
            setAnnouncement(null);
            abortRef.current?.abort();
            abortRef.current = null;
            setPhase('idle');
            setProgress(0);
            setStatusLabel('');
        }
    }, [isOpen]);

    const handleCancel = useCallback(() => {
        answerRef.current?.(false);
        answerRef.current = null;
        setAnnouncement(null);
        abortRef.current?.abort();
        abortRef.current = null;
        setPhase('cancelled');
        setStatusLabel('Export cancelled');
    }, []);

    const handleExport = useCallback(async () => {
        if (phase === 'exporting') return;

        const controller = new AbortController();
        abortRef.current = controller;
        setPhase('exporting');
        setProgress(0);
        setStatusLabel('Starting export…');

        let report: StemExportReport | null = null;

        const options: StemExportOptions = {
            onReport: (value) => {
                report = value;
            },
            sampleRatePref,
            liveSampleRate: preferredSampleRate ?? null,
            bitDepth,
            useSongMode,
            masterChain,
            // A dry fallback is shown with its measured true peak before the
            // ZIP is handed to the browser, and downloads only if accepted.
            beforeDownload: (rendered) => {
                if (!masterNeedsAnnouncement(rendered)) return true;
                return new Promise<boolean>((resolve) => {
                    answerRef.current = resolve;
                    setAnnouncement(rendered);
                    setPhase('confirm');
                });
            },
            signal: controller.signal,
            onProgress: (pct, label) => {
                setProgress(pct);
                setStatusLabel(label);
            },
        };

        try {
            await exportStemsDownload(
                {
                    songStructure,
                    arrangement,
                    trackStorage,
                    currentPattern,
                    tempo,
                    tempoMap: tempoMapStore.ref.current ?? undefined,
                    timeSignature: transportMixStore.meterRef.current.timeSignature,
                    params,
                    engines,
                    sampleBuffers,
                    harmonizerActive,
                    vocal,
                    stepCount: transportMixStore.meterRef.current.stepCount,
                    trackLengths: transportMixStore.meterRef.current.trackLengths,
                },
                options,
            );

            if (controller.signal.aborted) return;

            setPhase('done');
            setProgress(1);
            setStatusLabel('Export complete');
            onShowToast(describeExport(report), 'success');

            // A bounce that had to drop an insert, or fall back to the dry sum,
            // says so rather than leaving it to be noticed inside the ZIP.
            const warning = describeExportWarning(report);
            if (warning) onShowToast(warning, 'info');
            onClose();
        } catch (err) {
            if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
                setPhase('cancelled');
                setStatusLabel('Export cancelled');
                return;
            }
            console.error('Stem export failed:', err);
            setPhase('error');
            setStatusLabel(err instanceof Error ? err.message : 'Export failed');
            onShowToast('Stem export failed', 'error');
        } finally {
            abortRef.current = null;
        }
    }, [
        phase,
        sampleRatePref,
        preferredSampleRate,
        masterChain,
        bitDepth,
        useSongMode,
        songStructure,
        arrangement,
        trackStorage,
        currentPattern,
        tempo,
        params,
        engines,
        sampleBuffers,
        harmonizerActive,
        vocal,
        onShowToast,
        onClose,
    ]);

    if (!isOpen) return null;

    const isExporting = phase === 'exporting' || phase === 'confirm';

    return (
        <div
            className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 backdrop-blur-sm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="export-modal-title"
            ref={modalRef}
        >
            <div className="absolute inset-0 z-0" onClick={onClose} aria-hidden="true" />
            <div className="w-full max-w-md mx-4 bg-[#0f1218] border border-cyan-800/40 rounded-xl shadow-2xl overflow-hidden relative z-10">
                <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between">
                    <h2 id="export-modal-title" className="text-sm font-bold text-cyan-300 tracking-wider">
                        EXPORT STEMS
                    </h2>
                    <button
                        type="button"
                        onClick={() => {
                            if (isExporting) return;
                            onClose();
                        }}
                        aria-disabled={isExporting}
                        aria-label="Close export dialog"
                        title={isExporting ? "Cannot close while exporting" : "Close export dialog"}
                        className={`text-gray-400 ${isExporting ? 'opacity-40 cursor-not-allowed' : 'hover:text-white'}`}
                    >
                        <span aria-hidden="true">✕</span>
                    </button>
                </div>

                <div className="px-5 py-4 space-y-4">
                    <p className="text-xs text-gray-400">
                        Dry per-track WAVs (partA, partB, bass2, drums, 8 sampler banks, master) packaged as a ZIP.
                        {masterChain === 'live-patch'
                            ? ' Master is the dry sum bounced through the live patch bay (master FX + loudness stage) and held to −1 dBTP.'
                            : ' Master is the sum of dry stems without master FX.'}
                    </p>
                    {masterChain !== 'live-patch' && (
                        <p role="note" className="text-[10px] text-amber-400/90">
                            Unlimited master: no limiter and no ceiling, so a mix hotter than full scale is clipped
                            in the WAV. Turn the bounce back on for a master that holds −1 dBTP.
                        </p>
                    )}

                    <label htmlFor="export-use-song-mode" className="flex items-center gap-2 text-xs text-gray-300">
                        <input
                            id="export-use-song-mode"
                            type="checkbox"
                            checked={useSongMode}
                            onChange={(e) => setUseSongMode(e.target.checked)}
                            disabled={isExporting}
                            className="accent-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded-sm"
                        />
                        Use song arrangement (uncheck for current pattern only)
                    </label>

                    <div className="grid grid-cols-2 gap-3">
                        <label className="text-xs text-gray-400" htmlFor="export-sample-rate">
                            Sample rate
                            <select
                                id="export-sample-rate"
                                value={String(sampleRatePref)}
                                onChange={(e) =>
                                    setSampleRatePref(
                                        e.target.value === 'native'
                                            ? 'native'
                                            : (Number(e.target.value) as SampleRatePref),
                                    )
                                }
                                disabled={isExporting}
                                className="mt-1 w-full bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-gray-200 text-xs"
                            >
                                {SAMPLE_RATE_PREFS.map((pref) => (
                                    <option key={String(pref)} value={String(pref)}>
                                        {pref === 'native'
                                            ? `Match live (${sampleRate} Hz)`
                                            : pref === 44100
                                              ? '44.1 kHz'
                                              : '48 kHz'}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label className="text-xs text-gray-400" htmlFor="export-bit-depth">
                            Bit depth
                            <select
                                id="export-bit-depth"
                                value={bitDepth}
                                onChange={(e) => setBitDepth(Number(e.target.value) as WavBitDepth)}
                                disabled={isExporting}
                                className="mt-1 w-full bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-gray-200 text-xs"
                            >
                                <option value={16}>16-bit</option>
                                <option value={24}>24-bit</option>
                            </select>
                        </label>
                    </div>

                    <label htmlFor="export-bounce-master" className="flex items-center gap-2 text-xs text-gray-300">
                        <input
                            id="export-bounce-master"
                            type="checkbox"
                            checked={masterChain === 'live-patch'}
                            onChange={(e) =>
                                setMasterChain(e.target.checked ? 'live-patch' : 'dry-exclusive')
                            }
                            disabled={isExporting}
                            className="accent-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 rounded-sm"
                        />
                        Bounce master through the live patch (what you hear)
                    </label>

                    {preferredSampleRate && preferredSampleRate !== sampleRate && (
                        <p className="text-[10px] text-amber-400/90">
                            Live AudioContext is {preferredSampleRate} Hz — exporting at {sampleRate} Hz
                            resamples. Pick “Match live” to bounce at the monitored rate.
                        </p>
                    )}

                    {vocalOffline.length > 0 && (
                        <div
                            role="note"
                            aria-label="Not in the sampler bounce"
                            className="rounded-md border border-amber-700/50 bg-amber-950/30 px-3 py-2 space-y-1"
                        >
                            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                                Not in the sampler bounce
                            </p>
                            <p className="text-[10px] text-amber-200/80">
                                Stretch banks render through Rubber Band offline. These live layers are not in the bounce:
                            </p>
                            <ul className="flex flex-wrap gap-1">
                                {vocalOffline.map((r) => (
                                    <li
                                        key={r.bank}
                                        className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-900/40 border border-amber-700/40 text-amber-200"
                                    >
                                        Bank {r.bank + 1}: {r.gaps.map((g) => OFFLINE_VOCAL_GAP_LABELS[g]).join(' · ')}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {announcement && (
                        <div
                            role="alert"
                            aria-label="Master stem is a dry fallback"
                            className="rounded-md border border-amber-700/60 bg-amber-950/40 px-3 py-2 space-y-1.5"
                        >
                            <p className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                                Master is the dry sum, not the live patch
                            </p>
                            <p className="text-[11px] text-amber-100/90">{announcement.routingNote}</p>
                            <dl className="grid grid-cols-2 gap-x-3 text-[10px] font-mono text-amber-200/90">
                                <dt>Dry sum true peak</dt>
                                <dd>{formatTruePeak(announcement.master.incoming.truePeakDbtp)}</dd>
                                <dt>master.wav true peak</dt>
                                <dd>{formatTruePeak(announcement.master.encoded.truePeakDbtp)}</dd>
                                <dt>master.wav channels</dt>
                                <dd>{announcement.master.channels === 1 ? 'mono' : 'stereo'}</dd>
                            </dl>
                        </div>
                    )}

                    {(isExporting || phase === 'cancelled' || phase === 'error') && !announcement && (
                        <div className="space-y-2">
                            <div className="h-2 bg-gray-800 rounded-full overflow-hidden">
                                <div
                                    className="h-full bg-gradient-to-r from-cyan-600 to-cyan-400 transition-all duration-200"
                                    style={{ width: `${Math.round(progress * 100)}%` }}
                                />
                            </div>
                            <p className="text-[10px] text-gray-400 font-mono" aria-live="polite">
                                {statusLabel || 'Preparing…'}
                            </p>
                        </div>
                    )}
                </div>

                <div className="px-5 py-4 border-t border-gray-800 flex justify-end gap-2">
                    {phase === 'confirm' ? (
                        <>
                            <button
                                type="button"
                                onClick={() => answerAnnouncement(false)}
                                className="px-4 py-2 text-xs font-bold rounded-lg border border-red-700/50 text-red-300 hover:bg-red-900/30"
                            >
                                Don’t download
                            </button>
                            <button
                                type="button"
                                onClick={() => answerAnnouncement(true)}
                                className="px-4 py-2 text-xs font-bold rounded-lg bg-gradient-to-r from-amber-900/60 to-amber-800/60 text-amber-200 border border-amber-700/50 hover:from-amber-800/80 hover:to-amber-700/80"
                            >
                                Download with dry master
                            </button>
                        </>
                    ) : isExporting ? (
                        <button
                            type="button"
                            onClick={handleCancel}
                            className="px-4 py-2 text-xs font-bold rounded-lg border border-red-700/50 text-red-300 hover:bg-red-900/30"
                        >
                            Cancel
                        </button>
                    ) : (
                        <>
                            <button
                                type="button"
                                onClick={onClose}
                                className="px-4 py-2 text-xs font-bold rounded-lg border border-gray-700 text-gray-400 hover:text-white"
                            >
                                Close
                            </button>
                            <button
                                type="button"
                                onClick={() => void handleExport()}
                                className="px-4 py-2 text-xs font-bold rounded-lg bg-gradient-to-r from-cyan-900/60 to-cyan-800/60 text-cyan-300 border border-cyan-700/50 hover:from-cyan-800/80 hover:to-cyan-700/80"
                            >
                                Download ZIP
                            </button>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
});

export default ExportModal;
