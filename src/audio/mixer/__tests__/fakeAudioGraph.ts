/** Web Audio nodes that remember their connections, and refuse to undo one that was never made. */

export interface FakeNode {
    kind: string;
    context: unknown;
    outs: Set<FakeNode>;
    connect(dest: FakeNode): void;
    disconnect(dest?: FakeNode): void;
}

interface FakeParam {
    value: number;
    calls: [string, number, number?][];
}

export const paramOf = (node: unknown, name: string): FakeParam => (node as Record<string, FakeParam>)[name];

function param(value: number): FakeParam {
    const calls: FakeParam['calls'] = [];
    const p = {
        value,
        calls,
        setValueAtTime(v: number, t: number) { calls.push(['set', v, t]); p.value = v; },
        linearRampToValueAtTime(v: number, t: number) { calls.push(['ramp', v, t]); p.value = v; },
        setTargetAtTime(v: number, t: number) { calls.push(['target', v, t]); p.value = v; },
        cancelScheduledValues(t: number) { calls.push(['cancel', t]); },
    };
    return p;
}

export function fakeAudioContext(): { context: AudioContext; created: FakeNode[] } {
    const created: FakeNode[] = [];
    const make = (kind: string, extra: Record<string, unknown> = {}): FakeNode => {
        const node: FakeNode = {
            kind,
            context,
            outs: new Set(),
            connect: (dest) => void node.outs.add(dest),
            disconnect: (dest) => {
                if (!dest) node.outs.clear();
                else if (!node.outs.delete(dest)) throw new Error(`${kind} is not connected to ${dest.kind}`);
            },
            ...extra,
        };
        created.push(node);
        return node;
    };
    const context: Record<string, unknown> = {};
    Object.assign(context, {
        currentTime: 0,
        sampleRate: 48000,
        destination: make('destination'),
        createGain: () => make('gain', { gain: param(1) }),
        createWaveShaper: () => make('shaper', { curve: null, oversample: 'none' }),
        createBiquadFilter: () => make('biquad', { type: 'lowpass', frequency: param(350), Q: param(1), gain: param(0) }),
        createDynamicsCompressor: () =>
            make('compressor', { threshold: param(0), knee: param(0), ratio: param(1), attack: param(0), release: param(0) }),
        createStereoPanner: () => make('panner', { pan: param(0) }),
        createAnalyser: () => make('analyser', { fftSize: 256, smoothingTimeConstant: 0.5 }),
        createConvolver: () => make('convolver', { buffer: null }),
        createDelay: () => make('delay', { delayTime: param(0) }),
    });
    return { context: context as unknown as AudioContext, created };
}

/** Every connection in the context, by node identity. */
export function wires(created: readonly FakeNode[]): Set<string> {
    const index = new Map(created.map((node, i) => [node, i]));
    return new Set(created.flatMap((node, i) => [...node.outs].map((out) => `${i}->${index.get(out)}`)));
}
