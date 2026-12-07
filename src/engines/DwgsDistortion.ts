// @mode: bridge
// Main-thread side of the "DWGS distortion" (#1663).
//
// The DSP is the `ddst_*` half of dwgs-audio/src/lib.rs — a biased diode-pair
// saturation with a DC blocker, the Korg-style analog stage Hyphon pairs with the
// DWGS waves — in public/dwgs_osc.wasm, run per synth voice by
// src/audio-worklets/dwgs-distortion-processor.ts. It is the same module the
// `dwgs-*` oscillator and the DWGS filter run from, so it is compiled by the one
// shared loader (`loadDwgsOscModule`: fetch + compile, once per page) and a build
// that is missing the distortion exports fails the release gate, not a note.
//
// Everything else — pooled nodes, readiness probe, fallback reasons — is
// `WasmDistortionStage`. The distortion is independent of the oscillator and of
// the filter: JS, WASM OSC, Rust, C++, DWGS, WebGPU, Pyodide and WAV voices can
// all select it, after any filter source.

import { resolvePublicAsset } from '@/utils/engineTelemetry/publicAsset';
import { DWGS_DISTORTION_PROCESSOR } from '../audio-worklets/dwgsDistortion';
import { DWGS_OSC_WASM, loadDwgsOscModule } from './DwgsOscillator';
import {
    WasmDistortionStage,
    type DistortionModuleLoad,
    type DistortionStageSpec,
} from './WamDistortion';
import { getDistortionStage, setDistortionStage } from './distortionStages';

export const DWGS_DISTORTION_SPEC: DistortionStageSpec = {
    source: 'dwgs',
    processor: DWGS_DISTORTION_PROCESSOR,
    moduleName: DWGS_OSC_WASM,
    tag: 'DwgsDistortion',
};

export class DwgsDistortion extends WasmDistortionStage {
    constructor(processorUrl: string) {
        super(processorUrl, resolvePublicAsset(DWGS_OSC_WASM), DWGS_DISTORTION_SPEC);
    }

    protected override loadModule(): Promise<DistortionModuleLoad> {
        return loadDwgsOscModule();
    }
}

export function setDwgsDistortion(distortion: DwgsDistortion | null): void {
    setDistortionStage('dwgs', distortion);
}

export function getDwgsDistortion(): WasmDistortionStage | null {
    return getDistortionStage('dwgs');
}
