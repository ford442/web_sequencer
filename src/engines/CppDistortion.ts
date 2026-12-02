// @mode: bridge
// Main-thread side of the "C++ distortion" (#1663).
//
// The DSP is the `cdst_*` half of emscripten/cpp_osc.cpp — a Padé [7/6] tanh soft
// clip with an exponential drive law, f32x4 SIMD where the build has it — in
// public/cpp_osc.wasm, run per synth voice by
// src/audio-worklets/cpp-distortion-processor.ts. It is the same module the
// `cpp-*` oscillator and the C++ filter run from, so it is compiled by the one
// shared loader (`loadCppOscModule`: fetch + compile, once per page, the SIMD or
// the same-output scalar build) and a build that is missing the distortion exports
// fails the release gate, not a note.
//
// Everything else — pooled nodes, readiness probe, fallback reasons — is
// `WasmDistortionStage`. The distortion is independent of the oscillator and of
// the filter: JS, WASM OSC, Rust, C++, DWGS, WebGPU, Pyodide and WAV voices can
// all select it, after any filter source.

import { resolvePublicAsset } from '@/utils/engineTelemetry/publicAsset';
import { CPP_DISTORTION_PROCESSOR } from '../audio-worklets/cppDistortion';
import { CPP_OSC_WASM, loadCppOscModule } from './CppOscillator';
import {
    WasmDistortionStage,
    type DistortionModuleLoad,
    type DistortionStageSpec,
} from './WamDistortion';
import { getDistortionStage, setDistortionStage } from './distortionStages';

export const CPP_DISTORTION_SPEC: DistortionStageSpec = {
    source: 'cpp',
    processor: CPP_DISTORTION_PROCESSOR,
    moduleName: CPP_OSC_WASM,
    tag: 'CppDistortion',
};

export class CppDistortion extends WasmDistortionStage {
    constructor(processorUrl: string) {
        super(processorUrl, resolvePublicAsset(CPP_OSC_WASM), CPP_DISTORTION_SPEC);
    }

    protected override loadModule(): Promise<DistortionModuleLoad> {
        return loadCppOscModule();
    }
}

export function setCppDistortion(distortion: CppDistortion | null): void {
    setDistortionStage('cpp', distortion);
}

export function getCppDistortion(): WasmDistortionStage | null {
    return getDistortionStage('cpp');
}
