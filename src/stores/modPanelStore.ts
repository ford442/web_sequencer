/** Whether the MOD panel (`src/components/modulation/ModPanel.tsx`) is open. */
import { createValueStore } from './valueStore';

export const modPanelStore = createValueStore(false);
