import { NUM_STEPS } from '../../constants';
import { midiPortManager } from '../MidiPortManager';
import { InternalClockAdapter } from './InternalClockAdapter';
import { MasterClockAdapter } from './MasterClockAdapter';
import { SlaveClockAdapter } from './SlaveClockAdapter';
import type {
  ClockStart,
  StartPlanner,
  StepCallback,
  TransportClock,
  TransportSyncMode,
  TransportSyncTelemetry,
} from './types';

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
  private stopListeners = new Set<() => void>();
  private startPlanner: StartPlanner | null = null;
  private onPlannedStart: ((start: ClockStart) => void) | null = null;
  private firstStep = 0;

  setOnExternalStop(cb: (() => void) | null): void {
    this.onExternalStop = cb;
  }

  /** Told of every stop, ours or an external clock's. */
  onStop(cb: () => void): () => void {
    this.stopListeners.add(cb);
    return () => this.stopListeners.delete(cb);
  }

  /** Lets `planner` decide where a run begins (a collab room); null: at step 0, right away. */
  setStartPlanner(planner: StartPlanner | null): void {
    this.startPlanner = planner;
  }

  /** Told of every planned start, as it is planned. */
  setOnPlannedStart(cb: ((start: ClockStart) => void) | null): void {
    this.onPlannedStart = cb;
  }

  /** Absolute step this run began with: 0, unless it joined one partway. */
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
    this.playing = false;
    this.run++;
    this.slaveArmed = false;
    this.adapter?.stop();
    if (this.mode !== 'slave') {
      this.disposeAdapter();
    }
    this.emitStop();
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
        );
        break;
      case 'master':
        this.adapter = new MasterClockAdapter(
          this.context,
          this.tempo,
          this.swing,
          this.steps,
          this.outputDeviceId,
          this.startPlanner ? this.planStart : null,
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
          this.playing = false;
          this.run++;
          this.slaveArmed = false;
          this.emitStop();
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

  private emitStop(): void {
    for (const cb of this.stopListeners) cb();
  }

  private readonly planStart: StartPlanner = (context) => {
    const start = this.startPlanner?.(context) ?? null;
    this.firstStep = start?.absStep ?? 0;
    if (start) this.onPlannedStart?.(start);
    return start;
  };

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
