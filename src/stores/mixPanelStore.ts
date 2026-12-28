/** Whether the MIX view (`src/components/mixer/MixView.tsx`) is open. */
import { createValueStore } from './valueStore';

export const mixPanelStore = createValueStore(false);
