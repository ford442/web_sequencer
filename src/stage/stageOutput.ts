/// <reference types="@webgpu/types" />
/**
 * What live STAGE asks of the display and the GPU, decided without either.
 * The video export and the Canvas2D scene never come here: they are SDR sRGB.
 */
import type { CanvasConfig } from '@/webgpu/configureCanvas';
import type { GraphicsQuality } from '@/webgpu/graphicsQuality';

export interface StageOutput {
  /** The target is a display-p3 float canvas with extended tone mapping. */
  hdr: boolean;
  /** Draw the shapes with four samples a pixel. */
  msaa: boolean;
}

export const SDR_OUTPUT: StageOutput = { hdr: false, msaa: false };

/** GPU time per frame above which the picture gets cheaper, and below which it may get better. */
export const SLOW_GPU_MS = 9;
export const FAST_GPU_MS = 3;

/** CALM stays SDR: nothing in it is brighter than the page. */
export function wantsHdr(hdrDisplay: boolean, quality: GraphicsQuality, calm: boolean): boolean {
  return hdrDisplay && quality !== 'low' && !calm;
}

export function stageCanvasConfig(hdr: boolean, preferred: GPUTextureFormat): Required<Pick<CanvasConfig, 'format' | 'colorSpace' | 'toneMapping'>> {
  return hdr
    ? { format: 'rgba16float', colorSpace: 'display-p3', toneMapping: 'extended' }
    : { format: preferred, colorSpace: 'srgb', toneMapping: 'standard' };
}

/**
 * Whether 4× MSAA fits: `untried` until frames have shown time to spare, `off`
 * for good once frames with it were slow (until the size or the quality changes).
 */
export type MsaaState = 'untried' | 'on' | 'off';

export function judgeMsaa(state: MsaaState, quality: GraphicsQuality, meanMs: number): MsaaState {
  if (quality !== 'high') return 'untried';
  if (state === 'untried' && meanMs < FAST_GPU_MS) return 'on';
  return state === 'on' && meanMs > SLOW_GPU_MS ? 'off' : state;
}
