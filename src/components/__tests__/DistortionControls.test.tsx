/**
 * The post-filter distortion panel (#1663): source (Off / JS / WASM OSC / Rust / DWGS / WebGPU / Pyodide) + DRIVE / MIX,
 * each source in its own accent (distressed blue / cyan for JS, cyan / rust red / black + blue / neon cyan / dark Python green + yellow) on whichever synth it sits, and the
 * fallback made visible.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DistortionControls } from '../DistortionControls';
import { VOICE_FILTER_OSC_TYPES } from '../FilterSourceSelector';
import { engineDegradationStore } from '../../stores/engineDegradationStore';
import { distortionSourceIssueId } from '../../engines/backends/distortionSource';
import { logDistortionSourceFallback } from '../../utils/engineTelemetry';
import {
    BRUSHED_GRAIN,
    GUNMETAL_KEY,
    RAINBOW_EDGE,
    SILVER_KEY_STYLE,
    SILVER_PANEL_STYLE,
    STEEL_SHEEN,
} from '../distortionSilver';

afterEach(() => {
    engineDegradationStore.clear(distortionSourceIssueId('wam'));
    engineDegradationStore.clear(distortionSourceIssueId('rust'));
    engineDegradationStore.clear(distortionSourceIssueId('dwgs'));
    engineDegradationStore.clear(distortionSourceIssueId('cpp'));
    engineDegradationStore.clear(distortionSourceIssueId('webgpu'));
    engineDegradationStore.clear(distortionSourceIssueId('pyodide'));
    engineDegradationStore.clear(distortionSourceIssueId('native'));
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

    it('selects Rust from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'Rust distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'rust' });
            unmount();
        }
    });

    it('selects DWGS from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'DWGS distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'dwgs' });
            unmount();
        }
    });

    it('selects WebGPU from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'WebGPU distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'webgpu' });
            unmount();
        }
    });

    it('selects Pyodide from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'Pyodide distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'pyodide' });
            unmount();
        }
    });

    it('selects C++ from every oscillator family, whatever its own filter is', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'C++ distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'cpp' });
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

    it('is rust red / burnt orange when Rust is the source: panel, selected button and knobs, no cyan', () => {
        render(<DistortionControls type="wam" distortionSource="rust" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'red');
        expect(panel.className).toContain('border-red-500');
        const on = screen.getByRole('button', { name: 'Rust distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('from-red-600');
        expect(on.className).toContain('to-orange-700');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-red');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-red');
        expect(panel.innerHTML).not.toMatch(/cyan/);
        expect(screen.getByRole('button', { name: 'WASM OSC distortion source' }).className).not.toContain('from-red');
    });

    it('is matte black with white type and a blue accent when DWGS is the source: panel, selected button and knobs', () => {
        render(<DistortionControls type="cpp" distortionSource="dwgs" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'blue');
        expect(panel.className).toContain('bg-black');
        expect(panel.className).toContain('border-blue-500');
        const on = screen.getByRole('button', { name: 'DWGS distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('to-black');
        expect(on.className).toContain('text-white');
        expect(on.className).toContain('border-blue-500');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-blue');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-blue');
        expect(panel.innerHTML).not.toMatch(/cyan|from-red/);
    });

    it('is brushed metal silver with a rainbow edge when C++ is the source: panel, selected button and knobs', () => {
        render(<DistortionControls type="rust" distortionSource="cpp" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'silver');
        // The look itself is `distortionSilver.ts`; jsdom's CSS parser drops multi-layer gradients, so
        // it is asserted there, and what survives in the DOM is the transparent border and its clip.
        expect(SILVER_PANEL_STYLE.backgroundImage).toBe(`${BRUSHED_GRAIN}, ${STEEL_SHEEN}, ${RAINBOW_EDGE}`);
        expect(SILVER_PANEL_STYLE.backgroundClip).toBe('padding-box, padding-box, border-box');
        const style = panel.getAttribute('style') ?? '';
        expect(style).toMatch(/border:\s*1\.5px solid transparent/);
        expect(style).toContain('background-clip: padding-box, padding-box, border-box');
        const on = screen.getByRole('button', { name: 'C++ distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('text-white');
        expect(SILVER_KEY_STYLE.backgroundImage).toBe(`${GUNMETAL_KEY}, ${RAINBOW_EDGE}`); // its own rainbow lip
        expect(on.getAttribute('style')).toContain('background-clip: padding-box, border-box');
        // Unselected keys are light, so the selected one reads on the silver; type is dark on the sheen.
        expect(screen.getByRole('button', { name: 'Rust distortion source' }).className).toContain('from-zinc-200');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-zinc-700');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-zinc-700');
        expect(panel.innerHTML).not.toMatch(/cyan|from-red|blue-500/);
    });

    it('the rainbow runs the spectrum in order, and the grain is a repeating gradient over the sheen', () => {
        const stops = [...RAINBOW_EDGE.matchAll(/#[0-9a-f]{6}/g)].map((m) => m[0]);
        expect(stops).toEqual(['#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#6366f1', '#d946ef']);
        expect(BRUSHED_GRAIN.startsWith('repeating-linear-gradient')).toBe(true);
        // Metal first, rainbow last: the rainbow is the bottom layer, seen only through the border.
        const layers = String(SILVER_PANEL_STYLE.backgroundImage);
        expect(layers.indexOf('repeating-linear-gradient')).toBeLessThan(layers.indexOf(STEEL_SHEEN));
        expect(layers.endsWith(RAINBOW_EDGE)).toBe(true);
    });

    it('keeps the rainbow to the C++ source: no other panel carries it', () => {
        for (const source of ['none', 'native', 'wam', 'rust', 'dwgs', 'webgpu', 'pyodide'] as const) {
            const { unmount } = render(<DistortionControls type="rust" distortionSource={source} onChange={() => {}} />);
            expect(screen.getByTestId('distortion-controls').getAttribute('style') ?? '', source).toBe('');
            unmount();
        }
    });

    it('is glowing neon cyan on black when WebGPU is the source: panel, selected button and knobs', () => {
        render(<DistortionControls type="rust" distortionSource="webgpu" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'neon');
        expect(panel.className).toContain('bg-black');
        expect(panel.className).toContain('border-cyan-300');
        expect(panel.className).toContain('rgba(34,211,238'); // the glow
        const on = screen.getByRole('button', { name: 'WebGPU distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('from-cyan-300');
        expect(on.className).toContain('shadow-[0_0_12px_rgba(34,211,238');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-cyan-300');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-cyan-300');
        expect(panel.innerHTML).not.toMatch(/pink|red|blue|from-cyan-500/);
        // the other cyan source keeps its own, quieter colour
        expect(screen.getByRole('button', { name: 'WASM OSC distortion source' }).className).not.toContain('from-cyan-300');
    });

    it('is dark with Python green and yellow when Pyodide is the source: panel, selected button, labels and knobs', () => {
        render(<DistortionControls type="rust" distortionSource="pyodide" onChange={() => {}} />);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'python');
        expect(panel.className).toContain('bg-neutral-950');
        expect(panel.className).toContain('border-yellow-400');
        const on = screen.getByRole('button', { name: 'Pyodide distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('from-green-500');
        expect(on.className).toContain('to-yellow-400');
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-green');
        expect(screen.getByLabelText('Distortion mix').className).toContain('accent-green');
        expect(screen.getByText('Distort').className).toContain('text-green-400');
        // only Python's two colours, on dark: none of the other sources' accents
        expect(panel.innerHTML).not.toMatch(/cyan|pink|red|blue|orange/);
        expect(screen.getByRole('button', { name: 'WebGPU distortion source' }).className).not.toContain('from-green');
    });

    it('says so, in its own name, when Pyodide was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="pyodide" onChange={() => {}} />);
        act(() => {
            logDistortionSourceFallback('Pyodide', 'the Python runtime failed to load (timed out)', distortionSourceIssueId('pyodide'), 'wasm', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/Pyodide distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('timed out');
    });

    it('says so, in its own name, when WebGPU was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="webgpu" onChange={() => {}} />);
        act(() => {
            logDistortionSourceFallback('WebGPU', 'WebGPU is unavailable (no adapter, or the device was lost)', distortionSourceIssueId('webgpu'), 'gpu', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/WebGPU distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('no adapter');
    });

    it('says so, in its own name, when DWGS was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="dwgs" onChange={() => {}} />);
        act(() => {
            logDistortionSourceFallback('DWGS', 'dwgs_osc.wasm fetch HTTP 503', distortionSourceIssueId('dwgs'), 'wasm', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/DWGS distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('HTTP 503');
    });

    it('says so, in its own name, when C++ was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="cpp" onChange={() => {}} />);
        act(() => {
            logDistortionSourceFallback('C++', 'cpp_osc.wasm fetch HTTP 503', distortionSourceIssueId('cpp'), 'wasm', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/C\+\+ distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('HTTP 503');
    });

    it('takes its colour from the source chosen: the same panel flips between cyan and red', () => {
        const { rerender } = render(<DistortionControls type="rust" distortionSource="wam" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'cyan');
        rerender(<DistortionControls type="rust" distortionSource="rust" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'red');
        rerender(<DistortionControls type="rust" distortionSource="cpp" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'silver');
        rerender(<DistortionControls type="rust" distortionSource="dwgs" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'blue');
        rerender(<DistortionControls type="rust" distortionSource="webgpu" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'neon');
        rerender(<DistortionControls type="rust" distortionSource="pyodide" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'python');
        rerender(<DistortionControls type="rust" distortionSource="native" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'distressed');
        rerender(<DistortionControls type="rust" distortionSource="none" onChange={() => {}} />);
        expect(screen.getByTestId('distortion-controls')).toHaveAttribute('data-accent', 'cyan');
    });

    it('says so, in its own name, when Rust was chosen but cannot run', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="rust" onChange={() => {}} />);
        act(() => {
            logDistortionSourceFallback('Rust', 'rust_osc.wasm fetch HTTP 500', distortionSourceIssueId('rust'), 'wasm', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/Rust distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('HTTP 500');
    });

    it('says so when the distortion was chosen but cannot run, and the JS distortion plays instead', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="wam" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
        act(() => {
            logDistortionSourceFallback('WASM OSC', 'wamFilter.wasm fetch HTTP 404', distortionSourceIssueId('wam'), 'wasm', 'JS');
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/WASM OSC distortion unavailable — using the JS distortion/);
        expect(note).toHaveTextContent('HTTP 404');
    });

    it('says it plays without distortion only when nothing stands in, which the JS source itself can only hit without a WaveShaperNode', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        render(<DistortionControls type="wam" distortionSource="native" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
        act(() => {
            logDistortionSourceFallback('JS', 'WaveShaperNode is unavailable on this context', distortionSourceIssueId('native'));
        });
        const note = screen.getByRole('status');
        expect(note).toHaveTextContent(/JS distortion unavailable — playing without distortion/);
    });

    it('JS is the second source, after Off: selectable from every oscillator family, in distressed blue / cyan', () => {
        const onChange = vi.fn();
        for (const type of VOICE_FILTER_OSC_TYPES) {
            const { unmount } = render(<DistortionControls type={type} onChange={onChange} />);
            fireEvent.click(screen.getByRole('button', { name: 'JS distortion source' }));
            expect(onChange).toHaveBeenLastCalledWith({ distortionSource: 'native' });
            unmount();
        }
        const { container } = render(<DistortionControls type="wam" distortionSource="native" onChange={() => {}} />);
        const buttons = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
        expect(buttons.slice(0, 2)).toEqual(['Off distortion source', 'JS distortion source']);
        const panel = screen.getByTestId('distortion-controls');
        expect(panel).toHaveAttribute('data-accent', 'distressed');
        const on = screen.getByRole('button', { name: 'JS distortion source' });
        expect(on).toHaveAttribute('aria-pressed', 'true');
        expect(on.className).toContain('from-sky-700');
        expect(on.className).toContain('to-cyan-800');
        expect(panel.className).toContain('border-dashed'); // the worn frame
        expect(screen.getByLabelText('Distortion drive').className).toContain('accent-sky');
        expect(screen.getByLabelText('Distortion drive')).toBeEnabled();
        // blue / cyan only: none of the other sources' colours
        expect(container.innerHTML).not.toMatch(/red|orange|yellow|green|pink/);
    });

    it('shows no notice for a source that is Off, even if an old report lingers', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        logDistortionSourceFallback('WASM OSC', 'x', distortionSourceIssueId('wam'));
        render(<DistortionControls type="wam" distortionSource="none" onChange={() => {}} />);
        expect(screen.queryByRole('status')).toBeNull();
    });
});
