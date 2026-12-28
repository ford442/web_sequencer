/** Unified automation lanes for one step: sampler voice params, the 303 / synth scheduler, and the knobs' live values. */

import type { SamplerBankParams, UnifiedAutomationLane } from '../../types';
import type { AutomationScheduler } from '../../audio/automation/AutomationScheduler';
import type { LockPart } from '../../audio/automation/lockLanes';
import { isLaneActive, laneReadStep } from '../../audio/automation/laneResolver';
import { isMixLaneParam } from '../../audio/mixer/mixParams';
import { automationStore } from '../../stores/automationStore';
import type { UseStepHandlerOptions } from './options';
import type { StepContext } from './stepContext';

// Module-level scratch buffers for single-threaded main-thread use to avoid GC on hot path
const _liveValuesKeys: string[] = [];
const _liveValuesScratch: Record<string, number> = {};
const _continuousSamplerParams = new Set([
    'formantShift', 'vibratoRate', 'rootNote', 'coarseTune', 'fineTune',
    'pitchAttack', 'pitchDecay', 'vibratoDepth', 'tremoloDepth', 'breathAmount', 'characterMorph'
]);
const _schedulerLanesScratch: UnifiedAutomationLane[] = [];

export function playAutomation(
    ctx: StepContext,
    { automationScheduler, activeSamplerBank, onParamChange, lockParts }: {
        automationScheduler: AutomationScheduler | null;
        activeSamplerBank: number;
        onParamChange: UseStepHandlerOptions['onParamChange'];
        /** The synth parts' patches, and their parameter locks on this step. */
        lockParts: readonly LockPart[];
    },
): void {
    const { audioEngine, step, time, stepTime, laneSongStep, clipLayer } = ctx;

    // === UNIFIED AUTOMATION PLAYBACK (builds on Issue #652 store) ===
    // Apply recorded/imported RBS/AI automation lanes with interpolation.
    // High-priority: Voice Designer params (formantShift, drive, attack, decay) via ramping path.
    // This enables full expressive RBS song playback with parameter movement.
    const autoState = automationStore.getState();
    const playbackEnabled = autoState.playbackEnabled;
    // Locks are part of the pattern: they play with automation playback off, too.
    if (!playbackEnabled) automationScheduler?.scheduleStep([], lockParts, step, stepTime, time, laneSongStep);
    if (playbackEnabled) {
        const automationPatternIndex = ctx.lanePatternIndex;
        const lanes = clipLayer ?? autoState.lanes;
        const rampDuration = Math.max(0.01, stepTime * 0.85);

        // Collect live values for UI display (keyed "target:parameter")
        const liveValues = _liveValuesScratch;
        let hasLiveValues = false;
        // Clear scratch object
        for (let i = 0; i < _liveValuesKeys.length; i++) {
            delete liveValues[_liveValuesKeys[i]];
        }
        _liveValuesKeys.length = 0;

        const schedulerLanes = _schedulerLanesScratch;
        schedulerLanes.length = 0;

        // First pass: collect scheduler lanes and evaluate active non-scheduler lanes without array methods
        for (let i = 0; i < lanes.length; i++) {
            const lane = lanes[i];
            if (!isLaneActive(lane, automationPatternIndex)) continue;

            const isSchedulerTarget = lane.target === 'synthA' || lane.target === 'synthB' || lane.target === 'bass2' || lane.target === 'master'
                || isMixLaneParam(lane.parameter);

            if (automationScheduler && isSchedulerTarget) {
                schedulerLanes.push(lane);
                continue;
            }

            const normVal = automationStore.getValueAtStep(lane, laneReadStep(lane, step, laneSongStep));
            if (normVal === null) continue;

            // Track for UI automation indicators. The first lane with a
            // value wins its parameter (a clip lane ahead of a song lane).
            const cacheKey = `${lane.target}:${lane.parameter}`;
            if (liveValues[cacheKey] !== undefined) continue;
            _liveValuesKeys.push(cacheKey);
            liveValues[cacheKey] = normVal;
            hasLiveValues = true;

            // Denormalize using originalRange if present (from RBS import), else heuristics for voice params
            let realVal = normVal;
            if (lane.originalRange && Array.isArray(lane.originalRange)) {
                const [min, max] = lane.originalRange;
                realVal = min + normVal * (max - min);
            } else if (lane.parameter === 'formantShift') {
                realVal = (normVal - 0.5) * 2.0; // 0-1 -> -1..+1
            } else if (['drive', 'attack', 'decay', 'vibratoDepth', 'tremoloDepth', 'breathAmount', 'characterMorph'].includes(lane.parameter)) {
                realVal = normVal; // assume 0-1 or pass-through
            }

            if (lane.target === 'sampler') {
                if (!_continuousSamplerParams.has(lane.parameter)) continue;

                if (audioEngine.updateSamplerVoiceParams) {
                    // Apply to the currently active sampler bank during playback (MVP; future: bank-specific lanes)
                    try {
                        audioEngine.updateSamplerVoiceParams(activeSamplerBank, lane.parameter, realVal);
                    } catch {
                        // ignore per-param errors
                    }
                } else if (onParamChange) {
                    // Fallback to singing voice path for formant etc if no direct sampler updater
                    try {
                        onParamChange(activeSamplerBank, lane.parameter as keyof SamplerBankParams, realVal, rampDuration);
                    } catch {}
                }
            }
        }

        // --- 303 / synth automation via AudioParam-aligned scheduler ---
        if (automationScheduler) {
            automationScheduler.scheduleStep(schedulerLanes, lockParts, step, stepTime, time, laneSongStep);
            // Collect live values from these lanes for UI indicators.
            for (let i = 0; i < schedulerLanes.length; i++) {
                const lane = schedulerLanes[i];
                const normVal = automationStore.getValueAtStep(lane, laneReadStep(lane, step, laneSongStep));
                if (normVal === null) continue;
                const cacheKey = `${lane.target}:${lane.parameter}`;
                if (liveValues[cacheKey] !== undefined) continue;
                _liveValuesKeys.push(cacheKey);
                liveValues[cacheKey] = normVal;
                hasLiveValues = true;
            }
        }

        // Notify UI with all live values in a single batched update (one re-render per step)
        if (hasLiveValues) {
            automationStore.setLiveValues(liveValues);
        }
    }
}
