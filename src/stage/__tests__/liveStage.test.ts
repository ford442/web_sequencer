import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GpuCanvasSession, GpuCanvasSessionOptions } from '@/webgpu/gpuCanvasSession';
import { resetGpuDspGateForTests, submitDsp } from '@/webgpu/gpuDspGate';
import { transportPlayhead } from '@/sequencer/transportPlayhead';
import { startLiveStage, type LiveStage, type StageStatus } from '../liveStage';
import { testSong } from '../testSong';
import { buildStageTimeline } from '../timeline';

const gpuFrames: number[] = [];
const flatFrames: number[] = [];
let finishFrame: (() => void) | null = null;
let session: GpuCanvasSessionOptions;
const ended = vi.fn();

vi.mock('../gpu/glyphAtlas', () => ({ glyphSetFor: () => ({ chars: 'A', advance: [1] }) }));
vi.mock('../gpu/stageRenderer', () => ({
  createStageRenderer: () => Promise.resolve({ render: (_: unknown, time: number) => gpuFrames.push(time), dispose: vi.fn() }),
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
async function withGpu(gpuMs = 2): Promise<void> {
  const device = { queue: { onSubmittedWorkDone: () => new Promise<void>((resolve) => {
    finishFrame = resolve;
    setTimeout(resolve, gpuMs);
  }) } };
  const surface = { format: 'bgra8unorm', context: { configure: vi.fn(), getCurrentTexture: () => ({}) } };
  running = await session.create(device as never, surface as never) as GpuCanvasSession;
  running.start?.();
}

beforeEach(() => {
  vi.useFakeTimers();
  resetGpuDspGateForTests();
  localStorage.clear();
  gpuFrames.length = flatFrames.length = 0;
  statuses = [];
  ended.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never);
  live = startLiveStage({
    view: window, gpuCanvas: document.createElement('canvas'), flatCanvas: document.createElement('canvas'),
    timeline: () => TL,
    look: () => ({ scene: 'acid', calm: false, flashes: true }),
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
