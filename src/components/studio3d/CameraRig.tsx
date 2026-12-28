/** First-person camera: WASD move it, E and Shift raise and lower it, the mouse turns it a little. */
import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useRef } from 'react';
import { Vector3 } from 'three';

const UNITS_PER_SECOND = 15;
/** After a pause (a hidden tab, or a still scene) the first frame reports all the time since the last. */
const MAX_FRAME_SECONDS = 0.1;

// Scratch vectors, one set for the one rig, so a frame allocates nothing.
const direction = new Vector3();
const right = new Vector3();
const lookTarget = new Vector3();

/** Keys typed into a field, or meant for a shortcut, do not move the camera. */
function isCameraKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    const target = e.target;
    return !(target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select')));
}

export interface CameraRigProps {
    /** Turn with the mouse. Off for people who asked for less motion. */
    parallax: boolean;
    /**
     * The scene is drawn on demand: the mouse leaves the camera where it is, so
     * that moving it over the panels draws nothing. The keys still move it.
     */
    still?: boolean;
}

export function CameraRig({ parallax, still = false }: CameraRigProps) {
    const camera = useThree((state) => state.camera);
    const invalidate = useThree((state) => state.invalidate);
    const position = useRef(new Vector3(0, 5, 18)); // Initial position
    const keys = useRef(new Set<string>());

    // Use a ref to track mouse position globally, avoiding canvas raycasting interference
    const mouseRef = useRef({ x: 0, y: 0 });

    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (!isCameraKey(e)) return;
            keys.current.add(e.code);
            invalidate();
        };
        const handleKeyUp = (e: KeyboardEvent) => keys.current.delete(e.code);

        window.addEventListener('keydown', handleKeyDown);
        window.addEventListener('keyup', handleKeyUp);

        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('keyup', handleKeyUp);
        };
    }, [invalidate]);

    useEffect(() => {
        const mouse = mouseRef.current;
        if (!parallax) {
            mouse.x = 0;
            mouse.y = 0;
            return;
        }
        // Not reset: a frame drawn meanwhile must not swing the view.
        if (still) return;
        const handleMouseMove = (e: MouseEvent) => {
            // Normalize to -1..1
            mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
            mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
        };
        window.addEventListener('mousemove', handleMouseMove);
        return () => window.removeEventListener('mousemove', handleMouseMove);
    }, [parallax, still]);

    useFrame((_state, delta) => {
        const distance = UNITS_PER_SECOND * Math.min(delta, MAX_FRAME_SECONDS);
        camera.getWorldDirection(direction);
        direction.y = 0; // Flatten movement to XZ plane
        direction.normalize();

        right.crossVectors(camera.up, direction).negate(); // Right vector

        // WASD Movement
        const target = position.current;
        if (keys.current.has('KeyW')) target.addScaledVector(direction, distance);
        if (keys.current.has('KeyS')) target.addScaledVector(direction, -distance);
        if (keys.current.has('KeyA')) target.addScaledVector(right, -distance);
        if (keys.current.has('KeyD')) target.addScaledVector(right, distance);

        // Vertical Movement (E/Shift). Not Space: that is play/stop.
        if (keys.current.has('KeyE')) target.y += distance;
        if (keys.current.has('ShiftLeft')) target.y -= distance;

        // Clamp Position (Stay within the "studio")
        target.x = Math.max(-20, Math.min(20, target.x));
        target.y = Math.max(1, Math.min(20, target.y));
        target.z = Math.max(5, Math.min(40, target.z));

        // Smoothly interpolate camera position
        camera.position.lerp(target, 0.1);
        // Drawing on demand: keep going until the camera has arrived.
        if (camera.position.distanceToSquared(target) > 1e-6) invalidate();

        // Parallax Look Logic: focus on the center stage, using the global
        // mouse ref instead of state.pointer
        lookTarget.set(mouseRef.current.x * 8, mouseRef.current.y * 5, 0);
        camera.lookAt(lookTarget);
    });

    return null;
}
