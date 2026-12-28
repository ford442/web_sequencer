import { midiOutStore } from '../../stores/midiOutStore';
import { midiPortManager } from '../MidiPortManager';
import { AudioTimeMap } from './audioTimeMap';
import type { ClockPlan } from './clockPlan';
import { InternalClockAdapter, type PlanStart } from './InternalClockAdapter';
import { MIDI_PPQN, MIDI_TICKS_PER_STEP, type PlanTiming, type StepCallback, type TransportClock, type TransportSyncTelemetry } from './types';

const SCHEDULE_AHEAD_SEC = 0.5;

/**
 * Master mode: internal AudioWorklet clock + MIDI Start/Stop/Clock on selected output.
 */
export class MasterClockAdapter implements TransportClock {
  private internal: InternalClockAdapter;
  private context: AudioContext;
  private tempo: number;
  private timeMap: AudioTimeMap;
  private outputDeviceId: string | null;
  private running = false;
  private degraded = false;
  private nextPulseIndex = 0;
  /** Absolute step pulse 0 falls on. */
  private startStep = 0;
  /** A pulse and the time it falls on: the others are counted from it. */
  private anchor = { pulse: 0, time: 0 };
  /** The song's tempo map times the steps (#1828); null at one tempo. */
  private plan: ClockPlan | null = null;
  /** The tempo changed in this run: the pulses take their time from the steps. */
  private tempoMoved = false;
  private lastPulseTime = -Infinity;
  private lastStep: { step: number; time: number } | null = null;
  private lastEven: { step: number; time: number } | null = null;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private stepUnsub: (() => void) | null = null;
  private stepListeners = new Set<StepCallback>();
  private readonly planned: boolean;

  constructor(
    context: AudioContext,
    tempo: number,
    swing: number,
    steps: number,
    outputDeviceId: string | null,
    planStart: PlanStart | null = null,
    planTiming: PlanTiming = () => null,
  ) {
    this.context = context;
    this.tempo = tempo;
    this.outputDeviceId = outputDeviceId;
    this.timeMap = new AudioTimeMap(context);
    this.planned = planStart !== null;
    this.internal = new InternalClockAdapter(context, tempo, swing, steps, planStart
      ? (ctx) => {
          const start = planStart(ctx);
          this.startStep = start?.absStep ?? 0;
          this.plan = planTiming(this.startStep);
          this.beginMidi(start?.audioTime ?? ctx.currentTime);
          return start;
        }
      : undefined, () => this.plan);
    // Ahead of the app's listeners, so that a pulse never waits for a note.
    this.internal.onStep((_step, audioTime, absStep) => this.followStep(audioTime, absStep));
    midiPortManager.selectOutput(outputDeviceId);
  }

  start(): void {
    this.degraded = false;
    // With a planner, MIDI starts when the plan is known (see the constructor).
    if (!this.planned) this.beginMidi(this.context.currentTime);
    this.internal.start();
  }

  /** MIDI Start, and the clock pulses from it, at `audioTime`. */
  private beginMidi(audioTime: number): void {
    this.nextPulseIndex = 0;
    this.anchor = { pulse: 0, time: audioTime };
    this.tempoMoved = false;
    this.lastStep = null;
    this.lastEven = null;
    this.lastPulseTime = -Infinity;
    this.timeMap.reanchor(this.context);
    const later = audioTime > this.context.currentTime;
    const sent = later
      ? this.sendTransport(0xfa, this.timeMap.audioToDom(audioTime))
      : this.sendTransport(0xfa);
    if (!sent) this.degraded = true;
    this.running = true;
    this.startScheduler();
  }

  stop(): void {
    this.stopScheduler();
    this.internal.stop();
    this.sendTransport(0xfc);
    this.running = false;
  }

  setTempo(bpm: number): void {
    const changed = bpm !== this.tempo && this.running;
    this.tempo = bpm;
    if (changed) {
      this.tempoMoved = true;
      this.reanchor();
    }
    this.internal.setTempo(bpm);
  }

  setTiming(plan: ClockPlan | null): void {
    this.plan = plan;
    this.tempoMoved = true;
    this.reanchor();
    this.internal.setTiming(plan);
  }

  /**
   * Once the tempo moves, the pulses hold to the steps: six between two of them,
   * whatever they last. Pulses do not swing: a step that sounds late is taken for
   * where it would be straight, which only a plan can tell of an odd one.
   */
  private followStep(audioTime: number, absStep: number): void {
    this.lastStep = { step: absStep, time: audioTime };
    if (absStep % 2 === 0) this.lastEven = this.lastStep;
    if (this.plan || this.tempoMoved) this.reanchor();
  }

  private reanchor(): void {
    const { plan, lastStep } = this;
    const swung = plan && lastStep ? plan.times[lastStep.step - plan.absStep] : undefined;
    const from = plan && lastStep && swung !== undefined
      ? { step: lastStep.step, time: lastStep.time - (swung - plan.straightAt(lastStep.step)) }
      : this.lastEven;
    if (from) this.anchor = { pulse: (from.step - this.startStep) * MIDI_TICKS_PER_STEP, time: from.time };
  }

  private pulseTime(pulse: number): number {
    const { anchor, plan } = this;
    if (!plan) return anchor.time + (pulse - anchor.pulse) * (60 / (this.tempo * MIDI_PPQN));
    const at = (n: number) => plan.straightAt(this.startStep + n / MIDI_TICKS_PER_STEP);
    return anchor.time + at(pulse) - at(anchor.pulse);
  }

  setSwing(swing: number): void {
    this.internal.setSwing(swing);
  }

  setSteps(steps: number): void {
    this.internal.setSteps(steps);
  }

  nudge(seconds: number): void {
    this.anchor = { ...this.anchor, time: this.anchor.time + seconds };
    this.internal.nudge(seconds);
  }

  resync(): void {
    this.nextPulseIndex = 0;
    this.startStep = this.lastStep?.step ?? this.startStep;
    this.anchor = { pulse: 0, time: this.context.currentTime };
    this.lastPulseTime = -Infinity;
    this.timeMap.reanchor(this.context);
  }

  onStep(cb: StepCallback): () => void {
    this.stepListeners.add(cb);
    if (!this.stepUnsub) {
      this.stepUnsub = this.internal.onStep((step, audioTime, absStep) => {
        for (const listener of this.stepListeners) listener(step, audioTime, absStep);
      });
    }
    return () => this.stepListeners.delete(cb);
  }

  getTelemetry(): TransportSyncTelemetry {
    const outputs = midiPortManager.getOutputs();
    const device = outputs.find((o) => o.id === this.outputDeviceId);
    return {
      mode: 'master',
      state: this.degraded ? 'degraded' : this.running ? 'synced' : 'stopped',
      deviceName: device?.name ?? (this.outputDeviceId ? 'device not found' : null),
      measuredBpm: this.tempo,
      phaseErrorMs: 0,
      jitterMs: 0,
      droppedClocks: 0,
      isPlaying: this.running,
    };
  }

  dispose(): void {
    this.stop();
    this.stepUnsub?.();
    this.stepUnsub = null;
    this.stepListeners.clear();
    this.internal.dispose();
  }

  private sendTransport(status: number, atDomTime?: number): boolean {
    midiPortManager.selectOutput(this.outputDeviceId);
    // The port's delay (#1798) moves the clock with the notes sent to the same device.
    const delay = midiOutStore.portDelayById(this.outputDeviceId);
    if (atDomTime === undefined && delay === 0) return midiPortManager.sendImmediate(status);
    return midiPortManager.send([status], (atDomTime ?? performance.now()) + delay);
  }

  private startScheduler(): void {
    this.stopScheduler();
    this.scheduleTimer = setInterval(() => this.scheduleClockPulses(), 25);
    this.scheduleClockPulses();
  }

  private stopScheduler(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  private scheduleClockPulses(): void {
    if (!this.running) return;
    midiPortManager.selectOutput(this.outputDeviceId);

    const nowAudio = this.context.currentTime;
    const endAudio = nowAudio + SCHEDULE_AHEAD_SEC;
    const delay = midiOutStore.portDelayById(this.outputDeviceId);

    for (let at = this.pulseTime(this.nextPulseIndex); at <= endAudio; at = this.pulseTime(this.nextPulseIndex)) {
      // Pulses already sent cannot be taken back: a tempo that went up catches up with them.
      const pulseAudio = Math.max(at, this.lastPulseTime);
      this.lastPulseTime = pulseAudio;
      const domTs = this.timeMap.audioToDom(pulseAudio) + delay;
      const sent = midiPortManager.send([0xf8], domTs);
      if (!sent) this.degraded = true;
      this.nextPulseIndex++;
    }
  }
}
