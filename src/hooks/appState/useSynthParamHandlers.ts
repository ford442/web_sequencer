import { useCallback } from 'react'
import { automationStore } from '../../stores/automationStore'
import { midiKnob } from '../../midi/noteOut'
import type { InstrumentKey } from '../../stores/instrumentStore'
import { assignKnob } from '../../sequencer/modAssign'
import { captureKnob } from '../../sequencer/paramLocks/knobCapture'
import { knobToPatch } from '../../sequencer/paramLocks/knobScale'
import type { Bass2Params, HatParams, KickParams, SamplerBankParams, SamplerParams, SnareParams, SynthParams } from '../../types'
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

    /**
     * One knob move, 0–1. A modulator being assigned takes it as its depth
     * (assignKnob). A held step or motion record takes it as a parameter
     * lock (captureKnob); otherwise it goes to the external gear and the patch,
     * and into the parameter's automation lane when that is armed.
     */
    const moveKnob = useCallback((instrument: InstrumentKey, id: string, val: number, apply: (value: number) => void) => {
        if (assignKnob(instrument, id, val)) return;
        if (captureKnob(instrument, id, val)) return;
        midiKnob(instrument, id, val);
        apply(knobToPatch(instrument, id, val));
        if (automationStore.isParameterArmed(instrument, id)) {
            const step = automationStore.getState().playbackStep || currentStepRef.current || 0;
            automationStore.recordPoint(instrument, id, { step, value: Math.max(0, Math.min(1, val)) });
        }
    }, [currentStepRef]);

    const handleSynthChange = useCallback((isA: boolean, id: string, val: number) => {
        const updater = isA ? updateSynthA : updateSynthB;
        moveKnob(isA ? 'synthA' : 'synthB', id, val, (realVal) => {
            // Macro knobs live in SynthParams.macro (the updater merges it field by field).
            if (isMacroAutomationParam(id)) updater({ macro: { [MACRO_AUTOMATION_TARGETS[id].field]: macroControlValue(id, Math.max(0, Math.min(1, val))) } });
            else updater({ [id]: realVal });
        });
    }, [moveKnob, updateSynthA, updateSynthB]);

    const handleBass2Change = useCallback((id: string, val: number) => {
        moveKnob('bass2', id, val, (realVal) => updateBass2({ [id]: id === 'waveform' ? (val > 0.5 ? 1 : 0) : realVal }));
    }, [moveKnob, updateBass2]);

    const handleKickChange = useCallback((id: string, val: number) => {
        moveKnob('kick', id, val, (realVal) => updateKick({ [id]: realVal }));
    }, [moveKnob, updateKick]);

    const handleSnareChange = useCallback((id: string, val: number) => {
        moveKnob('snare', id, val, (realVal) => updateSnare({ [id]: realVal }));
    }, [moveKnob, updateSnare]);

    const handleClosedHatChange = useCallback((id: string, val: number) => {
        moveKnob('closedHat', id, val, (realVal) => updateClosedHat({ [id]: realVal }));
    }, [moveKnob, updateClosedHat]);

    const handleOpenHatChange = useCallback((id: string, val: number) => {
        moveKnob('openHat', id, val, (realVal) => updateOpenHat({ [id]: realVal }));
    }, [moveKnob, updateOpenHat]);

    const handleSamplerChange = useCallback((id: string, val: number) => {
        moveKnob('sampler', id, val, (realVal) => setSampler(prev => {
            const next = [...prev];
            next[activeSamplerBank] = { ...next[activeSamplerBank], [id]: realVal };
            return next;
        }));
    }, [moveKnob, activeSamplerBank, setSampler]);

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
