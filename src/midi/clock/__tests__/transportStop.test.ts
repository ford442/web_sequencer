import { describe, expect, it, vi } from 'vitest';
import { TransportClockController } from '../TransportClockController';

vi.mock('../InternalClockAdapter', () => ({
  InternalClockAdapter: class {
    onStep = () => () => undefined;
    start = () => undefined;
    stop = () => undefined;
    dispose = () => undefined;
  },
}));

describe('TransportClockController.onStop', () => {
  it('says whether anything was playing', () => {
    const controller = new TransportClockController();
    controller.setContext({ sampleRate: 48000 } as AudioContext);
    const onStop = vi.fn();
    const off = controller.onStop(onStop);
    // What useScheduler does on PLAY: the effect for "stopped" is cleaned up first.
    controller.stop();
    controller.start();
    controller.stop();
    controller.stop();
    expect(onStop.mock.calls).toEqual([[false], [true], [false]]);
    off();
    controller.start();
    controller.stop();
    expect(onStop).toHaveBeenCalledTimes(3);
  });
});
