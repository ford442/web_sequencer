// @mode: bridge
// Sample DSP for the XM export: peak, zero crossing, normalise, 16-bit convert, loop points.
// AssemblyScript implementation: assembly/xmExport.ts
// WASM output: src/wasm/xmExport.wasm
//
// This file serves as a bridge between JavaScript and the AssemblyScript WASM module.
// The heavy DSP functions (getPeak, findZeroCrossing, normalizeAndConvert) are
// implemented in WASM for better performance. Original JS implementations are
// kept as fallbacks when WASM is unavailable. `xmExport.ts` builds the module from them.

import { log } from '@/utils/log';
import { LoopType } from './xm_save_lib/index';

// WASM module import
import initXmExport from '../wasm/xmExport.wasm?init';
import type { XmExportWasmExports as XmExportWasmExportsBase } from '../shared/rt/assemblyScriptExports';

// --- WASM Module State ---
interface XmExportWasmExports extends XmExportWasmExportsBase {
    memory: WebAssembly.Memory;
    __new(size: number, id: number): number;
    __pin(ptr: number): number;
    __unpin(ptr: number): void;
}

let wasmInstance: XmExportWasmExports | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let wasmReady = false;

/**
 * Initialize the XM Export WASM module.
 * Call this before using any WASM-accelerated functions.
 */
export async function initXmExportWasm(): Promise<boolean> {
    if (wasmReady) return true;
    
    try {
        const instance = await initXmExport({
            env: {
                abort: () => {}
            }
        });
        
        wasmInstance = instance.exports as unknown as XmExportWasmExports;
        wasmMemory = wasmInstance.memory;
        wasmReady = true;
        
        log.debug('[xmExport] WASM module initialized');
        return true;
    } catch (e) {
        console.warn('[xmExport] WASM initialization failed, using JS fallback:', e);
        wasmReady = false;
        return false;
    }
}

/**
 * Check if WASM module is ready for use.
 */
export function isXmExportWasmReady(): boolean {
    return wasmReady && wasmInstance !== null && wasmMemory !== null;
}

// --- Configuration Constants ---
/** Peak level threshold below which normalization is applied */
const NORMALIZATION_PEAK_THRESHOLD = 0.5;

// @migrate-target: assemblyscript
// @perf-bottleneck: Double iteration over buffer for peak finding and scaling
/** Minimum sample duration (in seconds) to enable looping for samplers */
export const SAMPLER_LOOP_DURATION_THRESHOLD = 0.5;

// @perf-optimized: extracted for reuse to avoid redundant iterations
/**
 * Find the peak amplitude in a buffer.
 * Uses WASM if available, falls back to JS implementation.
 * @param input Float32Array audio buffer
 * @returns peak amplitude (0 to 1+)
 */
export const getPeak = (input: Float32Array): number => {
    // Try WASM path first
    if (isXmExportWasmReady() && wasmInstance && wasmMemory) {
        try {
            const length = input.length;
            const bytesNeeded = length * 4;
            
            // Allocate memory in WASM
            const ptr = wasmInstance.__new(bytesNeeded, 0);
            wasmInstance.__pin(ptr);
            
            try {
                // Copy input to WASM memory
                const wasmFloats = new Float32Array(wasmMemory.buffer, ptr, length);
                wasmFloats.set(input);
                
                // Call WASM function
                const peak = wasmInstance.findPeak(ptr, length);
                return peak;
            } finally {
                wasmInstance.__unpin(ptr);
            }
        } catch (e) {
            console.warn('[xmExport] WASM getPeak failed, using fallback:', e);
        }
    }
    
    // JS Fallback
    let peak = 0;
    const len = input.length;
    for (let i = 0; i < len; i++) {
        const abs = Math.abs(input[i]);
        if (abs > peak) peak = abs;
    }
    return peak;
};

/**
 * Convert float32 buffer to int16.
 * Uses WASM if available, falls back to JS implementation.
 * Uses hard-clipping for performance and linear consistency.
 * @param input Float32Array audio buffer
 * @returns Int16Array for XM sample
 */
export const floatTo16BitPCM = (input: Float32Array): Int16Array => {
    // Try WASM path first
    if (isXmExportWasmReady() && wasmInstance && wasmMemory) {
        try {
            const length = input.length;
            const inputBytes = length * 4;
            const outputBytes = length * 2;
            
            // Allocate memory in WASM
            const inputPtr = wasmInstance.__new(inputBytes, 0);
            const outputPtr = wasmInstance.__new(outputBytes, 0);
            wasmInstance.__pin(inputPtr);
            wasmInstance.__pin(outputPtr);
            
            try {
                // Copy input to WASM memory
                const wasmFloats = new Float32Array(wasmMemory.buffer, inputPtr, length);
                wasmFloats.set(input);
                
                // Call WASM function
                wasmInstance.convertToInt16(inputPtr, outputPtr, length);
                
                // Copy result back
                const result = new Int16Array(length);
                const wasmInts = new Int16Array(wasmMemory.buffer, outputPtr, length);
                result.set(wasmInts);
                return result;
            } finally {
                wasmInstance.__unpin(inputPtr);
                wasmInstance.__unpin(outputPtr);
            }
        } catch (e) {
            console.warn('[xmExport] WASM floatTo16BitPCM failed, using fallback:', e);
        }
    }
    
    // JS Fallback
    const output = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
        let s = input[i];

        // Fast Hard Clip
        if (s > 1.0) s = 1.0;
        else if (s < -1.0) s = -1.0;

        // Optimized conversion
        output[i] = (s * 32767) | 0;
    }
    return output;
};

// @perf-optimized: Combines normalization and int16 conversion to avoid intermediate buffer allocation
/**
 * Normalize and convert float32 buffer to int16 in a single pass (after peak finding).
 * Uses WASM if available, falls back to JS implementation.
 * Reduces memory allocation by skipping the intermediate Float32Array.
 * @param input Float32Array audio buffer
 * @param targetPeakDb Target peak in dB (default -1)
 * @param knownPeak Optional pre-calculated peak to skip iteration
 * @returns Int16Array for XM sample
 */
export const normalizeAndConvertTo16Bit = (input: Float32Array, targetPeakDb: number = -1, knownPeak?: number): Int16Array => {
    // 1. Find Peak (if not provided)
    const peak = (knownPeak !== undefined) ? knownPeak : getPeak(input);
    
    // Try WASM path first
    if (isXmExportWasmReady() && wasmInstance && wasmMemory) {
        try {
            const length = input.length;
            const inputBytes = length * 4;
            const outputBytes = length * 2;
            
            // Calculate target peak
            const targetPeak = Math.pow(10, targetPeakDb / 20);
            
            // Allocate memory in WASM
            const inputPtr = wasmInstance.__new(inputBytes, 0);
            const outputPtr = wasmInstance.__new(outputBytes, 0);
            wasmInstance.__pin(inputPtr);
            wasmInstance.__pin(outputPtr);
            
            try {
                // Copy input to WASM memory
                const wasmFloats = new Float32Array(wasmMemory.buffer, inputPtr, length);
                wasmFloats.set(input);
                
                // Call WASM function
                wasmInstance.normalizeAndConvert(inputPtr, outputPtr, length, peak, targetPeak);
                
                // Copy result back
                const result = new Int16Array(length);
                const wasmInts = new Int16Array(wasmMemory.buffer, outputPtr, length);
                result.set(wasmInts);
                return result;
            } finally {
                wasmInstance.__unpin(inputPtr);
                wasmInstance.__unpin(outputPtr);
            }
        } catch (e) {
            console.warn('[xmExport] WASM normalizeAndConvertTo16Bit failed, using fallback:', e);
        }
    }
    
    // JS Fallback
    const output = new Int16Array(input.length);
    let gain = 1.0;

    // Calculate gain if normalization is needed
    if (peak >= 0.001 && peak < NORMALIZATION_PEAK_THRESHOLD) {
        const targetPeak = Math.pow(10, targetPeakDb / 20);
        gain = targetPeak / peak;
    }

    // 2. Convert with Gain
    for (let i = 0; i < input.length; i++) {
        let s = input[i] * gain;

        // Fast Hard Clip
        if (s > 1.0) s = 1.0;
        else if (s < -1.0) s = -1.0;

        // Optimized conversion
        output[i] = (s * 32767) | 0;
    }
    return output;
};

// @migrate-target: assemblyscript
// @perf-bottleneck: Tight loop searching for values, called frequently by findSynthLoopPoints
/**
 * Find a zero-crossing point near the given position.
 * Uses WASM if available, falls back to JS implementation.
 * @param buffer Audio buffer
 * @param position Starting position to search from
 * @param direction 1 = forward, -1 = backward
 * @param maxSearch Maximum samples to search
 * @returns Position of zero crossing
 */
const findZeroCrossing = (buffer: Float32Array, position: number, direction: number = 1, maxSearch: number = 1000): number => {
    // Try WASM path first
    if (isXmExportWasmReady() && wasmInstance && wasmMemory) {
        try {
            const length = buffer.length;
            const bytesNeeded = length * 4;
            
            // Allocate memory in WASM
            const ptr = wasmInstance.__new(bytesNeeded, 0);
            wasmInstance.__pin(ptr);
            
            try {
                // Copy buffer to WASM memory
                const wasmFloats = new Float32Array(wasmMemory.buffer, ptr, length);
                wasmFloats.set(buffer);
                
                // Clamp position to valid range
                const clampedPos = Math.max(1, Math.min(position, length - 1));
                const clampedMaxSearch = Math.min(maxSearch, length);
                
                // Call WASM function
                const result = wasmInstance.findZeroCrossing(ptr, clampedPos, direction, clampedMaxSearch);
                return result;
            } finally {
                wasmInstance.__unpin(ptr);
            }
        } catch (e) {
            console.warn('[xmExport] WASM findZeroCrossing failed, using fallback:', e);
        }
    }
    
    // JS Fallback
    const len = buffer.length;

    if (direction === 1) {
        if (position < 1 || position >= len - 1) return position;
        const limit = Math.min(position + maxSearch, len - 1);
        for (let idx = position; idx < limit; idx++) {
            if (buffer[idx] >= 0 && buffer[idx - 1] < 0) return idx;
        }
    } else {
        if (position < 1 || position >= len - 1) return position;
        const limit = Math.max(position - maxSearch + 1, 1);
        for (let idx = position; idx >= limit; idx--) {
            if (buffer[idx] >= 0 && buffer[idx - 1] < 0) return idx;
        }
    }
    return position;
};

/**
 * Find optimal loop points for a synth sample by detecting the steady-state region.
 * Improved robustness to ensure loops are found even for complex or short waveforms.
 * @param buffer Audio buffer (can be un-normalized if peakAmplitude is provided)
 * @param sampleRate Sample rate
 * @param attackDecayTime Estimated attack+decay time in seconds
 * @param peakAmplitude Peak amplitude of the buffer (default 1.0) to scale thresholds
 * @returns Object with loopStart and loopEnd in samples
 */
export const findSynthLoopPoints = (buffer: Float32Array, sampleRate: number = 44100, attackDecayTime: number = 0.3, peakAmplitude: number = 1.0): { loopStart: number, loopEnd: number } => {
    const len = buffer.length;

    // Adjust threshold based on peak amplitude if it would have been normalized
    let threshold = 0.2;
    if (peakAmplitude < NORMALIZATION_PEAK_THRESHOLD && peakAmplitude > 0.001) {
         threshold = 0.2 * (peakAmplitude / 0.891);
    }

    // 1. Define Search Region (Steady State)
    let steadyStateStart = Math.min(Math.floor(attackDecayTime * sampleRate), Math.floor(len * 0.4));
    let steadyStateEnd = Math.floor(len * 0.95);

    // Minimum loop: 20ms is enough for a cycle (50Hz)
    const minLoopLength = Math.floor(sampleRate * 0.02);

    // Fallback for short buffers
    if (steadyStateEnd - steadyStateStart < minLoopLength * 2) {
        steadyStateStart = Math.floor(len * 0.25);
        steadyStateEnd = Math.floor(len * 0.75);
    }

    if (steadyStateEnd - steadyStateStart < minLoopLength) {
         return { loopStart: 0, loopEnd: 0 };
    }

    // 2. Find Loop Start (Zero Crossing)
    const searchWindow = Math.floor(sampleRate * 0.2);

    const isPositiveGoingCrossing = (buf: Float32Array, idx: number) =>
        idx >= 1 && idx < buf.length && buf[idx] >= 0 && buf[idx - 1] < 0;

    // ⚡ Bolt Optimization: Replace JS findCross loop with WASM-accelerated findZeroCrossing
    const loopStartCross = findZeroCrossing(buffer, steadyStateStart, 1, searchWindow);

    // findZeroCrossing returns the original position if no crossing is found
    const loopStart = isPositiveGoingCrossing(buffer, loopStartCross) ? loopStartCross : steadyStateStart;

    // 3. Find Loop End (Matching Start)
    const endSearchLimit = Math.max(loopStart + minLoopLength, steadyStateEnd - searchWindow);
    const backwardMaxSearch = Math.max(1, steadyStateEnd - endSearchLimit);

    let loopEnd = findZeroCrossing(buffer, steadyStateEnd, -1, backwardMaxSearch);

    if (!isPositiveGoingCrossing(buffer, loopEnd)) {
        loopEnd = -1;
    }

    if (loopEnd === -1) {
        const targetVal = buffer[loopStart];
        const targetSlope = buffer[loopStart] - buffer[loopStart-1] || 1;

        let bestErr = Infinity;
        let bestIdx = -1;

        const scanStart = Math.max(loopStart + minLoopLength, Math.floor(len * 0.6));
        for(let i = steadyStateEnd; i > scanStart; i--) {
            const val = buffer[i];
            const slope = buffer[i] - buffer[i-1];
            if (Math.sign(slope) === Math.sign(targetSlope)) {
                const err = Math.abs(val - targetVal);
                if (err < bestErr) {
                    bestErr = err;
                    bestIdx = i;
                }
            }
        }

        if (bestIdx !== -1 && bestErr < threshold) {
            loopEnd = bestIdx;
        }
    }

    if (loopEnd !== -1 && loopEnd > loopStart + minLoopLength) {
        return { loopStart, loopEnd };
    }

    if (steadyStateEnd > steadyStateStart + minLoopLength) {
        return { loopStart: steadyStateStart, loopEnd: steadyStateEnd };
    }

    return { loopStart: 0, loopEnd: 0 };
};

/**
 * Find loop points for a sampler based on user settings.
 * @param buffer Audio buffer
 * @param loopEnabled Whether looping is enabled
 * @param sampleRate Sample rate
 * @returns Object with loopStart, loopEnd, and loopType
 */
export const findSamplerLoopPoints = (buffer: Float32Array, loopEnabled: boolean, sampleRate: number = 44100): { loopStart: number, loopEnd: number, loopType: number } => {
    if (!loopEnabled) {
        return { loopStart: 0, loopEnd: 0, loopType: LoopType.None };
    }

    const len = buffer.length;
    const transientSkip = Math.floor(sampleRate * 0.01);
    const loopRegionStart = Math.max(transientSkip, Math.floor(len * 0.2));
    const loopRegionEnd = Math.floor(len * 0.95);

    const loopStart = findZeroCrossing(buffer, loopRegionStart, 1, Math.floor(sampleRate * 0.1));
    const loopEnd = findZeroCrossing(buffer, loopRegionEnd, -1, Math.floor(sampleRate * 0.1));

    const minLoop = Math.floor(sampleRate * 0.02);

    if (loopEnd <= loopStart + minLoop) {
        return { loopStart: 0, loopEnd: 0, loopType: LoopType.None };
    }

    return { loopStart, loopEnd, loopType: LoopType.Forward };
};

/**
 * Calculate XM relative note and finetune for a given sample rate
 */
export const calculateXMPitchParams = (sampleRate: number) => {
    const C4_FREQ = 8363;
    const totalSemitones = 12 * Math.log2(sampleRate / C4_FREQ);
    
    const relativeNote = Math.round(totalSemitones);
    const fineTune = Math.round((totalSemitones - relativeNote) * 128);
    
    return {
        relativeNote: Math.max(-128, Math.min(127, relativeNote)),
        fineTune: Math.max(-128, Math.min(127, fineTune))
    };
};
