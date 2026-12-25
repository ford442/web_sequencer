/** Stand-ins for the browser parts the canvas code depends on, with the rules that matter kept. */
import { vi } from 'vitest';

/** A 2D context that accepts every call and property. */
function fake2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
    const noop = () => undefined;
    const gradient = { addColorStop: noop };
    return new Proxy({ canvas } as Record<string | symbol, unknown>, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === 'measureText') return () => ({ width: 0 });
            return String(key).startsWith('create') ? () => gradient : noop;
        },
        set: (target, key, value) => {
            target[key] = value;
            return true;
        },
    }) as unknown as CanvasRenderingContext2D;
}

/**
 * Canvas contexts with the browser's rule: the first type a canvas gives out
 * is the only one it ever gives. `webgpu: false` has no WebGPU at all.
 */
export function stubCanvasContexts({ webgpu = true } = {}): void {
    const contexts = new WeakMap<HTMLCanvasElement, { type: string; context: unknown }>();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, type: string) {
        const given = contexts.get(this);
        if (given) return (given.type === type ? given.context : null) as never;
        let context: unknown = null;
        if (type === '2d') context = fake2dContext(this);
        if (type === 'webgpu' && webgpu) {
            context = { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: () => ({ createView: () => ({}) }) };
        }
        if (context) contexts.set(this, { type, context });
        return context as never;
    } as never);
}

export type FakeDevice = ReturnType<typeof fakeDevice>;

export function fakeDevice() {
    let resolveLost!: (info: GPUDeviceLostInfo) => void;
    const pass = () => ({
        setPipeline: vi.fn(), setBindGroup: vi.fn(), setVertexBuffer: vi.fn(),
        draw: vi.fn(), dispatchWorkgroups: vi.fn(), end: vi.fn(),
    });
    return {
        lost: new Promise<GPUDeviceLostInfo>((resolve) => {
            resolveLost = resolve;
        }),
        lose: () => resolveLost({ reason: 'unknown', message: 'lost' } as unknown as GPUDeviceLostInfo),
        destroy: vi.fn(),
        createShaderModule: vi.fn(() => ({})),
        createBindGroupLayout: vi.fn(() => ({})),
        createPipelineLayout: vi.fn(() => ({})),
        createBindGroup: vi.fn(() => ({})),
        createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
        createRenderPipelineAsync: vi.fn((): Promise<unknown> => Promise.resolve({ getBindGroupLayout: () => ({}) })),
        createComputePipelineAsync: vi.fn((): Promise<unknown> => Promise.resolve({ getBindGroupLayout: () => ({}) })),
        createCommandEncoder: vi.fn(() => ({ beginRenderPass: pass, beginComputePass: pass, finish: () => ({}) })),
        queue: { writeBuffer: vi.fn(), submit: vi.fn() },
    };
}

/** `navigator.gpu` that hands out `devices` in turn, and the constants WebGPU code reads. */
export function stubWebGpu(...devices: FakeDevice[]): void {
    let next = 0;
    vi.stubGlobal('navigator', {
        ...navigator,
        gpu: {
            requestAdapter: vi.fn(() => Promise.resolve({
                requestDevice: vi.fn(() => Promise.resolve(devices[Math.min(next++, devices.length - 1)])),
            })),
            getPreferredCanvasFormat: () => 'bgra8unorm',
        },
    });
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
    vi.stubGlobal('GPUBufferUsage', { UNIFORM: 64, COPY_DST: 8, VERTEX: 32, STORAGE: 128 });
}

/**
 * `matchMedia` and `devicePixelRatio` that move together. As in a browser, a
 * `(resolution: Ndppx)` query fires only when the ratio enters or leaves N.
 */
export function stubPixelRatio(initial: number) {
    interface Query { ratio: number | null; listeners: Set<() => void> }
    const queries: Query[] = [];
    let ratio = initial;
    vi.stubGlobal('devicePixelRatio', ratio);
    vi.stubGlobal('matchMedia', (media: string) => {
        const match = /^\(resolution: ([\d.]+)dppx\)$/.exec(media);
        const query: Query = { ratio: match ? Number(match[1]) : null, listeners: new Set() };
        queries.push(query);
        return {
            media,
            get matches() {
                return query.ratio === ratio;
            },
            addEventListener: (_type: string, listener: () => void) => query.listeners.add(listener),
            removeEventListener: (_type: string, listener: () => void) => query.listeners.delete(listener),
        };
    });
    return {
        /** Move the window to a display with another ratio. No `resize`: the page's size stays the same. */
        set(next: number) {
            const previous = ratio;
            ratio = next;
            vi.stubGlobal('devicePixelRatio', next);
            const changed = queries.filter((q) => q.ratio !== null && (q.ratio === previous) !== (q.ratio === next));
            for (const query of changed) for (const listener of [...query.listeners]) listener();
        },
        /** Resolution queries someone still listens to. */
        listening: () => queries.filter((q) => q.ratio !== null && q.listeners.size > 0).length,
    };
}

/** Give every element a layout box; happy-dom has none. Returns the undo. */
export function stubElementBox(width: number, height: number): () => void {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height));
    const own = {
        clientWidth: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth'),
        clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight'),
    };
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => height });
    return () => {
        rect.mockRestore();
        for (const key of ['clientWidth', 'clientHeight'] as const) {
            const descriptor = own[key];
            if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
            else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
        }
    };
}

/** Never reused, so a component left from an earlier test cannot cancel a frame of this one. */
let lastFrameId = 0;

/** `requestAnimationFrame` run by hand. */
export function stubFrames() {
    let callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        callbacks.set(++lastFrameId, cb);
        return lastFrameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (handle: number) => callbacks.delete(handle));
    return {
        /** Run `count` frames; each runs what was asked for before it. */
        run(count = 1) {
            for (let i = 0; i < count; i++) {
                const due = callbacks;
                callbacks = new Map();
                for (const cb of due.values()) cb(performance.now());
            }
        },
        pending: () => callbacks.size,
    };
}
