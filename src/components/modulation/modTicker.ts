/**
 * One animation frame loop for every moving dot of a modulated knob. It runs
 * only while a modulated step plays and a dot is on screen; otherwise no frame
 * is asked for.
 */

import { liveModulationStore, type LiveModulation } from '../../stores/modulationStore';

/** Called 30 times a second with the live reader, and with null when modulation stops. */
type Draw = (read: LiveModulation | null) => void;

/** The dots move 30 times a second: every second frame of a 60 Hz screen, with some room for jitter. */
const DRAW_INTERVAL_MS = 28;

const draws = new Set<Draw>();
let frame = 0;
let drawnAt = -Infinity;

function tick(now: number): void {
    frame = 0;
    const live = liveModulationStore.getSnapshot();
    if (!live || now - drawnAt >= DRAW_INTERVAL_MS) {
        drawnAt = live ? now : -Infinity;
        for (const draw of draws) draw(live ? live.read : null);
    }
    if (live && draws.size > 0) frame = requestAnimationFrame(tick);
}

function wake(): void {
    if (frame === 0 && draws.size > 0) frame = requestAnimationFrame(tick);
}

let unsubscribe: (() => void) | null = null;

export function onModFrame(draw: Draw): () => void {
    draws.add(draw);
    unsubscribe ??= liveModulationStore.subscribe(wake);
    if (liveModulationStore.getSnapshot()) wake();
    return () => {
        draws.delete(draw);
        if (draws.size > 0) return;
        unsubscribe?.();
        unsubscribe = null;
        if (frame !== 0) cancelAnimationFrame(frame);
        frame = 0;
    };
}
