/** A DOM element on a plane in the 3D scene. */
import { Html } from '@react-three/drei';
import { useThree } from '@react-three/fiber';
import { useCallback, useLayoutEffect, useState, type ReactNode } from 'react';
import { AppContextBridge } from '../../contexts/AppContextBridge';
import type { AppContexts } from '../../contexts/useAppContexts';
import { PanelErrorBoundary } from '../errors/PanelErrorBoundary';

const PANEL_STYLE = {
    width: '1000px',
    height: 'auto',
    backgroundColor: 'rgba(0,0,0,0.8)',
    borderRadius: '12px',
    border: '1px solid rgba(6,182,212,0.3)',
    backdropFilter: 'blur(4px)',
    pointerEvents: 'auto',
} as const;

export interface PanelProps {
    /** Names the panel in its crash fallback and test id. */
    name: string;
    /** `<Html>` is a React root of its own, which these have to be carried into. */
    contexts: AppContexts;
    children: ReactNode;
    position: [number, number, number];
    rotation: [number, number, number];
    scale?: number;
    /** The plane behind the content has a new size, so what it shades is out of date. */
    onResize: () => void;
}

export function Panel({ name, contexts, children, position, rotation, scale = 1, onResize }: PanelProps) {
    const invalidate = useThree((state) => state.invalidate);
    const [height, setHeight] = useState(0);

    // <Html> sizes the plane behind the content once per render, so a render
    // has to follow the content: it arrives a moment after the first frame,
    // and changes height with what is open in it.
    const watchHeight = useCallback((content: HTMLDivElement | null) => {
        if (!content) return;
        const observer = new ResizeObserver(() => setHeight(content.offsetHeight));
        observer.observe(content);
        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => {
        onResize();
        invalidate();
    }, [height, invalidate, onResize]);

    return (
        <group position={position} rotation={rotation} scale={scale}>
            <Html transform occlude="blending" castShadow style={PANEL_STYLE}>
                {/* Stop propagation so clicks don't fall through to the scene */}
                <div ref={watchHeight} data-testid={`studio-panel-${name}`} className="w-[1000px] pointer-events-auto select-none" onPointerDown={(e) => e.stopPropagation()}>
                    <AppContextBridge contexts={contexts}>
                        <PanelErrorBoundary panel={`3d-${name}`}>{children}</PanelErrorBoundary>
                    </AppContextBridge>
                </div>
            </Html>
        </group>
    );
}
