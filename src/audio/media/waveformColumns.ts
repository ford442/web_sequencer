/**
 * What a waveform view of an `AudioBuffer` draws: the min and max of the first
 * channel under each pixel column. The buffer is read in full once, into a
 * peak pyramid kept for as long as the buffer lives, so a redraw, a resize or
 * another view of the same sample costs a few values per column.
 */
import { buildPeaks, PEAK_BASE_SHIFT, peakRange, type PeakPyramid } from './peaks';

/** Below this many frames per column the samples themselves are read: a level-0 bucket would blur into its neighbours. */
const MIN_FRAMES_PER_COLUMN = 2 ** (PEAK_BASE_SHIFT + 1);

const pyramids = new WeakMap<AudioBuffer, PeakPyramid>();

function pyramidOf(buffer: AudioBuffer): PeakPyramid {
    let pyramid = pyramids.get(buffer);
    if (!pyramid) {
        pyramid = buildPeaks([buffer.getChannelData(0)]);
        pyramids.set(buffer, pyramid);
    }
    return pyramid;
}

/** `[min, max]` of each of `columns` equal spans of `buffer`, one after the other. */
export function waveformColumns(buffer: AudioBuffer, columns: number): Float32Array {
    const out = new Float32Array(columns * 2);
    const framesPerColumn = buffer.length / columns;
    if (!(framesPerColumn > 0)) return out;

    if (framesPerColumn >= MIN_FRAMES_PER_COLUMN) {
        const pyramid = pyramidOf(buffer);
        const pair = [0, 0];
        for (let i = 0; i < columns; i++) {
            if (peakRange(pyramid, i * framesPerColumn, (i + 1) * framesPerColumn, pair)) out.set(pair, i * 2);
        }
        return out;
    }

    const data = buffer.getChannelData(0);
    for (let i = 0; i < columns; i++) {
        const from = Math.min(data.length - 1, Math.floor(i * framesPerColumn));
        const to = Math.min(data.length, Math.max(from + 1, Math.ceil((i + 1) * framesPerColumn)));
        let min = data[from];
        let max = min;
        for (let f = from + 1; f < to; f++) {
            if (data[f] < min) min = data[f];
            if (data[f] > max) max = data[f];
        }
        out[i * 2] = min;
        out[i * 2 + 1] = max;
    }
    return out;
}

/** Fill the waveform of `buffer` over the whole of `ctx`'s canvas, one bar per backing-store column. */
export function fillWaveform(ctx: CanvasRenderingContext2D, buffer: AudioBuffer, color: string): void {
    const { width, height } = ctx.canvas;
    const columns = waveformColumns(buffer, width);
    const amp = height / 2;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = color;
    for (let i = 0; i < width; i++) {
        const top = amp + columns[i * 2] * amp;
        const bottom = amp + columns[i * 2 + 1] * amp;
        // At least one pixel, so silence still shows as a line.
        ctx.fillRect(i, top, 1, Math.max(1, bottom - top));
    }
    ctx.restore();
}
