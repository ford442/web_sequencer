/**
 * The 3D Studio's WebGL canvas. Does what R3F's `<Canvas>` would, minus three
 * things: it registers only the three.js classes the scene uses, so the rest
 * of the library is not shipped; it installs no pointer events, so moving the
 * mouse over the panels does not raycast the scene; and it hands no React
 * context on. The scene is a React root of its own, as is each drei `<Html>`
 * in it, so a panel that needs a context has to come wrapped in its provider.
 */
import { createRoot, extend, type ReconcilerRoot } from '@react-three/fiber';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
    AmbientLight, BufferAttribute, BufferGeometry, CircleGeometry, Color, Fog, Group, Mesh, MeshBasicMaterial,
    MeshStandardMaterial, OrthographicCamera, PlaneGeometry, PointLight, Points, ShaderMaterial, SpotLight,
} from 'three';

// Every lower-case tag in the scene and in the drei parts it uses (Html, Float, Stars, ContactShadows).
extend({
    AmbientLight, BufferAttribute, BufferGeometry, CircleGeometry, Color, Fog, Group, Mesh, MeshBasicMaterial,
    MeshStandardMaterial, OrthographicCamera, PlaneGeometry, PointLight, Points, ShaderMaterial, SpotLight,
});

const CAMERA = { position: [0, 5, 18] as [number, number, number], fov: 50 };

export interface StudioCanvasProps {
    children: ReactNode;
    /** Canvas pixels per CSS pixel. */
    dpr: number;
    /** `demand`: draw only when something asks for a frame. */
    frameloop: 'always' | 'demand';
    shadows: boolean;
}

export function StudioCanvas({ children, dpr, frameloop, shadows }: StudioCanvasProps) {
    const hostRef = useRef<HTMLDivElement>(null);
    const rootRef = useRef<ReconcilerRoot<HTMLCanvasElement> | null>(null);
    /** Null until the first layout, which is when the scene starts. */
    const [size, setSize] = useState<{ width: number; height: number } | null>(null);

    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        // A canvas per mount: unmounting a root also gives up its WebGL context for good.
        const canvas = document.createElement('canvas');
        canvas.style.display = 'block';
        host.append(canvas);
        const root = createRoot(canvas);
        rootRef.current = root;
        const observer = new ResizeObserver(() => setSize({ width: host.clientWidth, height: host.clientHeight }));
        observer.observe(host);
        return () => {
            observer.disconnect();
            rootRef.current = null;
            root.unmount();
            canvas.remove();
        };
    }, []);

    useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root || !size || size.width === 0 || size.height === 0) return;
        let stale = false;
        void root.configure({
            camera: CAMERA,
            size: { ...size, top: 0, left: 0 },
            dpr,
            frameloop,
            shadows: shadows && 'percentage',
        }).then(() => {
            if (!stale) root.render(children);
        });
        return () => {
            stale = true;
        };
    }, [children, dpr, frameloop, shadows, size]);

    return <div ref={hostRef} className="relative w-full h-full overflow-hidden" />;
}
