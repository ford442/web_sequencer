/**
 * One channel's strip in the audio graph (#1796):
 *
 *   input → [EQ] → fader → pan → output
 *                              ├→ reverb send
 *                              └→ delay send
 *
 * Only strips that do something are ever built (`channelStrips.ts` leaves the
 * neutral ones out), and within one the EQ and each send exist only once they
 * are used. The same class plays a strip live and in the offline renders.
 *
 * Every value reaches its AudioParam through one glide (`GLIDE_S`), so a fader
 * move does not click and an automation step sounds the same live and bounced.
 */

import type { Eq4Settings, MixerStrip } from '@/types/song';
import { createEq4, type Eq4Nodes } from './eq4';
import { faderGain, isFlatEq4 } from './model';
import { stripValue, type StripParam } from './mixParams';

/** Time constant of a value change, in seconds. */
const GLIDE_S = 0.01;

export type SendBus = 'reverbSend' | 'delaySend';

const EQ_KEYS: readonly (keyof Eq4Settings)[] = [
    'lowFreq', 'lowGain', 'lowMidFreq', 'lowMidGain', 'lowMidQ',
    'highMidFreq', 'highMidGain', 'highMidQ', 'highFreq', 'highGain',
];
const PARAMS: readonly StripParam[] = ['gainDb', 'pan', 'reverbSend', 'delaySend', ...EQ_KEYS];

export class ChannelStrip {
    readonly input: GainNode;
    readonly output: AudioNode;
    private readonly context: BaseAudioContext;
    private strip: MixerStrip;
    private readonly fader: GainNode;
    private readonly panner: StereoPannerNode | null;
    private eq: Eq4Nodes | null = null;
    private readonly sends = new Map<SendBus, GainNode>();
    private readonly buses = new Map<SendBus, AudioNode>();
    /** Settings an automation lane has taken over since the last `release`. */
    private readonly automated = new Set<StripParam>();

    constructor(context: BaseAudioContext, strip: MixerStrip) {
        this.context = context;
        this.strip = strip;
        this.input = context.createGain();
        // Two channels from here on: the panner treats a mono source as a
        // point to place (-3 dB at centre), and this strip is a balance.
        this.input.channelCount = 2;
        this.input.channelCountMode = 'explicit';
        this.input.channelInterpretation = 'speakers';
        this.fader = context.createGain();
        this.fader.gain.value = faderGain(strip.gainDb);
        this.panner = typeof context.createStereoPanner === 'function' ? context.createStereoPanner() : null;
        if (this.panner) {
            this.panner.pan.value = strip.pan;
            this.fader.connect(this.panner);
        }
        this.output = this.panner ?? this.fader;
        if (isFlatEq4(strip.eq)) this.input.connect(this.fader);
        else this.insertEq(strip.eq);
    }

    /** Play `strip`. Settings a lane is driving stay with the lane. */
    apply(strip: MixerStrip): void {
        const previous = this.strip;
        this.strip = strip;
        for (const param of PARAMS) {
            const value = stripValue(strip, param);
            if (value !== stripValue(previous, param) && !this.automated.has(param)) {
                this.glide(param, value, this.context.currentTime);
            }
        }
    }

    /** An automation lane sets `param` (in its own unit) at context time `time`. */
    automate(param: StripParam, value: number, time: number): void {
        this.automated.add(param);
        // A band a lane moves is in from the start, whichever of its settings moves first.
        if (!this.eq && param in this.strip.eq) this.insertEq(this.flatEq(), true);
        this.glide(param, value, time);
    }

    /** Whether a lane holds any setting (until `release`). */
    get isAutomated(): boolean {
        return this.automated.size > 0;
    }

    /** Playback stopped: drop what lanes scheduled and return to the strip's own settings. */
    release(): void {
        const now = this.context.currentTime;
        for (const param of this.automated) {
            this.paramOf(param)?.cancelScheduledValues(now);
            this.glide(param, stripValue(this.strip, param), now);
        }
        this.automated.clear();
    }

    /** A modulator lets go of `param` at context time `time`: it returns to `own`, the strip's setting. */
    releaseParam(param: StripParam, own: number, time: number): void {
        if (this.automated.delete(param)) this.glide(param, own, time);
    }

    /** Point a send at its bus; null silences it. A send in use moves over. */
    setBus(send: SendBus, bus: AudioNode | null): void {
        if ((this.buses.get(send) ?? null) === bus) return;
        const node = this.sends.get(send);
        node?.disconnect();
        if (!bus) {
            this.buses.delete(send);
            return;
        }
        this.buses.set(send, bus);
        if (node) node.connect(bus);
        else if (this.strip[send] > 0) this.createSend(send, this.strip[send]);
    }

    private glide(param: StripParam, value: number, time: number): void {
        const target = param === 'gainDb' ? faderGain(value) : value;
        this.paramOf(param, value)?.setTargetAtTime(target, time, GLIDE_S);
    }

    /** The AudioParam behind `param`, building its stage when `value` first needs one. */
    private paramOf(param: StripParam, value = 0): AudioParam | null {
        switch (param) {
            case 'gainDb':
                return this.fader.gain;
            case 'pan':
                return this.panner?.pan ?? null;
            case 'reverbSend':
            case 'delaySend':
                return (this.sends.get(param) ?? (value > 0 ? this.createSend(param, 0) : null))?.gain ?? null;
            default:
                // Moving a band that is still at 0 dB is silent: no EQ until a gain moves.
                if (!this.eq && param.endsWith('Gain') && value !== 0) this.insertEq(this.flatEq(), true);
                return this.eq?.param(param) ?? null;
        }
    }

    /** The strip's bands at 0 dB, so an EQ that comes in starts transparent and glides. */
    private flatEq(): Eq4Settings {
        return { ...this.strip.eq, lowGain: 0, lowMidGain: 0, highMidGain: 0, highGain: 0 };
    }

    private insertEq(settings: Eq4Settings, live = false): void {
        this.eq = createEq4(this.context, settings);
        this.eq.output.connect(this.fader);
        if (live) this.input.disconnect(this.fader);
        this.input.connect(this.eq.input);
    }

    private createSend(send: SendBus, level: number): GainNode | null {
        const bus = this.buses.get(send);
        if (!bus) return null;
        const node = this.context.createGain();
        node.gain.value = level;
        this.output.connect(node);
        node.connect(bus);
        this.sends.set(send, node);
        return node;
    }
}
