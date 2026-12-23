import React, { useMemo } from "react";
import { useAppStateSlice } from "../../contexts/AppStateContext";
import { useUIModalsStore } from "@/stores/uiModalsStore";
import { HardwareModule } from "../HardwareModule";
import { SamplerVoicePanel } from "../SamplerVoicePanel";
import { Rack } from "../Rack";
import {
  COLOR_LEAD,
  COLOR_BASS,
  COLOR_BASS2,
  COLOR_KICK,
  COLOR_SNARE,
  COLOR_CH,
  COLOR_OH,
  COLOR_SAMPLER,
} from "../../constants/appDefaults";
import { makeAutomationHandlers, makeMidiHandlers } from "./rack/rackControls";
import { useRackControls } from "./rack/useRackControls";

const RACK_KEYS = [
  "synthAControls",
  "synthBControls",
  "bass2Controls",
  "kickControls",
  "snareControls",
  "closedHatControls",
  "openHatControls",
  "samplerControls",
  "onSynthAParamChange",
  "onSynthBParamChange",
  "onBass2ParamChange",
  "handleKickChange",
  "handleSnareChange",
  "handleClosedHatChange",
  "handleOpenHatChange",
  "handleSamplerChange",
  "handleKnobRecordToggle",
  "synthAChild",
  "synthBChild",
  "bass2Child",
  "samplerChild",
  "activeSamplerBank",
  "samplerVoiceParams",
  "handleSamplerVoiceChange",
  "harmonizerConfig",
  "handleHarmonizerConfigChange",
  "isHarmonizeActive",
  "setSelectedTrack",
  "selectedTrack",
  "synthB",
  "bass2",
  "drumKit",
  "updateDrumKit",
  "activeTrackSlots",
  "handleAutomationNudge",
  "handleAutomationPunchIn",
  "handleAutomationLaneAction",
  "audioEngine",
] as const;

export const RackNode = React.memo(() => {
  // Sourced directly from the store (not the mega-context) so this flag
  // alone never forces a re-render on an unrelated app-state update.
  const is3DMode = useUIModalsStore((s) => s.is3DMode);
  const rackState = useAppStateSlice(RACK_KEYS);
  const {
    onSynthAParamChange,
    onSynthBParamChange,
    onBass2ParamChange,
    handleKickChange,
    handleSnareChange,
    handleClosedHatChange,
    handleOpenHatChange,
    handleSamplerChange,
    synthAChild,
    synthBChild,
    bass2Child,
    samplerChild,
    activeSamplerBank,
    samplerVoiceParams,
    handleSamplerVoiceChange,
    harmonizerConfig,
    handleHarmonizerConfigChange,
    isHarmonizeActive,
    setSelectedTrack,
    selectedTrack,
    synthB,
    bass2,
    drumKit,
    updateDrumKit,
    handleAutomationNudge,
    handleAutomationPunchIn,
    handleAutomationLaneAction,
  } = rackState;
  const {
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
  } = useRackControls(rackState);

  /** JC303-active badge for the SYNTH B title bar (only when a 303 waveform and jc303 engine are active). */
  const synthBTitleBadge = useMemo(() => {
    const is303 =
      synthB.waveform === "303-saw" || synthB.waveform === "303-sqr";
    if (!is303 || (synthB.engine303 ?? "open303") !== "jc303") return undefined;
    return (
      <span
        className="text-[7px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-pink-950/90 text-pink-300 border border-pink-500/60 animate-pulse"
        title="Authentic JC303 (rosic::Open303) engine is active for SYNTH B"
        aria-label="JC303 engine active"
      >
        JC303
      </span>
    );
  }, [synthB.waveform, synthB.engine303]);

  /** JC303-active badge for the BASS 2 title bar. */
  const bass2TitleBadge = useMemo(() => {
    if ((bass2.engine303 ?? "open303") !== "jc303") return undefined;
    return (
      <span
        className="text-[7px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full bg-pink-950/90 text-pink-300 border border-pink-500/60 animate-pulse"
        title="Authentic JC303 (rosic::Open303) engine is active for BASS 2"
        aria-label="JC303 engine active"
      >
        JC303
      </span>
    );
  }, [bass2.engine303]);

  /** Drum kit LED badge showing active 808/909 with a switcher */
  const drumKitBadge = useMemo(
    () => (
      <span className="inline-flex items-center gap-1">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            updateDrumKit(drumKit === "808" ? "909" : "808");
          }}
          className={`text-[7px] font-bold uppercase tracking-widest px-1.5 py-0.5 rounded-full border transition-colors cursor-pointer ${
            drumKit === "808"
              ? "bg-red-950/90 text-red-300 border-red-500/60"
              : "bg-blue-950/90 text-blue-300 border-blue-500/60"
          }`}
          title={`Active: TR-${drumKit} — Click to switch`}
          aria-label={`Drum kit: TR-${drumKit}. Click to switch.`}
        >
          <span
            className={`inline-block w-1.5 h-1.5 rounded-full mr-0.5 ${drumKit === "808" ? "bg-red-400 animate-pulse" : "bg-blue-400 animate-pulse"}`}
          />
          {drumKit}
        </button>
      </span>
    ),
    [drumKit, updateDrumKit],
  );

  const rackModulePartA = useMemo(
    () => (
      <HardwareModule
        title="SYNTH A // LEAD"
        colorHex={COLOR_LEAD}
        controls={armedControlsMap.synthA}
        onParamChange={onSynthAParamChange}
        onRecordToggle={onRecordToggleSynthA}
        is3D={is3DMode}
        {...makeMidiHandlers("synthA")}
        {...makeAutomationHandlers(
          "synthA",
          patternIndexFor("synthA"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.synthA}
      >
        {synthAChild}
      </HardwareModule>
    ),
    [
      armedControlsMap.synthA,
      onSynthAParamChange,
      onRecordToggleSynthA,
      is3DMode,
      synthAChild,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.synthA,
    ],
  );
  const rackModulePartB = useMemo(
    () => (
      <HardwareModule
        title="SYNTH B // BASS"
        colorHex={COLOR_BASS}
        controls={armedControlsMap.synthB}
        onParamChange={onSynthBParamChange}
        onRecordToggle={onRecordToggleSynthB}
        is3D={is3DMode}
        titleBadge={synthBTitleBadge}
        {...makeMidiHandlers("synthB")}
        {...makeAutomationHandlers(
          "synthB",
          patternIndexFor("synthB"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.synthB}
      >
        {synthBChild}
      </HardwareModule>
    ),
    [
      armedControlsMap.synthB,
      onSynthBParamChange,
      onRecordToggleSynthB,
      is3DMode,
      synthBChild,
      synthBTitleBadge,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.synthB,
    ],
  );
  const rackModuleBass2 = useMemo(
    () => (
      <HardwareModule
        title="BASS 2 // TB-303"
        colorHex={COLOR_BASS2}
        controls={armedControlsMap.bass2}
        onParamChange={onBass2ParamChange}
        onRecordToggle={onRecordToggleBass2}
        is3D={is3DMode}
        titleBadge={bass2TitleBadge}
        {...makeMidiHandlers("bass2")}
        {...makeAutomationHandlers(
          "bass2",
          patternIndexFor("bass2"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.bass2}
      >
        {bass2Child}
      </HardwareModule>
    ),
    [
      armedControlsMap.bass2,
      onBass2ParamChange,
      onRecordToggleBass2,
      is3DMode,
      bass2Child,
      bass2TitleBadge,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.bass2,
    ],
  );
  const rackModuleKick = useMemo(
    () => (
      <HardwareModule
        title="KICK DRUM"
        colorHex={COLOR_KICK}
        controls={armedControlsMap.kick}
        onParamChange={handleKickChange}
        onRecordToggle={onRecordToggleKick}
        is3D={is3DMode}
        titleBadge={drumKitBadge}
        {...makeMidiHandlers("kick")}
        {...makeAutomationHandlers(
          "kick",
          patternIndexFor("kick"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.kick}
      />
    ),
    [
      armedControlsMap.kick,
      handleKickChange,
      onRecordToggleKick,
      is3DMode,
      drumKitBadge,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.kick,
    ],
  );
  const rackModuleSnare = useMemo(
    () => (
      <HardwareModule
        title="SNARE DRUM"
        colorHex={COLOR_SNARE}
        controls={armedControlsMap.snare}
        onParamChange={handleSnareChange}
        onRecordToggle={onRecordToggleSnare}
        is3D={is3DMode}
        {...makeMidiHandlers("snare")}
        {...makeAutomationHandlers(
          "snare",
          patternIndexFor("snare"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.snare}
      />
    ),
    [
      armedControlsMap.snare,
      handleSnareChange,
      onRecordToggleSnare,
      is3DMode,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.snare,
    ],
  );
  const rackModuleClosedHat = useMemo(
    () => (
      <HardwareModule
        title="CLOSED HAT"
        colorHex={COLOR_CH}
        controls={armedControlsMap.closedHat}
        onParamChange={handleClosedHatChange}
        onRecordToggle={onRecordToggleClosedHat}
        is3D={is3DMode}
        {...makeMidiHandlers("closedHat")}
        {...makeAutomationHandlers(
          "closedHat",
          patternIndexFor("closedHat"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.closedHat}
      />
    ),
    [
      armedControlsMap.closedHat,
      handleClosedHatChange,
      onRecordToggleClosedHat,
      is3DMode,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.closedHat,
    ],
  );
  const rackModuleOpenHat = useMemo(
    () => (
      <HardwareModule
        title="OPEN HAT"
        colorHex={COLOR_OH}
        controls={armedControlsMap.openHat}
        onParamChange={handleOpenHatChange}
        onRecordToggle={onRecordToggleOpenHat}
        is3D={is3DMode}
        {...makeMidiHandlers("openHat")}
        {...makeAutomationHandlers(
          "openHat",
          patternIndexFor("openHat"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.openHat}
      />
    ),
    [
      armedControlsMap.openHat,
      handleOpenHatChange,
      onRecordToggleOpenHat,
      is3DMode,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
      expressionLedProps.openHat,
    ],
  );
  const rackModuleSampler = useMemo(
    () => (
      <SamplerVoicePanel
        title={`SAMPLER // BANK ${activeSamplerBank + 1}`}
        colorHex={COLOR_SAMPLER}
        controls={armedControlsMap.sampler}
        onParamChange={handleSamplerChange}
        onRecordToggle={onRecordToggleSampler}
        is3D={is3DMode}
        {...makeMidiHandlers("sampler")}
        {...makeAutomationHandlers(
          "sampler",
          patternIndexFor("sampler"),
          handleAutomationNudge,
          handleAutomationPunchIn,
          handleAutomationLaneAction,
        )}
        {...expressionLedProps.sampler}
        {...samplerVoiceParams}
        onSamplerParamChange={handleSamplerVoiceChange}
        harmonizerConfig={harmonizerConfig}
        onHarmonizerConfigChange={handleHarmonizerConfigChange}
        isHarmonizeActive={isHarmonizeActive}
      >
        {samplerChild}
      </SamplerVoicePanel>
    ),
    [
      activeSamplerBank,
      armedControlsMap.sampler,
      handleSamplerChange,
      onRecordToggleSampler,
      is3DMode,
      samplerVoiceParams,
      handleSamplerVoiceChange,
      harmonizerConfig,
      handleHarmonizerConfigChange,
      isHarmonizeActive,
      samplerChild,
      expressionLedProps.sampler,
      patternIndexFor,
      handleAutomationNudge,
      handleAutomationPunchIn,
      handleAutomationLaneAction,
    ],
  );

  const rackModules = useMemo(
    () => ({
      partA: rackModulePartA,
      partB: rackModulePartB,
      bass2: rackModuleBass2,
      kick: rackModuleKick,
      snare: rackModuleSnare,
      closedHat: rackModuleClosedHat,
      openHat: rackModuleOpenHat,
      sampler: rackModuleSampler,
    }),
    [
      rackModulePartA,
      rackModulePartB,
      rackModuleBass2,
      rackModuleKick,
      rackModuleSnare,
      rackModuleClosedHat,
      rackModuleOpenHat,
      rackModuleSampler,
    ],
  );

  return (
    <Rack
      is3DMode={is3DMode}
      selectedTrack={selectedTrack}
      onSelectTrack={setSelectedTrack}
      modules={rackModules}
    />
  );
});

export default RackNode;
