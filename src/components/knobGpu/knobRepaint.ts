/** When the Canvas2D knobs have to paint again though no value changed. */

import { subscribeDevicePixelRatio } from '../../webgpu/devicePixelRatio';
import { KnobGPUContext } from '../KnobGPUContext';
import { dropKnobLayerCache } from '../knobRender';

/**
 * Call `repaint` when the GPU takes the knobs over or lets go of them, at a
 * new pixel ratio, and when the browser gives canvases back after the GPU
 * process crashed: that empties 2D canvases as well, and it is also when the
 * knobs fall back to theirs. Returns the unsubscribe.
 */
export function onKnobRepaint(repaint: () => void): () => void {
    const stopStatus = KnobGPUContext.onStatusChange(repaint);
    const stopRatio = subscribeDevicePixelRatio(repaint);
    const onRestored = () => {
        dropKnobLayerCache();
        repaint();
    };
    // Does not bubble, but a capturing listener hears it for every canvas.
    document.addEventListener('contextrestored', onRestored, true);
    return () => {
        stopStatus();
        stopRatio();
        document.removeEventListener('contextrestored', onRestored, true);
    };
}
