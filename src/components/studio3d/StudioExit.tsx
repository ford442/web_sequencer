/**
 * The way out of the 3D Studio: a button over the canvas, and Escape.
 *
 * It is plain DOM outside the scene, its Suspense boundary and every error
 * boundary, so it still works when any of those has failed.
 */
import { useEffect } from 'react';

export function StudioExit({ onExit }: { onExit: () => void }) {
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || e.repeat) return;
            // An open dialog takes this Escape and closes itself.
            if (document.querySelector('[aria-modal="true"]')) return;
            e.preventDefault();
            // Capture phase: keep it from also reaching the transport (Escape = tape stop).
            e.stopPropagation();
            onExit();
        };
        window.addEventListener('keydown', handleKeyDown, true);
        return () => window.removeEventListener('keydown', handleKeyDown, true);
    }, [onExit]);

    return (
        <button
            type="button"
            onClick={onExit}
            aria-label="Exit 3D View"
            title="Exit 3D View (Esc)"
            className="absolute top-3 right-3 z-bar px-4 py-2 bg-red-900/80 border border-red-500 text-red-200 rounded font-orbitron text-xs hover:bg-red-800 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-black focus-visible:ring-red-500"
        >
            EXIT 3D VIEW
        </button>
    );
}
