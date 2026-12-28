import { afterEach, describe, expect, it, vi } from 'vitest';
import { canvasBufferSize, configureCanvas, configuredCanvasSummary, reconfigureCanvas, syncCanvasSize, unconfigureCanvas } from '../configureCanvas';

function canvasWithBox(cssW: number, cssH: number) {
    const canvas = document.createElement('canvas');
    let w = cssW;
    let h = cssH;
    Object.defineProperty(canvas, 'clientWidth', { get: () => w });
    Object.defineProperty(canvas, 'clientHeight', { get: () => h });
    const context = { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: vi.fn() };
    return {
        canvas,
        context: context as unknown as GPUCanvasContext & typeof context,
        resize: (nw: number, nh: number) => {
            w = nw;
            h = nh;
        },
    };
}

const device = {} as GPUDevice;

describe('configureCanvas', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('sizes the backing store to the CSS box × devicePixelRatio', () => {
        vi.stubGlobal('devicePixelRatio', 2);
        const { canvas } = canvasWithBox(100, 40);
        expect(canvasBufferSize(canvas)).toEqual({ w: 200, h: 80 });
        expect(canvasBufferSize(canvas, 1.5)).toEqual({ w: 150, h: 60 });
    });

    it('falls back to the attribute size while the canvas has no layout box', () => {
        const { canvas } = canvasWithBox(0, 0);
        canvas.width = 64;
        canvas.height = 32;
        expect(canvasBufferSize(canvas, 1)).toEqual({ w: 64, h: 32 });
    });

    it('configures premultiplied sRGB by default and honours explicit options', () => {
        vi.stubGlobal('devicePixelRatio', 1);
        const a = canvasWithBox(10, 10);
        const target = configureCanvas(a.canvas, { device, context: a.context, format: 'rgba8unorm' });
        expect(target).not.toBeNull();
        expect(a.context.configure).toHaveBeenCalledWith({
            device,
            format: 'rgba8unorm',
            alphaMode: 'premultiplied',
            colorSpace: 'srgb',
        });

        const b = canvasWithBox(10, 10);
        configureCanvas(b.canvas, { device, context: b.context, format: 'bgra8unorm', alphaMode: 'opaque', colorSpace: 'display-p3' });
        expect(b.context.configure).toHaveBeenCalledWith(expect.objectContaining({ alphaMode: 'opaque', colorSpace: 'display-p3' }));
    });

    describe('tone mapping', () => {
        const HDR = { format: 'rgba16float', colorSpace: 'display-p3', toneMapping: 'extended' } as const;
        /** A context that remembers its configuration, as far as the implementation knows it. */
        function remembering(configure: (c: GPUCanvasConfiguration) => object) {
            const made = canvasWithBox(10, 10);
            let now: object | null = null;
            made.context.configure.mockImplementation((c: GPUCanvasConfiguration) => { now = configure(c); });
            return { ...made, configure: made.context.configure, context: Object.assign(made.context, { getConfiguration: () => now }) as unknown as GPUCanvasContext };
        }

        it('says extended when the browser confirms it, and can go back', () => {
            const { canvas, context, configure } = remembering((c) => ({ toneMapping: { mode: 'standard' }, ...c }));
            const target = configureCanvas(canvas, { device, context, ...HDR })!;
            expect(target).toMatchObject(HDR);
            expect(configuredCanvasSummary().get('rgba16float · display-p3 · extended')).toBe(1);
            reconfigureCanvas(target, { format: 'bgra8unorm', colorSpace: 'srgb', toneMapping: 'standard' });
            expect(configure).toHaveBeenLastCalledWith({ device, format: 'bgra8unorm', alphaMode: 'premultiplied', colorSpace: 'srgb' });
            expect(target.toneMapping).toBe('standard');
            unconfigureCanvas(target);
            expect(configuredCanvasSummary().has('rgba16float · display-p3 · extended')).toBe(false);
        });

        it('says standard when the member is ignored, rejected or cannot be confirmed', () => {
            const ignores = remembering(({ format }) => ({ format }));
            const rejects = remembering((c) => {
                if (c.toneMapping) throw new TypeError('unknown member');
                return c;
            });
            const silent = canvasWithBox(10, 10);
            for (const { canvas, context } of [ignores, rejects, silent]) {
                const target = configureCanvas(canvas, { device, context, ...HDR })!;
                expect(target.toneMapping).toBe('standard');
                unconfigureCanvas(target);
            }
        });
    });

    it('returns null when the canvas has no webgpu context', () => {
        const canvas = document.createElement('canvas');
        canvas.getContext = vi.fn(() => null) as unknown as typeof canvas.getContext;
        expect(configureCanvas(canvas, { device })).toBeNull();
    });

    it('syncCanvasSize resizes and reconfigures only when the box changed', () => {
        vi.stubGlobal('devicePixelRatio', 1);
        const c = canvasWithBox(50, 20);
        const target = configureCanvas(c.canvas, { device, context: c.context, format: 'bgra8unorm' })!;
        expect(c.context.configure).toHaveBeenCalledTimes(1);

        expect(syncCanvasSize(target)).toBe(false);
        expect(c.context.configure).toHaveBeenCalledTimes(1);

        c.resize(80, 20);
        expect(syncCanvasSize(target)).toBe(true);
        expect(c.canvas.width).toBe(80);
        expect(target.width).toBe(80);
        expect(c.context.configure).toHaveBeenCalledTimes(2);

        unconfigureCanvas(target);
        expect(c.context.unconfigure).toHaveBeenCalled();
    });
});
