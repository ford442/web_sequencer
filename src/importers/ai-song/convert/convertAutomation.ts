/** AI automation lanes → the unified lanes the automation store takes. */

import type { AutomationPoint, AutomationTarget, UnifiedAutomationLane } from '../../../types';
import { laneDispatchGap } from '../../../audio/automation/laneResolver';
import type { TiledAutomationLane } from '../automation';
import type { ResolvedAISongBlock } from '../songBlock';
import type { AIAutomationLane, AIAutomationTarget, AIInterpolationMode, AISongData } from '../types';
import type { ConversionLog } from './conversionLog';

/**
 * Convert AI automation lanes to Hyphon automation format.
 * 
 * Maps per-step automation values to the Hyphon automation system.
 * Each non-null step value creates an automation point.
 * 
 * @param aiSong - The AI song data containing automation lanes
 * @returns Array of KnobAutomation-compatible objects for Hyphon
 * 
 * @example
 * ```typescript
 * const automation = convertAutomation(log, aiSong);
 * // Returns: [{ paramId: 'filterCutoff', trackKey: 'partA', points: [...], isRecording: false }]
 * ```
 */
export function convertAutomation(log: ConversionLog, aiSong: AISongData): Array<{
  paramId: string;
  target: AIAutomationTarget;
  trackKey: string;
  points: AutomationPoint[];
  isRecording: boolean;
  interpolation: AIInterpolationMode;
}> {
  if (!aiSong.automation || aiSong.automation.length === 0) {
    return [];
  }

  const results: ReturnType<typeof convertAutomation> = [];

  for (const lane of aiSong.automation) {
    // Map AI target to Hyphon track key
    const trackKey = mapAutomationTargetToTrackKey(lane.target);
    
    // Convert steps to automation points
    const points: AutomationPoint[] = [];
    
    for (let step = 0; step < lane.steps.length; step++) {
      const value = lane.steps[step];
      if (value !== null) {
        // Convert 0-127 to 0-1 range for Hyphon.
        // AutomationLanePoint.value is normalized to [0, 1] for every lane
        // source; clamp so a lane can never break that invariant.
        points.push({
          step,
          value: Math.max(0, Math.min(1, value / 127))
        });
      }
    }

    // Only add if we have automation points
    if (points.length > 0) {
      results.push({
        paramId: lane.parameter,
        target: lane.target,
        trackKey,
        points,
        isRecording: false,
        interpolation: lane.interpolation || 'step'
      });

      log.mappedParams.push({
        source: `automation.${lane.target}.${lane.parameter}`,
        target: `${trackKey}.${lane.parameter}`,
        value: `${points.length} points`
      });
    }
  }

  return results;
}

/**
 * Build store-ready automation lanes from the AI song.
 *
 * Wraps {@link convertAutomation} in the `UnifiedAutomationLane` shape that
 * `SavedSongData.automationLanes` carries, so lanes survive the save/load
 * round trip and reach `automationStore.importLanes` on import.
 *
 * The AI target vocabulary (`synthA`, `master`, …) is already the
 * `AutomationTarget` vocabulary, so targets pass through unmapped — the
 * `partA`/`partB` track keys from {@link mapAutomationTargetToTrackKey} are
 * for the legacy KnobAutomation shape, not for the store.
 *
 * @param aiSong - The AI song data containing automation lanes
 * @returns Lanes whose point values are normalized to [0, 1]
 */
export function buildAutomationLanes(log: ConversionLog, newLaneId: () => string, aiSong: AISongData): UnifiedAutomationLane[] {
  return convertAutomation(log, aiSong).map((converted) => ({
    id: newLaneId(),
    target: converted.target as AutomationTarget,
    parameter: converted.paramId,
    name: `${converted.target} ${converted.paramId}`,
    points: converted.points.map((point) => ({ step: point.step, value: point.value })),
    interpolation: converted.interpolation,
    source: 'ai' as const,
    scope: 'song' as const,
    enabled: true,
    // Display metadata only: the AI format expresses lane values as MIDI
    // 0-127, while `points[].value` above is already normalized.
    originalRange: [0, 127] as [number, number],
  }));
}

/** Song-timeline lanes from {@link tilePatternAutomation}. */
export function buildTiledLanes(log: ConversionLog, newLaneId: () => string, lanes: TiledAutomationLane[]): UnifiedAutomationLane[] {
  return lanes.map((lane) => {
    log.mappedParams.push({
      source: `patterns.*.automation.${lane.target}.${lane.parameter}`,
      target: `${lane.target}.${lane.parameter}`,
      value: `${lane.points.length} points (song timeline)`
    });
    return {
      id: newLaneId(),
      target: lane.target as AutomationTarget,
      parameter: lane.parameter,
      name: `${lane.target} ${lane.parameter}`,
      points: lane.points,
      interpolation: lane.interpolation,
      source: 'ai' as const,
      scope: 'song' as const,
      timeline: 'song' as const,
      enabled: true,
      originalRange: [0, 127] as [number, number],
    };
  });
}

/**
 * Map AI automation target to Hyphon track key
 * @param target - AI automation target
 * @returns Hyphon track key
 */
function mapAutomationTargetToTrackKey(target: AIAutomationTarget): string {
  const mapping: Record<AIAutomationTarget, string> = {
    synthA: 'partA',
    synthB: 'partB',
    bass2: 'bass2',
    kick: 'kick',
    snare: 'snare',
    closedHat: 'closedHat',
    openHat: 'openHat',
    sampler: 'sampler',
    master: 'master'
  };
  return mapping[target];
}

/**
 * Validation accepts lanes live playback never dispatches (drums, sampler,
 * `pitch`, …). They still import and stay in `song.automationLanes` so
 * nothing is lost when routing lands, but say so: an author expecting to
 * hear a kick-decay sweep should not have to discover by ear that nothing
 * moved. Read from the source lanes so each warning names its own path; a
 * lane with no value on any step is not stored and is not reported.
 */
export function warnUnplayedLanes(log: ConversionLog, aiSong: AISongData, block?: ResolvedAISongBlock): void {
  const check = (lane: AIAutomationLane, path: string): void => {
    if (!lane.steps.some((value) => value !== null)) return;
    const gap = laneDispatchGap(lane.target as AutomationTarget, lane.parameter);
    if (gap) {
      log.warn(path, `${path} ${lane.target}.${lane.parameter} is saved but never plays: ${gap}.`);
    }
  };
  aiSong.automation?.forEach((lane, i) => check(lane, `automation[${i}]`));
  if (!block) return;
  for (const [id, pattern] of Object.entries(block.patterns)) {
    if (block.unusedPatterns.includes(id)) continue;
    pattern.automation?.forEach((lane, i) => check(lane, `patterns.${id}.automation[${i}]`));
  }
}
