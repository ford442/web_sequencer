/**
 * The ring of a modulated knob: an arc over the range its modulators reach and
 * a dot where they have it now (docs/automation.md, "Modulators"). An SVG over
 * the knob: the knob's canvas and GPU slot are not drawn again for it, and an
 * unmodulated knob has none. The dot is a layer of its own that only its
 * transform moves, so a frame paints nothing.
 */

import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import { laneKnobValue, lockLaneValue } from '../../audio/automation/lockLanes';
import { modReach, type ModRoute } from '../../audio/modulation/model';
import { modRouteFor, modulationStore } from '../../stores/modulationStore';
import type { AutomationTarget } from '../../types';
import { buildKnobRangeSvgPath, knobRangePosition } from '../knobAutomationOverlay';
import type { KnobMaterial } from '../knobMaterial';
import { onModFrame } from './modTicker';

const VIEW = 100;
/** A dot moves again once it is this far (view units) from where it was drawn. */
const MOVE = 0.15;
/** Diameter of the dot, view units. */
const DOT = 12;

export interface KnobModRingProps {
    target: AutomationTarget;
    id: string;
    label: string;
    /** Knob position the modulators move it from, 0–1. */
    value: number;
    x: number;
    y: number;
    size: number;
    material?: KnobMaterial;
}

export const KnobModRing = memo(function KnobModRing(props: KnobModRingProps) {
    const { target, id } = props;
    const route = useSyncExternalStore(modulationStore.subscribe, () => modRouteFor(target, id));
    return route ? <Ring {...props} route={route} /> : null;
});

function Ring({ target, id, label, value, x, y, size, material, route }: KnobModRingProps & { route: ModRoute }) {
    const dotRef = useRef<HTMLSpanElement>(null);
    const { up, down } = modReach(route);
    const base = lockLaneValue(id, value);
    const low = laneKnobValue(id, Math.max(0, base - down));
    const high = laneKnobValue(id, Math.min(1, base + up));

    useEffect(() => {
        let at = { x: NaN, y: NaN };
        return onModFrame((read) => {
            const dot = dotRef.current;
            const live = read?.(target, id) ?? null;
            if (!dot) return;
            if (live === null) {
                if (!Number.isNaN(at.x)) dot.style.visibility = 'hidden';
                at = { x: NaN, y: NaN };
                return;
            }
            const next = knobRangePosition(laneKnobValue(id, live), VIEW, material);
            if (Math.abs(next.x - at.x) < MOVE && Math.abs(next.y - at.y) < MOVE) return;
            if (Number.isNaN(at.x)) dot.style.visibility = 'visible';
            at = next;
            // From the middle, in percent of the dot's own size: it holds at any zoom.
            const own = (view: number) => `${(((view - VIEW / 2) / DOT - 0.5) * 100).toFixed(1)}%`;
            dot.style.transform = `translate(${own(next.x)}, ${own(next.y)})`;
        });
    }, [target, id, material]);

    return (
        <div
            className="absolute pointer-events-none -translate-x-1/2 -translate-y-1/2"
            style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${size * 200}%`, height: `${size * 200}%`, zIndex: 6, containerType: 'size' }}
            role="img"
            aria-label={`${label} is moved by a modulator`}
            data-testid={`mod-ring-${target}-${id}`}
        >
            <svg className="absolute inset-0 w-full h-full overflow-visible" viewBox={`0 0 ${VIEW} ${VIEW}`} aria-hidden="true">
                <path d={buildKnobRangeSvgPath(low, high, VIEW, material)} fill="none" stroke="#f472b6" strokeWidth="4" strokeLinecap="round" opacity="0.75" />
            </svg>
            <span
                ref={dotRef}
                className="absolute left-1/2 top-1/2 rounded-full border-2 border-pink-600 bg-pink-50 will-change-transform"
                // The drawing fits the shorter side of a box that need not be square; so does the dot.
                style={{ width: `${DOT}cqmin`, height: `${DOT}cqmin`, visibility: 'hidden' }}
                data-testid={`mod-dot-${target}-${id}`}
            />
        </div>
    );
}
