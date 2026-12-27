/** What the user chose for STAGE; kept between visits, never in the song. */
import { createValueStore } from '@/stores/valueStore';
import { STAGE_SCENES, type StageSceneId } from './scenes';

const STORAGE_KEY = 'hyphon.stage';

export interface StageSettings {
  scene: StageSceneId;
  /** `system` follows prefers-reduced-motion. */
  motion: 'system' | 'full' | 'calm';
  /** Off: no scene-wide flash at all. On: three per second at most. */
  flashes: boolean;
}

function load(): StageSettings {
  let saved: Partial<StageSettings> = {};
  try {
    saved = (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {}) as Partial<StageSettings>;
  } catch {
    /* no storage, or not ours: defaults */
  }
  return {
    scene: STAGE_SCENES.some((s) => s.id === saved.scene) ? saved.scene as StageSceneId : 'acid',
    motion: saved.motion === 'full' || saved.motion === 'calm' ? saved.motion : 'system',
    flashes: saved.flashes !== false,
  };
}

const store = createValueStore<StageSettings>(load);

export const stageSettings = {
  ...store,
  update(change: Partial<StageSettings>): void {
    store.set((prev) => ({ ...prev, ...change }));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store.getSnapshot()));
    } catch {
      /* the choice still holds for this visit */
    }
  },
};
