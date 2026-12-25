/** Shader modules and render pipelines of the knobs on one device, one per material. */

import type { KnobMaterial } from '../knobMaterial';
import { buildKnobShaderCode } from './knobShader';

export class KnobPipelineCache {
    readonly format: GPUTextureFormat;
    private readonly device: GPUDevice;
    private readonly byMaterial = new Map<KnobMaterial, Promise<GPURenderPipeline>>();

    constructor(device: GPUDevice, format: GPUTextureFormat) {
        this.device = device;
        this.format = format;
    }

    /**
     * The pipeline for `material`, compiled off the main thread on first use.
     * Rejects when the shader does not compile; the next call tries again.
     */
    load(material: KnobMaterial): Promise<GPURenderPipeline> {
        const cached = this.byMaterial.get(material);
        if (cached) return cached;
        const shaderModule = this.device.createShaderModule({ code: buildKnobShaderCode(material) });
        const pipeline = this.device.createRenderPipelineAsync({
            layout: 'auto',
            vertex: { module: shaderModule, entryPoint: 'vs_main' },
            fragment: {
                module: shaderModule,
                entryPoint: 'fs_main',
                targets: [{ format: this.format }],
            },
            primitive: { topology: 'triangle-list' },
        });
        this.byMaterial.set(material, pipeline);
        pipeline.catch(() => this.byMaterial.delete(material));
        return pipeline;
    }
}
