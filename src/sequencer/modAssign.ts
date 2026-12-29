/**
 * The ASSIGN gesture (docs/automation.md, "Modulators"): with a source armed,
 * a knob move sets how far the source moves that knob, and the knob itself
 * stays where it is. Every surface that turns a modulatable knob asks here
 * first: the racks (`useSynthParamHandlers`), the mixer and the master PCF.
 */

import { laneKnobValue, lockLaneValue } from '../audio/automation/lockLanes';
import { modBases } from '../audio/modulation/bases';
import { isModulatable, MAX_MOD_DESTINATIONS, modKey } from '../audio/modulation/model';
import { getMasterPcf } from '../audio/pcf/masterPcf';
import { instrumentStore } from '../stores/instrumentStore';
import { mixerStore } from '../stores/mixerStore';
import { modulationStore, setModDepth } from '../stores/modulationStore';
import { createValueStore } from '../stores/valueStore';
import type { AutomationTarget, ModDestination, ModSource } from '../types';
import { paramLabel, targetLabel } from '../utils/paramLabels';

export interface ModAssign {
    sourceId: string;
    /** What the last knob turned did: the destination it set, or why it could not. */
    set?: ModDestination;
    refused?: string;
}

/** The source whose destinations the knobs set, or null when they turn as usual. */
export const modAssignStore = createValueStore<ModAssign | null>(null);

function armedSource(): ModSource | undefined {
    const armed = modAssignStore.getSnapshot();
    return armed ? modulationStore.getSnapshot()?.sources.find((source) => source.id === armed.sourceId) : undefined;
}

/** Where the knob of `target.parameter` stands, as a lane value; null when it is not known. */
function knobBase(target: AutomationTarget, parameter: string): number | null {
    return modBases({
        patch: (synth) => instrumentStore.refs[synth].current,
        mixer: mixerStore.getSnapshot(),
        pcf: getMasterPcf()?.params ?? null,
    })(target, parameter);
}

/**
 * Takes a control turned to lane value `value` while a source is armed: the
 * distance from where it stands becomes the source's depth on it. True when it
 * did, or when the control cannot be modulated: it stays as it is either way.
 */
export function assignLaneValue(target: AutomationTarget | null, parameter: string, value: number): boolean {
    const armed = modAssignStore.getSnapshot();
    if (!armed) return false;
    const source = armedSource();
    if (!source) {
        // Removed under the gesture (undo, a peer, another song).
        modAssignStore.set(null);
        return false;
    }
    const refuse = (refused: string) => {
        if (armed.refused !== refused) modAssignStore.set({ sourceId: source.id, refused });
        return true;
    };
    const name = `${target ? `${targetLabel(target)} ` : ''}${paramLabel(parameter)}`;
    const base = target && isModulatable(target, parameter) ? knobBase(target, parameter) : null;
    if (!target || base === null) return refuse(`${name} cannot be modulated`);
    const destination = { target, parameter, depth: Math.round((value - base) * 1000) / 1000 };
    if (!setModDepth(source.id, destination)) return refuse(`${name} not added: a source has ${MAX_MOD_DESTINATIONS} destinations at most`);
    modAssignStore.set({ sourceId: source.id, set: destination });
    return true;
}

/** {@link assignLaneValue} for a rack knob at `knob` (0–1). */
export const assignKnob = (target: AutomationTarget, parameter: string, knob: number): boolean =>
    assignLaneValue(target, parameter, lockLaneValue(parameter, knob));

/** Where the armed source takes a control at its full depth: what the control shows meanwhile. Undefined: its own value. */
export function assignedLaneValue(target: AutomationTarget | null | undefined, parameter: string): number | undefined {
    const source = target ? armedSource() : undefined;
    if (!source || !target) return undefined;
    const key = modKey(target, parameter);
    const depth = source.destinations.find((d) => modKey(d.target, d.parameter) === key)?.depth;
    const base = depth ? knobBase(target, parameter) : null;
    return depth && base !== null ? Math.min(1, Math.max(0, base + depth)) : undefined;
}

export function assignedKnobValue(target: AutomationTarget | undefined, parameter: string): number | undefined {
    const value = assignedLaneValue(target, parameter);
    return value === undefined ? undefined : laneKnobValue(parameter, value);
}

/** Told when a source is armed or let go, and when its destinations change while it is. */
export function subscribeModAssign(listener: () => void): () => void {
    const offAssign = modAssignStore.subscribe(listener);
    const offSong = modulationStore.subscribe(() => {
        if (modAssignStore.getSnapshot()) listener();
    });
    return () => {
        offAssign();
        offSong();
    };
}
