import { useCallback } from 'react'
import { automationStore } from '../../stores/automationStore'
import { midiKnob } from '../../midi/noteOut'
import type { AutomationTarget, Bass2Params, HatParams, KickParams, SamplerBankParams, SamplerParams, SnareParams, SynthParams } from '../../types'
import { MACRO_AUTOMATION_TARGETS, isMacroAutomationParam, macroControlValue } from '../../engines/MacroParams'

export function useSynthParamHandlers(deps: {
    updateSynthA: (updates: Partial<SynthParams>) => void;
    updateSynthB: (updates: Partial<SynthParams>) => void;
    updateBass2: (updates: Partial<Bass2Params>) => void;
    updateKick: (updates: Partial<KickParams>) => void;
    updateSnare: (updates: Partial<SnareParams>) => void;
    updateClosedHat: (updates: Partial<HatParams>) => void;
    updateOpenHat: (updates: Partial<HatParams>) => void;
    setSampler: React.Dispatch<React.SetStateAction<SamplerParams>>;
    activeSamplerBank: number;
    currentStepRef: React.MutableRefObject<number>;
    samplerRef: React.MutableRefObject<SamplerParams>;
}) {
    const {
        updateSynthA, updateSynthB, updateBass2, updateKick, updateSnare,
        updateClosedHat, updateOpenHat, setSampler, activeSamplerBank,
        currentStepRef, samplerRef,
    } = deps;

    const handleSynthChange = useCallback((isA: boolean, id: string, val: number) => {
        const updater = isA ? updateSynthA : updateSynthB;
        const target: AutomationTarget = isA ? 'synthA' : 'synthB';
        midiKnob(target, id, val);
        if (isMacroAutomationParam(id)) {
            // Macro knobs live in SynthParams.macro (the updater merges it field by field).
            const knob = Math.max(0, Math.min(1, val));
            updater({ macro: { [MACRO_AUTOMATION_TARGETS[id].field]: macroControlValue(id, knob) } });
            if (automationStore.isParameterArmed(target, id)) {
                const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
                automationStore.recordPoint(target, id, { step, value: knob });
            }
            return;
        }
        let realVal = val;
        if (id === 'pitch') realVal = Math.floor(val * 48 - 24);
        else if (id === 'filterCutoff') realVal = val * 8000;
        else if (id === 'filterResonance') realVal = val * 20;
        else if (id === 'filterMode') realVal = Math.round(val);
        else if (id === 'decay') realVal = val * 2;
        else if (id === 'release') realVal = val * 2;
        else if (id === 'length') realVal = val * 2;
        updater({ [id]: realVal });
        if (automationStore.isParameterArmed(target, id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint(target, id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateSynthA, updateSynthB, currentStepRef]);

    const handleBass2Change = useCallback((id: string, val: number) => {
        midiKnob('bass2', id, val);
        let realVal = val;
        if (id === 'waveform') realVal = val > 0.5 ? 1 : 0;
        else if (id === 'cutoff') realVal = val * 8000;
        else if (id === 'resonance') realVal = val * 20;
        else if (id === 'filterMode') realVal = Math.round(val);
        else if (id === 'decay') realVal = val * 2;
        else if (id === 'pitch') realVal = Math.floor(val * 48 - 24);
        updateBass2({ [id]: realVal });
        if (automationStore.isParameterArmed('bass2', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint('bass2', id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateBass2, currentStepRef]);

    const handleKickChange = useCallback((id: string, val: number) => {
        midiKnob('kick', id, val);
        let realVal = val;
        if (id === 'pitch') realVal = val * 130 + 20;
        updateKick({ [id]: realVal });
        if (automationStore.isParameterArmed('kick', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint('kick', id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateKick, currentStepRef]);

    const handleSnareChange = useCallback((id: string, val: number) => {
        midiKnob('snare', id, val);
        let realVal = val;
        if (id === 'tone') realVal = val * 300 + 100;
        else if (id === 'noise') realVal = val * 7000 + 1000;
        else if (id === 'decay') realVal = val * 0.5;
        updateSnare({ [id]: realVal });
        if (automationStore.isParameterArmed('snare', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint('snare', id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateSnare, currentStepRef]);

    const handleClosedHatChange = useCallback((id: string, val: number) => {
        midiKnob('closedHat', id, val);
        updateClosedHat({ [id]: val });
        if (automationStore.isParameterArmed('closedHat', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint('closedHat', id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateClosedHat, currentStepRef]);

    const handleOpenHatChange = useCallback((id: string, val: number) => {
        midiKnob('openHat', id, val);
        updateOpenHat({ [id]: val });
        if (automationStore.isParameterArmed('openHat', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint('openHat', id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [updateOpenHat, currentStepRef]);

    const handleSamplerChange = useCallback((id: string, val: number) => {
        midiKnob('sampler', id, val);
        let realVal = val;
        if (id === 'playbackSpeed') realVal = val * 4.0;
        else if (id === 'filterCutoff') realVal = val * 20000;
        else if (id === 'filterResonance') realVal = val * 20;
        setSampler(prev => {
            const next = [...prev];
            const currentBank = next[activeSamplerBank];
            next[activeSamplerBank] = { ...currentBank, [id]: realVal };
            return next;
        });
        if (automationStore.isParameterArmed('sampler', id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            let norm = val;
            if (id === 'filterCutoff') norm = Math.max(0, Math.min(1, val / 20000));
            else if (id === 'filterResonance') norm = Math.max(0, Math.min(1, val / 20));
            else if (id === 'volume') norm = Math.max(0, Math.min(1, val));
            automationStore.recordPoint('sampler', id, { step, value: norm });
        }
    }, [activeSamplerBank, setSampler, currentStepRef]);

    const handleSamplerParamChange = useCallback((bankIdx: number, key: string, val: unknown) => {
        setSampler(prev => {
            const next = [...prev];
            const currentBank = next[bankIdx];
            if (currentBank) {
                const nextBank: SamplerBankParams = { ...currentBank };
                // `key` names one of many differently-typed SamplerBankParams fields;
                // the caller supplies a matching value at runtime for the given key.
                (nextBank as unknown as Record<string, unknown>)[key] = val;
                next[bankIdx] = nextBank;
            }
            samplerRef.current = next;
            return next;
        });
    }, [setSampler, samplerRef]);

    const onSynthAParamChange = useCallback((id: string, v: number) => handleSynthChange(true, id, v), [handleSynthChange]);
    const onSynthBParamChange = useCallback((id: string, v: number) => handleSynthChange(false, id, v), [handleSynthChange]);
    const onBass2ParamChange = useCallback((id: string, v: number) => handleBass2Change(id, v), [handleBass2Change]);

    return {
        handleSynthChange,
        handleBass2Change,
        handleKickChange,
        handleSnareChange,
        handleClosedHatChange,
        handleOpenHatChange,
        handleSamplerChange,
        handleSamplerParamChange,
        onSynthAParamChange,
        onSynthBParamChange,
        onBass2ParamChange,
    };
}
