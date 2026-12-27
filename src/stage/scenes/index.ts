import type { StageTimeline } from '../timeline';
import { acidScene } from './acid';
import type { SceneFrame, SceneView } from './draw';
import { panelScene } from './panel';
import { wordsScene } from './words';

export const STAGE_SCENES = [
  { id: 'panel', label: 'PANEL' },
  { id: 'acid', label: 'ACID' },
  { id: 'words', label: 'WORDS' },
] as const;
export type StageSceneId = (typeof STAGE_SCENES)[number]['id'];

const DRAW: Record<StageSceneId, (tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame) => void> = {
  panel: panelScene, acid: acidScene, words: wordsScene,
};

/** Fill `frame` with scene `id` at song time `t`: the same input always gives the same instances. */
export function drawScene(id: StageSceneId, tl: StageTimeline, t: number, view: SceneView, frame: SceneFrame): void {
  frame.base.clear();
  frame.glow.clear();
  DRAW[id](tl, t, view, frame);
}
