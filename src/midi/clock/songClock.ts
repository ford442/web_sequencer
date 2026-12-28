/**
 * Keeps the transport clock on the song's tempo map (#1828). The clock asks for
 * a plan as a run of the song begins, and the step handler reports every song
 * step it plays: the plan is made again when it runs low, when the map, the
 * arrangement, the loop or the swing changed, or when the song is not where the
 * plan expected it. A song without tempo events has no plan, and the clock runs
 * on its one tempo as it always did. So does a pattern, a session clip, and a
 * clock that follows an external one.
 */
import { arrangementEnd } from '@/arrangement/model';
import { nextSongStep, songStepOfRun, songWrapAt } from '@/arrangement/songPosition';
import { STEPS_PER_BEAT, type TempoMap } from '@/arrangement/tempoMap';
import { playingTempo } from '@/sequencer/playingTempo';
import { arrangementStore } from '@/stores/songRecordStore';
import { songTempoMap, tempoMapStore } from '@/stores/tempoMapStore';
import { isTimelineRecording } from '@/stores/timelineRecordStore';
import { transportMixStore } from '@/stores/transportMixStore';
import type { Arrangement } from '@/types/song';
import { swingPercentToClock } from '@/utils/musicTheory';
import { buildClockPlan, PLAN_STEPS, SongWalk, type ClockPlan } from './clockPlan';
import { transportClockController, type TransportClockController } from './TransportClockController';

interface Planned {
  plan: ClockPlan;
  map: TempoMap;
  arrangement: Arrangement;
  open: boolean;
  swing: number;
}

/** The song as this browser plays it, for a room to be in time with (`collab/room`). */
export interface PlayedSong {
  /** The same in every browser whose song has the same bars, tempo and repeats. */
  key: string;
  /** The song step this browser is on, or would start on, at an absolute step. */
  stepAt(absStep: number): number;
  isBar(songStep: number): boolean;
  walkFrom(absStep: number, songStep: number): Pick<SongWalk, 'absStep' | 'pos' | 'seconds' | 'advance'>;
}

export class SongClock {
  /** Whether PLAY plays the song, and not a pattern. The app says. */
  songMode: () => boolean = () => false;
  private heard: { absStep: number; pos: number } | null = null;
  private played: { map: TempoMap; arrangement: Arrangement; open: boolean; swing: number; song: PlayedSong } | null = null;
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
    this.heard = { absStep, pos };
    if (!this.active) {
      this.release();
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
    this.heard = null;
    this.release();
  }

  private release(): void {
    playingTempo.set(null);
    if (!this.planned) return;
    this.planned = null;
    this.clock.setTiming(null);
  }

  /** The song, while PLAY plays it and it has tempo or meter events; null when one tempo and meter say it all. */
  readonly song = (): PlayedSong | null => {
    const map = songTempoMap();
    if (!this.songMode() || !(map.hasTempoEvents || map.hasMeterEvents)) return null;
    const arrangement = arrangementStore.ref.current;
    const open = isTimelineRecording();
    const swing = swingPercentToClock(transportMixStore.meterRef.current.swing);
    const now = this.played;
    if (now?.map === map && now.arrangement === arrangement && now.open === open && now.swing === swing) return now.song;
    const song: PlayedSong = {
      key: songKey(arrangement, open),
      stepAt: (absStep) => {
        const { heard } = this;
        if (heard?.absStep === absStep) return heard.pos;
        if (heard && heard.absStep + 1 === absStep) return nextSongStep(heard.pos, songWrapAt(arrangement, heard.pos, open));
        return songStepOfRun(arrangement, absStep, open);
      },
      isBar: (step) => map.gridAt(step).startStep === step,
      walkFrom: (absStep, pos) => new SongWalk({ map, arrangement, pos, absStep, open, swing }),
    };
    this.played = { map, arrangement, open, swing, song };
    return song;
  };

  /** Transport stop: the clock has gone, and its plan with it. */
  stop(): void {
    this.heard = null;
    this.planned = null;
    playingTempo.set(null);
  }
}

/** A digest of all that says when a step of the song falls, besides the tempo, meter and swing it starts with. */
function songKey(arrangement: Arrangement, open: boolean): string {
  const { tempo, meter } = tempoMapStore.ref.current ?? { tempo: [], meter: [] };
  const text = JSON.stringify([
    tempo.map((e) => [e.beat, e.bpm, e.curve]), meter.map((e) => [e.bar, e.numerator, e.denominator]),
    arrangement.range?.mode === 'loop' ? [arrangement.range.startStep, arrangement.range.endStep] : null,
    open ? null : arrangementEnd(arrangement),
  ]);
  // FNV-1a, twice from different offsets.
  const hash = (seed: number) => {
    let h = seed;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  return hash(0x811c9dc5) + hash(0x9e3779b9);
}

export const songClock = new SongClock(transportClockController);
