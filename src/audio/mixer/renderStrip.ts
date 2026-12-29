/**
 * The mixer in offline renders (#1796).
 *
 * Stems, the WAV master and the AI preview render each track to a buffer, so
 * the track's strip is applied to that buffer: the same `ChannelStrip`, with
 * its lanes scheduled at the step times the live scheduler uses. A strip that
 * would change nothing is skipped and the buffer comes back as it was, which
 * keeps a song without mixer settings sample-identical.
 *
 * The sends are collected per bus and handed to the master bounce, which plays
 * them into the patch's own reverb and delay. A render without that bounce
 * (dry stems) has no returns, and says so for send lanes.
 */

import type { ReverbType, UnifiedAutomationLane } from '@/types';
import type { MixerStrip, MixTrackKey, SongMixer } from '@/types/song';
import type { StepTiming } from '@/arrangement/stepTiming';
import { resolveLaneTimeline, type LaneTimeline } from '../automation/laneResolver';
import type { GraphNodeId } from '../graph/types';
import { createOfflineBuffer, createOfflineContext } from '../offline/createOfflineContext';
import { stepPoints, type OfflineAutomationReport } from '../offline/offlineLaneAutomation';
import { ChannelStrip, type SendBus } from './ChannelStrip';
import { mixLaneTarget, mixLaneValue, type StripParam } from './mixParams';
import { isNeutralStrip } from './model';
import { sendBusNode } from './sendBuses';

const SENDS: readonly SendBus[] = ['reverbSend', 'delaySend'];

const SEND_DRY_SKIP_REASON =
    'the reverb and delay returns are in the master chain; this render does not bounce through it';

interface StripEvent {
    time: number;
    param: StripParam;
    value: number;
}

export interface OfflineBusBuffer {
    nodeId: GraphNodeId;
    buffer: AudioBuffer;
}

export interface OfflineMixerInput {
    mixer: SongMixer;
    lanes: readonly UnifiedAutomationLane[];
    timeline: LaneTimeline;
    timing: Pick<StepTiming, 'at'>;
    sampleRate: number;
    reverbType: ReverbType;
    /** Whether the render bounces through the master chain, where the sends return. */
    sends: boolean;
}

/** The lane events of every channel, only where a value changes. */
function stripEvents(input: OfflineMixerInput): { events: Map<MixTrackKey, StripEvent[]>; lanes: Map<string, StripParam> } {
    const events = new Map<MixTrackKey, StripEvent[]>();
    const lanes = new Map<string, StripParam>();
    const last = new Map<string, number>();
    resolveLaneTimeline(input.lanes, input.timeline).forEach((entries, step) => {
        for (const entry of entries) {
            const { lane } = entry;
            const target = mixLaneTarget(lane.target, lane.parameter);
            if (!target) continue;
            const key = `${lane.target}.${lane.parameter}`;
            lanes.set(key, target.param);
            const list = events.get(target.track) ?? [];
            for (const { at, value } of stepPoints(entry)) {
                if (last.get(key) === value) continue;
                last.set(key, value);
                list.push({ time: input.timing.at(step + at), param: target.param, value: mixLaneValue(lane.parameter, value) });
            }
            events.set(target.track, list);
        }
    });
    return { events, lanes };
}

export class OfflineMixer {
    private readonly input: OfflineMixerInput;
    private readonly events: ReadonlyMap<MixTrackKey, StripEvent[]>;
    private readonly lanes: ReadonlyMap<string, StripParam>;
    private readonly busMix = new Map<SendBus, [Float32Array, Float32Array]>();

    constructor(input: OfflineMixerInput) {
        this.input = input;
        const { events, lanes } = stripEvents(input);
        this.events = events;
        this.lanes = lanes;
    }

    /** `buffer` as `track`'s strip plays it; the same object when the strip is neutral. */
    async apply(track: MixTrackKey, buffer: AudioBuffer): Promise<AudioBuffer> {
        const strip = this.input.mixer[track];
        const events = this.events.get(track) ?? [];
        if (isNeutralStrip(strip) && events.length === 0) return buffer;

        const sends = this.input.sends ? SENDS.filter((send) => usesSend(send, strip, events)) : [];
        const context = createOfflineContext({
            channels: 2 + 2 * sends.length,
            length: buffer.length,
            sampleRate: buffer.sampleRate,
        });
        const node = new ChannelStrip(context, strip);
        // The strip, then each send, on channel pairs of their own.
        const merger = context.createChannelMerger(2 + 2 * sends.length);
        merger.connect(context.destination);
        const toPair = (pair: number): AudioNode => {
            const splitter = context.createChannelSplitter(2);
            splitter.connect(merger, 0, 2 * pair);
            splitter.connect(merger, 1, 2 * pair + 1);
            return splitter;
        };
        node.output.connect(toPair(0));
        sends.forEach((send, i) => node.setBus(send, toPair(i + 1)));
        for (const { param, value, time } of events) node.automate(param, value, time);

        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(node.input);
        source.start(0);
        const rendered = await context.startRendering();

        sends.forEach((send, i) => this.addToBus(send, rendered, 2 * (i + 1)));
        const out = createOfflineBuffer({ channels: 2, length: buffer.length, sampleRate: buffer.sampleRate });
        out.copyToChannel(rendered.getChannelData(0), 0);
        out.copyToChannel(rendered.getChannelData(1), 1);
        return out;
    }

    /** What the sends of every strip applied so far play into the patch's aux nodes. */
    busBuffers(): OfflineBusBuffer[] {
        return [...this.busMix].map(([send, [left, right]]) => {
            const buffer = createOfflineBuffer({ channels: 2, length: left.length, sampleRate: this.input.sampleRate });
            buffer.copyToChannel(left as Float32Array<ArrayBuffer>, 0);
            buffer.copyToChannel(right as Float32Array<ArrayBuffer>, 1);
            return { nodeId: sendBusNode(send, this.input.reverbType), buffer };
        });
    }

    /** `report` with the mixer lanes the render plays. */
    withLanes(report: OfflineAutomationReport): OfflineAutomationReport {
        const played = [...this.lanes].filter(([, param]) => this.input.sends || !isSend(param)).map(([lane]) => lane);
        const merged = this.lanes.size === 0
            ? report
            : { ...report, applied: [...new Set([...report.applied, ...played])].sort() };
        return this.input.sends ? merged : this.withoutSends(merged);
    }

    /** `report` for a render whose sends had no return after all (the master bounce failed). */
    withoutSends(report: OfflineAutomationReport): OfflineAutomationReport {
        const sends = [...this.lanes].filter(([, param]) => isSend(param)).map(([lane]) => lane);
        if (sends.length === 0) return report;
        return {
            applied: report.applied.filter((lane) => !sends.includes(lane)),
            notRendered: [...report.notRendered, ...sends.map((lane) => ({ lane, reason: SEND_DRY_SKIP_REASON }))]
                .sort((a, b) => a.lane.localeCompare(b.lane)),
        };
    }

    private addToBus(send: SendBus, rendered: AudioBuffer, channel: number): void {
        const mix = this.busMix.get(send);
        if (!mix) {
            this.busMix.set(send, [rendered.getChannelData(channel).slice(), rendered.getChannelData(channel + 1).slice()]);
            return;
        }
        mix.forEach((side, c) => {
            const add = rendered.getChannelData(channel + c);
            // Stems of one export share a length; a longer tail is past its end.
            const n = Math.min(side.length, add.length);
            for (let i = 0; i < n; i++) side[i] += add[i];
        });
    }
}

const isSend = (param: StripParam): boolean => param === 'reverbSend' || param === 'delaySend';

const usesSend = (send: SendBus, strip: MixerStrip, events: readonly StripEvent[]): boolean =>
    strip[send] > 0 || events.some((event) => event.param === send && event.value > 0);
