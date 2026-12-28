import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDevice, stubWebGpu } from '@/webgpu/__tests__/fakeGraphics';
import { stageGpuObjects } from '../gpu/resourceScope';
import { createStageRenderer } from '../gpu/stageRenderer';
import { testSong } from '../testSong';
import { buildStageTimeline } from '../timeline';

vi.mock('../gpu/glyphAtlas', () => ({ rasterizeGlyphs: () => ({ data: new Uint8Array(4), width: 2, height: 2, columns: 1, rows: 1 }) }));

const GLYPHS = { chars: 'AB', advance: [0.7, 0.7] };
const TL = buildStageTimeline({ audio: testSong({ tempo: 120, measures: 1, kick: 'x---', lead: [['C3', 1, false]] }), phrases: [], seed: 1 });
const OPTIONS = { scene: 'acid', calm: false, flashes: true } as const;

/** A device that counts what is made and destroyed by itself, apart from STAGE's own count. */
function countingDevice() {
  const alive = new Set<object>();
  const made = (props: object) => {
    const resource = { ...props, createView: () => ({}), destroy: vi.fn(() => { expect(alive.delete(resource)).toBe(true); }) };
    alive.add(resource);
    return resource;
  };
  const base = fakeDevice();
  const device = {
    ...base,
    createSampler: vi.fn(() => ({})),
    createBuffer: vi.fn(({ size }: GPUBufferDescriptor) => made({ size })),
    createTexture: vi.fn(({ size }: { size: [number, number] }) => made({ width: size[0], height: size[1] })),
    queue: { ...base.queue, writeTexture: vi.fn() },
  };
  return { alive, device: device as unknown as GPUDevice, submits: device.queue.submit, pipelines: device.createRenderPipelineAsync };
}
const target = (width: number, height: number) => ({ width, height, createView: () => ({}) }) as unknown as GPUTexture;

beforeEach(() => {
  stubWebGpu();
  vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 });
});
afterEach(() => vi.unstubAllGlobals());

describe('createStageRenderer', () => {
  it('destroys every buffer and texture it made, whatever it drew', async () => {
    const { alive, device } = countingDevice();
    const renderer = await createStageRenderer(device, 'bgra8unorm', GLYPHS);
    for (const [w, h] of [[640, 360], [1280, 720], [360, 640]]) renderer.render(TL, 1, target(w, h), OPTIONS);
    expect(alive.size).toBeGreaterThan(5);
    expect(stageGpuObjects()).toBe(alive.size);
    renderer.dispose();
    expect(alive.size).toBe(0);
    expect(stageGpuObjects()).toBe(0);
  });

  it('does not grow while it draws', async () => {
    const { alive, device } = countingDevice();
    const renderer = await createStageRenderer(device, 'bgra8unorm', GLYPHS);
    for (let i = 0; i < 30; i++) renderer.render(TL, i / 30, target(640, 360), { ...OPTIONS, live: true });
    const settled = alive.size;
    for (let i = 30; i < 90; i++) renderer.render(TL, i / 30, target(640, 360), { ...OPTIONS, live: true });
    expect(alive.size).toBe(settled);
    renderer.dispose();
  });

  it('makes the MSAA target once, and gives it back with the others or when MSAA ends', async () => {
    const { alive, device } = countingDevice();
    const renderer = await createStageRenderer(device, 'bgra8unorm', GLYPHS);
    const at = (msaa: boolean) => renderer.render(TL, 1, target(640, 360), OPTIONS, { hdr: false, msaa });
    expect(() => at(true)).toThrow('prepared');
    await renderer.prepare('msaa');
    at(false);
    const without = alive.size;
    at(true);
    at(true);
    expect(alive.size).toBe(without + 1);
    at(false);
    expect(alive.size).toBe(without);
    at(true);
    renderer.dispose();
    expect(alive.size).toBe(0);
  });

  it('keeps nothing when a pipeline cannot be built', async () => {
    const { alive, device, pipelines } = countingDevice();
    pipelines.mockRejectedValueOnce(new Error('lost'));
    await expect(createStageRenderer(device, 'bgra8unorm', GLYPHS)).rejects.toThrow('lost');
    expect(alive.size).toBe(0);
  });
});
