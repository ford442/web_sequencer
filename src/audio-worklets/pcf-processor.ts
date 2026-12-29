// src/audio-worklets/pcf-processor.ts
// Pattern Controlled Filter (PCF) AudioWorklet Processor
// Implements ReBirth-style pattern-driven filter modulation as a real-time audio effect.

import { EventField, EventType, createEventFields } from '../shared/rt/eventLayout';
import { createEventInbox, type EventInbox } from '../shared/rt/eventTransport';
import { PendingEventQueue } from '../shared/rt/pendingEvents';
import { PCF_CANCEL_SCHEDULED, PCF_PARAM_CLEAR, PcfParam } from '../shared/rt/pcfEvents';
import { typedPort } from '../shared/rt/workletPort';
import type {
    PcfAutomationData,
    PcfControlMessage,
    PcfInMessage,
    PcfParamsData,
    PcfInitTransport,
    PcfTimelineEvent,
} from '../shared/rt/pcfProtocol';

/** Clamp a value to the [0, 1] range. */
function clamp01(v: number): number { return v < 0 ? 0 : v > 1 ? 1 : v; }
/** Clamp a value to the [0, 127] MIDI range. */
function clampMidi(v: number): number { return v < 0 ? 0 : v > 127 ? 127 : v; }
const LN1000 = Math.log(1000);

/** Filter types matching ReBirth PCF */
const PCF_FILTER_LP = 0;
const PCF_FILTER_BP = 1;
const PCF_FILTER_HP = 2;

/** Maximum steps in PCF pattern */
const MAX_PATTERN_STEPS = 32;

/** Initial state handed over in `processorOptions` (offline renders). */
interface PcfProcessorOptions {
  enabled?: boolean;
  params?: PcfParamsData;
  pattern?: number[];
  /** Automation changes applied at block start once `currentTime` reaches them. */
  timeline?: PcfTimelineEvent[];
  /** Pattern transport from the first block (offline renders start playing at t=0). */
  transport?: PcfInitTransport;
}

/**
 * PCF Processor - Pattern Controlled Filter
 *
 * Implements a biquad filter (LP/BP/HP) whose cutoff frequency is modulated
 * by a step pattern synchronized to transport position. This reproduces the
 * characteristic ReBirth PCF sound: rhythmic filter sweeps driven by a
 * programmable 16-step (or 32-step) modulation pattern.
 *
 * Messages accepted via port:
 *  - { type: 'set-params', data: PcfParams }
 *  - { type: 'set-pattern', data: number[] }  (0-127 per step)
 *  - { type: 'set-transport', data: { playing, bpm, stepIndex } }
 *  - { type: 'set-enabled', data: boolean }
 *  - { type: 'set-automation', data: PcfAutomationData }
 *  - { type: 'set-timeline', data: PcfTimelineEvent[] }
 *  - { type: 'attach-events', data: EventTransport }  (the EventBus route)
 *
 * Automation from the scheduler arrives as PARAM_SET records on the route
 * (src/shared/rt/pcfEvents.ts), stamped with their frame. Each block drains
 * the inbox, then renders in segments split on the frames of the records
 * that fall inside it, so a lane point lands on its frame (#1497 follow-up P1).
 *
 * The filter runs while the pattern PCF is enabled *or* an automation cutoff
 * override is active, so master `pcfCutoff` lanes are heard on songs that do
 * not import the PCF pattern itself.
 */
class PcfProcessor extends AudioWorkletProcessor {
    // Filter state (Direct Form II Transposed)
    private z1L = 0;
    private z2L = 0;
    private z1R = 0;
    private z2R = 0;

    // Current biquad coefficients
    private b0 = 1;
    private b1 = 0;
    private b2 = 0;
    private a1 = 0;
    private a2 = 0;

    // PCF Parameters (0-127 MIDI-style, converted internally)
    private filterType: number = PCF_FILTER_LP;
    private baseCutoff = 80;       // 0-127
    private resonance = 40;        // 0-127
    private envAmount = 60;        // 0-127
    private decay = 40;            // 0-127

    // Modulation pattern (0-127 per step)
    private pattern: number[] = new Array<number>(16).fill(0);
    private patternLength = 16;

    // Transport state
    private playing = false;
    /** Steps arrive as records instead of being counted (`PcfParam.PatternStep`). */
    private external = false;
    private bpm = 120;
    private currentStep = 0;

    // Envelope state for decay
    private envelopeLevel = 0;
    private envelopeDecayRate = 0;
    private envelopeBlockDecay = 1;
    private lastBlockSize = 0;

    // Smoothing for cutoff changes (avoid zipper noise)
    private targetCutoffHz = 1000;
    private currentCutoffHz = 1000;
    private smoothingCoeff = 0;

    // Sample counter for step timing
    private sampleCounter = 0;
    private samplesPerStep = 0;
    /** Frame of each step (offline render of a song whose tempo changes, #1828); empty = `samplesPerStep`. */
    private stepFrames: number[] = [];
    private stepFrameIndex = 1;
    private blockStartFrame = 0;

    // Enable/disable
    private enabled = true;
    /** Whether the last block ran the filter (vs. bypass). */
    private filtering = false;

    // Automation overrides (external values, bypass pattern/params)
    private automationCutoffHz = -1;      // -1 means no override (Hz)
    private automationResonanceMidi = -1; // -1 means no override (0-127)
    private automationEnvAmountNorm = -1; // -1 means no override (0-1)

    // Timed automation (offline renders): sorted by time, consumed in order.
    private timeline: PcfTimelineEvent[] = [];
    private timelineIndex = 0;

    // Control plane: frame-stamped automation records (#1497 follow-up P1).
    private inbox: EventInbox | null = null;
    private readonly pending = new PendingEventQueue();
    /** One record in EventField order: typed storage, so draining allocates nothing. */
    private readonly fields = createEventFields();
    /** Block clock for scopes without `currentFrame` (unit tests). */
    private nextFallbackFrame = 0;

    // Cached invariant math for the hot path
    private baseHz = 20;
    private readonly maxHz = 20000; // midiToHz(127)

    constructor(options?: { processorOptions?: PcfProcessorOptions }) {
        super();
        typedPort<PcfInMessage>(this.port).onmessage = this.handleMessage.bind(this);
        const init = options?.processorOptions;
        if (init) {
            if (init.enabled !== undefined) this.applyMessage({ type: 'set-enabled', data: init.enabled });
            if (init.params) this.applyMessage({ type: 'set-params', data: init.params });
            if (init.pattern) this.applyMessage({ type: 'set-pattern', data: init.pattern });
            if (init.timeline) this.applyMessage({ type: 'set-timeline', data: init.timeline });
            if (init.transport) {
                const { playing, bpm, stepTimes } = init.transport;
                this.applyMessage({ type: 'set-transport', data: { playing, bpm, stepIndex: 0 } });
                this.stepFrames = (stepTimes ?? []).map((seconds) => Math.round(seconds * sampleRate));
            }
        }
        this.baseHz = this.midiToHz(this.baseCutoff);
        this.updateSamplesPerStep();
        this.updateSmoothingCoeff();
        this.updateEnvelopeDecayRate();
        this.computeCoefficients(this.currentCutoffHz, this.resonance);
    }

    private handleMessage(event: { readonly data: PcfInMessage }): void {
        if (this.inbox?.receive(event.data)) return;
        const msg = event.data;
        // A `hyphon-rt-events` batch that finds no inbox (none attached yet) is dropped, as any unknown type is.
        if (msg.type === 'hyphon-rt-events') return;
        this.applyMessage(msg);
    }

    private applyMessage(msg: PcfControlMessage): void {
        switch (msg.type) {
            case 'set-params': {
                const data = msg.data;
                if (data.filterType !== undefined) this.filterType = data.filterType;
                if (data.cutoff !== undefined) {
                    this.baseCutoff = clampMidi(data.cutoff);
                    this.baseHz = this.midiToHz(this.baseCutoff);
                }
                if (data.resonance !== undefined) this.resonance = clampMidi(data.resonance);
                if (data.envAmount !== undefined) this.envAmount = clampMidi(data.envAmount);
                if (data.decay !== undefined) {
                    this.decay = clampMidi(data.decay);
                    this.updateEnvelopeDecayRate();
                }
                break;
            }
            case 'set-pattern': {
                const data = msg.data;
                if (Array.isArray(data)) {
                    const length = Math.min(data.length, MAX_PATTERN_STEPS);
                    const newPattern: number[] = new Array<number>(length);
                    for (let i = 0; i < length; i++) {
                        newPattern[i] = clampMidi(data[i]);
                    }
                    this.pattern = newPattern;
                    this.patternLength = length;
                }
                break;
            }
            case 'set-transport': {
                const data = msg.data;
                if (data.playing !== undefined) this.playing = data.playing;
                if (data.external !== undefined) this.external = data.external;
                if (data.bpm !== undefined) {
                    this.bpm = Math.max(20, Math.min(300, data.bpm));
                    this.updateSamplesPerStep();
                }
                if (data.stepIndex !== undefined) {
                    this.currentStep = data.stepIndex % this.patternLength;
                    this.sampleCounter = 0;
                    this.triggerStep();
                }
                break;
            }
            case 'set-enabled': {
                this.enabled = !!msg.data;
                if (!this.enabled) {
                    // Reset filter state when disabled
                    this.z1L = this.z2L = this.z1R = this.z2R = 0;
                }
                break;
            }
            case 'set-timeline': {
                const events: PcfTimelineEvent[] = Array.isArray(msg.data) ? msg.data : [];
                this.timeline = events
                    .filter((e) => e && typeof e.time === 'number' && Number.isFinite(e.time))
                    .sort((a, b) => a.time - b.time);
                this.timelineIndex = 0;
                break;
            }
            case 'set-automation': {
                this.applyAutomation(msg.data);
                break;
            }
            case 'attach-events': {
                this.inbox = createEventInbox(msg.data);
                this.pending.clear();
                break;
            }
        }
    }

    // ── Control plane ────────────────────────────────────────────────────

    /** Move every record the main thread sent into the frame-ordered queue. */
    private drainInbox(): void {
        const inbox = this.inbox;
        if (!inbox) return;
        const f = this.fields;
        while (inbox.popInto(f)) {
            if (f[EventField.type] === PCF_CANCEL_SCHEDULED) {
                this.pending.clear();
            } else {
                this.pending.push(f);
            }
        }
    }

    /** Apply every queued record whose frame is at or before `frame`. */
    private applyDueEvents(frame: number): void {
        const pending = this.pending;
        const f = this.fields;
        while (pending.nextFrame() <= frame && pending.shift(f)) {
            if (f[EventField.type] === EventType.Param) this.applyParamEvent(f[EventField.target], f[EventField.value]);
        }
    }

    /** One PARAM_SET: an automation override set, or cleared with PCF_PARAM_CLEAR. */
    private applyParamEvent(param: number, value: number): void {
        const clear = value === PCF_PARAM_CLEAR || !Number.isFinite(value);
        switch (param) {
            case PcfParam.CutoffHz:
                this.automationCutoffHz = clear || value < 0 ? -1 : value;
                break;
            case PcfParam.ResonanceMidi:
                this.automationResonanceMidi = clear ? -1 : clampMidi(value);
                break;
            case PcfParam.PatternStep:
                if (!this.playing || clear) break;
                this.currentStep = value % this.patternLength;
                this.triggerStep();
                break;
            case PcfParam.EnvAmountNorm:
                this.automationEnvAmountNorm = clear ? -1 : clamp01(value);
                break;
        }
    }

    private applyAutomation(automation: PcfAutomationData | null): void {
        if (!automation) return;
        if ('cutoffHz' in automation) {
            this.automationCutoffHz =
                typeof automation.cutoffHz === 'number' ? automation.cutoffHz : -1;
        }
        if ('resonanceMidi' in automation) {
            this.automationResonanceMidi =
                typeof automation.resonanceMidi === 'number'
                    ? clampMidi(automation.resonanceMidi)
                    : -1;
        }
        if ('envAmountNorm' in automation) {
            this.automationEnvAmountNorm =
                typeof automation.envAmountNorm === 'number'
                    ? clamp01(automation.envAmountNorm)
                    : -1;
        }
    }

    /**
     * Convert MIDI-range cutoff (0-127) to frequency in Hz.
     * Uses exponential mapping: 20Hz to 20000Hz.
     */
    private midiToHz(midiValue: number): number {
        // Exponential mapping: 0→20Hz, 127→20000Hz
        const normalized = midiValue / 127;
        return 20 * Math.exp(normalized * LN1000);
    }

    /**
     * Convert MIDI resonance (0-127) to Q factor.
     * Maps 0→0.5, 127→30 (high resonance for acid sounds).
     */
    private midiToQ(midiResonance: number): number {
        const normalized = midiResonance / 127;
        return 0.5 + normalized * 29.5;
    }

    private updateSamplesPerStep(): void {
        // 16th note duration at current BPM
        // One beat = 60/bpm seconds, one 16th = beat/4
        const secondsPerStep = 60 / (this.bpm * 4);
        this.samplesPerStep = Math.floor(secondsPerStep * sampleRate);
    }

    private updateSmoothingCoeff(): void {
        // ~5ms smoothing time constant
        const smoothTimeMs = 5;
        const smoothTimeSamples = (smoothTimeMs / 1000) * sampleRate;
        this.smoothingCoeff = 1 - Math.exp(-1 / smoothTimeSamples);
    }

    private updateEnvelopeDecayRate(): void {
        // Map decay (0-127) to decay time: 0→5ms, 127→500ms
        const decayNorm = this.decay / 127;
        const decayTimeMs = 5 + decayNorm * 495;
        const decayTimeSamples = (decayTimeMs / 1000) * sampleRate;
        // Exponential decay rate per sample
        this.envelopeDecayRate = Math.exp(-1 / decayTimeSamples);
        // Force refresh of the block decay rate on next process
        this.lastBlockSize = 0;
    }

    private refreshEnvelopeBlockDecay(blockSize: number): void {
        if (blockSize !== this.lastBlockSize) {
            this.lastBlockSize = blockSize;
            this.envelopeBlockDecay = Math.exp(blockSize * Math.log(this.envelopeDecayRate));
        }
    }

    /**
     * Trigger a new step: read pattern value and set envelope.
     */
    private triggerStep(): void {
        const stepValue = this.pattern[this.currentStep % this.patternLength] || 0;
        // Envelope amplitude: automation override takes priority over the base envAmount.
        const envScale = this.automationEnvAmountNorm >= 0
            ? this.automationEnvAmountNorm
            : this.envAmount / 127;
        this.envelopeLevel = (stepValue / 127) * envScale;
    }

    /** Take every step of the table due by `frame`; after the last, free-run at its length. */
    private advanceMappedSteps(frame: number): void {
        const steps = this.stepFrames;
        while (this.stepFrameIndex < steps.length && steps[this.stepFrameIndex] <= frame) {
            this.stepFrameIndex++;
            this.currentStep = (this.currentStep + 1) % this.patternLength;
            this.triggerStep();
        }
        if (this.stepFrameIndex === steps.length) {
            this.samplesPerStep = Math.max(1, steps[steps.length - 1] - steps[steps.length - 2]);
            this.sampleCounter = frame - steps[steps.length - 1];
        }
    }

    /**
     * Compute biquad filter coefficients for the given cutoff and resonance.
     * Uses Robert Bristow-Johnson's Audio EQ Cookbook formulas.
     */
    private computeCoefficients(cutoffHz: number, resonanceMidi: number): void {
        const freq = Math.max(20, Math.min(sampleRate * 0.45, cutoffHz));
        const Q = this.midiToQ(resonanceMidi);

        const w0 = (2 * Math.PI * freq) / sampleRate;
        const cosW0 = Math.cos(w0);
        const sinW0 = Math.sin(w0);
        const alpha = sinW0 / (2 * Q);

        let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;

        switch (this.filterType) {
            case PCF_FILTER_BP:
                // Bandpass (constant skirt gain)
                b0 = alpha;
                b1 = 0;
                b2 = -alpha;
                a0 = 1 + alpha;
                a1 = -2 * cosW0;
                a2 = 1 - alpha;
                break;
            case PCF_FILTER_HP:
                // Highpass
                b0 = (1 + cosW0) / 2;
                b1 = -(1 + cosW0);
                b2 = (1 + cosW0) / 2;
                a0 = 1 + alpha;
                a1 = -2 * cosW0;
                a2 = 1 - alpha;
                break;
            case PCF_FILTER_LP:
            default:
                // Lowpass
                b0 = (1 - cosW0) / 2;
                b1 = 1 - cosW0;
                b2 = (1 - cosW0) / 2;
                a0 = 1 + alpha;
                a1 = -2 * cosW0;
                a2 = 1 - alpha;
                break;
        }

        // Normalize by a0
        this.b0 = b0 / a0;
        this.b1 = b1 / a0;
        this.b2 = b2 / a0;
        this.a1 = a1 / a0;
        this.a2 = a2 / a0;
    }

    /**
     * Render frames [from, to) of the block: bypass, or the pattern/automation
     * filter with its transport, envelope and cutoff smoothing advanced by the
     * segment's length.
     */
    private renderSegment(
        inputL: Float32Array,
        inputR: Float32Array,
        outputL: Float32Array,
        outputR: Float32Array,
        stereo: boolean,
        from: number,
        to: number,
    ): void {
        const frames = to - from;
        if (frames <= 0) return;

        // Bypass: pass through unmodified. A cutoff override engages the
        // filter on its own — master PCF lanes play without the pattern PCF.
        if (!this.enabled && this.automationCutoffHz < 0) {
            if (this.filtering) {
                // Leaving the filter: drop its state so re-engaging cannot click.
                this.z1L = this.z2L = this.z1R = this.z2R = 0;
                this.filtering = false;
            }
            for (let i = from; i < to; i++) outputL[i] = inputL[i];
            if (stereo) for (let i = from; i < to; i++) outputR[i] = inputR[i];
            return;
        }

        this.filtering = true;

        // Advance transport and compute target cutoff at segment rate
        // (recompute coefficients once per segment to reduce CPU)
        if (this.playing && this.stepFrameIndex < this.stepFrames.length) {
            this.advanceMappedSteps(this.blockStartFrame + to);
        } else if (this.playing && !this.external) {
            this.sampleCounter += frames;
            while (this.sampleCounter >= this.samplesPerStep) {
                this.sampleCounter -= this.samplesPerStep;
                this.currentStep = (this.currentStep + 1) % this.patternLength;
                this.triggerStep();
            }
        }

        // Apply envelope decay for the segment's duration
        this.refreshEnvelopeBlockDecay(frames);
        this.envelopeLevel *= this.envelopeBlockDecay;

        // Calculate target cutoff for this segment
        let targetHz: number;
        if (this.automationCutoffHz >= 0) {
            targetHz = this.automationCutoffHz;
        } else {
            const modRange = (this.maxHz - this.baseHz) * this.envelopeLevel;
            targetHz = this.baseHz + modRange;
        }

        // Smooth cutoff and recompute coefficients once per segment
        this.currentCutoffHz += (targetHz - this.currentCutoffHz) * this.smoothingCoeff * frames;
        if (Math.abs(this.currentCutoffHz - this.targetCutoffHz) > 0.5) {
            this.targetCutoffHz = this.currentCutoffHz;
            // Use automation resonance override when active, else the base resonance.
            const resonanceForCoeffs = this.automationResonanceMidi >= 0
                ? this.automationResonanceMidi
                : this.resonance;
            this.computeCoefficients(this.currentCutoffHz, resonanceForCoeffs);
        }

        // Apply biquad filter (Direct Form II Transposed)
        if (stereo) {
            for (let i = from; i < to; i++) {
                // Left channel
                const xL = inputL[i];
                const yL = this.b0 * xL + this.z1L;
                this.z1L = this.b1 * xL - this.a1 * yL + this.z2L;
                this.z2L = this.b2 * xL - this.a2 * yL;
                outputL[i] = yL;

                // Right channel
                const xR = inputR[i];
                const yR = this.b0 * xR + this.z1R;
                this.z1R = this.b1 * xR - this.a1 * yR + this.z2R;
                this.z2R = this.b2 * xR - this.a2 * yR;
                outputR[i] = yR;
            }
        } else {
            for (let i = from; i < to; i++) {
                // Left channel
                const xL = inputL[i];
                const yL = this.b0 * xL + this.z1L;
                this.z1L = this.b1 * xL - this.a1 * yL + this.z2L;
                this.z2L = this.b2 * xL - this.a2 * yL;
                outputL[i] = yL;

                // Right channel: state kept so a later stereo block carries on.
                const xR = inputR[i];
                const yR = this.b0 * xR + this.z1R;
                this.z1R = this.b1 * xR - this.a1 * yR + this.z2R;
                this.z2R = this.b2 * xR - this.a2 * yR;
            }
        }
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][], _parameters: Record<string, Float32Array>): boolean {
        const input = inputs[0];
        const output = outputs[0];

        if (!input || !input[0] || !output || !output[0]) {
            return true;
        }

        const inputL = input[0];
        const inputR = input[1] || input[0];
        const outputL = output[0];
        const outputR = output[1] || output[0];
        const blockSize = inputL.length;

        // Timed automation (offline): apply every change due by this block.
        if (this.timelineIndex < this.timeline.length) {
            const blockEnd = currentTime + blockSize / sampleRate;
            while (
                this.timelineIndex < this.timeline.length &&
                this.timeline[this.timelineIndex].time < blockEnd
            ) {
                this.applyAutomation(this.timeline[this.timelineIndex]);
                this.timelineIndex++;
            }
        }

        const blockStart = typeof currentFrame === 'number' ? currentFrame : this.nextFallbackFrame;
        this.nextFallbackFrame = blockStart + blockSize;
        this.blockStartFrame = blockStart;
        this.drainInbox();

        // Render up to each due record's frame, apply it, carry on: a record
        // lands on its own frame, not on the block it arrived in. With nothing
        // due inside the block this is one segment, as before.
        const stereo = output[1] !== undefined;
        let offset = 0;
        while (offset < blockSize) {
            this.applyDueEvents(blockStart + offset);
            const next = this.pending.nextFrame() - blockStart;
            const end = next < blockSize ? next : blockSize;
            this.renderSegment(inputL, inputR, outputL, outputR, stereo, offset, end);
            offset = end;
        }

        return true;
    }
}

registerProcessor('pcf-processor', PcfProcessor);
