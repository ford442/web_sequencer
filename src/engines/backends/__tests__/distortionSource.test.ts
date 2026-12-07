import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_DISTORTION_DRIVE,
    DEFAULT_DISTORTION_MIX,
    DISTORTION_SOURCES,
    DISTORTION_SOURCE_DESCRIPTIONS,
    DISTORTION_SOURCE_LABELS,
    FALLBACK_DISTORTION_SOURCE,
    distortionFallbackCategory,
    distortionKnobs,
    distortionSourceIssueId,
    isTableDistortionSource,
    resetDistortionSourceWarningsForTests,
    resolveDistortionSource,
} from '../distortionSource';

afterEach(() => {
    resetDistortionSourceWarningsForTests();
    vi.restoreAllMocks();
});

describe('distortion source policy (#1663)', () => {
    it('labels the native one "JS" and the kernels "WASM OSC", "Rust", "C++", "DWGS", "WebGPU" and "Pyodide", like the oscillators and the filters', () => {
        expect(DISTORTION_SOURCES).toEqual(['none', 'native', 'wam', 'rust', 'cpp', 'dwgs', 'webgpu', 'pyodide']);
        expect(DISTORTION_SOURCE_LABELS.native).toBe('JS');
        expect(DISTORTION_SOURCE_LABELS.webgpu).toBe('WebGPU');
        expect(DISTORTION_SOURCE_LABELS.pyodide).toBe('Pyodide');
        expect(DISTORTION_SOURCE_LABELS.wam).toBe('WASM OSC');
        expect(DISTORTION_SOURCE_LABELS.rust).toBe('Rust');
        expect(DISTORTION_SOURCE_LABELS.cpp).toBe('C++');
        expect(DISTORTION_SOURCE_LABELS.dwgs).toBe('DWGS');
        for (const s of DISTORTION_SOURCES) expect(DISTORTION_SOURCE_DESCRIPTIONS[s]).toBeTruthy();
    });

    it('one issue id per source, apart from the filter\'s and from each other', () => {
        expect(distortionSourceIssueId('wam')).toBe('distortion-source:wam');
        expect(distortionSourceIssueId('rust')).toBe('distortion-source:rust');
        expect(distortionSourceIssueId('cpp')).toBe('distortion-source:cpp');
        expect(distortionSourceIssueId('dwgs')).toBe('distortion-source:dwgs');
        expect(distortionSourceIssueId('webgpu')).toBe('distortion-source:webgpu');
        expect(distortionSourceIssueId('pyodide')).toBe('distortion-source:pyodide');
    });

    it('the JS, WebGPU and Pyodide sources are tables, not worklet stages', () => {
        expect(DISTORTION_SOURCES.filter(isTableDistortionSource)).toEqual(['native', 'webgpu', 'pyodide']);
    });

    it('the JS distortion is the terminal fallback', () => {
        expect(FALLBACK_DISTORTION_SOURCE).toBe('native');
        expect(distortionSourceIssueId('native')).toBe('distortion-source:native');
        expect(DISTORTION_SOURCE_DESCRIPTIONS.native).toMatch(/terminal fallback/);
    });

    it('files a failure under the subsystem it runs in: the GPU table\'s is the GPU\'s, the rest wasm (Python included)', () => {
        expect(distortionFallbackCategory('webgpu')).toBe('gpu');
        for (const s of ['native', 'wam', 'rust', 'cpp', 'dwgs', 'pyodide'] as const) expect(distortionFallbackCategory(s)).toBe('wasm');
    });

    it('an old song (no field) is undistorted, silently', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveDistortionSource(undefined)).toBe('none');
        expect(resolveDistortionSource(null)).toBe('none');
        expect(warn).not.toHaveBeenCalled();
    });

    it('an unknown source is reported once and plays undistorted, not hidden', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveDistortionSource('fuzz9000')).toBe('none');
        expect(resolveDistortionSource('fuzz9000')).toBe('none');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain('fuzz9000');
        expect(resolveDistortionSource('native')).toBe('native');
        expect(resolveDistortionSource('wam')).toBe('wam');
        expect(resolveDistortionSource('rust')).toBe('rust');
        expect(resolveDistortionSource('webgpu')).toBe('webgpu');
        expect(resolveDistortionSource('pyodide')).toBe('pyodide');
    });

    it('knobs default, clamp to 0-1, and never pass a non-finite value to the kernel', () => {
        expect(distortionKnobs({})).toEqual({ drive: DEFAULT_DISTORTION_DRIVE, mix: DEFAULT_DISTORTION_MIX });
        expect(distortionKnobs({ distortionDrive: 0.25, distortionMix: 0.5 })).toEqual({ drive: 0.25, mix: 0.5 });
        expect(distortionKnobs({ distortionDrive: 9, distortionMix: -2 })).toEqual({ drive: 1, mix: 0 });
        expect(distortionKnobs({ distortionDrive: NaN, distortionMix: Infinity })).toEqual({
            drive: DEFAULT_DISTORTION_DRIVE,
            mix: DEFAULT_DISTORTION_MIX,
        });
    });
});
