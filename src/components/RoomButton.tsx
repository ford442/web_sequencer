import { roomPanelStore, setRoomPanelOpen } from '../stores/roomPanelStore';
import { useValueStore } from '../stores/valueStore';

/** Opens the panel for sharing a song (`src/collab/room/RoomPanel.tsx`). */
export function RoomButton() {
    const button = useValueStore(roomPanelStore);
    if (!button) return null;
    return (
        <button
            type="button"
            data-testid="room-button"
            aria-expanded={button.open}
            onClick={() => setRoomPanelOpen(!button.open)}
            className={`h-7 px-3 font-orbitron text-xs font-bold tracking-wide transition-all duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500 focus-visible:ring-offset-2 focus-visible:ring-offset-[#0d1014] rounded-md hover:scale-105 active:scale-95 ${button.inRoom ? 'bg-cyan-600 text-white shadow-[0_0_10px_rgba(6,182,212,0.5)] border border-cyan-400' : 'bg-zinc-800 text-cyan-300 border border-cyan-900 hover:bg-zinc-700'}`}
        >
            {button.label}
        </button>
    );
}
