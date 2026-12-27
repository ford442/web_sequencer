import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PanelErrorBoundary } from '../../errors/PanelErrorBoundary';
import { StudioCanvas } from '../StudioCanvas';

vi.mock('@react-three/fiber', () => ({
    extend: () => {},
    createRoot: () => ({
        configure: () => Promise.reject(new Error('Error creating WebGL context.')),
        render: () => {},
        unmount: () => {},
    }),
}));

describe('StudioCanvas', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('hands a failure to start the scene to the error boundary around it', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
        vi.stubGlobal('ResizeObserver', class {
            report: () => void;
            constructor(report: () => void) { this.report = report; }
            observe() { this.report(); }
            disconnect() {}
        });

        render(
            <PanelErrorBoundary panel="3d-scene">
                <StudioCanvas dpr={1} frameloop="demand" shadows={false}>scene</StudioCanvas>
            </PanelErrorBoundary>,
        );

        expect(await screen.findByTestId('panel-error-3d-scene')).toHaveTextContent('WebGL');
    });
});
