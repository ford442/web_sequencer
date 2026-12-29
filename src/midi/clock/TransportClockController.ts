import { NUM_STEPS } from '../../constants';
import { midiPortManager } from '../MidiPortManager';
import { InternalClockAdapter } from './InternalClockAdapter';
import { MasterClockAdapter } from './MasterClockAdapter';
import { earliestStartTime } from './outputClock';
import { SlaveClockAdapter } from './SlaveClockAdapter';
import type { ClockPlan } from './clockPlan';
import type {
  ClockStart,
  PlanTiming,
  StartPlanner,
  StartRequest,
  StepCallback,
  TransportClock,
  TransportSyncMode,
  TransportSyncTelemetry,
} from './types';

const AT_ONCE: StartRequest = { absStep: 0, leadInSec: 0 };

/** Whether a start is more than "step 0 in the next block". */
const needsPlan = ({ absStep, leadInSec, onTime }: StartRequest) => absStep > 0 || leadInSec > 0 || onTime === true;

export class TransportClockController {
  private context: AudioContext | null = null;
  private adapter: TransportClock | null = null;
  private mode: TransportSyncMode = 'internal';
  private tempo = 120;
  private swing = 0;
  private steps = NUM_STEPS;
  private inputDeviceId: string | null = null;
  private outputDeviceId: string | null = null;
  private playing = false;
  private run = 0;
  private slaveArmed = false;
  private stepListeners = new Set<StepCallback>();
  private adapterUnsub: (() => void) | null = null;
  private onExternalStop: (() => void) | null = null;
  private stopListeners = new Set<(wasPlaying: boolean) => void>();
  private startPlanner: StartPlanner | null = null;
  private timingPlanner: PlanTiming | null = null;
  private startRequester: (() => StartRequest) | null = null;
  private request = AT_ONCE;
  private plannedStartListeners = new Set<(start: ClockStart) => void>();
  private firstStep = 0;

  setOnExternalStop(cb: (() => void) | null): void {
    this.onExternalStop = cb;
  }

  /**
   * Told of every stop, ours or an external clock's. `wasPlaying` is false for one
   * that found nothing running: the app sends one of those ahead of every start.
   */
  onStop(cb: (wasPlaying: boolean) => void): () => void {
    this.stopListeners.add(cb);
    return () => this.stopListeners.delete(cb);
  }

  /**
   * Asked on every PLAY, whoever pressed it: the step the run begins with (the
   * loop's first) and the count-in before it. Null: step 0, right away.
   */
  setStartRequester(requester: (() => StartRequest) | null): void {
    this.startRequester = requester;
  }

  /** Lets `planner` decide where a run begins (a collab room); null: as requested. */
  setStartPlanner(planner: StartPlanner | null): void {
    this.startPlanner = planner;
  }

  /** Times the steps of a run whose request is `mapped` (#1828). */
  setTimingPlanner(planner: PlanTiming | null): void {
    this.timingPlanner = planner;
  }

  /** Told of every planned start, as it is planned. */
  onPlannedStart(cb: (start: ClockStart) => void): () => void {
    this.plannedStartListeners.add(cb);
    return () => this.plannedStartListeners.delete(cb);
  }

  /** Absolute step this run began with: 0, unless it joined one partway or began at the loop. */
  get startStep(): number {
    return this.firstStep;
  }

  get audioContext(): AudioContext | null {
    return this.context;
  }

  setContext(context: AudioContext | null): void {
    if (this.context === context) return;
    this.disposeAdapter();
    this.context = context;
    if (context && this.playing) this.rebuildAdapter();
  }

  setMode(mode: TransportSyncMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    if (this.playing || this.slaveArmed) {
      this.rebuildAdapter();
    }
  }

  setInputDevice(id: string | null): void {
    this.inputDeviceId = id;
    midiPortManager.selectInput(id);
    if (this.mode === 'slave') this.rebuildAdapter();
  }

  setOutputDevice(id: string | null): void {
    this.outputDeviceId = id;
    midiPortManager.selectOutput(id);
    if (this.mode === 'master') this.rebuildAdapter();
  }

  setTempo(bpm: number): void {
    this.tempo = bpm;
    this.adapter?.setTempo(bpm);
  }

  /** How long the coming steps last, in a song whose tempo changes; null: back to one tempo. */
  setTiming(plan: ClockPlan | null): void {
    this.adapter?.setTiming?.(plan);
  }

  setSwing(swing: number): void {
    this.swing = swing;
    this.adapter?.setSwing(swing);
  }

  setSteps(steps: number): void {
    this.steps = steps;
    this.adapter?.setSteps(steps);
  }

  /** Start transport (internal/master) or arm slave listener. */
  start(): void {
    if (!this.context) return;
    this.playing = true;
    this.run++;
    this.firstStep = 0;
    this.request = this.startRequester?.() ?? AT_ONCE;

    if (this.mode === 'slave') {
      this.slaveArmed = true;
      this.rebuildAdapter();
      this.adapter?.start();
      return;
    }

    this.rebuildAdapter();
    this.adapter?.start();
  }

  /** Start again where the planner says now. Nothing when stopped, or when something else is the clock. */
  replan(): void {
    if (!this.playing || this.mode === 'slave') return;
    this.run++;
    this.rebuildAdapter();
  }

  /** Move the steps still to come by `seconds`, without a restart. */
  nudge(seconds: number): void {
    if (this.playing) this.adapter?.nudge?.(seconds);
  }

  stop(): void {
    const wasPlaying = this.playing;
    this.playing = false;
    this.run++;
    this.slaveArmed = false;
    this.adapter?.stop();
    if (this.mode !== 'slave') {
      this.disposeAdapter();
    }
    this.emitStop(wasPlaying);
  }

  resync(): void {
    this.adapter?.resync();
  }

  onStep(cb: StepCallback): () => void {
    this.stepListeners.add(cb);
    this.ensureAdapterSubscription();
    return () => this.stepListeners.delete(cb);
  }

  getTelemetry(): TransportSyncTelemetry {
    if (this.adapter) return this.adapter.getTelemetry();
    return {
      mode: this.mode,
      state: 'stopped',
      deviceName: null,
      measuredBpm: null,
      phaseErrorMs: 0,
      jitterMs: 0,
      droppedClocks: 0,
      isPlaying: false,
    };
  }

  getMode(): TransportSyncMode {
    return this.mode;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  /**
   * Changes on every start and stop. Steps arrive up to STEP_LOOKAHEAD_MS
   * early; UI work deferred to a step's time checks this so it never paints
   * after the transport stopped (or into the next run).
   */
  get runId(): number {
    return this.run;
  }

  isSlaveMode(): boolean {
    return this.mode === 'slave';
  }

  dispose(): void {
    this.stop();
    this.disposeAdapter();
    this.stepListeners.clear();
  }

  private rebuildAdapter(): void {
    if (!this.context) return;
    const wasPlaying = this.playing;
    this.disposeAdapter();

    switch (this.mode) {
      case 'internal':
        this.adapter = new InternalClockAdapter(
          this.context,
          this.tempo,
          this.swing,
          this.steps,
          this.planStart,
          this.planTiming,
        );
        break;
      case 'master':
        this.adapter = new MasterClockAdapter(
          this.context,
          this.tempo,
          this.swing,
          this.steps,
          this.outputDeviceId,
          this.startPlanner || needsPlan(this.request) || this.request.mapped ? this.planStart : null,
          this.planTiming,
        );
        break;
      case 'slave': {
        const slave = new SlaveClockAdapter(
          this.context,
          this.tempo,
          this.swing,
          this.steps,
          this.inputDeviceId,
        );
        slave.setOnStopExternal(() => {
          const wasPlaying = this.playing;
          this.playing = false;
          this.run++;
          this.slaveArmed = false;
          this.emitStop(wasPlaying);
          this.onExternalStop?.();
        });
        this.adapter = slave;
        if (this.slaveArmed) slave.setArmed(true);
        break;
      }
    }

    this.ensureAdapterSubscription();
    if (wasPlaying && this.mode !== 'slave') {
      this.adapter?.start();
    }
  }

  private emitStop(wasPlaying: boolean): void {
    for (const cb of this.stopListeners) cb(wasPlaying);
  }

  private readonly planStart = (context: AudioContext): ClockStart | null => {
    const { request } = this;
    const start = this.startPlanner?.(context, request) ?? this.startAsRequested(context, request);
    // The count is heard once: a start that has to be planned again (a clock worklet that never answered) goes at once.
    this.request = { ...request, leadInSec: 0 };
    this.firstStep = start?.absStep ?? 0;
    if (start) for (const cb of this.plannedStartListeners) cb(start);
    return start;
  };

  private readonly planTiming: PlanTiming = (absStep) =>
    this.request.mapped ? this.timingPlanner?.(absStep) ?? null : null;

  private startAsRequested(context: AudioContext, request: StartRequest): ClockStart | null {
    if (!needsPlan(request)) return null;
    const { absStep, leadInSec } = request;
    return { audioTime: earliestStartTime(context) + leadInSec, absStep, leadInSec };
  }

  private ensureAdapterSubscription(): void {
    if (!this.adapter) return;
    this.adapterUnsub?.();
    this.adapterUnsub = this.adapter.onStep((step, audioTime, absStep) => {
      for (const cb of this.stepListeners) cb(step, audioTime, absStep);
    });
  }

  private disposeAdapter(): void {
    this.adapterUnsub?.();
    this.adapterUnsub = null;
    this.adapter?.dispose();
    this.adapter = null;
  }
}

export const transportClockController = new TransportClockController();
