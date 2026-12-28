/**
 * Which automation lane holds a strip setting right now, and editing it.
 *
 * A lane owns its setting from the first step it plays until the transport
 * stops (docs/audio-engine/mixer.md#automation). The step handler reports that
 * as a live value; the lane itself is found the way the step handler finds it,
 * clip lanes ahead of song lanes, so an edit lands in the lane that is heard.
 */

import { arrangementPlayhead } from '../../arrangement/playhead';
import { setClipLanes } from '../../arrangement/model';
import { clipAt, clipLanesOnSongTimeline, layerClipLanes } from '../../arrangement/playback';
import { isLaneActive, laneReadStep, resolveLaneValue } from '../../audio/automation/laneResolver';
import type { MixLaneTargetName } from '../../audio/mixer/mixParams';
import { TRACK_KEYS } from '../../constants/song';
import { automationStore } from '../../stores/automationStore';
import { arrangementStore } from '../../stores/songRecordStore';
import type { UnifiedAutomationLane } from '../../types';

interface LaneOwner {
    lane: UnifiedAutomationLane;
    /** The step an edit made now lands on, on the lane's own timeline. */
    step: number;
    /** What the lane plays now, 0–1. */
    value: number;
}

/** The lane that holds `target.parameter`, or null: then the song's own setting is what is heard and edited. */
export function mixLaneOwner(target: MixLaneTargetName, parameter: string, patternIndex: number): LaneOwner | null {
    const { lanes, liveAutomatedValues, playbackStep } = automationStore.getState();
    const value = liveAutomatedValues[`${target}:${parameter}`];
    if (value === undefined) return null;
    const position = arrangementPlayhead.get();
    const songStep = position >= 0 ? position : undefined;
    for (const lane of layerClipLanes(lanes, arrangementStore.getSnapshot(), songStep)) {
        if (lane.target !== target || lane.parameter !== parameter || !isLaneActive(lane, patternIndex)) continue;
        const step = laneReadStep(lane, playbackStep, songStep);
        if (resolveLaneValue(lane, step) !== null) return { lane, step, value };
    }
    return null;
}

/** Put the lane at `value` (0–1) on the step now playing. */
export function editMixLane({ lane, step }: LaneOwner, value: number): void {
    // Shown at once; the lane is next read on the next step.
    automationStore.setLiveValues({ [`${lane.target}:${lane.parameter}`]: value });
    if (automationStore.getState().lanes.includes(lane)) {
        automationStore.upsertLanePoint(lane.id, step, value);
        return;
    }
    const arrangement = arrangementStore.getSnapshot();
    for (const track of TRACK_KEYS) {
        const clip = clipAt(arrangement, track, step);
        // The played lanes are the clip's own, moved to the song timeline in the same order.
        const index = clip ? clipLanesOnSongTimeline(clip).indexOf(lane) : -1;
        if (!clip?.lanes || index < 0) continue;
        const local = step - clip.startStep;
        const lanes = clip.lanes.map((own, i) => (i !== index ? own : {
            ...own,
            points: [...own.points.filter((p) => p.step !== local), { step: local, value }].sort((a, b) => a.step - b.step),
        }));
        arrangementStore.set((prev) => setClipLanes(prev, clip.id, lanes));
        return;
    }
}
