/** Which part of STAGE is open. The code behind it loads on the first open (`src/stage/`). */
import { createValueStore } from './valueStore';

export type StageMode = 'closed' | 'live' | 'export';

export const stageStore = createValueStore<StageMode>('closed');
