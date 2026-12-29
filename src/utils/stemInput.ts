/** App state → the input of an offline render: stem export, STAGE, the agent hook and the track freeze. */
import type { AppState } from '../contexts/AppStateContext';
import { tempoMapStore } from '../stores/tempoMapStore';
import { transportMixStore } from '../stores/transportMixStore';
import type { StemExportInput } from './stemExportTypes';

export type StemInputState = Pick<AppState,
    | 'songStructure' | 'arrangement' | 'trackStorage' | 'pattern' | 'tempo'
    | 'synthA' | 'synthB' | 'bass2' | 'kick' | 'snare' | 'closedHat' | 'openHat' | 'sampler'
    | 'audioEngine' | 'pyodide' | 'sampleBuffers' | 'isHarmonizeActive' | 'currentScale'>;

/** Mute / solo, note FX and automation lanes are left out: the render reads their live stores. */
export function stemInputOf(s: StemInputState): StemExportInput {
    const meter = transportMixStore.meterRef.current;
    return {
        songStructure: s.songStructure,
        arrangement: s.arrangement,
        trackStorage: s.trackStorage,
        currentPattern: s.pattern,
        tempo: s.tempo,
        tempoMap: tempoMapStore.ref.current ?? undefined,
        timeSignature: meter.timeSignature,
        stepCount: meter.stepCount,
        trackLengths: meter.trackLengths,
        params: {
            synthA: s.synthA, synthB: s.synthB, bass2: s.bass2,
            kick: s.kick, snare: s.snare, closedHat: s.closedHat, openHat: s.openHat,
            sampler: s.sampler,
        },
        engines: {
            webGpuEngine: s.audioEngine?.webGpuEngine,
            wasmEngine: s.audioEngine?.wasmEngine,
            pyodide: s.pyodide,
        },
        sampleBuffers: s.sampleBuffers,
        harmonizerActive: s.isHarmonizeActive,
        vocal: {
            alignments: s.sampler.map((_, bank) => s.audioEngine?.getAlignment?.(bank) ?? null),
            tuning: s.currentScale,
        },
    };
}
