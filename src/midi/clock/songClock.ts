/**
 * Keeps the transport clock on the song's tempo map (#1828). The clock asks for
 * a plan as a run of the song begins, and the step handler reports every song
 * step it plays: the plan is made again when it runs low, when the map, the
 * arrangement, the loop or the swing changed, or when the song is not where the
 * plan expected it. A song without tempo events has no plan, and the clock runs
 * on its one tempo as it always did. So does a pattern, a session clip, and a
 * clock that follows an external one.
 */
import { songStepOfRun } from '@/arrangement/songPosition';
import { STEPS_PER_BEAT, type TempoMap } from '@/arrangement/tempoMap';
import { playingTempo } from '@/sequencer/playingTempo';
import { arrangementStore } from '@/stores/songRecordStore';
import { songTempoMap } from '@/stores/tempoMapStore';
import { isTimelineRecording } from '@/stores/timelineRecordStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { Arrangement } from '@/types/song';
import { swingPercentToClock } from '@/utils/musicTheory';
import { buildClockPlan, PLAN_STEPS, type ClockPlan } from './clockPlan';
import { transportClockController, type TransportClockController } from './TransportClockController';

interface Planned {
  plan: ClockPlan;
  map: TempoMap;
  arrangement: Arrangement;
  open: boolean;
  swing: number;
}

export class SongClock {
  private planned: Planned | null = null;

  private readonly clock: Pick<TransportClockController, 'setTiming' | 'isSlaveMode'>;

  constructor(clock: Pick<TransportClockController, 'setTiming' | 'isSlaveMode'>) {
    this.clock = clock;
  }

  private make(arrangement: Arrangement, pos: number, absStep: number): Planned {
    const map = songTempoMap();
    const open = isTimelineRecording();
    const swing = swingPercentToClock(transportMixStore.meterRef.current.swing);
    return { plan: buildClockPlan({ map, arrangement, pos, absStep, open, swing }), map, arrangement, open, swing };
  }

  /** Does a run of the song that begins now follow the map? */
  get active(): boolean {
    return songTempoMap().hasTempoEvents && !this.clock.isSlaveMode();
  }

  /** The plan of a run of the song that begins with `absStep`. */
  readonly planRun = (absStep: number): ClockPlan | null => {
    if (!this.active) return null;
    const arrangement = arrangementStore.ref.current;
    this.planned = this.make(arrangement, songStepOfRun(arrangement, absStep, isTimelineRecording()), absStep);
    return this.planned.plan;
  };

  /** The song reached step `pos` on the clock's step `absStep`. Returns the map that times it, if one does. */
  onSongStep(arrangement: Arrangement, pos: number, absStep: number): TempoMap | null {
    if (!this.active) {
      this.offSong();
      return null;
    }
    const map = songTempoMap();
    const now = this.planned;
    if (now?.map !== map || now.arrangement !== arrangement || now.open !== isTimelineRecording()
      || now.swing !== swingPercentToClock(transportMixStore.meterRef.current.swing)
      || now.plan.songStepAt(absStep) !== pos || absStep > now.plan.absStep + PLAN_STEPS / 2) {
      this.planned = this.make(arrangement, pos, absStep);
      this.clock.setTiming(this.planned.plan);
    }
    playingTempo.set(map.bpmAt(pos / STEPS_PER_BEAT));
    return map;
  }

  /** A pattern or the session plays: back to the transport's tempo. */
  offSong(): void {
    playingTempo.set(null);
    if (!this.planned) return;
    this.planned = null;
    this.clock.setTiming(null);
  }

  /** Transport stop: the clock has gone, and its plan with it. */
  stop(): void {
    this.planned = null;
    playingTempo.set(null);
  }
}

export const songClock = new SongClock(transportClockController);
