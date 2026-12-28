import { useMemo, useState } from 'react'
import { Voice303Selector } from '../../components/Voice303Selector'
import {
    legacyEngine303ForModel,
    normalizeTB303Model,
    resolveHighFidModelSelection,
    resolveRealtimeTB303Model,
    stockModelForFamily,
    tb303ModelFamily,
} from '../../engines/TB303Models'
import { ProphecyPanel } from '../../components/ProphecyPanel'
import { MacroPanel } from '../../components/MacroPanel'
import { macroPresetUpdate } from '../../engines/macroPresets'
import { OscillatorTypeSelector } from '../../components/OscillatorTypeSelector'
import { OscillatorVariantSelector } from '../../components/OscillatorVariantSelector'
import { FilterControls } from '../../components/FilterControls'
import { DistortionControls } from '../../components/DistortionControls'
import { SamplerPanel } from '../../components/SamplerPanel'
import { samplerBanksStore, useSamplerBanksStore, loadedBanksFrom, multisampleFlagsFrom } from '../../stores/samplerBanksStore'
import { engineTelemetry } from '../../utils/engineTelemetry'
import { Open303Manager } from '../../engines/Open303Manager'
import type { LiveAbSettings } from '../../engines/LiveHighFidAbPair'
import type { HighFidCoefficients, TB303VoiceExtra } from '../../types'
import type { AudioEngine, SynthParams, Bass2Params, SamplerParams, OscillatorType, TB303ModelId } from '../../types'
import { waveformToOscillatorType, getDefaultWaveformForType, getOscillatorPanelClasses } from '../../components/oscillatorThemes'
import { ChassisOnly } from '../../components/chassis/ChassisOnly'
import { ChassisDeckPortal } from '../../components/chassis/ChassisDeckPortal'
import { OscillatorPanelArt } from '../../components/chassis/OscillatorPanelArt'
import { HARMONIZE_PRESETS, layersIntervalsForChord, type HarmonizerConfig } from '../../engines/Harmonizer'
import { useGpuFilterPrewarm } from '../useGpuFilterPrewarm'

/**
 * Returns the previous array while `next` has the same contents. The flag
 * arrays below are recomputed every render (engine state can change without a
 * buffer change), but a fresh array each time would invalidate every
 * `useMemo` that lists one as a dependency — rebuilding the sampler panel
 * element, and re-rendering everything that receives it, on any app-state change.
 */
function useStableFlags(next: boolean[]): boolean[] {
    const [stable, setStable] = useState(next);
    if (stable.length !== next.length || stable.some((v, i) => v !== next[i])) {
        // Adjusting state while rendering: React re-renders this component at once with `next`.
        setStable(next);
        return next;
    }
    return stable;
}

/**
 * Selector props for the per-song high-fid state (L2 A/B + L3 coefficients).
 * Writes go to song state only; useAppState syncs `model303Extra` into the
 * Open303Manager, so load, undo and UI edits all take the same path.
 */
function highFidExtraProps(
    extra: TB303VoiceExtra | undefined,
    update: (updates: { model303Extra?: TB303VoiceExtra }) => void,
) {
    return {
        liveAb: extra?.ab,
        onLiveAbChange: (ab: LiveAbSettings) => update({ model303Extra: { ...extra, ab } }),
        highFidCoefficients: extra?.highFidCoefficients,
        onHighFidCoefficientsChange: (highFidCoefficients: HighFidCoefficients | undefined) => {
            const next: TB303VoiceExtra = { ...extra, highFidCoefficients };
            if (!highFidCoefficients) delete next.highFidCoefficients;
            update({ model303Extra: next });
        },
    };
}

/**
 * Width of the oscillator-selector overlay on the SYNTH A / B panels. The
 * overlay used to size to its content (nine family buttons on one wrapped
 * row, ~520px at the 968px rack) and so covered the knobs under it. Capped to
 * a right-hand column; `getSynthControls` keeps its knobs left of it (ATK–REL,
 * CUTOFF…MODE) or below it (GATE, LEVEL, DLY).
 */
const SYNTH_OVERLAY_COLUMN = 'w-[27%] min-w-[220px]'
/**
 * Chassis faceplate art window for 303 / JC synths. The default 72px showed a strip of the logo;
 * with the wave picker and voice list moved to the deck (ChassisDeckPortal) the column ends well
 * above the GATE / LEVEL knobs again, so the logo and its display fit.
 */
const SYNTH_ART_HEIGHT_303 = 112

export function useHardwarePanels(deps: {
    synthA: SynthParams;
    synthB: SynthParams;
    bass2: Bass2Params;
    sampler: SamplerParams;
    updateSynthA: (updates: Partial<SynthParams>) => void;
    updateSynthB: (updates: Partial<SynthParams>) => void;
    updateBass2: (updates: Partial<Bass2Params>) => void;
    updateSampler: (u: SamplerParams) => void;
    audioEngine: AudioEngine | null;
    isVoiceEditorOpen: boolean;
    setIsVoiceEditorOpen: React.Dispatch<React.SetStateAction<boolean>>;
    handleTtsPhraseChange: (newPhrases: string[]) => void;
    handleGenerateTTS: (text: string) => Promise<void>;
    handleGenerateVocals?: () => Promise<void>;
    handleSamplerParamChange: (bankIdx: number, key: string, val: unknown) => void;
    handleLoadSample: (name: string, buffer: AudioBuffer, onProgress?: (progress: number) => void, opts?: import('./useSongHandlers').LoadSampleOptions) => Promise<void>;
    melodicMode: boolean;
    setMelodicMode: React.Dispatch<React.SetStateAction<boolean>>;
    handleHarmonizerConfigChange: (config: HarmonizerConfig, isActive: boolean) => void;
}) {
    const {
        synthA, synthB, bass2, sampler,
        updateSynthA, updateSynthB, updateBass2, updateSampler,
        audioEngine,
        isVoiceEditorOpen, setIsVoiceEditorOpen,
        handleTtsPhraseChange, handleGenerateTTS, handleGenerateVocals,
        handleSamplerParamChange, handleLoadSample,
        melodicMode, setMelodicMode,
        handleHarmonizerConfigChange,
    } = deps;

    // The WebGPU filter renders its tables ahead of the notes: when a synth selects it, bake the
    // bank for its current filter settings as the knobs settle (#1675).
    useGpuFilterPrewarm(audioEngine?.context, synthA);
    useGpuFilterPrewarm(audioEngine?.context, synthB);

    const activeSamplerBank = useSamplerBanksStore(s => s.activeSamplerBank);
    const ttsPhrases = useSamplerBanksStore(s => s.ttsPhrases);
    const sampleBuffers = useSamplerBanksStore(s => s.sampleBuffers);
    const sliceHighlightRef = useSamplerBanksStore(s => s.sliceHighlightRef);
    const activeAlignment = useSamplerBanksStore(s => s.activeAlignment);

    const loadedBanks = useStableFlags(loadedBanksFrom(sampleBuffers));
    const multisampleFlags = multisampleFlagsFrom(sampleBuffers, audioEngine);
    const multisampleReady = useStableFlags(multisampleFlags.ready);
    const multisampleProcessing = useStableFlags(multisampleFlags.processing);
    const { setActiveSamplerBank, setActiveAlignment } = samplerBanksStore;

    const synthAChild = useMemo(() => {
        const is303 = synthA.waveform === '303-saw' || synthA.waveform === '303-sqr';
        const isProphecy = synthA.waveform?.startsWith('prophecy-') ?? false;
        const modelA = normalizeTB303Model(synthA.model303, synthA.engine303);
        const realtimeA = resolveRealtimeTB303Model(modelA, synthA.engine303, { reportFallback: false });
        const currentTypeA: OscillatorType = waveformToOscillatorType(
            synthA.waveform,
            legacyEngine303ForModel(realtimeA),
        );
        const panelClassesA = getOscillatorPanelClasses(currentTypeA);

        const handleSynthAVoiceChange = (m: TB303ModelId) => {
            const selection = resolveHighFidModelSelection(m, undefined, {
                report: true,
                subsystem: 'synthA-model303',
            });
            // Persist requested id (incl. offline high-fid); mirror legacy engine303.
            updateSynthA({
                model303: selection.persisted,
                engine303: legacyEngine303ForModel(selection.persisted),
            });
            const mgr = audioEngine?.open303Engine;
            if (mgr instanceof Open303Manager) mgr.setLead303Model(selection.realtime);
            engineTelemetry.registerResolution('synthA-model303', selection.persisted, 'user-initiated');
        };

        const handleSynthATypeChange = (newType: OscillatorType) => {
            const nextWave = getDefaultWaveformForType(newType);
            const update: Partial<SynthParams> = { waveform: nextWave };
            if (newType === 'open303' || newType === 'jc303') {
                const nextModel = stockModelForFamily(newType);
                update.model303 = nextModel;
                update.engine303 = newType;
                updateSynthA(update);
                const mgr = audioEngine?.open303Engine;
                if (mgr instanceof Open303Manager) mgr.setLead303Model(nextModel);
            } else {
                updateSynthA(update);
            }
            engineTelemetry.registerResolution('synthA-oscType', newType, 'user-initiated');
        };

        return (
            <div className={`absolute top-4 right-6 ${SYNTH_OVERLAY_COLUMN} pointer-events-none flex flex-col items-end gap-2 rounded-lg p-1 transition-colors ${panelClassesA}`}>
                <div className="pointer-events-auto flex flex-col items-end gap-2 w-full">
                <ChassisOnly>
                    <OscillatorPanelArt type={currentTypeA} height={is303 ? SYNTH_ART_HEIGHT_303 : undefined} />
                </ChassisOnly>
                <OscillatorTypeSelector
                    type={currentTypeA}
                    onChange={handleSynthATypeChange}
                    accentColor="cyan"
                    compact
                />
                <ChassisDeckPortal>
                    <OscillatorVariantSelector
                        type={currentTypeA}
                        selected={synthA.waveform}
                        onChange={(w) => updateSynthA({ waveform: w })}
                        accentColor="cyan"
                    />
                </ChassisDeckPortal>
                <ChassisDeckPortal>
                    <FilterControls
                        type={currentTypeA}
                        filterType={synthA.filterType}
                        filterSource={synthA.filterSource}
                        onChange={updateSynthA}
                        accentColor="cyan"
                    />
                </ChassisDeckPortal>
                <ChassisDeckPortal>
                    <DistortionControls
                        type={currentTypeA}
                        distortionSource={synthA.distortionSource}
                        distortionDrive={synthA.distortionDrive}
                        distortionMix={synthA.distortionMix}
                        onChange={updateSynthA}
                    />
                </ChassisDeckPortal>
                {is303 && (
                    <ChassisDeckPortal>
                        <Voice303Selector
                            model={modelA}
                            onChange={handleSynthAVoiceChange}
                            accentColor="cyan"
                            {...highFidExtraProps(synthA.model303Extra, updateSynthA)}
                        />
                    </ChassisDeckPortal>
                )}
                {currentTypeA === 'macro' && (
                    <ChassisDeckPortal>
                        <MacroPanel
                            waveform={synthA.waveform}
                            macro={synthA.macro}
                            accentColor="cyan"
                            onMacroChange={(patch) => updateSynthA({ macro: patch })}
                            onPresetChange={(preset) => updateSynthA(macroPresetUpdate(preset))}
                        />
                    </ChassisDeckPortal>
                )}
                {isProphecy && (
                    <ChassisDeckPortal>
                        <ProphecyPanel
                            vowel={synthA.vowel ?? 0}
                            portamento={synthA.portamento ?? 0}
                            formantShift={synthA.formantShift ?? 0}
                            accentColor="cyan"
                            onVowelChange={(v) => updateSynthA({ vowel: v })}
                            onPortamentoChange={(v) => updateSynthA({ portamento: v })}
                            onFormantShiftChange={(v) => updateSynthA({ formantShift: v })}
                        />
                    </ChassisDeckPortal>
                )}
                </div>
            </div>
        );
    }, [synthA.waveform, synthA.engine303, synthA.model303, synthA.model303Extra, synthA.vowel, synthA.portamento, synthA.formantShift, synthA.macro, synthA.filterType, synthA.filterSource, synthA.distortionSource, synthA.distortionDrive, synthA.distortionMix, updateSynthA, audioEngine]);

    const synthBChild = useMemo(() => {
        const is303 = synthB.waveform === '303-saw' || synthB.waveform === '303-sqr';
        const isProphecy = synthB.waveform?.startsWith('prophecy-') ?? false;
        const modelB = normalizeTB303Model(synthB.model303, synthB.engine303);
        const realtimeB = resolveRealtimeTB303Model(modelB, synthB.engine303, { reportFallback: false });
        const currentTypeB: OscillatorType = waveformToOscillatorType(
            synthB.waveform,
            legacyEngine303ForModel(realtimeB),
        );
        const panelClassesB = getOscillatorPanelClasses(currentTypeB);

        const handleSynthBVoiceChange = (m: TB303ModelId) => {
            const selection = resolveHighFidModelSelection(m, undefined, {
                report: true,
                subsystem: 'synthB-model303',
            });
            updateSynthB({
                model303: selection.persisted,
                engine303: legacyEngine303ForModel(selection.persisted),
            });
            const mgr = audioEngine?.open303Engine;
            if (mgr instanceof Open303Manager) mgr.setBass1Model(selection.realtime);
            engineTelemetry.registerResolution('synthB-model303', selection.persisted, 'user-initiated');
        };

        const handleSynthBTypeChange = (newType: OscillatorType) => {
            const nextWave = getDefaultWaveformForType(newType);
            const update: Partial<SynthParams> = { waveform: nextWave };
            if (newType === 'open303' || newType === 'jc303') {
                const nextModel = stockModelForFamily(newType);
                update.model303 = nextModel;
                update.engine303 = newType;
                updateSynthB(update);
                const mgr = audioEngine?.open303Engine;
                if (mgr instanceof Open303Manager) mgr.setBass1Model(nextModel);
            } else {
                updateSynthB(update);
            }
            engineTelemetry.registerResolution('synthB-oscType', newType, 'user-initiated');
        };

        return (
            <div className={`absolute top-4 right-6 ${SYNTH_OVERLAY_COLUMN} pointer-events-none flex flex-col items-end gap-2 rounded-lg p-1 transition-colors ${panelClassesB}`}>
                <div className="pointer-events-auto flex flex-col items-end gap-2 w-full">
                <ChassisOnly>
                    <OscillatorPanelArt type={currentTypeB} height={is303 ? SYNTH_ART_HEIGHT_303 : undefined} />
                </ChassisOnly>
                <OscillatorTypeSelector
                    type={currentTypeB}
                    onChange={handleSynthBTypeChange}
                    accentColor="pink"
                    compact
                />
                <ChassisDeckPortal>
                    <OscillatorVariantSelector
                        type={currentTypeB}
                        selected={synthB.waveform}
                        onChange={(w) => updateSynthB({ waveform: w })}
                        accentColor="pink"
                    />
                </ChassisDeckPortal>
                <ChassisDeckPortal>
                    <FilterControls
                        type={currentTypeB}
                        filterType={synthB.filterType}
                        filterSource={synthB.filterSource}
                        onChange={updateSynthB}
                        accentColor="pink"
                    />
                </ChassisDeckPortal>
                <ChassisDeckPortal>
                    <DistortionControls
                        type={currentTypeB}
                        distortionSource={synthB.distortionSource}
                        distortionDrive={synthB.distortionDrive}
                        distortionMix={synthB.distortionMix}
                        onChange={updateSynthB}
                    />
                </ChassisDeckPortal>
                {is303 && (
                    <ChassisDeckPortal>
                        <Voice303Selector
                            model={modelB}
                            onChange={handleSynthBVoiceChange}
                            accentColor="pink"
                            {...highFidExtraProps(synthB.model303Extra, updateSynthB)}
                        />
                    </ChassisDeckPortal>
                )}
                {currentTypeB === 'macro' && (
                    <ChassisDeckPortal>
                        <MacroPanel
                            waveform={synthB.waveform}
                            macro={synthB.macro}
                            accentColor="pink"
                            onMacroChange={(patch) => updateSynthB({ macro: patch })}
                            onPresetChange={(preset) => updateSynthB(macroPresetUpdate(preset))}
                        />
                    </ChassisDeckPortal>
                )}
                {isProphecy && (
                    <ChassisDeckPortal>
                        <ProphecyPanel
                            vowel={synthB.vowel ?? 0}
                            portamento={synthB.portamento ?? 0}
                            formantShift={synthB.formantShift ?? 0}
                            accentColor="pink"
                            onVowelChange={(v) => updateSynthB({ vowel: v })}
                            onPortamentoChange={(v) => updateSynthB({ portamento: v })}
                            onFormantShiftChange={(v) => updateSynthB({ formantShift: v })}
                        />
                    </ChassisDeckPortal>
                )}
                </div>
            </div>
        );
    }, [synthB.waveform, synthB.engine303, synthB.model303, synthB.model303Extra, synthB.vowel, synthB.portamento, synthB.formantShift, synthB.macro, synthB.filterType, synthB.filterSource, synthB.distortionSource, synthB.distortionDrive, synthB.distortionMix, updateSynthB, audioEngine]);

    const bass2Child = useMemo(() => {
        const modelB2 = normalizeTB303Model(bass2.model303, bass2.engine303);
        const handleBass2VoiceChange = (m: TB303ModelId) => {
            const selection = resolveHighFidModelSelection(m, undefined, {
                report: true,
                subsystem: 'bass2-model303',
            });
            updateBass2({
                model303: selection.persisted,
                engine303: legacyEngine303ForModel(selection.persisted),
            });
            const mgr = audioEngine?.open303Engine;
            if (mgr instanceof Open303Manager) mgr.setBass2Model(selection.realtime);
            engineTelemetry.registerResolution('bass2-model303', selection.persisted, 'user-initiated');
        };
        const bass2Type: OscillatorType = tb303ModelFamily(modelB2) === 'jc303' ? 'jc303' : 'open303';
        return (
        <div className="absolute top-4 right-6 pointer-events-none">
            <div className="pointer-events-auto flex flex-col gap-2 p-2 rounded-lg bg-zinc-950/80 border border-pink-500/20 w-fit">
                <ChassisOnly>
                    <OscillatorPanelArt type={bass2Type} height={64} />
                </ChassisOnly>
                <OscillatorVariantSelector
                    type={bass2Type}
                    selected={bass2.waveform}
                    onChange={(w) => updateBass2({ waveform: w as '303-saw' | '303-sqr' })}
                    accentColor="pink"
                />
                <ChassisDeckPortal>
                    <Voice303Selector
                        model={modelB2}
                        onChange={handleBass2VoiceChange}
                        accentColor="pink"
                        {...highFidExtraProps(bass2.model303Extra, updateBass2)}
                    />
                </ChassisDeckPortal>
            </div>
        </div>
        );
    }, [bass2.waveform, bass2.engine303, bass2.model303, bass2.model303Extra, updateBass2, audioEngine]);

    const samplerChild = useMemo(() => (
        <div className="pointer-events-auto bg-gray-900/90 rounded-lg border border-purple-500/30 backdrop-blur-sm">
            <SamplerPanel
                params={sampler}
                onChange={(u) => updateSampler(u)}
                onParamChange={handleSamplerParamChange}
                onLoadSample={handleLoadSample}
                audioContext={audioEngine?.context!}
                audioEngine={audioEngine || undefined}
                activeBankIdx={activeSamplerBank}
                onBankChange={setActiveSamplerBank}
                onOpenEditor={() => setIsVoiceEditorOpen(true)}
                isVoiceEditorOpen={isVoiceEditorOpen}
                ttsPhrases={ttsPhrases}
                onTtsPhraseChange={handleTtsPhraseChange}
                onGenerateTTS={handleGenerateTTS}
                onGenerateVocals={handleGenerateVocals}
                loadedBanks={loadedBanks}
                sampleBuffer={sampleBuffers[activeSamplerBank]}
                sliceHighlightRef={sliceHighlightRef}
                melodicMode={melodicMode}
                onMelodicModeChange={setMelodicMode}
                multisampleReady={multisampleReady}
                multisampleProcessing={multisampleProcessing}
                alignment={activeAlignment}
                onAlignmentChange={(newAlignment) => {
                    audioEngine?.setAlignment?.(activeSamplerBank, newAlignment);
                    setActiveAlignment(newAlignment);
                }}
                onHarmonize={(_bank, chordType, mix) => {
                    const preset = HARMONIZE_PRESETS.layers();
                    preset.customIntervals = layersIntervalsForChord(chordType);
                    if (typeof mix === 'number') preset.busGain = mix;
                    handleHarmonizerConfigChange(preset, true);
                    return Promise.resolve();
                }}
            />
        </div>
    ), [sampler, updateSampler, handleSamplerParamChange, audioEngine, setIsVoiceEditorOpen, isVoiceEditorOpen, activeSamplerBank, handleLoadSample, ttsPhrases, handleTtsPhraseChange, handleGenerateTTS, handleGenerateVocals, loadedBanks, sampleBuffers, melodicMode, multisampleReady, multisampleProcessing, activeAlignment, setActiveAlignment, setActiveSamplerBank, sliceHighlightRef, setMelodicMode, handleHarmonizerConfigChange]);

    return { synthAChild, synthBChild, bass2Child, samplerChild };
}
