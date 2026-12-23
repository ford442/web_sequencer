import { useCallback, useMemo } from "react";
import type { AppState } from "../../../contexts/AppStateContext";
import {
  COLOR_LEAD,
  COLOR_BASS,
  COLOR_BASS2,
  COLOR_KICK,
  COLOR_SNARE,
  COLOR_CH,
  COLOR_OH,
  COLOR_SAMPLER,
} from "../../../constants/appDefaults";
import { useAutomationStore } from "../../../stores/automationStore";
import { useMidiMapStore } from "../../../stores/midiMapStore";
import { useTransportMixStore } from "../../../stores/transportMixStore";
import type { AutomationTarget } from "../../../types";
import {
  TARGET_SLOT,
  applyAutomationPreviewFlags,
  applyControlFlags,
  applyMidiFlags,
  makeExpressionLedProps,
} from "./rackControls";

type RackControlsInput = Pick<
  AppState,
  | "synthAControls"
  | "synthBControls"
  | "bass2Controls"
  | "kickControls"
  | "snareControls"
  | "closedHatControls"
  | "openHatControls"
  | "samplerControls"
  | "handleKnobRecordToggle"
  | "activeTrackSlots"
  | "audioEngine"
>;

/**
 * The rack's state: every target's knobs with their live record-arm, automation
 * and MIDI flags, its LED props, its record toggle, and the pattern each target
 * plays. `RackNode.tsx` only lays it out.
 */
export function useRackControls({
  synthAControls,
  synthBControls,
  bass2Controls,
  kickControls,
  snareControls,
  closedHatControls,
  openHatControls,
  samplerControls,
  handleKnobRecordToggle,
  activeTrackSlots,
  audioEngine,
}: RackControlsInput) {
  const expressionLedProps = useMemo(() => {
    const analysers = audioEngine?.trackAnalysers;
    return {
      synthA: makeExpressionLedProps("synthA", COLOR_LEAD, analysers),
      synthB: makeExpressionLedProps("synthB", COLOR_BASS, analysers),
      bass2: makeExpressionLedProps("bass2", COLOR_BASS2, analysers),
      kick: makeExpressionLedProps("kick", COLOR_KICK, analysers),
      snare: makeExpressionLedProps("snare", COLOR_SNARE, analysers),
      closedHat: makeExpressionLedProps("closedHat", COLOR_CH, analysers),
      openHat: makeExpressionLedProps("openHat", COLOR_OH, analysers),
      sampler: makeExpressionLedProps("sampler", COLOR_SAMPLER, analysers),
    };
  }, [audioEngine?.trackAnalysers]);

  // Subscribe to record-arm state and live automated values for knob indicators
  const { recordArms, liveAutomatedValues, lanes, showHardwareAutomation } =
    useAutomationStore();
  const { mappings, activeControls } = useMidiMapStore();

  // Per-target onRecordToggle callbacks (stable — only depends on handleKnobRecordToggle)
  const onRecordToggleSynthA = useCallback(
    (id: string) => handleKnobRecordToggle("synthA", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleSynthB = useCallback(
    (id: string) => handleKnobRecordToggle("synthB", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleBass2 = useCallback(
    (id: string) => handleKnobRecordToggle("bass2", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleKick = useCallback(
    (id: string) => handleKnobRecordToggle("kick", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleSnare = useCallback(
    (id: string) => handleKnobRecordToggle("snare", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleClosedHat = useCallback(
    (id: string) => handleKnobRecordToggle("closedHat", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleOpenHat = useCallback(
    (id: string) => handleKnobRecordToggle("openHat", id),
    [handleKnobRecordToggle],
  );
  const onRecordToggleSampler = useCallback(
    (id: string) => handleKnobRecordToggle("sampler", id),
    [handleKnobRecordToggle],
  );

  // Controls with live isRecording + isAutomated/automatedValue flags — all targets in one memo
  // so a single store update doesn't trigger 8 separate reconciliations.
  const patternIndexFor = useCallback(
    (target: AutomationTarget) => {
      const slot = TARGET_SLOT[target];
      return slot ? (activeTrackSlots[slot] ?? 0) : 0;
    },
    [activeTrackSlots],
  );

  // Knob arc previews sample automation across the current pattern length.
  const stepCount = useTransportMixStore((s) => s.stepCount);
  const previewControlsMap = useMemo(() => {
    const withMidi = {
      synthA: applyMidiFlags(
        synthAControls,
        "synthA",
        mappings,
        activeControls,
      ),
      synthB: applyMidiFlags(
        synthBControls,
        "synthB",
        mappings,
        activeControls,
      ),
      bass2: applyMidiFlags(bass2Controls, "bass2", mappings, activeControls),
      kick: applyMidiFlags(kickControls, "kick", mappings, activeControls),
      snare: applyMidiFlags(snareControls, "snare", mappings, activeControls),
      closedHat: applyMidiFlags(
        closedHatControls,
        "closedHat",
        mappings,
        activeControls,
      ),
      openHat: applyMidiFlags(
        openHatControls,
        "openHat",
        mappings,
        activeControls,
      ),
      sampler: applyMidiFlags(
        samplerControls,
        "sampler",
        mappings,
        activeControls,
      ),
    };
    return {
      synthA: applyAutomationPreviewFlags(
        withMidi.synthA,
        "synthA",
        lanes,
        patternIndexFor("synthA"),
        showHardwareAutomation,
        stepCount,
      ),
      synthB: applyAutomationPreviewFlags(
        withMidi.synthB,
        "synthB",
        lanes,
        patternIndexFor("synthB"),
        showHardwareAutomation,
        stepCount,
      ),
      bass2: applyAutomationPreviewFlags(
        withMidi.bass2,
        "bass2",
        lanes,
        patternIndexFor("bass2"),
        showHardwareAutomation,
        stepCount,
      ),
      kick: applyAutomationPreviewFlags(
        withMidi.kick,
        "kick",
        lanes,
        patternIndexFor("kick"),
        showHardwareAutomation,
        stepCount,
      ),
      snare: applyAutomationPreviewFlags(
        withMidi.snare,
        "snare",
        lanes,
        patternIndexFor("snare"),
        showHardwareAutomation,
        stepCount,
      ),
      closedHat: applyAutomationPreviewFlags(
        withMidi.closedHat,
        "closedHat",
        lanes,
        patternIndexFor("closedHat"),
        showHardwareAutomation,
        stepCount,
      ),
      openHat: applyAutomationPreviewFlags(
        withMidi.openHat,
        "openHat",
        lanes,
        patternIndexFor("openHat"),
        showHardwareAutomation,
        stepCount,
      ),
      sampler: applyAutomationPreviewFlags(
        withMidi.sampler,
        "sampler",
        lanes,
        patternIndexFor("sampler"),
        showHardwareAutomation,
        stepCount,
      ),
    };
  }, [
    synthAControls,
    synthBControls,
    bass2Controls,
    kickControls,
    snareControls,
    closedHatControls,
    openHatControls,
    samplerControls,
    mappings,
    activeControls,
    lanes,
    showHardwareAutomation,
    patternIndexFor,
    stepCount,
  ]);

  const armedControlsMap = useMemo(() => {
    return {
      synthA: applyControlFlags(
        previewControlsMap.synthA,
        "synthA",
        recordArms,
        liveAutomatedValues,
      ),
      synthB: applyControlFlags(
        previewControlsMap.synthB,
        "synthB",
        recordArms,
        liveAutomatedValues,
      ),
      bass2: applyControlFlags(
        previewControlsMap.bass2,
        "bass2",
        recordArms,
        liveAutomatedValues,
      ),
      kick: applyControlFlags(
        previewControlsMap.kick,
        "kick",
        recordArms,
        liveAutomatedValues,
      ),
      snare: applyControlFlags(
        previewControlsMap.snare,
        "snare",
        recordArms,
        liveAutomatedValues,
      ),
      closedHat: applyControlFlags(
        previewControlsMap.closedHat,
        "closedHat",
        recordArms,
        liveAutomatedValues,
      ),
      openHat: applyControlFlags(
        previewControlsMap.openHat,
        "openHat",
        recordArms,
        liveAutomatedValues,
      ),
      sampler: applyControlFlags(
        previewControlsMap.sampler,
        "sampler",
        recordArms,
        liveAutomatedValues,
      ),
    };
  }, [previewControlsMap, recordArms, liveAutomatedValues]);

  return {
    armedControlsMap,
    expressionLedProps,
    patternIndexFor,
    onRecordToggleSynthA,
    onRecordToggleSynthB,
    onRecordToggleBass2,
    onRecordToggleKick,
    onRecordToggleSnare,
    onRecordToggleClosedHat,
    onRecordToggleOpenHat,
    onRecordToggleSampler,
  };
}
