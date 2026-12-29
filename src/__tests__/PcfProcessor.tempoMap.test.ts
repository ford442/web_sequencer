// The pattern of the PCF worklet on step times it is given (#1828). The filter itself: PcfProcessor.test.ts.

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EventType } from '../shared/rt/eventLayout';
import { MessageEventSink } from '../shared/rt/eventTransport';
import { PcfParam } from '../shared/rt/pcfEvents';

class StubPort {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  postMessage = vi.fn();
  start = vi.fn();
  close = vi.fn();
  dispatchMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

class StubAudioWorkletProcessor {
  readonly port = new StubPort();
  process(_inputs: Float32Array[][], _outputs: Float32Array[][], _params: Record<string, Float32Array>): boolean {
    return true;
  }
}

let Processor: new (options?: unknown) => StubAudioWorkletProcessor;
const getProcessor = (options?: unknown) => new Processor(options);
const makeStereoInput = (length: number): Float32Array[][] => [[new Float32Array(length).fill(1), new Float32Array(length).fill(1)]];
const makeStereoOutput = (length: number): Float32Array[][] => [[new Float32Array(length), new Float32Array(length)]];

beforeAll(async () => {
  Object.assign(globalThis, {
    AudioWorkletProcessor: StubAudioWorkletProcessor,
    sampleRate: 44100,
    registerProcessor: (_name: string, ctor: typeof Processor) => { Processor = ctor; },
  });
  await import('../audio-worklets/pcf-processor');
});

describe('PcfProcessor in a song whose tempo changes (#1828)', () => {
  const BLOCK = 128;
  const SR = 44100;
  type Inner = { currentStep: number };

  /** Blocks in which the pattern moved: [first frame of the block, step]. */
  function moves(proc: StubAudioWorkletProcessor, blocks: number): [number, number][] {
    const g = globalThis as Record<string, unknown>;
    const out: [number, number][] = [];
    try {
      for (let b = 0; b < blocks; b++) {
        g.currentFrame = b * BLOCK;
        g.currentTime = (b * BLOCK) / SR;
        const before = (proc as unknown as Inner).currentStep;
        proc.process(makeStereoInput(BLOCK), makeStereoOutput(BLOCK), {});
        const after = (proc as unknown as Inner).currentStep;
        if (after !== before) out.push([b * BLOCK, after]);
      }
    } finally {
      delete g.currentFrame;
      delete g.currentTime;
    }
    return out;
  }

  it('moves an offline pattern on the step times it is given, then at the last step\'s length', () => {
    const stepTimes = [0, 0.1, 0.25, 0.3];
    const proc = getProcessor({ processorOptions: {
      enabled: true, pattern: [10, 20, 30, 40, 50, 60, 70, 80], transport: { playing: true, bpm: 120, stepTimes },
    } });
    const seen = moves(proc, 160);
    const want = [0.1, 0.25, 0.3, 0.35, 0.4, 0.45].map((t) => t * SR);
    expect(seen.map(([, step]) => step)).toEqual([1, 2, 3, 4, 5, 6]);
    seen.forEach(([frame], i) => {
      expect(want[i]).toBeGreaterThanOrEqual(frame - 1);
      expect(want[i]).toBeLessThanOrEqual(frame + BLOCK + 1);
    });
  });

  it('takes a live pattern\'s steps from records, and counts for itself again after', () => {
    const proc = getProcessor({ processorOptions: { enabled: true, pattern: [10, 20, 30, 40] } });
    const sink = new MessageEventSink({ postMessage: (message) => proc.port.dispatchMessage(message) });
    proc.port.dispatchMessage({ type: 'attach-events', data: sink.transport });
    proc.port.dispatchMessage({ type: 'set-transport', data: { playing: true, bpm: 300, stepIndex: 0 } });
    proc.port.dispatchMessage({ type: 'set-transport', data: { external: true } });
    sink.push(1000, EventType.Param, PcfParam.PatternStep, 5);
    sink.flush();
    expect(moves(proc, 60)).toEqual([[7 * BLOCK, 1]]);
    proc.port.dispatchMessage({ type: 'set-transport', data: { external: false } });
    expect(moves(proc, 60).length).toBeGreaterThan(0);
  });
});
