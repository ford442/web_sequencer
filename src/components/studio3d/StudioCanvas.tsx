/**
 * The 3D Studio's WebGL canvas. Does what R3F's `<Canvas>` would, minus three
 * things: it registers only the three.js classes the scene uses, so the rest
 * of the library is not shipped; it installs no pointer events, so moving the
 * mouse over the panels does not raycast the scene; and it hands no React
 * context on. The scene is a React root of its own, as is each drei `<Html>`
 * in it, so a panel that needs a context has to come wrapped in its provider.
 */
import { createRoot, extend, type ReconcilerRoot } from '@react-three/fiber';
import { Component, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
    ACESFilmicToneMapping, SRGBColorSpace,
    AmbientLight, BufferAttribute, BufferGeometry, CircleGeometry, Color, Fog, Group, Mesh, MeshBasicMaterial,
    MeshStandardMaterial, OrthographicCamera, PlaneGeometry, PointLight, Points, ShaderMaterial, SpotLight,
} from 'three';
import type { CanvasContextEvents } from './contextRecovery';
import type { StudioContext } from './studioProfile';

// Every lower-case tag in the scene and in the drei parts it uses (Html, Float, Stars, ContactShadows).
extend({
    AmbientLight, BufferAttribute, BufferGeometry, CircleGeometry, Color, Fog, Group, Mesh, MeshBasicMaterial,
    MeshStandardMaterial, OrthographicCamera, PlaneGeometry, PointLight, Points, ShaderMaterial, SpotLight,
});

const CAMERA = { position: [0, 5, 18] as [number, number, number], fov: 50 };

/** The studio is an SDR sRGB picture like the page around it, whatever the libraries' defaults become. */
const COLOR = { toneMapping: ACESFilmicToneMapping, outputColorSpace: SRGBColorSpace };

/** Errors in the scene's root stop there; this hands them to the DOM tree. */
class SceneErrorForwarder extends Component<{ onError: (error: Error) => void; children: ReactNode }, { failed: boolean }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch(error: Error) {
        this.props.onError(error);
    }

    render() {
        return this.state.failed ? null : this.props.children;
    }
}

export interface StudioCanvasProps {
    children: ReactNode;
    /** Canvas pixels per CSS pixel. */
    dpr: number;
    /** `demand`: draw only when something asks for a frame. */
    frameloop: 'always' | 'demand';
    shadows: boolean;
    /** Read once, when the context is made: give the component another `key` to change it. */
    context: StudioContext;
    /** Told when the browser takes the context away and gives it back. */
    events?: CanvasContextEvents;
}

export function StudioCanvas({ children, dpr, frameloop, shadows, context: { powerPreference, antialias }, events }: StudioCanvasProps) {
    const hostRef = useRef<HTMLDivElement>(null);
    const rootRef = useRef<ReconcilerRoot<HTMLCanvasElement> | null>(null);
    /** Null until the first layout, which is when the scene starts. */
    const [size, setSize] = useState<{ width: number; height: number } | null>(null);
    /** A failure in the scene, or no WebGL at all. Thrown below, for the boundary around this component. */
    const [error, setError] = useState<Error | null>(null);
    const eventsRef = useRef(events);
    useLayoutEffect(() => {
        eventsRef.current = events;
    });

    useLayoutEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        // A canvas per mount: unmounting a root also gives up its WebGL context for good.
        const canvas = document.createElement('canvas');
        canvas.style.display = 'block';
        host.append(canvas);
        const onLost = (event: Event) => {
            // Without this the browser never restores it.
            event.preventDefault();
            eventsRef.current?.lost();
        };
        const onRestored = () => eventsRef.current?.restored();
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
        const root = createRoot(canvas);
        rootRef.current = root;
        const observer = new ResizeObserver(() => setSize({ width: host.clientWidth, height: host.clientHeight }));
        observer.observe(host);
        return () => {
            observer.disconnect();
            // First: unmounting the root loses the context on purpose.
            canvas.removeEventListener('webglcontextlost', onLost);
            canvas.removeEventListener('webglcontextrestored', onRestored);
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
            gl: { powerPreference, antialias, ...COLOR },
            camera: CAMERA,
            size: { ...size, top: 0, left: 0 },
            dpr,
            frameloop,
            shadows: shadows && 'percentage',
        }).then(() => {
            if (!stale) root.render(<SceneErrorForwarder onError={setError}>{children}</SceneErrorForwarder>);
        }).catch((e: unknown) => {
            if (!stale && !eventsRef.current?.startFailed()) setError(e instanceof Error ? e : new Error(String(e)));
        });
        return () => {
            stale = true;
        };
    }, [children, dpr, frameloop, shadows, powerPreference, antialias, size]);

    if (error) throw error;

    return <div ref={hostRef} className="relative w-full h-full overflow-hidden" />;
}
