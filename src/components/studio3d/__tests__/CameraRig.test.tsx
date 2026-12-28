import { render, fireEvent } from '@testing-library/react';
import { PerspectiveCamera } from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraRig } from '../CameraRig';

const scene = vi.hoisted(() => ({ invalidate: vi.fn(), frame: (_: object, __: number) => {}, camera: null as unknown }));

vi.mock('@react-three/fiber', () => ({
    useFrame: (frame: (state: object, delta: number) => void) => {
        scene.frame = frame;
    },
    useThree: (select: (s: object) => unknown) => select({ camera: scene.camera, invalidate: scene.invalidate }),
}));

/** The rig asks for a frame for every key it takes. */
function takes(target: Element, code: string, init: KeyboardEventInit = {}) {
    scene.invalidate.mockClear();
    fireEvent.keyDown(target, { code, ...init });
    return scene.invalidate.mock.calls.length > 0;
}

beforeEach(() => {
    const camera = new PerspectiveCamera();
    // Where the rig starts, so that no frame has a way to go.
    camera.position.set(0, 5, 18);
    scene.camera = camera;
});

describe('CameraRig mouse', () => {
    /** Where the camera looks after the next frame. */
    function look() {
        scene.frame({}, 0.016);
        return (scene.camera as PerspectiveCamera).quaternion.toArray();
    }

    it('turns the camera, except while the scene is held still, which it then leaves as it was', () => {
        const { rerender } = render(<CameraRig parallax />);
        const centre = look();
        fireEvent.mouseMove(window, { clientX: 0, clientY: 0 });
        const corner = look();
        expect(corner).not.toEqual(centre);

        rerender(<CameraRig parallax still />);
        fireEvent.mouseMove(window, { clientX: window.innerWidth, clientY: window.innerHeight });
        expect(look()).toEqual(corner);

        rerender(<CameraRig parallax />);
        fireEvent.mouseMove(window, { clientX: window.innerWidth, clientY: window.innerHeight });
        expect(look()).not.toEqual(corner);
    });
});

describe('CameraRig keys', () => {
    it('takes camera keys from the page, but not from a field or a shortcut', () => {
        const { container } = render(
            <>
                <CameraRig parallax={false} />
                <input />
                <textarea />
                <select />
                <button type="button">b</button>
            </>,
        );
        expect(takes(document.body, 'KeyW')).toBe(true);
        expect(takes(container.querySelector('button')!, 'KeyE')).toBe(true);
        for (const field of ['input', 'textarea', 'select']) {
            expect(takes(container.querySelector(field)!, 'KeyW'), field).toBe(false);
        }
        expect(takes(document.body, 'KeyS', { ctrlKey: true })).toBe(false);
        expect(takes(document.body, 'KeyA', { metaKey: true })).toBe(false);
    });
});
