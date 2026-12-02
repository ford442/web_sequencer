import { useEffect } from 'react';
import { requestPythonEngine } from '../pyodide/pythonEngineStore';

/** True for the waveforms the Python table engine renders. */
export function isPythonWaveform(waveform: string | undefined): boolean {
    return !!waveform && waveform.startsWith('pyodide-');
}

/**
 * Load the Python engine when a part selects a `pyodide-*` waveform, the Pyodide
 * filter source (#1676) or the Pyodide distortion source (#1663) — a user pick, a
 * loaded project, an imported song. Nothing else starts it: a project on native
 * oscillators, filters and distortions never fetches the runtime.
 */
export function useRequestPythonForWaveforms(
    waveforms: ReadonlyArray<string | undefined>,
    filterSources: ReadonlyArray<string | undefined> = [],
    distortionSources: ReadonlyArray<string | undefined> = [],
): void {
    const needsWaveform = waveforms.some(isPythonWaveform);
    const needsFilter = filterSources.some((s) => s === 'pyodide');
    const needsDistortion = distortionSources.some((s) => s === 'pyodide');
    useEffect(() => {
        if (needsWaveform) void requestPythonEngine('pyodide-waveform');
        else if (needsFilter) void requestPythonEngine('pyodide-filter');
        else if (needsDistortion) void requestPythonEngine('pyodide-distortion');
    }, [needsWaveform, needsFilter, needsDistortion]);
}
