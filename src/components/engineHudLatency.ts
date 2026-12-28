/**
 * Engine HUD: the recording latency (#1812), under the audio input it belongs
 * to. Shows what a take is moved back by and where each part comes from,
 * measures the input's part (`calibrate.ts`), and takes a number by hand.
 * Loaded with the first look at the inputs.
 */
import { calibrateInput } from '../audio/recording/calibrate';
import { recordingLatency, storeInputLatency } from '../audio/recording/latency';
import { runInput } from '../audio/recording/liveInput';
import { decodeTake, startTake } from '../audio/recording/takeRecorder';
import { transportClockController } from '../midi/clock/TransportClockController';
import { timelineRecordHost, timelineRecordStore } from '../stores/timelineRecordStore';
import { openRecordingInput, type RecordingInput } from '../utils/audioInputDevice';

const SOURCE = {
    measured: 'measured',
    manual: 'set by hand',
    estimate: 'estimate: calibrate for takes on the grid',
} as const;

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

export interface HudLatencySection {
    /** The input the numbers are for (the one a take would open). */
    setInput(input: Pick<RecordingInput, 'label' | 'settings'>): void;
    html(): string;
    onClick(target: HTMLElement): boolean;
    onChange(target: HTMLElement): boolean;
}

export function createHudLatencySection(rerender: () => void): HudLatencySection {
    let input: Pick<RecordingInput, 'label' | 'settings'> | null = null;
    let busy = false;
    let note: { text: string; error: boolean } | null = null;

    /** The input of the armed track if there is one: only its own measurement is exact (`liveInput.ts`). */
    async function calibrate(context: AudioContext): Promise<string> {
        const { armed, phase } = timelineRecordStore.getSnapshot();
        if (transportClockController.isPlaying() || (armed && phase !== 'ready')) throw new Error('Stop playback first.');
        const running = armed ? (await import('../audio/recording/timeline/timelineRecorder.live')).timelineRecorder.openInput : null;
        const measured = running ?? runInput(context, await openRecordingInput());
        try {
            input = { label: measured.label, settings: measured.settings };
            const { inputMs, outputMs } = await calibrateInput(context, measured, { startTake, decodeTake });
            storeInputLatency(measured, context.sampleRate, { source: 'measured', ms: inputMs, outputMs });
        } finally {
            if (!running) measured.close();
        }
        return running
            ? 'Measured. Exact for as long as the track stays armed.'
            : 'Measured, to about 10 ms: the browser lines the input up anew each time it opens. Arm a track and calibrate again to be exact.';
    }

    return {
        setInput(next) {
            input = { label: next.label, settings: next.settings };
        },

        html() {
            const context = timelineRecordHost.current?.context;
            if (!input || !context) return '';
            const { outputMs, inputMs, source } = recordingLatency(context, input);
            return `
      <div class="row" title="A recorded take is placed this much earlier than it came in"><div style="flex:1">Recording latency</div><div data-testid="hud-recording-latency" style="min-width:72px;text-align:right">${(outputMs + inputMs).toFixed(1)} ms</div></div>
      <div style="font-size:10px;opacity:0.8">output ${outputMs.toFixed(1)} + input ${inputMs.toFixed(1)} ms (${SOURCE[source]})</div>
      <div class="row" style="gap:4px;flex-wrap:wrap">
        <button type="button" id="hud-latency-calibrate"${busy ? ' disabled' : ''} title="Plays six clicks and records them. Connect the output to the input, or hold the microphone to the speaker">${busy ? 'Measuring…' : 'Calibrate'}</button>
        <label style="font-size:10px">input offset <input type="number" id="hud-latency-manual" aria-label="Input latency offset in milliseconds" step="0.1" value="${inputMs.toFixed(1)}" style="width:64px;background:#111;color:#fff;border:1px solid rgba(255,255,255,0.2);font-size:11px"> ms</label>
        <button type="button" id="hud-latency-reset" aria-label="Forget the input latency"${source === 'estimate' ? ' disabled' : ''}>Reset</button>
      </div>${note ? `
      <div role="status" style="font-size:10px;color:${note.error ? '#f87171' : '#4ade80'}">${escapeHtml(note.text)}</div>` : ''}`;
        },

        onClick(target) {
            const context = timelineRecordHost.current?.context;
            if (!input || !context) return false;
            if (target.id === 'hud-latency-reset') {
                storeInputLatency(input, context.sampleRate, null);
                note = null;
                rerender();
                return true;
            }
            if (target.id !== 'hud-latency-calibrate') return false;
            if (busy) return true;
            busy = true;
            note = null;
            rerender();
            void calibrate(context)
                .then((text) => { note = { text, error: false }; })
                .catch((err: unknown) => { note = { text: err instanceof Error ? err.message : 'Could not measure the latency', error: true }; })
                .finally(() => {
                    busy = false;
                    rerender();
                });
            return true;
        },

        onChange(target) {
            const context = timelineRecordHost.current?.context;
            if (target.id !== 'hud-latency-manual' || !input || !context) return false;
            const { value } = target as HTMLInputElement;
            if (value.trim() !== '') storeInputLatency(input, context.sampleRate, { ms: Number(value), source: 'manual' });
            note = null;
            rerender();
            return true;
        },
    };
}
