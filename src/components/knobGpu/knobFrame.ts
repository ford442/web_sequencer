/** Batches one frame of knobs into a single command buffer. */

import { getPrefersReducedMotion, resolveKnobTimeUniform } from '../knobMotion';
import { syncCanvasSize, type ConfiguredCanvas } from '../../webgpu/configureCanvas';
import { showKnobSurface } from './knobSurface';

export interface KnobSlot {
    /** The Canvas2D canvas React owns; hidden once the GPU one below has drawn. */
    canvas: HTMLCanvasElement;
    /** Swapchain + its configured size (shared `configureCanvas` helper). */
    surface: ConfiguredCanvas;
    getValue: () => number;
    uniformBuffer: GPUBuffer;
    /** Pipeline compiled for this slot's material (shared per material). */
    pipeline: GPURenderPipeline;
    bindGroup: GPUBindGroup;
    dirty: boolean;
    /** The GPU canvas has drawn and replaced the Canvas2D one. */
    shown: boolean;
    /** Drag / hover / keyboard-focus — only this knob advances the time uniform. */
    animated: boolean;
    inViewport: boolean;
    observer: IntersectionObserver | null;
}

/** time, value, width, height — rewritten per slot, so a frame allocates nothing for it. */
const scratchUniforms = new Float32Array(4);

/**
 * Encode the in-viewport slots of `ids`, in order, and submit them together.
 * A slot that throws is counted in `failures` and skipped; so is a failed submit.
 */
export function drawKnobFrame(
    device: GPUDevice,
    slots: ReadonlyMap<number, KnobSlot>,
    ids: readonly number[],
    nowSeconds: number,
): { submitted: boolean; failures: number } {
    const encoder = device.createCommandEncoder();
    const drawn: KnobSlot[] = [];
    let submitted = false;
    let failures = 0;
    const reduced = getPrefersReducedMotion();

    for (const id of ids) {
        const slot = slots.get(id);
        if (!slot || !slot.inViewport) continue;
        try {
            syncCanvasSize(slot.surface);

            scratchUniforms[0] = resolveKnobTimeUniform(nowSeconds, slot.animated, reduced);
            scratchUniforms[1] = slot.getValue();
            scratchUniforms[2] = slot.surface.width;
            scratchUniforms[3] = slot.surface.height;
            device.queue.writeBuffer(slot.uniformBuffer, 0, scratchUniforms);

            const pass = encoder.beginRenderPass({
                colorAttachments: [{
                    view: slot.surface.context.getCurrentTexture().createView(),
                    loadOp: 'clear',
                    clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    storeOp: 'store',
                }],
            });

            pass.setPipeline(slot.pipeline);
            pass.setBindGroup(0, slot.bindGroup);
            pass.draw(3);
            pass.end();
            drawn.push(slot);
        } catch {
            failures++;
        }
    }

    if (drawn.length > 0) {
        try {
            device.queue.submit([encoder.finish()]);
            submitted = true;
            for (const slot of drawn) {
                if (slot.shown) continue;
                slot.shown = true;
                showKnobSurface(slot.canvas, slot.surface);
            }
        } catch {
            failures++;
        }
    }
    return { submitted, failures };
}
