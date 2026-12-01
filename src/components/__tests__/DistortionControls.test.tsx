/**
 * The post-filter distortion panel (#1663): source (Off / WASM OSC / C++ OSC) + DRIVE /
 * MIX, each source in its own accent on whichever synth it sits (WASM OSC cyan, C++ OSC
 * brushed silver with a rainbow edge), and the fallback made visible.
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
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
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

    it('selects C++ OSC from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'C++ OSC distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'cpp' });
            unmount();
        }
    });

    it('offers the three sources in order, one pressed', () => {
        render(<DistortionControls type="rust" distortionSource="cpp" onChange={() => {}} />);
        const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
        expect(names).toEqual(['Off distortion source', 'WASM OSC distortion source', 'C++ OSC distortion source']);
        expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
        expect(screen.getByRole('button', { name: 'C++ OSC distortion source' })).toHaveAttribute('aria-pressed', 'true');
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

    it('is brushed-metal silver with a rainbow edge when C++ OSC is selected, on the panel and on its button', () => {
        render(<DistortionControls type="cpp" distortionSource="cpp" distortionDrive={0.5} onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'silver');
        const on = screen.getByRole('button', { name: 'C++ OSC distortion source' });
        expect(on).toHaveAttribute('data-accent', 'silver');
        // The rainbow is a gradient painted under the BORDER box only, showing through a
        // transparent border; the silver / dark glass sits in the padding box above it. The
        // gradient values themselves are not asserted here: this DOM's CSS parser drops a
        // multi-layer `background-image`, so what is checked is the structure that survives
        // (the gradients were verified in Chromium: layers, stops and the rim all computed).
        expect(panel.style.border).toBe('1px solid transparent');
        expect(panel.style.backgroundOrigin).toBe('padding-box, border-box');
        expect(panel.style.backgroundClip).toBe('padding-box, border-box');
        expect(on.style.border).toBe('1.5px solid transparent');
        expect(on.style.backgroundOrigin).toBe('padding-box, padding-box, border-box'); // grain, silver, rainbow
        expect(on.style.backgroundClip).toBe('padding-box, padding-box, border-box');
        expect(on.style.color).toBe('#0f172a'); // dark ink on the silver
        expect(on.className).not.toContain('from-cyan-500');
        // The knobs follow the accent.
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-slate-300');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-slate-300');
    });

    it('keeps WASM OSC cyan with no rainbow, and unselected sources plain', () => {
        render(<DistortionControls type="cpp" distortionSource="wam" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'cyan');
        expect(panel.getAttribute('style')).toBeNull(); // no rainbow border
        const cpp = screen.getByRole('button', { name: 'C++ OSC distortion source' });
        expect(cpp.getAttribute('style')).toBeNull(); // not selected: no silver, no rainbow
        expect(cpp.className).toContain('from-zinc-800');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-cyan-500');
    });

    it('says so, naming C++ OSC, when that source was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="cpp" distortionSource="cpp" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
        act(() => {
            logDistortionSourceFallback('C++ OSC', 'cpp_osc.wasm fetch HTTP 404', distortionSourceIssueId('cpp'));
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/C\+\+ OSC distortion unavailable — playing without distortion/);
        expect(note).toHaveTextContent('HTTP 404');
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
