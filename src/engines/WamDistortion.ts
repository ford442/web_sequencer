// @mode: bridge
// Main-thread side of the "WASM OSC distortion" (#1663): a post-filter waveshaper
// stage. The DSP is assembly/distortion.ts, exported by src/wasm/wamFilter.wasm and
// run per synth voice by src/audio-worklets/wam-distortion-processor.ts. Everything
// else — pooled nodes, readiness probe, fallback reasons — is `DistortionStage`, shared
// with the C++ OSC distortion (`CppDistortion`).

import { WAM_DISTORTION_PROCESSOR } from '../audio-worklets/wamDistortion';
import { DistortionStage, type DistortionStageNode, type DistortionStageSpec } from './DistortionStage';
import { getDistortionStage, setDistortionStage } from './distortionStages';

export type { DistortionModuleLoad } from './DistortionStage';
export type WamDistortionNode = DistortionStageNode;

export const WAM_DISTORTION_SPEC: DistortionStageSpec = {
    source: 'wam',
    processor: WAM_DISTORTION_PROCESSOR,
    moduleName: 'wamFilter.wasm',
    tag: 'WamDistortion',
};

export class WamDistortion extends DistortionStage {
    constructor(processorUrl: string, wasmUrl: string) {
        super(processorUrl, wasmUrl, WAM_DISTORTION_SPEC);
    }
}

export function setWamDistortion(distortion: WamDistortion | null): void {
    setDistortionStage('wam', distortion);
}

export function getWamDistortion(): DistortionStage | null {
    return getDistortionStage('wam');
}
