import { log } from '@/utils/log';
import { ensureRunning } from '../../audio/runtime/AudioRuntime';
import { loadWorkletModule } from '../../audio/runtime/workletRegistry';
import { attachWorkletPerf } from '../../utils/workletPerfBridge';
import { engineTelemetry, isAppleWebKit, logEngineFallback } from '../../utils/engineTelemetry';
import { deriveStepLookaheadMs } from './stepLookahead';
import type { ClockStepMessage } from '../../shared/rt/clock';
import { plannedStepSeconds, type ClockPlan } from './clockPlan';
import type { ClockStart, PlanTiming, StepCallback, TransportClock, TransportSyncTelemetry } from './types';

/** Where the run about to begin starts; null: with step 0, right away. */
export type PlanStart = (context: AudioContext) => ClockStart | null;

function ensureClockModule(context: AudioContext): Promise<void> {
  // The registry keeps one load per context, so a re-init context loads it too.
  return import('../../audio-worklets/clock-processor.ts?worker&url')
    .then(({ default: url }) => loadWorkletModule(context, url, 'clock-processor'));
}

/**
 * Internal AudioWorklet-backed transport clock (existing Hyphon behavior).
 */
export class InternalClockAdapter implements TransportClock {
  private context: AudioContext;
  private tempo: number;
  private swing: number;
  private steps: number;
  private clockNode: AudioWorkletNode | null = null;
  private running = false;
  private stepListeners = new Set<StepCallback>();
  private startPromise: Promise<void> | null = null;
  private mainThreadTimer: ReturnType<typeof setTimeout> | null = null;
  private mainThreadNextStep = 0;
  private mainThreadAbsStep = 0;
  private mainThreadNextAt = 0;
  /** Armed at worklet `start`; fires the main-thread fallback if no step arrives. */
  private stepWatchdog: ReturnType<typeof setTimeout> | null = null;
  /** The worklet never answered, so the main-thread timer is the clock source. */
  private workletUnresponsive = false;
  /** Current step lookahead (ms), derived from the context's latency; see stepLookahead.ts. */
  private lookaheadMs: number;
  private readonly planStart: PlanStart;
  private readonly planTiming: PlanTiming;
  /** Set while the song's tempo map times the steps (#1828). */
  private plan: ClockPlan | null = null;
  private disposed = false;

  constructor(
    context: AudioContext, tempo: number, swing: number, steps: number,
    planStart: PlanStart = () => null, planTiming: PlanTiming = () => null,
  ) {
    this.context = context;
    this.planStart = planStart;
    this.planTiming = planTiming;
    this.tempo = tempo;
    this.swing = swing;
    this.steps = steps;
    this.lookaheadMs = deriveStepLookaheadMs(context);
  }

  /** Lookahead (ms) the clock is currently using — worklet and main-thread fallback alike. */
  getLookaheadMs(): number {
    return this.lookaheadMs;
  }

  /**
   * Re-derive the lookahead from the context (outputLatency can change while
   * running, e.g. a Bluetooth sink). Posts `setLookahead` when it moved.
   */
  refreshLookahead(force = false): void {
    const next = deriveStepLookaheadMs(this.context);
    if (!force && Math.abs(next - this.lookaheadMs) < 0.5) return;
    this.lookaheadMs = next;
    this.clockNode?.port.postMessage({ type: 'setLookahead', lookahead: next / 1000 });
    engineTelemetry.recordStepLookahead(next);
  }

  async ensureStarted(): Promise<void> {
    if (this.running && (this.clockNode || this.workletUnresponsive)) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      if (this.context.state === 'suspended') {
        await ensureRunning('programmatic', this.context);
      }
      if (this.disposed) return;

      this.lookaheadMs = deriveStepLookaheadMs(this.context);
      engineTelemetry.recordStepLookahead(this.lookaheadMs);

      if (isAppleWebKit()) {
        logEngineFallback(
          'clock',
          'wasm-worklet',
          'clock-processor AudioWorklet skipped on WebKit; using main-thread timer',
        );
        this.startMainThreadClock();
        return;
      }

      await ensureClockModule(this.context);
      // Stopped while the module loaded: a clock nobody owns must not start.
      if (this.disposed) return;
      this.workletUnresponsive = false;

      if (this.clockNode) {
        this.clockNode.port.postMessage({ type: 'stop' });
        this.clockNode.disconnect();
        this.clockNode = null;
      }

      const node = new AudioWorkletNode(this.context, 'clock-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });

      node.port.onmessage = (e: MessageEvent<{ type?: unknown } | null>) => {
        // A node we fell back from may still have a step in flight; the main-thread timer owns the clock now.
        if (this.clockNode !== node) return;
        if (e.data?.type === 'step') {
          if (this.stepWatchdog != null) {
            this.clearStepWatchdog();
            log.info('[Clock] source: clock-processor AudioWorklet');
          }
          this.refreshLookahead();
          const { step, audioTime, absStep } = e.data as ClockStepMessage;
          for (const cb of this.stepListeners) cb(step, audioTime, absStep);
        }
      };

      attachWorkletPerf(node, 'clock');

      node.port.postMessage({ type: 'setTempo', tempo: this.tempo });
      node.port.postMessage({ type: 'setSwing', swing: this.swing });
      node.port.postMessage({ type: 'setSteps', steps: this.steps });
      node.port.postMessage({ type: 'setLookahead', lookahead: this.lookaheadMs / 1000 });
      const start = this.planStart(this.context);
      this.setTiming(this.planTiming(start?.absStep ?? 0), node);
      node.port.postMessage(start ? { type: 'start', at: start.audioTime, absStep: start.absStep } : { type: 'start' });

      node.connect(this.context.destination);
      this.clockNode = node;
      this.running = true;
      this.armStepWatchdog(node, start);
    })().finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  start(): void {
    void this.ensureStarted();
  }

  stop(): void {
    this.clearStepWatchdog();
    this.stopMainThreadClock();
    this.workletUnresponsive = false;
    if (this.clockNode) {
      this.clockNode.port.postMessage({ type: 'stop' });
      this.clockNode.disconnect();
      this.clockNode = null;
    }
    this.running = false;
  }

  setTempo(bpm: number): void {
    this.tempo = bpm;
    this.clockNode?.port.postMessage({ type: 'setTempo', tempo: bpm });
  }

  setTiming(plan: ClockPlan | null, node = this.clockNode): void {
    if (!plan && !this.plan) return;
    this.plan = plan;
    node?.port.postMessage({ type: 'setTiming', absStep: plan?.absStep, times: plan?.times ?? null });
  }

  setSwing(swing: number): void {
    this.swing = swing;
    this.clockNode?.port.postMessage({ type: 'setSwing', swing });
  }

  setSteps(steps: number): void {
    this.steps = steps;
    // Shrinking mid-run must not emit a step past the new end.
    this.mainThreadNextStep %= steps;
    this.clockNode?.port.postMessage({ type: 'setSteps', steps });
  }

  nudge(seconds: number): void {
    this.mainThreadNextAt += seconds;
    this.clockNode?.port.postMessage({ type: 'nudge', by: seconds });
  }

  resync(): void {
    /* Internal clock resets on start/stop only. */
  }

  /**
   * Firefox can load and connect the worklet and still never deliver a step
   * (#1492). One lookahead after `start` the first step is overdue, so drop the
   * node and run the timer WebKit already uses. This is the only fallback: the
   * main-thread clock is not a second scheduler, it is the existing one.
   */
  private armStepWatchdog(node: AudioWorkletNode, start: ClockStart | null): void {
    this.clearStepWatchdog();
    const untilStartMs = start ? Math.max(0, (start.audioTime - this.context.currentTime) * 1000) : 0;
    this.stepWatchdog = setTimeout(() => {
      this.stepWatchdog = null;
      if (this.clockNode !== node) return;
      logEngineFallback(
        'clock',
        'wasm-worklet',
        `clock-processor posted no step within ${Math.round(this.lookaheadMs)} ms of start; using main-thread timer`,
      );
      node.port.postMessage({ type: 'stop' });
      node.disconnect();
      this.clockNode = null;
      this.workletUnresponsive = true;
      this.startMainThreadClock();
    }, untilStartMs + this.lookaheadMs);
  }

  private clearStepWatchdog(): void {
    if (this.stepWatchdog != null) {
      clearTimeout(this.stepWatchdog);
      this.stepWatchdog = null;
    }
  }

  private startMainThreadClock(): void {
    this.stopMainThreadClock();
    this.running = true;
    const start = this.planStart(this.context);
    this.mainThreadAbsStep = start?.absStep ?? 0;
    this.plan = this.planTiming(this.mainThreadAbsStep);
    this.mainThreadNextStep = this.mainThreadAbsStep % this.steps;
    this.mainThreadNextAt = start?.audioTime ?? this.context.currentTime;
    this.tickMainThreadClock();
  }

  private stepDurationSec(absStep: number): number {
    const planned = plannedStepSeconds(this.plan, absStep);
    if (planned !== null) return planned;
    const base = 60 / (this.tempo * 4);
    const shift = this.swing * base * 0.5;
    // Parity from the absolute count keeps swing alternating across odd-length wraps.
    return absStep % 2 === 0 ? base + shift : base - shift;
  }

  private tickMainThreadClock(): void {
    if (!this.running) return;
    this.refreshLookahead();
    const now = this.context.currentTime;
    // Same lookahead as the worklet clock: post each step early, stamped with its time.
    while (this.mainThreadNextAt <= now + this.lookaheadMs / 1000) {
      const audioTime = this.mainThreadNextAt;
      const step = this.mainThreadNextStep;
      const absStep = this.mainThreadAbsStep;
      for (const cb of this.stepListeners) cb(step, audioTime, absStep);
      this.mainThreadNextAt += this.stepDurationSec(absStep);
      this.mainThreadNextStep = (step + 1) % this.steps;
      this.mainThreadAbsStep = absStep + 1;
    }
    this.mainThreadTimer = setTimeout(() => this.tickMainThreadClock(), 8);
  }

  private stopMainThreadClock(): void {
    if (this.mainThreadTimer != null) {
      clearTimeout(this.mainThreadTimer);
      this.mainThreadTimer = null;
    }
  }

  onStep(cb: StepCallback): () => void {
    this.stepListeners.add(cb);
    return () => this.stepListeners.delete(cb);
  }

  getTelemetry(): TransportSyncTelemetry {
    return {
      mode: 'internal',
      state: this.running ? 'synced' : 'stopped',
      deviceName: null,
      measuredBpm: this.tempo,
      phaseErrorMs: 0,
      jitterMs: 0,
      droppedClocks: 0,
      isPlaying: this.running,
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.stepListeners.clear();
  }
}
