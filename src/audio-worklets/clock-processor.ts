// AudioWorklet-based sequencer clock.
//
// Runs entirely on the audio rendering thread — immune to main-thread GC pauses,
// `setTimeout` jitter, and background-tab throttling (which collapses rAF to 1 Hz).
//
// Step messages include the precise AudioContext `audioTime` at which the step falls,
// so the main thread can schedule notes into the future without re-checking currentTime.
//
// Swing model (16th-note shuffle):
//   Even steps (on-beat)  fire after  T * (1 + swing/2)  samples
//   Odd steps  (off-beat) fire after  T * (1 - swing/2)  samples
//   swing = 0 → straight, swing = 1 → maximum shuffle (75/25 split; ~0.667 ≈ triplet feel)
//   The pair duration (even + odd) always equals 2T regardless of swing.
//   Parity comes from the absolute step count, not the wrapped step, so swing
//   keeps alternating across the wrap of an odd-length pattern.
//
// Every step message carries `step` (wraps at `numSteps`) and `absStep` (steps
// since start, never wraps) — per-track loop lengths read the latter.
//
// A run normally begins with step 0 in the next block. `start` can name another
// step and the time it falls at, and `nudge` moves the steps still to come:
// that is how a room of browsers starts on one bar and stays on it (#1597 P5).
//
// Lookahead (#1344 P5): with `setLookahead`, a step is posted up to that many
// seconds before it falls, still stamped with its exact `audioTime`. The main
// thread then schedules notes for a frame that has not been rendered yet, and
// the voice worklets apply them on that sample instead of at the next block
// boundary after the message round trip. Default 0 — post when the step falls.

import { MAX_CLOCK_LOOKAHEAD_SEC, type ClockControlMessage, type ClockStepMessage } from '../shared/rt/clock';
import { WorkletPerfReporter } from './workletPerfReporter';


class ClockProcessor extends AudioWorkletProcessor {
    private running = false;
    private tempo = 120;
    private swing = 0;           // 0–1
    // Placeholder until the adapter sends `setSteps` (always before `start`).
    // Mirrors NUM_STEPS; not imported so the worklet bundle stays free of app constants.
    private numSteps = 32;
    private readonly perf = new WorkletPerfReporter(this.port, 'clock');

    // Accumulated sample count since playback start
    private sampleCursor = 0;
    // Sample index at which the *next* step fires (relative to playback start)
    private nextStepAtSample = 0;
    // The step that will fire next (0-indexed, wraps at numSteps)
    private nextStep = 0;
    // Steps fired since start (never wraps)
    private absStep = 0;
    // How far ahead of a step's sample its message is posted.
    private lookaheadSamples = 0;
    // AudioContext time the first step falls at, until the first block has placed it.
    private startAt: number | null = null;

    private readonly stepMessage: ClockStepMessage = { type: 'step', step: 0, audioTime: 0, absStep: 0 };

    constructor() {
        super();
        this.port.onmessage = (e: MessageEvent<ClockControlMessage>) => {
            const { type, tempo, swing, steps, lookahead, at, absStep, by } = e.data;
            switch (type) {
                case 'start':
                    this.sampleCursor = 0;
                    this.nextStepAtSample = 0;
                    this.absStep = absStep != null && Number.isInteger(absStep) && absStep > 0 ? absStep : 0;
                    this.nextStep = this.absStep % this.numSteps;
                    this.startAt = at != null && Number.isFinite(at) ? at : null;
                    this.running = true;
                    break;
                case 'nudge':
                    if (by == null || !Number.isFinite(by)) break;
                    if (this.startAt !== null) this.startAt += by;
                    else this.nextStepAtSample = Math.max(this.sampleCursor, this.nextStepAtSample + by * sampleRate);
                    break;
                case 'stop':
                    this.running = false;
                    break;
                case 'setTempo':
                    if (tempo != null && Number.isFinite(tempo) && tempo > 0) {
                        this.tempo = tempo;
                    }
                    break;
                case 'setSwing':
                    if (swing != null && Number.isFinite(swing)) {
                        this.swing = Math.max(0, Math.min(1, swing));
                    }
                    break;
                case 'setLookahead':
                    if (lookahead != null && Number.isFinite(lookahead) && lookahead >= 0) {
                        this.lookaheadSamples = Math.round(Math.min(lookahead, MAX_CLOCK_LOOKAHEAD_SEC) * sampleRate);
                    }
                    break;
                case 'setSteps':
                    if (steps != null && Number.isFinite(steps) && steps > 0) {
                        this.numSteps = Math.floor(steps);
                        // Shrinking mid-run must not emit a step past the new end.
                        this.nextStep %= this.numSteps;
                    }
                    break;
            }
        };
    }

    // Duration in samples for a single 16th-note step at the current tempo,
    // applying swing for even/odd parity.
    // parity: 0 = on-beat (even step index), 1 = off-beat (odd step index).
    private stepDurationSamples(parity: 0 | 1): number {
        const baseSamples = (sampleRate * 60) / (this.tempo * 4);
        // swing shifts time from odd steps to even steps.
        // parity 0 (even/on-beat): gets extra time
        // parity 1 (odd/off-beat): loses the same time
        const shift = this.swing * baseSamples * 0.5;
        return parity === 0 ? baseSamples + shift : baseSamples - shift;
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][], _params: Record<string, Float32Array>): boolean {
        const output = outputs[0]?.[0];
        const blockSize = output?.length ?? 128;
        this.perf.beginProcess(blockSize);
        try {
            if (output) {
                output.fill(0);
            }

            if (!this.running) return true;

            // A step falls on the first whole sample at or after nextStepAtSample.
            // Post every step that falls before this block ends — plus the
            // lookahead — stamped with that sample's exact AudioContext time
            // (currentTime is the time of the block's first sample).
            if (this.startAt !== null) {
                // A time already past starts now.
                this.nextStepAtSample = this.sampleCursor + Math.max(0, (this.startAt - currentTime) * sampleRate);
                this.startAt = null;
            }
            const blockStart = this.sampleCursor;
            const horizon = blockStart + blockSize + this.lookaheadSamples;
            for (let stepSample = Math.ceil(this.nextStepAtSample); stepSample < horizon;
                stepSample = Math.ceil(this.nextStepAtSample)) {
                this.stepMessage.step = this.nextStep;
                this.stepMessage.audioTime = currentTime + (stepSample - blockStart) / sampleRate;
                this.stepMessage.absStep = this.absStep;
                this.port.postMessage(this.stepMessage);

                // Advance to the next step.
                const parity = (this.absStep % 2) as 0 | 1;
                this.nextStepAtSample += this.stepDurationSamples(parity);
                this.nextStep = (this.nextStep + 1) % this.numSteps;
                this.absStep++;
            }
            this.sampleCursor += blockSize;

            return true; // keep processor alive
        } finally {
            this.perf.endProcess();
        }
    }
}

registerProcessor('clock-processor', ClockProcessor);
