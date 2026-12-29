/**
 * Where a ReBirth song's TRAK events put each knob. They are scheduled a bar at
 * a time, straight to the engines; a modulated parameter takes them as its
 * base instead, read at the start of each step.
 */

import type { AutomationTarget } from '@/types/automation';
import { modKey } from './model';

export class TrakBases {
    private readonly byKey = new Map<string, Array<{ time: number; value: number }>>();

    /** The knob stands at `value` from context time `time` on. Events come in time order. */
    add(target: AutomationTarget, parameter: string, value: number, time: number): void {
        const key = modKey(target, parameter);
        const list = this.byKey.get(key);
        if (list) list.push({ time, value });
        else this.byKey.set(key, [{ time, value }]);
    }

    /** Where the knob stands at `time`, or null when no event has moved it. Forgets what came before. */
    at(target: AutomationTarget, parameter: string, time: number): number | null {
        const list = this.byKey.get(modKey(target, parameter));
        if (!list) return null;
        while (list.length > 1 && list[1].time <= time) list.shift();
        return list[0].time <= time ? list[0].value : null;
    }

    clear(): void {
        this.byKey.clear();
    }
}
