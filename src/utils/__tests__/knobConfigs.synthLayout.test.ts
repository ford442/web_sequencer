import { describe, expect, it } from 'vitest';
import { getBass2Controls, getSynthControls } from '@/utils/knobConfigs';
import { DEFAULT_BASS2_PARAMS, DEFAULT_SYNTH_PARAMS_A } from '@/constants';

/**
 * #1395 — the oscillator selector on SYNTH A / B is a right-hand column
 * (`SYNTH_OVERLAY_COLUMN` in useHardwarePanels: 27% wide, right-6, top-4). Its
 * REC dots and labels sat under it. Fractions below are of the 968x380 desktop
 * rack: the column starts at x ≈ 0.706. It has grown since (more oscillator
 * types, then the shape, filter and distortion rows) and now reaches the bottom
 * of the rack, so no knob may be right of that edge at any height.
 */
const COLUMN_LEFT = 0.70;
const RACK_W = 968;
const RACK_H = 380;

describe('getBass2Controls layout', () => {
    // BASS 2's column (waveform and 303 voice) is narrower: it starts at x ≈ 0.747.
    it('keeps every knob clear of the oscillator column', () => {
        for (const c of getBass2Controls(DEFAULT_BASS2_PARAMS)) {
            expect(c.x + (c.size * 280) / RACK_W, `${c.id} (${c.label})`).toBeLessThanOrEqual(0.74);
        }
    });
});

describe('getSynthControls layout', () => {
    it('keeps every knob, label and REC dot clear of the oscillator selector column', () => {
        for (const waveform of ['sawtooth', 'wav-saw', 'pyodide-saw', 'macro-va'] as const) {
            const controls = getSynthControls({ ...DEFAULT_SYNTH_PARAMS_A, waveform });
            for (const c of controls) {
                // Knob radius is size * min(width, height) = size * RACK_H.
                const right = c.x + (c.size * RACK_H) / RACK_W;
                expect(right, `${c.id} (${c.label}) sits under the oscillator selector`).toBeLessThanOrEqual(COLUMN_LEFT);
            }
        }
    });

    it.each(['sawtooth', 'macro-va'] as const)('has no two knobs on the same spot (%s)', (waveform) => {
        const controls = getSynthControls({ ...DEFAULT_SYNTH_PARAMS_A, waveform });
        for (let i = 0; i < controls.length; i++) {
            for (let j = i + 1; j < controls.length; j++) {
                const dx = (controls[i].x - controls[j].x) * RACK_W;
                const dy = (controls[i].y - controls[j].y) * RACK_H;
                const minGap = (controls[i].size + controls[j].size) * RACK_H;
                expect(
                    Math.hypot(dx, dy),
                    `${controls[i].label} overlaps ${controls[j].label}`,
                ).toBeGreaterThanOrEqual(minGap);
            }
        }
    });
});
