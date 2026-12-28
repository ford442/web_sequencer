import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuCanvasSession, GpuCanvasSessionOptions } from '@/webgpu/gpuCanvasSession';
import { resetGpuDspGateForTests, submitDsp } from '@/webgpu/gpuDspGate';
import { transportPlayhead } from '@/sequencer/transportPlayhead';
import { resetGraphicsQualityForTests, setGraphicsQuality } from '@/webgpu/graphicsQuality';
import type { StageOutput } from '../stageOutput';
import { startLiveStage, type LiveStage, type StageStatus } from '../liveStage';
import { testSong } from '../testSong';
import { buildStageTimeline } from '../timeline';

const gpuFrames: number[] = [];
const outputs: StageOutput[] = [];
const hdrDisplay = Object.assign(new EventTarget(), { matches: false });
let calm = false;
const flatFrames: number[] = [];
let finishFrame: (() => void) | null = null;
let session: GpuCanvasSessionOptions;
const ended = vi.fn();

vi.mock('../gpu/glyphAtlas', () => ({ glyphSetFor: () => ({ chars: 'A', advance: [1] }) }));
vi.mock('../gpu/stageRenderer', () => ({
  createStageRenderer: () => Promise.resolve({
    prepare: () => Promise.resolve(),
    render: (_tl: unknown, time: number, _target: unknown, _options: unknown, output: StageOutput) => {
      gpuFrames.push(time);
      outputs.push(output);
    },
    dispose: vi.fn(),
  }),
}));
vi.mock('../canvas2d', () => ({ createStage2dRenderer: () => ({ render: (_: unknown, time: number) => flatFrames.push(time) }) }));
vi.mock('@/webgpu/gpuCanvasSession', () => ({
  startGpuCanvasSession: (_: unknown, options: GpuCanvasSessionOptions) => {
    session = options;
    return ended;
  },
}));

const TL = buildStageTimeline({ audio: testSong({ tempo: 120, measures: 1, kick: 'x---' }), phrases: [], seed: 1 });
const audioQueue = { submit: vi.fn() } as unknown as GPUQueue;

let live: LiveStage;
let statuses: StageStatus['kind'][];
let running: GpuCanvasSession | null = null;

/** Let `ms` of animation frames pass, the GPU finishing each frame `gpuMs` after it was sent. */
function pass(ms: number): Promise<unknown> {
  return vi.advanceTimersByTimeAsync(ms);
}
function play(): void {
  transportPlayhead.publish(0, {} as never, TL.stepSeconds, { absStep: 0, songStep: null, audioTime: 0 });
}
async function withGpu(gpuMs = 2, toneMaps = true): Promise<Record<string, unknown>> {
  const device = { queue: { onSubmittedWorkDone: () => new Promise<void>((resolve) => {
    finishFrame = resolve;
    setTimeout(resolve, gpuMs);
  }) } };
  let now: GPUCanvasConfiguration | null = null;
  const surface = {
    canvas: { width: 1, height: 1 }, format: 'bgra8unorm', alphaMode: 'opaque', colorSpace: 'srgb', toneMapping: 'standard',
    context: {
      configure: (c: GPUCanvasConfiguration) => { now = toneMaps ? c : { ...c, toneMapping: undefined }; },
      getConfiguration: () => now,
      getCurrentTexture: () => ({}),
    },
  };
  running = await session.create(device as never, surface as never) as GpuCanvasSession;
  running.start?.();
  return surface;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetGpuDspGateForTests();
  localStorage.clear();
  resetGraphicsQualityForTests();
  outputs.length = 0;
  hdrDisplay.matches = calm = false;
  vi.stubGlobal('matchMedia', () => hdrDisplay);
  gpuFrames.length = flatFrames.length = 0;
  statuses = [];
  ended.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
  live = startLiveStage({
    view: window, gpuCanvas: document.createElement('canvas'), flatCanvas: document.createElement('canvas'),
    timeline: () => TL,
    look: () => ({ scene: 'acid', calm, flashes: true }),
    audioEngine: () => ({ context: { currentTime: 0.1, outputLatency: 0, baseLatency: 0 } }) as never,
    onStatus: (s) => statuses.push(s.kind),
  });
});
afterEach(() => {
  live.stop();
  running?.dispose();
  running = null;
  finishFrame = null;
  transportPlayhead.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('startLiveStage', () => {
  it('draws one still picture while nothing plays, and frames while the transport runs', async () => {
    await withGpu();
    await pass(1000);
    expect(gpuFrames).toEqual([-1]);
    play();
    await pass(1000);
    expect(gpuFrames.length).toBeGreaterThan(20);
    transportPlayhead.stop();
    await pass(100);
    const still = gpuFrames.length;
    expect(gpuFrames.at(-1)).toBe(-1);
    await pass(1000);
    expect(gpuFrames).toHaveLength(still);
  });

  it('submits nothing while audio work is on the GPU, and paints without it when that goes on', async () => {
    await withGpu();
    play();
    await pass(200);
    const before = gpuFrames.length;
    submitDsp(audioQueue, []);
    await pass(200);
    expect(gpuFrames).toHaveLength(before);
    expect(flatFrames).toHaveLength(0);
    for (let i = 0; i < 20; i++) {
      submitDsp(audioQueue, []);
      await pass(100);
    }
    expect(gpuFrames).toHaveLength(before);
    expect(flatFrames.length).toBeGreaterThan(5);
    await pass(600);
    expect(gpuFrames.length).toBeGreaterThan(before);
    expect(statuses).toEqual(['gpu', 'gpu-audio', 'gpu']);
  });

  it('never has two frames on the GPU', async () => {
    await withGpu(1e9);
    play();
    await pass(500);
    expect(gpuFrames).toHaveLength(1);
    finishFrame?.();
    await pass(100);
    expect(gpuFrames).toHaveLength(1); // that frame took half a second: the page gets as long
    await pass(600);
    expect(gpuFrames).toHaveLength(2);
  });

  describe('HDR', () => {
    const HDR = { format: 'rgba16float', colorSpace: 'display-p3', toneMapping: 'extended' };
    const SDR = { format: 'bgra8unorm', colorSpace: 'srgb', toneMapping: 'standard' };
    const screen = (hdr: boolean) => {
      hdrDisplay.matches = hdr;
      hdrDisplay.dispatchEvent(new Event('change'));
    };

    it('follows the display the window is on, while nothing plays too', async () => {
      const surface = await withGpu();
      await pass(100);
      expect(surface).toMatchObject(SDR);
      screen(true);
      await pass(100);
      expect(surface).toMatchObject(HDR);
      expect(outputs.at(-1)).toEqual({ hdr: true, msaa: false });
      screen(false);
      await pass(100);
      expect(surface).toMatchObject(SDR);
      expect(outputs.at(-1)?.hdr).toBe(false);
    });

    it('is off for CALM and on low from the very next frame', async () => {
      screen(true);
      const surface = await withGpu();
      play();
      await pass(200);
      expect(surface).toMatchObject(HDR);
      outputs.length = 0;
      calm = true;
      await pass(200);
      expect(outputs.length).toBeGreaterThan(0);
      expect(outputs.every((o) => !o.hdr)).toBe(true);
      expect(surface).toMatchObject(SDR);
      calm = false;
      await pass(200);
      expect(surface).toMatchObject(HDR);
      setGraphicsQuality('low');
      await pass(200);
      expect(surface).toMatchObject(SDR);
    });

    it('stays SDR where the browser has no extended tone mapping', async () => {
      screen(true);
      const surface = await withGpu(2, false);
      play();
      await pass(500);
      expect(surface).toMatchObject(SDR);
      expect(outputs.some((o) => o.hdr)).toBe(false);
    });

    it('changes nothing while audio is on the GPU', async () => {
      const surface = await withGpu();
      play();
      await pass(100);
      submitDsp(audioQueue, []);
      screen(true);
      await pass(200);
      expect(surface).toMatchObject(SDR);
      await pass(300);
      expect(surface).toMatchObject(HDR);
    });
  });

  it('uses MSAA on high once frames leave time for it, and never on auto', async () => {
    await withGpu(1);
    play();
    await pass(5000);
    expect(outputs.some((o) => o.msaa)).toBe(false);
    setGraphicsQuality('high');
    await pass(5000);
    expect(outputs.at(-1)?.msaa).toBe(true);
    setGraphicsQuality('auto');
    outputs.length = 0;
    await pass(500);
    expect(outputs.some((o) => o.msaa)).toBe(false);
  });

  it('gives a hopeless GPU up and frees it', async () => {
    await withGpu(300);
    play();
    await pass(15_000);
    expect(ended).toHaveBeenCalled();
    expect(statuses).toEqual(['gpu', 'simple']);
    expect(flatFrames.length).toBeGreaterThan(20);
  });

  it('paints the simple scene, and says why, without WebGPU', async () => {
    session.onUnavailable?.('no adapter');
    play();
    await pass(500);
    expect(statuses).toEqual(['simple']);
    expect(flatFrames.length).toBeGreaterThan(5);
  });
});
