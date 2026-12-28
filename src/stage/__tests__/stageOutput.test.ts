import { describe, expect, it } from 'vitest';
import { judgeMsaa, stageCanvasConfig, wantsHdr } from '../stageOutput';

describe('STAGE output', () => {
  it('is HDR on an HDR display only, never on low or CALM', () => {
    expect(wantsHdr(true, 'auto', false)).toBe(true);
    expect(wantsHdr(true, 'high', false)).toBe(true);
    expect(wantsHdr(true, 'low', false)).toBe(false);
    expect(wantsHdr(true, 'high', true)).toBe(false);
    expect(wantsHdr(false, 'high', false)).toBe(false);
  });

  it('configures the preferred 8-bit sRGB canvas outside HDR', () => {
    expect(stageCanvasConfig(false, 'bgra8unorm')).toEqual({ format: 'bgra8unorm', colorSpace: 'srgb', toneMapping: 'standard' });
    expect(stageCanvasConfig(true, 'bgra8unorm')).toEqual({ format: 'rgba16float', colorSpace: 'display-p3', toneMapping: 'extended' });
  });

  it('tries MSAA on high with time to spare, and gives it up for good when frames get slow', () => {
    expect(judgeMsaa('untried', 'auto', 0.5)).toBe('untried');
    expect(judgeMsaa('untried', 'high', 6)).toBe('untried');
    expect(judgeMsaa('untried', 'high', 1)).toBe('on');
    expect(judgeMsaa('on', 'high', 6)).toBe('on');
    expect(judgeMsaa('on', 'high', 12)).toBe('off');
    expect(judgeMsaa('off', 'high', 1)).toBe('off');
    expect(judgeMsaa('on', 'auto', 1)).toBe('untried');
  });
});
