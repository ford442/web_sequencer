/**
 * Main-thread host for the patch bay's openrb low-pass mode.
 *
 * openrb338.wasm is GPL-3.0-only and bundled by default (Hyphon is
 * GPL-3.0-or-later); a private build can name another copy with
 * `VITE_OPENRB338_WASM_URL` (openrbModule.ts). Without either — a
 * `HYPHON_OPENRB338=0` stub build —
 * `createOpenrbLowpassProvider` resolves to `null`, the compiler keeps every
 * low-pass node on its RBJ biquad, and the patch bay says why. The same
 * bundled module enables the openrb 303 voices.
 *
 * With the module, each modal low-pass node gets an `openrb-lowpass-processor`
 * worklet node; the compiled `WebAssembly.Module` is posted to it (compiled
 * once per page and shared with the 303 voices, instantiated per node).
 */

import processorUrl from '../../audio-worklets/openrb-lowpass-processor.ts?worker&url';
import {
    OPENRB_LP_MAX_CHANNELS,
    OPENRB_LP_REQUIRED_EXPORTS,
    OPENRB_LOWPASS_PROCESSOR,
    type OpenrbLowpassInMessage,
    type OpenrbLowpassOutMessage,
    type OpenrbLowpassProcessorOptions,
} from '../../audio-worklets/openrbLowpass';
import type { OpenrbLowpassBranch, OpenrbLowpassProvider } from '../graph/lowpassMode';
import { loadWorkletModule } from '../runtime/workletRegistry';
import { loadOpenrb338Module, missingOpenrbExports, openrbModuleUrl } from './openrbModule';

/**
 * The shared module (openrbModule.ts), checked for the low-pass export group:
 * its bytes, which each worklet branch is sent. `null` when no URL is
 * configured or anything fails (logged).
 */
export async function loadOpenrbModule(
    url: string | null = openrbModuleUrl(),
    fetchImpl: typeof fetch = (...args) => fetch(...args),
): Promise<ArrayBuffer | null> {
    const result = await loadOpenrb338Module(url, fetchImpl);
    if (!result.ok) {
        if (result.kind !== 'not-bundled') console.warn(`[openrbLowpass] ${result.reason}; openrb low-pass plays RBJ`);
        return null;
    }
    const missing = missingOpenrbExports(result.module, OPENRB_LP_REQUIRED_EXPORTS);
    if (missing.length > 0) {
        console.warn(`[openrbLowpass] ${result.url} missing exports: ${missing.join(', ')}; openrb low-pass plays RBJ`);
        return null;
    }
    return result.bytes;
}

/** One worklet branch, steered by messages. */
function createBranch(
    context: BaseAudioContext,
    bytes: ArrayBuffer,
    init: OpenrbLowpassProcessorOptions,
): OpenrbLowpassBranch {
    const node = new AudioWorkletNode(context, OPENRB_LOWPASS_PROCESSOR, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [OPENRB_LP_MAX_CHANNELS],
        channelCount: OPENRB_LP_MAX_CHANNELS,
        channelCountMode: 'explicit',
        processorOptions: init,
    });
    let bitExact: boolean | null = null;
    let unavailable: ((reason: string) => void) | null = null;
    let failure: string | null = null;
    node.port.onmessage = (event: MessageEvent<OpenrbLowpassOutMessage>) => {
        const message = event.data;
        if (message?.type === 'ready') {
            bitExact = message.bitExact;
        } else if (message?.type === 'unavailable') {
            failure = message.reason;
            unavailable?.(message.reason);
        }
    };
    const send = (message: OpenrbLowpassInMessage) => node.port.postMessage(message);
    send({ type: 'module', bytes });
    return {
        node,
        set: (params) => send({ type: 'set', cutoffHz: params.cutoffHz, q: params.q }),
        onUnavailable: (listener) => {
            unavailable = listener;
            if (failure !== null) listener(failure);
        },
        bitExact: () => bitExact,
        dispose: () => {
            node.port.onmessage = null;
            node.disconnect();
        },
    };
}

/**
 * Register the processor on `context` and return the compiler's
 * `createOpenrbLowpass` provider, or `null` when openrb is not available (no
 * module URL, a failed fetch, or no AudioWorklet).
 */
export async function createOpenrbLowpassProvider(
    context: BaseAudioContext,
    options: { bytes?: ArrayBuffer | null } = {},
): Promise<OpenrbLowpassProvider | null> {
    const bytes = options.bytes !== undefined ? options.bytes : await loadOpenrbModule();
    if (!bytes || !context.audioWorklet) return null;
    try {
        await loadWorkletModule(context, processorUrl, OPENRB_LOWPASS_PROCESSOR);
    } catch (error) {
        console.warn('[openrbLowpass] worklet failed to load; openrb low-pass plays RBJ:', error);
        return null;
    }
    return (ctx, request) => {
        try {
            return createBranch(ctx, bytes, { cutoffHz: request.frequency, q: request.Q });
        } catch (error) {
            console.warn(`[openrbLowpass] ${request.nodeId}: branch failed; plays RBJ:`, error);
            return null;
        }
    };
}
