/** Whether the SET panel (#1818, `src/set/SetPanel.tsx`) is open. */
import { createValueStore } from './valueStore';

export const setPanelStore = createValueStore(false);
