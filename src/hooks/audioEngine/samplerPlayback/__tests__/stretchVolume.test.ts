/**
 * Stretch-mode banks must honour the bank `volume`. Loop / wavetable apply it on a
 * per-note GainNode; the stretch voice had no gain stage at all, so a TTS bank in
 * stretch mode played at unity whatever the knob said. The offline vocal host reuses
 * this trigger, so the same check covers the bounce.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SamplerBankParams } from '../../../../types';

const updateVolume = vi.fn();

vi.mock('../samplerStretchFx', () => ({
  releaseStretchFxRouting: vi.fn(),
  wireStretchFxRouting: vi.fn(() => ({
    strip: new Proxy({ updateVolume } as Record<string, unknown>, {
      get(target, prop: string) {
        if (!(prop in target)) target[prop] = vi.fn();
        return target[prop];
      },
    }),
    voiceEntry: {},
  })),
}));

import { createPlaySamplerVoice } from '../playSamplerVoice';

function setup() {
  const voice = new Proxy({} as Record<string, unknown>, {
    get(target, prop: string) {
      if (!(prop in target)) target[prop] = vi.fn();
      return target[prop];
    },
  });
  const buffer = { duration: 1, getChannelData: () => new Float32Array(8) };
  const ref = <T,>(current: T) => ({ current });
  const refs = {
    multisampleBanksRef: ref(new Map()),
    loadedSampleBuffersRef: ref(new Map([['s', buffer]])),
    masterSaturationRef: ref({}),
    singingVoiceManagerRef: ref({
      acquireVoiceForBank: () => ({ voice, index: 0, isNewBank: false }),
    }),
    vocalAlignmentsRef: ref(new Map()),
    choirLeftGainRef: ref(null),
    choirRightGainRef: ref(null),
    reverbNodesRef: ref({}),
    reverbTypeRef: ref('plate'),
    delayNodeRef: ref(null),
    harmonizerRef: ref(null),
    nextSamplerNoteId: ref(0),
    activeSamplerNotes: ref(new Map()),
  };
  return createPlaySamplerVoice({} as AudioContext, () => 120, refs as never);
}

describe('stretch-mode bank volume', () => {
  it('sets the voice strip output to the bank volume on every trigger', () => {
    const play = setup();
    for (const volume of [0.9, 0.25, 0]) {
      updateVolume.mockClear();
      play({ sampleName: 's', mode: 'stretch', volume } as SamplerBankParams, 'C4', 1.5, 1, 0.2);
      expect(updateVolume).toHaveBeenCalledTimes(1);
      expect(updateVolume.mock.calls[0][0]).toBe(volume);
    }
  });
});
