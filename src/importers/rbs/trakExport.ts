/**
 * Hyphon song arrangement → TRAK wire events (inverse of songArrangement import).
 * Controller IDs come from trakControllers.ts (single source of truth with import).
 */

import type { HyphonAutomationLane, HyphonSong, RbsTrakEvent } from './types';
import { TICKS_PER_BAR, TICKS_PER_STEP, TRAK_TRACK_INDEX } from './types';
import {
  TB303_TRAK_CONTROLLER,
  DRUM_TRAK_CONTROLLER,
  isTrakParamAutomationEvent,
  isTrakPatternSelectEvent,
  resolveHyphonLaneToTrak,
  resolveTrakEventKind,
  type TrakEventKind,
} from './trakControllers';
import { withLockEvents, type LockedTb303 } from './lockEvents';
import { overlayLaneEvents } from './laneExport';
import { MAX_TRACK_PATTERN_SLOTS } from '../../constants';
import type { TrackKey } from '../../constants/appDefaults';

export const TRKL_TRACK_COUNT = 9;

export interface TrakWireEvent {
  delta: number;
  ctrl: number;
  value: number;
}

/** Convert absolute-tick TRAK events to delta-encoded wire format for one track. */
export function trakEventsToWireFormat(events: RbsTrakEvent[]): TrakWireEvent[] {
  if (events.length === 0) return [];

  const sorted = [...events].sort((a, b) => a.absoluteTicks - b.absoluteTicks);
  let prevTick = 0;
  return sorted.map((ev) => {
    const delta = ev.absoluteTicks - prevTick;
    prevTick = ev.absoluteTicks;
    return {
      delta,
      ctrl: ev.controllerId,
      value: ev.value,
    };
  });
}

/**
 * Build pattern-select TRAK events from Hyphon songStructure for one track slot key.
 * Emits an event only when the pattern index changes between bars. A null row
 * is silence in Hyphon: with a `silentSlot` it selects that empty pattern,
 * otherwise the previous pattern stays.
 */
export function buildPatternSelectEventsFromStructure(
  songStructure: Array<Record<string, number | null>>,
  slotKey: string,
  controllerId: number,
  silentSlot?: number,
): TrakWireEvent[] {
  const events: TrakWireEvent[] = [];
  let lastValue: number | null = null;
  let ticksSinceLastEvent = 0;

  for (let bar = 0; bar < songStructure.length; bar++) {
    const raw = songStructure[bar][slotKey] ?? silentSlot;
    if (raw === undefined) {
      ticksSinceLastEvent += TICKS_PER_BAR;
      continue;
    }

    const value = raw;
    if (value !== lastValue) {
      events.push({
        delta: ticksSinceLastEvent,
        ctrl: controllerId,
        value,
      });
      lastValue = value;
      ticksSinceLastEvent = TICKS_PER_BAR;
    } else {
      ticksSinceLastEvent += TICKS_PER_BAR;
    }
  }

  return events;
}

function emptyTrakTracks(): Array<{ events: TrakWireEvent[] }> {
  return Array.from({ length: TRKL_TRACK_COUNT }, () => ({ events: [] }));
}

function groupEventsByTrack(events: RbsTrakEvent[]): Array<{ events: TrakWireEvent[] }> {
  const tracks = emptyTrakTracks();
  const byTrack = new Map<number, RbsTrakEvent[]>();
  for (const ev of events) {
    const list = byTrack.get(ev.trackIndex) ?? [];
    list.push(ev);
    byTrack.set(ev.trackIndex, list);
  }
  for (const [trackIndex, trackEvents] of byTrack) {
    if (trackIndex >= 0 && trackIndex < TRKL_TRACK_COUNT) {
      tracks[trackIndex].events = trakEventsToWireFormat(trackEvents);
    }
  }
  return tracks;
}

function wireToAbsoluteEvents(
  events: TrakWireEvent[],
  trackIndex: number,
  eventKind: TrakEventKind,
): RbsTrakEvent[] {
  let abs = 0;
  return events.map((ev) => {
    abs += ev.delta;
    return {
      deltaTicks: ev.delta,
      absoluteTicks: abs,
      trackIndex,
      controllerId: ev.ctrl,
      value: ev.value,
      eventKind,
    };
  });
}

/** Convert Hyphon automation lanes into TRAK param-change events. */
export function trakEventsFromAutomationLanes(lanes: HyphonAutomationLane[]): RbsTrakEvent[] {
  const events: RbsTrakEvent[] = [];
  for (const lane of lanes) {
    const mapping = resolveHyphonLaneToTrak(lane.target, lane.parameter);
    if (!mapping) continue;
    const eventKind = resolveTrakEventKind(mapping.trackIndex, mapping.controllerId);
    for (const [step, value] of lane.points) {
      events.push({
        deltaTicks: 0,
        absoluteTicks: Math.max(0, Math.round(step * TICKS_PER_STEP)),
        trackIndex: mapping.trackIndex,
        controllerId: mapping.controllerId,
        value: Math.max(0, Math.min(127, Math.round(value * 127))),
        eventKind,
      });
    }
  }
  return events;
}

/** How the song was mapped onto ReBirth's devices. */
export interface TrakExportLayout {
  /** The Hyphon track written to TB-303 #2. */
  tb303BSource?: TrackKey;
  /** Pattern slots the song fills; the next one is empty and plays silence. */
  slotsInUse?: number;
  /** The TB-303s whose parameter locks become knob moves, and whether 32-step patterns are halved. */
  locks?: { devices: readonly LockedTb303[]; halve: boolean };
  /** The song's lanes, already resolved to knob moves (`laneExport.ts`); they replace `song.automation`. */
  laneEvents?: readonly RbsTrakEvent[];
}

function synthesizeArrangementEvents(song: HyphonSong, layout: TrakExportLayout): RbsTrakEvent[] {
  const arrangement = song.songArrangement;
  if (!arrangement) return [];

  const structure = arrangement.songStructure;
  const collected: RbsTrakEvent[] = [];
  const slotsInUse = layout.slotsInUse ?? countUsedPatternSlots(arrangement.trackStorage);
  const silentSlot = slotsInUse < MAX_TRACK_PATTERN_SLOTS ? slotsInUse : undefined;
  // Only the track that became TB-303 #2 may move its knobs.
  const ignored303 = layout.tb303BSource === 'partB' ? 'bass2' : 'synthB';
  const lanes = (song.automation ?? []).filter((lane) => lane.target !== ignored303);

  collected.push(
    ...wireToAbsoluteEvents(
      buildPatternSelectEventsFromStructure(
        structure,
        'partA',
        TB303_TRAK_CONTROLLER.PATTERN_SELECT,
        silentSlot,
      ),
      TRAK_TRACK_INDEX.TB303_1,
      'patternSelect',
    ),
  );
  collected.push(
    ...wireToAbsoluteEvents(
      buildPatternSelectEventsFromStructure(
        structure,
        'partB',
        TB303_TRAK_CONTROLLER.PATTERN_SELECT,
        silentSlot,
      ),
      TRAK_TRACK_INDEX.TB303_2,
      'patternSelect',
    ),
  );

  const drumKit = song.params.drumKit ?? '808';
  const drumTrackIndex = drumKit === '909' ? TRAK_TRACK_INDEX.TR909 : TRAK_TRACK_INDEX.TR808;
  // One drum machine for the four drum tracks: any of them names the bar's pattern.
  const drumRows = structure.map((row) => ({
    drums: row.kick ?? row.snare ?? row.closedHat ?? row.openHat ?? null,
  }));
  collected.push(
    ...wireToAbsoluteEvents(
      buildPatternSelectEventsFromStructure(
        drumRows,
        'drums',
        DRUM_TRAK_CONTROLLER.PATTERN_SELECT,
        silentSlot,
      ),
      drumTrackIndex,
      'patternSelect',
    ),
  );

  const paramEvents = arrangement.trakParamEvents ?? [];
  collected.push(...paramEvents);

  const hasParamChange = collected.some((ev) =>
    isTrakParamAutomationEvent(ev.trackIndex, ev.controllerId, ev.eventKind),
  );
  if (!layout.laneEvents && !hasParamChange && lanes.length) {
    collected.push(...trakEventsFromAutomationLanes(lanes));
  }

  return collected;
}

/** TUNE is already in the exported notes, and the chunk value goes with them. */
function isTuneEvent(ev: RbsTrakEvent): boolean {
  return (
    (ev.trackIndex === TRAK_TRACK_INDEX.TB303_1 || ev.trackIndex === TRAK_TRACK_INDEX.TB303_2) &&
    ev.controllerId === TB303_TRAK_CONTROLLER.TUNE
  );
}

/**
 * Build per-track TRAK event lists for IFF TRKL export.
 * Prefers preserved trakEvents (accurate round-trip); falls back to songStructure
 * plus trakParamEvents / automation lanes for knob moves. Parameter locks go on top.
 */
export function buildSongModeTrakTracks(
  song: HyphonSong,
  layout: TrakExportLayout = {},
): Array<{ events: TrakWireEvent[] }> {
  const arrangement = song.songArrangement;
  if (!arrangement) return emptyTrakTracks();

  const preserved = arrangement.trakEvents ?? [];
  const base = preserved.length > 0 ? preserved : synthesizeArrangementEvents(song, layout);
  const events = overlayLaneEvents(base.filter((ev) => !isTuneEvent(ev)), layout.laneEvents ?? []);
  return groupEventsByTrack(layout.locks ? withLockEvents(events, layout.locks.devices, layout.locks.halve) : events);
}

/** Count non-null pattern slots used across track storage banks. */
export function countUsedPatternSlots(
  trackStorage: NonNullable<HyphonSong['songArrangement']>['trackStorage'],
): number {
  let max = 1;
  for (const slots of Object.values(trackStorage)) {
    if (!Array.isArray(slots)) continue;
    for (let i = slots.length - 1; i >= 0; i--) {
      if (slots[i] !== null) {
        max = Math.max(max, i + 1);
        break;
      }
    }
  }
  return max;
}

/** Summarize pattern-select events for export warnings / validation. */
export function summarizePatternSelectUsage(
  events: RbsTrakEvent[],
): { maxPatternIndex: number; eventCount: number } {
  let maxPatternIndex = 0;
  let eventCount = 0;
  for (const ev of events) {
    if (isTrakPatternSelectEvent(ev.trackIndex, ev.controllerId, ev.eventKind)) {
      eventCount++;
      maxPatternIndex = Math.max(maxPatternIndex, ev.value);
    }
  }
  return { maxPatternIndex, eventCount };
}
