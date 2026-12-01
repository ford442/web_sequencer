// @mode: bridge
// Main-thread side of the "Rust distortion" (#1663).
//
// The DSP is the `rdst_*` half of rust-audio/src/lib.rs — a drive-controlled
// soft-clip waveshaper, f32x4 lanes in the shipped path — in public/rust_osc.wasm,
// run per synth voice by src/audio-worklets/rust-distortion-processor.ts. It is the
// same module the `rust-*` oscillator and the Rust filter run from, so it is
// compiled by the one shared loader (`loadRustOscModule`: fetch + SIMD validate +
// compile, once per page) and a build that is missing the distortion exports fails
// the release gate, not a note.
//
// Everything else — pooled nodes, readiness probe, fallback reasons — is
// `WasmDistortionStage`. The distortion is independent of the oscillator and of the
// filter: JS, WASM OSC, C++, DWGS, WebGPU, Pyodide, WAV and `rust-*` voices can all
// select it, after any filter source.

import { resolvePublicAsset } from '@/utils/engineTelemetry/publicAsset';
import { RUST_DISTORTION_PROCESSOR } from '../audio-worklets/rustDistortion';
import { RUST_OSC_WASM, loadRustOscModule } from './RustOscillator';
import {
    WasmDistortionStage,
    type DistortionModuleLoad,
    type DistortionStageSpec,
} from './WamDistortion';
import { getDistortionStage, setDistortionStage } from './distortionStages';

export const RUST_DISTORTION_SPEC: DistortionStageSpec = {
    source: 'rust',
    processor: RUST_DISTORTION_PROCESSOR,
    moduleName: RUST_OSC_WASM,
    tag: 'RustDistortion',
};

export class RustDistortion extends WasmDistortionStage {
    constructor(processorUrl: string) {
        super(processorUrl, resolvePublicAsset(RUST_OSC_WASM), RUST_DISTORTION_SPEC);
    }

    protected override loadModule(): Promise<DistortionModuleLoad> {
        return loadRustOscModule();
    }
}

export function setRustDistortion(distortion: RustDistortion | null): void {
    setDistortionStage('rust', distortion);
}

export function getRustDistortion(): WasmDistortionStage | null {
    return getDistortionStage('rust');
}
