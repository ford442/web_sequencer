import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_DISTORTION_DRIVE,
    DEFAULT_DISTORTION_MIX,
    DISTORTION_SOURCES,
    DISTORTION_SOURCE_DESCRIPTIONS,
    DISTORTION_SOURCE_LABELS,
    distortionKnobs,
    distortionSourceIssueId,
    resetDistortionSourceWarningsForTests,
    resolveDistortionSource,
} from '../distortionSource';

afterEach(() => {
    resetDistortionSourceWarningsForTests();
    vi.restoreAllMocks();
});

describe('distortion source policy (#1663)', () => {
    it('labels each kernel like its oscillator and its filter: "WASM OSC", "C++ OSC"', () => {
        expect(DISTORTION_SOURCES).toEqual(['none', 'wam', 'cpp']);
        expect(DISTORTION_SOURCE_LABELS.wam).toBe('WASM OSC');
        expect(DISTORTION_SOURCE_LABELS.cpp).toBe('C++ OSC');
        for (const s of DISTORTION_SOURCES) expect(DISTORTION_SOURCE_DESCRIPTIONS[s]).toBeTruthy();
    });

    it('one issue id per source, apart from the filter\'s', () => {
        expect(distortionSourceIssueId('wam')).toBe('distortion-source:wam');
        expect(distortionSourceIssueId('cpp')).toBe('distortion-source:cpp');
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
        expect(resolveDistortionSource('wam')).toBe('wam');
        expect(resolveDistortionSource('cpp')).toBe('cpp');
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
