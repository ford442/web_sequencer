import type { Page } from '@playwright/test';

/** What a cable from the output to the input adds, on top of what the browser does. */
export const LOOPBACK_SECONDS = 0.0374;

/**
 * The output latency the page is told while the fake cable is in. The cable is
 * a delay inside the context and never passes through the output device, so it
 * has none that could change. The device's own figure would: PulseAudio's null
 * sink moves it between 16 and 88 ms during a run, and the app, which follows a
 * change of more than 3 ms (`latency.ts`), then moves takes the cable did not.
 */
const LOOPBACK_OUTPUT_LATENCY_SECONDS = 0.032;

type LoopbackWindow = Window & {
    audioContext?: AudioContext;
    __LOOPBACK__?: {
        /** What the fake input hears, besides the page's own output. */
        busOf: (context: AudioContext) => { input: AudioNode; stream: MediaStream };
        /** The page's worklet nodes, by processor name. */
        nodes: Map<string, AudioWorkletNode>;
        captured?: { left: Float32Array[]; stop: () => void };
    };
};

/**
 * A fake audio input that hears what the page plays: everything connected to an
 * AudioContext's destination also goes, `LOOPBACK_SECONDS` late, into the stream
 * `getUserMedia` returns. Call before the page loads.
 */
export async function installLoopbackInput(page: Page): Promise<void> {
    await page.addInitScript(({ delaySeconds, outputLatency }) => {
        Object.defineProperty(AudioContext.prototype, 'outputLatency', { configurable: true, get: () => outputLatency });
        const w = window as LoopbackWindow;
        const buses = new WeakMap<BaseAudioContext, { input: DelayNode; stream: MediaStream }>();
        const connect = Reflect.get(AudioNode.prototype, 'connect') as (this: AudioNode, ...args: unknown[]) => AudioNode;
        const disconnect = Reflect.get(AudioNode.prototype, 'disconnect') as (this: AudioNode, ...args: unknown[]) => void;
        const busOf = (context: AudioContext) => {
            let bus = buses.get(context);
            if (!bus) {
                const input = new DelayNode(context, { maxDelayTime: 1, delayTime: delaySeconds });
                const out = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
                connect.call(input, out);
                bus = { input, stream: out.stream };
                buses.set(context, bus);
            }
            return bus;
        };
        const nodes = new Map<string, AudioWorkletNode>();
        w.__LOOPBACK__ = { busOf, nodes };
        window.AudioWorkletNode = class extends AudioWorkletNode {
            constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                super(context, name, options);
                nodes.set(name, this);
            }
        };
        AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
            const { context } = this;
            const result = connect.apply(this, args);
            if (context instanceof AudioContext && args[0] === context.destination) connect.call(this, busOf(context).input);
            return result;
        } as AudioNode['connect'];
        AudioNode.prototype.disconnect = function (this: AudioNode, ...args: unknown[]) {
            const { context } = this;
            disconnect.apply(this, args);
            if (context instanceof AudioContext && args[0] === context.destination) disconnect.call(this, busOf(context).input);
        } as AudioNode['disconnect'];
        navigator.mediaDevices.getUserMedia = () => {
            const context = w.audioContext;
            if (!context) return Promise.reject(new DOMException('no audio context yet', 'NotReadableError'));
            return Promise.resolve(busOf(context).stream.clone());
        };
    }, { delaySeconds: LOOPBACK_SECONDS, outputLatency: LOOPBACK_OUTPUT_LATENCY_SECONDS });
}

/** Someone plays: a tone that glides for minutes, so no two moments of the input are alike. */
export async function playIntoLoopback(page: Page): Promise<void> {
    await page.evaluate(() => {
        const w = window as LoopbackWindow;
        const context = w.audioContext!;
        const tone = new OscillatorNode(context, { type: 'triangle', frequency: 180 });
        tone.frequency.setValueAtTime(180, context.currentTime);
        tone.frequency.linearRampToValueAtTime(3000, context.currentTime + 90);
        const gain = new GainNode(context, { gain: 0.25 });
        tone.connect(gain).connect(w.__LOOPBACK__!.busOf(context).input);
        tone.start();
    });
}

/** Record the first output (channel 0) of the page's worklet node `name`, sample for sample. */
export async function captureWorkletOutput(page: Page, name: string): Promise<void> {
    await page.evaluate(async (processor) => {
        const w = window as LoopbackWindow;
        const node = w.__LOOPBACK__!.nodes.get(processor);
        if (!node) throw new Error(`the page has made no ${processor}`);
        const context = node.context as AudioContext;
        const code = `registerProcessor('e2e-capture', class extends AudioWorkletProcessor {
            process([input]) { if (input[0]) this.port.postMessage(input[0].slice()); return true; }
        });`;
        await context.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
        const tap = new AudioWorkletNode(context, 'e2e-capture', { numberOfOutputs: 0 });
        const left: Float32Array[] = [];
        tap.port.onmessage = (e: MessageEvent<Float32Array>) => { left.push(e.data); };
        node.connect(tap, 0);
        w.__LOOPBACK__!.captured = { left, stop: () => node.disconnect(tap, 0) };
    }, name);
}

/** Stop the capture; the audio from its first sample that is not silent, `frames` long. */
export async function takeCapture(page: Page, frames: number): Promise<Float32Array> {
    const base64 = await page.evaluate((count) => {
        const { left, stop } = (window as LoopbackWindow).__LOOPBACK__!.captured!;
        stop();
        const all = new Float32Array(left.reduce((n, b) => n + b.length, 0));
        let at = 0;
        for (const block of left) {
            all.set(block, at);
            at += block.length;
        }
        const from = Math.max(0, all.findIndex((v) => v !== 0));
        return toBase64(all.slice(from, from + count));

        function toBase64(samples: Float32Array): string {
            const bytes = new Uint8Array(samples.buffer);
            let text = '';
            for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            return btoa(text);
        }
    }, frames);
    const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
    return new Float32Array(bytes.buffer);
}

/** Channel 0 of a file in the page's media store (`src/audio/media/mediaFile.ts`). */
export async function readMedia(page: Page, mediaId: string): Promise<{ sampleRate: number; samples: Float32Array }> {
    const base64 = await page.evaluate(async (id) => {
        const root = await navigator.storage.getDirectory();
        const file = await (await (await root.getDirectoryHandle('media')).getFileHandle(`${id}.f32`)).getFile();
        return new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve((reader.result as string).split(',')[1]);
            reader.readAsDataURL(file);
        });
    }, mediaId);
    const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
    const header = new DataView(bytes.buffer).getUint32(4, true);
    const { sampleRate, frames } = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + header))) as { sampleRate: number; frames: number };
    return { sampleRate, samples: new Float32Array(bytes.buffer, 8 + header, frames) };
}
