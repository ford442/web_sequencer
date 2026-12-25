/**
 * The header's button for the collab room panel (#1597 P3), or null when there
 * is none (without `?collab=webrtc`). Written by the panel, which is a lazy
 * chunk; read by the header, which is not.
 */
import { createValueStore } from './valueStore';

export interface RoomPanelButton {
    label: string;
    open: boolean;
    inRoom: boolean;
}

export const roomPanelStore = createValueStore<RoomPanelButton | null>(null);

export const setRoomPanelOpen = (open: boolean): void => roomPanelStore.set((button) => button && { ...button, open });
