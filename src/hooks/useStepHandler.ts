/**
 * The transport tick: works out what each track plays on a step (live pattern,
 * session clips or the linear arrangement), then hands one `StepContext` to the
 * stages in `stepHandler/`, which sound it. Editing steps is not here: see
 * `sequencer/stepEdit/` and `appState/usePatternHandlers.ts`.
 */
import { useCallback, useRef } from 'react';
import type { Pattern } from '../types';
import type { TrackKey } from '../constants/appDefaults';
import { swingPercentToClock } from '../utils/musicTheory';
import { EMPTY_SEQ, EMPTY_SAMPLER_SEQUENCE } from '../constants/appDefaults';
import { TRACK_KEYS } from '../constants';
import { automationStore } from '../stores/automationStore';
import { transportMixStore } from '../stores/transportMixStore';
import { trackStepFor, transportGrid } from '../utils/songMeter';
import { trackMuteSoloStore } from '../stores/trackMuteSoloStore';
import { isE2eMode, setE2eTransportStep, setE2eSessionState } from '../e2e/probe';
import { scheduleAtAudioTime } from '../midi/clock/scheduleAtAudioTime';
import { transportClockController } from '../midi/clock/TransportClockController';
import { TICKS_PER_BAR } from '../importers/rbs/types';
import {
    playbackHealthMonitor,
    PLAYBACK_THRESHOLDS,
} from '../audio/playback/PlaybackHealthMonitor';
import { Open303Manager } from '../engines/Open303Manager';
import { applyTrackParamSlotToEngine } from '../importers/rbs/applyImportedEngineState';
import type { TempoMap } from '../arrangement/tempoMap';
import { tempoMapTiming } from '../arrangement/stepTiming';
import { songClock } from '../midi/clock/songClock';
import { playingTempo } from '../sequencer/playingTempo';
import { songTempoMap } from '../stores/tempoMapStore';
import { followSongTempo } from './stepHandler/followSongTempo';
import { arrangementEnd } from '../arrangement/model';
import { nextSongStep, songStepOfRun, songWrapAt } from '../arrangement/songPosition';
import { isTimelineRecording, timelineTap } from '../stores/timelineRecordStore';
import { createArrangementFrame, layerClipLanes, resolveArrangementFrame, type ArrangementFrame } from '../arrangement/playback';
import { arrangementPlayhead } from '../arrangement/playhead';
import { transportPlayhead } from '../sequencer/transportPlayhead';
import { liveProject } from '../collab/liveProject';
import { audioClips } from '../audio/audioTracks/audioClips';
import { metronome } from '../audio/metronome/metronome';
import type { UseStepHandlerOptions } from './stepHandler/options';
import { resolveStepLocks } from './stepHandler/stepLocks';
import { lockedPatch } from '../sequencer/paramLocks/knobScale';
import { motionRecorder } from '../sequencer/paramLocks/motionRecorder';
import type { StepContext } from './stepHandler/stepContext';
import { beginModulation, RunSeconds } from './stepHandler/stepModulation';
import { triggerSynths } from './stepHandler/triggerSynths';
import { triggerDrums } from './stepHandler/triggerDrums';
import { triggerSampler } from './stepHandler/triggerSampler';
import { playAutomation } from './stepHandler/playAutomation';
import { midiBeginStep, midiLaneCcs } from './stepHandler/midiSink';
import { midiNoteOut } from '../midi/noteOut';
import { samplerBanksStore } from '../stores/samplerBanksStore';

export type { UseStepHandlerOptions } from './stepHandler/options';

export const useStepHandler = ({
    audioEngine,
    tempo,
    onParamChange,
    currentStepRef,
    sequencerRef,
    patternRef,
    lastFreqRef,
    lastSamplerMidiRef,
    lastSamplerFormantRef,
    synthARef,
    synthBRef,
    bass2Ref,
    kickRef,
    snareRef,
    closedHatRef,
    openHatRef,
    currentScaleRef,
    samplerRef,
    samplerVoiceParamsRef,
    activeSamplerBankRef,
    isSongModeActiveRef,
    arrangementRef,
    songMeasureRef,
    isFirstStepRef,
    trackStorageRef,
    setCurrentSongMeasure,
    automationSchedulerRef,
    trakEventsRef,
    rbsArrangementExtrasRef,
    setSynthA,
    setSynthB,
    setBass2,
    sessionEngineRef,
    sessionClockRef,
    setIsSongModeActive,
    onSessionTick,
}: UseStepHandlerOptions) => {
    /** Tracks whose last step had a lock (`held`), and those one starts or ends on now. */
    const lockEdgesRef = useRef<{ held: Partial<Record<TrackKey, boolean>>; edges: Partial<Record<TrackKey, boolean>> }>({ held: {}, edges: {} });
    const runSecondsRef = useRef(new RunSeconds());
    const lastHandledStepRef = useRef({ step: -1, audioTime: 0 });
    const lastTrakBarRef = useRef(-1);
    // Linear player position: song step last played, and the clock's absStep then.
    const songPosRef = useRef(0);
    const songPosAbsRef = useRef(-1);
    const arrangementFrameRef = useRef<ArrangementFrame>(createArrangementFrame());
    const lastParamSlotsRef = useRef<{ partA: number | null; partB: number | null; bass2: number | null }>({
        partA: null, partB: null, bass2: null,
    });
    // Tracks the previous mute/solo audibility so a track that has just been
    // silenced flushes its voices exactly once instead of every step.
    const prevAudibleRef = useRef<Record<TrackKey, boolean>>({
        partA: true, partB: true, bass2: true, kick: true,
        snare: true, closedHat: true, openHat: true, sampler: true,
    });

    const onStep = useCallback((step: number, audioTime?: number, absStepArg?: number) => {
        // Steps since PLAY (never wraps); per-track loops run off this. Callers
        // without a clock (tests, legacy) get the wrapped step.
        const absStep = absStepArg ?? step;
        const meter = transportMixStore.meterRef.current;
        const e2e = isE2eMode();

        // Pattern index lanes are scoped to — read when needed, after the song
        // measure below has advanced for this step.
        const lanePatternIndex = () => (isSongModeActiveRef.current ? songMeasureRef.current % 8 : 0);

        // The clock posts each step STEP_LOOKAHEAD_MS before it sounds (#1344
        // P5) so its notes reach the voice worklets ahead of their frame. What
        // the user sees — playhead, the step edits record into — waits for the
        // step's own time.
        const atStepTime = (fn: () => void) => {
            if (audioEngine && audioTime !== undefined) scheduleAtAudioTime(audioEngine.context, audioTime, fn);
            else fn();
        };

        // Fallback for CI environments missing an audio sink (headless Firefox),
        // where AudioContext remains permanently suspended and scheduleAtAudioTime hangs.
        // Update the probe immediately to unblock E2E playback polling.
        if (e2e && audioEngine?.context.state !== 'running') {
            setE2eTransportStep(step);
        }

        atStepTime(() => {
            currentStepRef.current = step;
            automationStore.setPlaybackStep(step);
            if (e2e) setE2eTransportStep(step);
            if (sequencerRef.current) {
                // Rows with their own loop length light their own step.
                if (Object.keys(meter.trackLengths).length > 0) {
                    const loopsAnchored = isSongModeActiveRef.current && !sessionEngineRef?.current?.hasPlaying();
                    sequencerRef.current.setHighlight(step, (key: TrackKey) => trackStepFor(meter, key, step, absStep, loopsAnchored));
                } else {
                    sequencerRef.current.setHighlight(step);
                }
            }
        });
        if (!audioEngine) return;

        // Use the sample-accurate audioTime from the AudioWorklet clock when available.
        // This ensures notes are scheduled at the exact moment the step fires on the
        // audio thread, not at the moment the main-thread message is processed (~1-5ms later).
        const time = audioTime ?? audioEngine.context.currentTime;

        const lastHandled = lastHandledStepRef.current;
        if (
            step === lastHandled.step &&
            (time - lastHandled.audioTime) * 1000 < PLAYBACK_THRESHOLDS.stepDuplicateGuardMs
        ) {
            playbackHealthMonitor.recordStepBurst(step);
            return;
        }
        lastHandledStepRef.current = { step, audioTime: time };

        // Mute/solo: a track that has just been silenced releases its voices once.
        // Because a silenced track never triggers, it cannot accumulate notes.
        const prevAudible = prevAudibleRef.current;
        for (let i = 0; i < TRACK_KEYS.length; i++) {
            const key = TRACK_KEYS[i];
            const audible = trackMuteSoloStore.isAudible(key);
            if (prevAudible[key] && !audible) {
                audioEngine.stopTrackNotes?.(key);
                midiNoteOut.releaseTrack(key);
                lastFreqRef.current[key] = 0;
            }
            prevAudible[key] = audible;
        }

        let activePattern = patternRef.current;
        // What each track plays from: MIDI notes are released when it changes (#1798).
        let sessionSlots: Partial<Record<TrackKey, number | null>> | null = null;

        if (sessionClockRef) {
            sessionClockRef.current = { step, audioTime: time, tempo: playingTempo.get() };
        }
        const sessionEngine = sessionEngineRef?.current;
        if (sessionEngine) {
            const tick = sessionEngine.tick({
                step,
                audioTime: time,
                tempo: playingTempo.get(),
                ...transportGrid(meter),
                swing: swingPercentToClock(meter.swing),
                isPlaying: true,
                songModeActive: isSongModeActiveRef.current,
            });
            if (tick.preemptSongMode) setIsSongModeActive?.(false);
            for (const track of tick.flushTracks) {
                audioEngine.stopTrackNotes?.(track);
                midiNoteOut.releaseTrack(track, time);
                lastFreqRef.current[track] = 0;
            }
            const slots = sessionEngine.playingSlots();
            if (onSessionTick) atStepTime(() => onSessionTick(slots));
            if (e2e) {
                let pCount = 0;
                for (let i = 0; i < TRACK_KEYS.length; i++) {
                    if (slots[TRACK_KEYS[i]] != null) {
                        pCount++;
                    }
                }
                const sessionState = {
                    playingCount: pCount,
                    lastApplyStep: tick.applied[0]?.step ?? (typeof window !== 'undefined' ? window.__HYPHON_E2E_SESSION__?.lastApplyStep ?? -1 : -1),
                    captureCount: sessionEngine.captureEvents.length,
                };
                atStepTime(() => setE2eSessionState(sessionState));
            }
        }

        // The linear player hands each track its clip-local step (loops
        // re-anchor at each clip); pattern and session playback run free from PLAY.
        let arrangementSteps: ArrangementFrame | null = null;
        // The song's tempo map while it times the steps (#1828); null: every step lasts the same.
        let songMap: TempoMap | null = null;

        // Session clip playback overlays the live pattern (stopped tracks are silent).
        if (sessionEngine?.hasPlaying()) {
            const slots = sessionEngine.playingSlots();
            sessionSlots = slots;
            const getSessionSeq = (key: TrackKey) => {
                const slot = slots[key];
                if (slot === null) return key === 'sampler' ? EMPTY_SAMPLER_SEQUENCE : EMPTY_SEQ;
                const stored = trackStorageRef.current[key][slot];
                return stored ?? (key === 'sampler' ? EMPTY_SAMPLER_SEQUENCE : EMPTY_SEQ);
            };
            activePattern = {
                partA: getSessionSeq('partA'),
                partB: getSessionSeq('partB'),
                bass2: getSessionSeq('bass2'),
                kick: getSessionSeq('kick'),
                snare: getSessionSeq('snare'),
                closedHat: getSessionSeq('closedHat'),
                openHat: getSessionSeq('openHat'),
                sampler: getSessionSeq('sampler'),
            } as Pattern;
        } else if (isSongModeActiveRef.current) {
            // Linear player (#1342): the arrangement says which slot and which
            // step of it each track plays at this song step. One clock — the
            // song position advances one step per worklet step.
            const arrangement = arrangementRef.current;
            const spm = Math.max(1, meter.stepCount);
            const recording = isTimelineRecording();
            let pos: number;
            if (absStep > 0 && absStep === transportClockController.startStep) {
                // Joined a room's run partway (#1597 P5), or began at the loop braces: the song is where the run is.
                isFirstStepRef.current = false;
                lastTrakBarRef.current = -1;
                pos = songStepOfRun(arrangement, absStep, recording);
            } else if (isFirstStepRef.current) {
                isFirstStepRef.current = false;
                lastTrakBarRef.current = -1;
                pos = step;
            } else if (absStepArg === undefined || absStep === songPosAbsRef.current + 1) {
                pos = nextSongStep(songPosRef.current, songWrapAt(arrangement, songPosRef.current, recording));
                // A loop of one bar plays that bar's TRAK events every time.
                if (pos <= songPosRef.current) lastTrakBarRef.current = -1;
            } else {
                // Re-armed mid-play: resume the current measure at the clock's phase.
                pos = (songMeasureRef.current * spm + step) % arrangementEnd(arrangement);
            }
            songPosRef.current = pos;
            songPosAbsRef.current = absStep;
            songMap = songClock.onSongStep(arrangement, pos, absStep);
            atStepTime(() => arrangementPlayhead.publish(pos));
            audioClips.onSongStep(arrangement, pos, time, absStep, tempo, songWrapAt(arrangement, pos, recording), songMap); // audio clips (#1629)
            timelineTap.onStep?.(pos, time);

            const measure = Math.floor(pos / spm);
            if (measure !== songMeasureRef.current) {
                songMeasureRef.current = measure;
                atStepTime(() => requestAnimationFrame(() => setCurrentSongMeasure(measure)));
            }

            // Schedule sub-step trakEvents for the current bar (RBS imported songs).
            // One song measure is one RBS bar (TICKS_PER_BAR) whether the
            // import kept 16 steps or expanded to 32.
            if (pos % spm === 0 && trakEventsRef?.current?.length && automationSchedulerRef?.current) {
                if (lastTrakBarRef.current !== measure) {
                    lastTrakBarRef.current = measure;
                    const fromTick = measure * TICKS_PER_BAR;
                    automationSchedulerRef.current.scheduleFromTrakEvents(
                        trakEventsRef.current,
                        // Over a bar whose tempo moves, the one tempo that ends it on time.
                        songMap ? (spm * 15) / tempoMapTiming(songMap, pos).at(spm) : tempo,
                        time,
                        fromTick,
                        fromTick + TICKS_PER_BAR,
                    );
                }
            }

            const frame = resolveArrangementFrame(arrangementFrameRef.current, arrangement, pos, meter);
            arrangementSteps = frame;
            const getSeq = (key: TrackKey) => {
                const slot = frame[key].slot;
                const stored = slot === null ? null : trackStorageRef.current[key][slot];
                return stored ?? (key === 'sampler' ? EMPTY_SAMPLER_SEQUENCE : EMPTY_SEQ);
            };
            activePattern = {
                partA: getSeq('partA'),
                partB: getSeq('partB'),
                bass2: getSeq('bass2'),
                kick: getSeq('kick'),
                snare: getSeq('snare'),
                closedHat: getSeq('closedHat'),
                openHat: getSeq('openHat'),
                sampler: getSeq('sampler'),
            } as Pattern;

            const storage = rbsArrangementExtrasRef?.current?.trackParamStorage;
            if (storage) {
                const open303 = audioEngine.open303Engine instanceof Open303Manager
                    ? audioEngine.open303Engine
                    : null;
                const last = lastParamSlotsRef.current;
                const recall = (track: 'partA' | 'partB' | 'bass2', slot: number | null) => {
                    if (slot === null || slot === last[track]) return;
                    last[track] = slot;
                    const applied = applyTrackParamSlotToEngine(
                        storage,
                        track,
                        slot,
                        open303,
                        {
                            synthA: synthARef.current,
                            synthB: synthBRef.current,
                            bass2: bass2Ref.current,
                        },
                    );
                    // The transport's own write, not an edit: never an undo step.
                    liveProject.edit('playback', () => {
                        if (applied.synthA) { synthARef.current = applied.synthA; setSynthA?.(applied.synthA); }
                        if (applied.synthB) { synthBRef.current = applied.synthB; setSynthB?.(applied.synthB); }
                        if (applied.bass2) { bass2Ref.current = applied.bass2; setBass2?.(applied.bass2); }
                    });
                };
                recall('partA', frame.partA.slot);
                recall('partB', frame.partB.slot);
                recall('bass2', frame.bass2.slot);
            }
        }

        // Off the linear player (pattern / session): the timeline playhead hides, audio clips stop.
        if (!arrangementSteps && arrangementPlayhead.get() >= 0) atStepTime(() => arrangementPlayhead.publish(-1));
        if (!arrangementSteps) audioClips.offSong(time);
        const songTiming = songMap ? tempoMapTiming(songMap, songPosRef.current) : undefined;
        followSongTempo(audioEngine.pcfEffect ?? null, songTiming, absStep, time, tempo);
        const bars = arrangementSteps ? songTempoMap() : null;
        metronome.onStep(arrangementSteps ? songPosRef.current : absStep, absStep, time,
            bars && (songMap || bars.hasMeterEvents) ? { gridAt: bars.gridAt, stepSeconds: songTiming?.at(1) } : undefined);

        // Song position song-timeline lanes are read at (linear player only).
        const laneSongStep = arrangementSteps ? songPosRef.current : undefined;
        // Clip-local lanes (#1494): the sounding clips' lanes go ahead of the
        // song lanes, the same layering the offline renders apply.
        const songLanes = automationStore.getState().lanes;
        const layeredLanes = arrangementSteps ? layerClipLanes(songLanes, arrangementRef.current, laneSongStep) : songLanes;
        const clipLayer = layeredLanes !== songLanes ? layeredLanes : null;

        const stepTime = songTiming ? songTiming.at(1) : 60 / tempo / 4;
        // Step each track reads: its own loop when it has a length override.
        // -1 (no clip / past a one-shot clip) reads as a rest.
        const trackStep = (key: TrackKey): number =>
            arrangementSteps ? arrangementSteps[key].step : trackStepFor(meter, key, step, absStep, false);

        // Per-track playhead for views outside the grid (piano roll). Captured
        // now: the arrangement frame is reused on the next tick.
        const playheadSteps = {
            partA: trackStep('partA'), partB: trackStep('partB'), bass2: trackStep('bass2'),
            kick: trackStep('kick'), snare: trackStep('snare'), closedHat: trackStep('closedHat'),
            openHat: trackStep('openHat'), sampler: trackStep('sampler'),
        };
        const run = { absStep, songStep: laneSongStep ?? null, audioTime: time };
        atStepTime(() => transportPlayhead.publish(step, playheadSteps, stepTime, run));

        // Parameter locks: each instrument plays its patch with the step's locks on it.
        activePattern = motionRecorder.advance(activePattern, activeSamplerBankRef.current, trackStep);
        const locks = resolveStepLocks(activePattern, trackStep, meter);
        const lockEdges = lockEdgesRef.current;
        for (let i = 0; i < TRACK_KEYS.length; i++) {
            const key = TRACK_KEYS[i];
            const locked = key === 'sampler' ? locks.sampler.some(Boolean) : locks[key] !== null;
            lockEdges.edges[key] = locked || lockEdges.held[key];
            lockEdges.held[key] = locked;
        }

        const modPos = laneSongStep ?? absStep;
        const modulation = beginModulation({
            scheduler: automationSchedulerRef?.current ?? null, seconds: runSecondsRef.current,
            pos: modPos, absStep, time, stepTime, songTiming, meter, pattern: activePattern, trackStep,
            nominalSeconds: songMap ? tempoMapTiming(songMap).at(modPos) : modPos * stepTime,
            patches: { synthA: synthARef.current, synthB: synthBRef.current, bass2: bass2Ref.current },
        });

        const ctx: StepContext = {
            audioEngine, step, absStep, time, stepTime, songTiming, meter, e2e,
            pattern: activePattern, trackStep, currentScale: currentScaleRef.current,
            lanePatternIndex: lanePatternIndex(), laneSongStep, clipLayer,
            locks, lockEdges: lockEdges.edges, modulation,
            synthA: lockedPatch('synthA', synthARef.current, locks.partA),
            synthB: lockedPatch('synthB', synthBRef.current, locks.partB),
            bass2: lockedPatch('bass2', bass2Ref.current, locks.bass2),
            kick: lockedPatch('kick', kickRef.current, locks.kick),
            snare: lockedPatch('snare', snareRef.current, locks.snare),
            closedHat: lockedPatch('closedHat', closedHatRef.current, locks.closedHat),
            openHat: lockedPatch('openHat', openHatRef.current, locks.openHat),
            sampler: samplerRef.current, samplerVoiceParams: samplerVoiceParamsRef.current,
            lastFreq: lastFreqRef.current, lastSamplerMidi: lastSamplerMidiRef.current, lastSamplerFormant: lastSamplerFormantRef.current,
        };
        midiBeginStep(ctx, (key) => {
            if (sessionSlots) return `session:${sessionSlots[key]}`;
            if (arrangementSteps) return `song:${arrangementSteps[key].slot}`;
            return `live:${samplerBanksStore.getSnapshot().activeTrackSlots[key]}`;
        });
        triggerSynths(ctx);
        triggerDrums(ctx);
        triggerSampler(ctx);
        playAutomation(ctx, {
            automationScheduler: automationSchedulerRef?.current ?? null,
            activeSamplerBank: activeSamplerBankRef.current,
            onParamChange,
            lockParts: [
                { target: 'synthA', patch: synthARef.current, locks: locks.partA },
                { target: 'synthB', patch: synthBRef.current, locks: locks.partB },
                { target: 'bass2', patch: bass2Ref.current, locks: locks.bass2 },
            ],
        });
        midiLaneCcs(ctx);
    }, [audioEngine, tempo, onParamChange, currentScaleRef, automationSchedulerRef, activeSamplerBankRef, bass2Ref, closedHatRef, currentStepRef, isFirstStepRef, isSongModeActiveRef, kickRef, lastFreqRef, lastSamplerFormantRef, lastSamplerMidiRef, onSessionTick, openHatRef, patternRef, rbsArrangementExtrasRef, samplerRef, samplerVoiceParamsRef, sequencerRef, sessionClockRef, sessionEngineRef, setBass2, setCurrentSongMeasure, setIsSongModeActive, setSynthA, setSynthB, snareRef, songMeasureRef, arrangementRef, synthARef, synthBRef, trackStorageRef, trakEventsRef]);

    return { onStep };
};
