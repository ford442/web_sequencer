import { render, fireEvent } from '@testing-library/react';
import { PerspectiveCamera } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { CameraRig } from '../CameraRig';

const scene = vi.hoisted(() => ({ invalidate: vi.fn() }));

vi.mock('@react-three/fiber', () => ({
    useFrame: () => {},
    useThree: (select: (s: object) => unknown) => select({ camera: new PerspectiveCamera(), invalidate: scene.invalidate }),
}));

/** The rig asks for a frame for every key it takes. */
function takes(target: Element, code: string, init: KeyboardEventInit = {}) {
    scene.invalidate.mockClear();
    fireEvent.keyDown(target, { code, ...init });
    return scene.invalidate.mock.calls.length > 0;
}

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
