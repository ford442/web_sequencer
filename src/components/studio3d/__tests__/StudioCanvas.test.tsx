import { render, screen } from '@testing-library/react';
import { ACESFilmicToneMapping, SRGBColorSpace } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelErrorBoundary } from '../../errors/PanelErrorBoundary';
import { StudioCanvas } from '../StudioCanvas';

const configure = vi.hoisted(() => vi.fn());

vi.mock('@react-three/fiber', () => ({
    extend: () => {},
    createRoot: () => ({
        configure,
        render: () => {},
        unmount: () => {},
    }),
}));

const CONTEXT = { powerPreference: 'low-power', antialias: false } as const;

describe('StudioCanvas', () => {
    beforeEach(() => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
        vi.stubGlobal('ResizeObserver', class {
            report: () => void;
            constructor(report: () => void) { this.report = report; }
            observe() { this.report(); }
            disconnect() {}
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('hands a failure to start the scene to the error boundary around it', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        configure.mockRejectedValue(new Error('Error creating WebGL context.'));

        render(
            <PanelErrorBoundary panel="3d-scene">
                <StudioCanvas context={CONTEXT} dpr={1} frameloop="demand" shadows={false}>scene</StudioCanvas>
            </PanelErrorBoundary>,
        );

        expect(await screen.findByTestId('panel-error-3d-scene')).toHaveTextContent('WebGL');
    });

    it('makes the WebGL context with the power preference and antialiasing it is given, and names its colours', () => {
        configure.mockResolvedValue(undefined);
        render(<StudioCanvas context={CONTEXT} dpr={1} frameloop="demand" shadows={false}>scene</StudioCanvas>);
        expect(configure).toHaveBeenCalledWith(expect.objectContaining({
            gl: { ...CONTEXT, toneMapping: ACESFilmicToneMapping, outputColorSpace: SRGBColorSpace },
        }));
    });
});
