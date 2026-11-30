/**
 * The post-filter distortion panel (#1663): source (Off / WASM OSC) + DRIVE / MIX,
 * cyan on whichever synth it sits, and the fallback made visible.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DistortionControls } from '../DistortionControls';
import { VOICE_FILTER_OSC_TYPES } from '../FilterSourceSelector';
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { distortionSourceIssueId } from '../../engines/backends/distortionSource';
import { logDistortionSourceFallback } from '../../utils/engineTelemetry';

afterEach(() => {
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    vi.restoreAllMocks();
});

describe('DistortionControls', () => {
    it('defaults an old song to Off, with the knobs disabled', () => {
        render(<DistortionControls type="wam" onChange={() => {}} />);
        expect(screen.getByRole('button', { name: 'Off distortion source' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'WASM OSC distortion source' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByLabelText('Distortion drive')).toBeDisabled();
        expect(screen.getByLabelText('Distortion mix')).toBeDisabled();
    });

    it('reports one field per change', () => {
        const onChange = vi.fn();
        render(<DistortionControls type="rust" distortionSource="wam" distortionDrive={0.3} distortionMix={0.6} onChange={onChange} />);
        fireEvent.click(screen.getByRole('button', { name: 'Off distortion source' }));
        expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'none' });
        fireEvent.change(screen.getByLabelText('Distortion drive'), { target: { value: '0.8' } });
        expect(onChange).toHaveBeenLastCalledWith({ distortionDrive: 0.8 });
        fireEvent.change(screen.getByLabelText('Distortion mix'), { target: { value: '0.25' } });
        expect(onChange).toHaveBeenLastCalledWith({ distortionMix: 0.25 });
        expect(screen.getByLabelText('Distortion drive')).toHaveValue('0.3');
        expect(screen.getByLabelText('Distortion mix')).toHaveValue('0.6');
    });

    it('selects WASM OSC from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'WASM OSC distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'wam' });
            unmount();
        }
    });

    it('renders nothing for families that run outside the voice stage chain', () => {
        for (const type of ['open303', 'jc303', 'prophecy', 'macro'] as const) {
            const { container, unmount } = render(<DistortionControls type={type} onChange={() => {}} />);
            expect(container).toBeEmptyDOMElement();
            unmount();
        }
    });

    it('is cyan, on whichever synth it sits: the selected source and the panel carry the cyan accent', () => {
        render(<DistortionControls type="wam" distortionSource="wam" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'cyan');
        expect(panel.className).toContain('border-cyan-500');
        const on = screen.getByRole('button', { name: 'WASM OSC distortion source' });
        expect(on.className).toContain('from-cyan-500');
        expect(on.className).not.toMatch(/pink/);
        expect(panel.innerHTML).not.toMatch(/pink/);
    });

    it('says so when the distortion was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="wam" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
        act(() => {
            logDistortionSourceFallback('WASM OSC', 'wamFilter.wasm fetch HTTP 404', distortionSourceIssueId('wam'));
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/WASM OSC distortion unavailable — playing without distortion/);
        expect(note).toHaveTextContent('HTTP 404');
    });

    it('shows no notice for a source that is Off, even if an old report lingers', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        logDistortionSourceFallback('WASM OSC', 'x', distortionSourceIssueId('wam'));
        render(<DistortionControls type="wam" distortionSource="none" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
    });
});
