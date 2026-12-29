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
// A song whose tempo changes sends `setTiming` (#1828): how long each of the next
// few hundred steps lasts, worked out ahead from the tempo map. The change is
// then made here, on the step it belongs to, and no message has to be in time.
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
    // Seconds of the steps from `timesFrom` on, from the first of them; null = one tempo.
    private times: Float64Array | null = null;
    private timesFrom = 0;
    // How far ahead of a step's sample its message is posted.
    private lookaheadSamples = 0;
    // AudioContext time the first step falls at, until the first block has placed it.
    private startAt: number | null = null;

    private readonly stepMessage: ClockStepMessage = { type: 'step', step: 0, audioTime: 0, absStep: 0 };

    constructor() {
        super();
        this.port.onmessage = (e: MessageEvent<ClockControlMessage>) => {
            const { type, tempo, swing, steps, lookahead, at, absStep, by, times } = e.data;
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
                case 'setTiming':
                    this.times = times ?? null;
                    this.timesFrom = absStep ?? 0;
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

    // The whole sample the next step falls on. A table's lengths are differences
    // of times: added up again they can end a hair above the sample they mean.
    private nextStepSample(): number {
        return Math.ceil(this.times ? this.nextStepAtSample - 1e-6 : this.nextStepAtSample);
    }

    // Duration in samples of one 16th-note step: the table's, or at the current
    // tempo with swing applied for even/odd parity.
    private stepDurationSamples(absStep: number): number {
        const i = absStep - this.timesFrom;
        if (this.times && i >= 0 && i + 1 < this.times.length) return (this.times[i + 1] - this.times[i]) * sampleRate;
        // parity: 0 = on-beat (even step index), 1 = off-beat (odd step index).
        const parity = absStep % 2;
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
            for (let stepSample = this.nextStepSample(); stepSample < horizon; stepSample = this.nextStepSample()) {
                this.stepMessage.step = this.nextStep;
                this.stepMessage.audioTime = currentTime + (stepSample - blockStart) / sampleRate;
                this.stepMessage.absStep = this.absStep;
                this.port.postMessage(this.stepMessage);

                // Advance to the next step.
                this.nextStepAtSample += this.stepDurationSamples(this.absStep);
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
