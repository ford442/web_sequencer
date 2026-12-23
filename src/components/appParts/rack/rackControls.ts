/**
 * What the rack stamps onto its knobs and modules: record-arm, automation and
 * MIDI flags, and the per-target handler props. Pure, or a direct call into the
 * MIDI map; `useRackControls.ts` memoises them.
 */

import type { KnobConfig } from "../../HardwareModule";
import { midiMapStore, type useMidiMapStore } from "../../../stores/midiMapStore";
import {
  registerMidiControlTouch,
  startMidiLearnForControl,
} from "../../../hooks/useMidi";
import { makeMidiControlId } from "../../../types/midi";
import type {
  AutomationRecordArm,
  AutomationTarget,
  ExpressionLedTarget,
  UnifiedAutomationLane,
  TrackAnalysers,
} from "../../../types";
import { sampleLaneArcValues } from "../../../utils/knobAutomationCurve";
import type { TrackKey } from "../../../constants/appDefaults";

function colorHexToCss([r, g, b]: [number, number, number]): string {
  return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
}

export function makeExpressionLedProps(
  target: ExpressionLedTarget,
  fallback: [number, number, number],
  trackAnalysers?: TrackAnalysers,
) {
  return {
    expressionLedTarget: target,
    expressionLedAnalyser: trackAnalysers?.[target] ?? null,
    expressionLedFallbackColor: colorHexToCss(fallback),
  };
}

/** Stamp each KnobConfig with isRecording and isAutomated/automatedValue flags from the store. */
export function applyControlFlags(
  controls: KnobConfig[],
  target: AutomationTarget,
  recordArms: AutomationRecordArm[],
  liveValues: Record<string, number>,
): KnobConfig[] {
  return controls.map((c) => {
    let armed = false;
    for (let i = 0; i < recordArms.length; i++) {
      const a = recordArms[i];
      if (a.target === target && a.parameter === c.id && a.armed) {
        armed = true;
        break;
      }
    }
    const key = `${target}:${c.id}`;
    const automatedValue = liveValues[key];
    const isAutomated = automatedValue !== undefined;
    // Return same reference when nothing changed (avoids downstream re-renders).
    // Use explicit undefined equality to avoid edge cases with undefined comparisons.
    const valueUnchanged =
      (automatedValue === undefined && c.automatedValue === undefined) ||
      automatedValue === c.automatedValue;
    if (
      armed === c.isRecording &&
      isAutomated === c.isAutomated &&
      valueUnchanged
    )
      return c;
    return { ...c, isRecording: armed, isAutomated, automatedValue };
  });
}

export function applyMidiFlags(
  controls: KnobConfig[],
  target: AutomationTarget,
  mappings: ReturnType<typeof useMidiMapStore>["mappings"],
  activeControls: ReturnType<typeof useMidiMapStore>["activeControls"],
): KnobConfig[] {
  return controls.map((c) => {
    const controlId = makeMidiControlId(target, c.id);
    const mapped = mappings.some((m) => m.controlId === controlId);
    const active = activeControls[controlId] !== undefined;
    if (mapped === c.isMidiMapped && active === c.isMidiActive) return c;
    return { ...c, isMidiMapped: mapped, isMidiActive: active };
  });
}

export function makeMidiHandlers(target: AutomationTarget) {
  return {
    onMidiTouch: (paramId: string) => registerMidiControlTouch(target, paramId),
    onMidiLearnStart: (paramId: string) =>
      startMidiLearnForControl(target, paramId),
    isMidiMapped: (paramId: string) =>
      midiMapStore.isControlMapped(makeMidiControlId(target, paramId)),
    isMidiActive: (paramId: string) =>
      midiMapStore.getState().activeControls[
        makeMidiControlId(target, paramId)
      ] !== undefined,
  };
}

export function makeAutomationHandlers(
  target: AutomationTarget,
  patternIndex: number,
  handleAutomationNudge: (
    t: AutomationTarget,
    paramId: string,
    value: number,
    step: number,
  ) => void,
  handleAutomationPunchIn: (t: AutomationTarget, paramId: string) => void,
  handleAutomationLaneAction: (
    t: AutomationTarget,
    action: "toggle" | "clear",
    paramId?: string,
  ) => void,
) {
  return {
    automationTarget: target,
    patternIndex,
    onAutomationNudge: (paramId: string, value: number, step: number) =>
      handleAutomationNudge(target, paramId, value, step),
    onAutomationPunchIn: (paramId: string) =>
      handleAutomationPunchIn(target, paramId),
    onAutomationLaneAction: (action: "toggle" | "clear", paramId?: string) =>
      handleAutomationLaneAction(target, action, paramId),
  };
}

/** The pattern slot row a rack target plays. */
export const TARGET_SLOT: Partial<Record<AutomationTarget, TrackKey>> = {
  synthA: "partA",
  synthB: "partB",
  bass2: "bass2",
  kick: "kick",
  snare: "snare",
  closedHat: "closedHat",
  openHat: "openHat",
  sampler: "sampler",
};

export function applyAutomationPreviewFlags(
  controls: KnobConfig[],
  target: AutomationTarget,
  lanes: UnifiedAutomationLane[],
  patternIndex: number,
  showHardwareAutomation: boolean,
  stepCount: number,
): KnobConfig[] {
  return controls.map((c) => {
    const matching: UnifiedAutomationLane[] = [];
    for (let i = 0; i < lanes.length; i++) {
      const l = lanes[i];
      if (l.target === target && l.parameter === c.id) {
        matching.push(l);
      }
    }
    let activeLane: UnifiedAutomationLane | undefined;
    for (let i = 0; i < matching.length; i++) {
      const l = matching[i];
      if (l.enabled && (l.scope === "song" || l.patternIndex === patternIndex)) {
        activeLane = l;
        break;
      }
    }
    const hasLane = matching.length > 0;
    const curveSamples = activeLane
      ? sampleLaneArcValues(activeLane, stepCount)
      : [];
    const automationPreview = hasLane
      ? {
          laneId: activeLane?.id ?? matching[0].id,
          curveSamples,
          hasLane,
          laneEnabled: activeLane?.enabled ?? false,
        }
      : undefined;
    const automationDimmed = showHardwareAutomation && !hasLane;
    if (
      c.automationPreview?.laneId === automationPreview?.laneId &&
      c.automationDimmed === automationDimmed &&
      (c.automationPreview?.curveSamples.length ?? 0) === curveSamples.length
    ) {
      return c;
    }
    return { ...c, automationPreview, automationDimmed };
  });
}
