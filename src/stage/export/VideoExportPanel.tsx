import { useEffect, useMemo, useRef, useState } from 'react';
import { OverlayPortal } from '@/components/OverlayPortal';
import { useAppStateSlice } from '@/contexts/AppStateContext';
import { lastClipEnd } from '@/arrangement/model';
import { createTempoMap, STEPS_PER_BEAT } from '@/arrangement/tempoMap';
import { NUM_STEPS } from '@/constants';
import { getPrefersReducedMotion } from '@/components/knobMotion';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import { stageStore } from '@/stores/stageStore';
import { useValueStore } from '@/stores/valueStore';
import { downloadBlob } from '@/utils/stemExportBuffers';
import { STAGE_SCENES } from '../scenes';
import { stageSettings } from '../stageSettings';
import { STAGE_STATE_KEYS, hasSong, stageAudioInput } from '../stageSong';
import { patternAsSong, patternPeriod } from '../timeline';
import { videoExportGap } from './codecs';
import { exportVideo } from './exportVideo';

const SHAPES = [
  { id: '16:9', label: '16:9 — YouTube', w: 16, h: 9 },
  { id: '1:1', label: '1:1 — feed', w: 1, h: 1 },
  { id: '9:16', label: '9:16 — Reels, Shorts', w: 9, h: 16 },
] as const;
const PANEL_KEYS = [...STAGE_STATE_KEYS, 'showToast'] as const;
const PATTERN_PASSES = [1, 2, 4, 8] as const;

const SELECT = 'mt-1 w-full bg-gray-900 border border-gray-700 rounded px-2 py-1.5 text-gray-200 text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500';

function Choice<T extends string | number>({ label, value, options, disabled, onChange }: {
  label: string; value: T; options: readonly { value: T; label: string }[]; disabled: boolean; onChange: (value: T) => void;
}) {
  return (
    <label className="text-xs text-gray-400">
      {label}
      <select className={SELECT} value={value} disabled={disabled} onChange={(e) => onChange(options[e.target.selectedIndex].value)}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

const close = (): void => stageStore.set('closed');
const minutes = (s: number): string => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

export function VideoExportPanel() {
  const state = useAppStateSlice(PANEL_KEYS);
  const settings = useValueStore(stageSettings);
  const input = useMemo(() => stageAudioInput(state), [state]);
  const song = hasSong(input);
  const gap = videoExportGap();
  const [source, setSource] = useState<'song' | 'bars' | 'pattern'>(song && state.isSongModeActive ? 'song' : 'pattern');
  const [bars, setBars] = useState<[number, number]>([1, 8]);
  const [passes, setPasses] = useState<number>(4);
  const [shape, setShape] = useState<(typeof SHAPES)[number]['id']>('9:16');
  const [short, setShort] = useState<720 | 1080>(1080);
  const [fps, setFps] = useState<30 | 60>(60);
  const [progress, setProgress] = useState<{ done: number; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  // Closing the panel cancels: the export gives back everything it holds.
  useEffect(() => () => abort.current?.abort(), []);
  const trap = useFocusTrap(true, close);

  // Bars as the arrangement's ruler counts them, and as long as the tempo there makes them (#1828).
  const map = useMemo(() => createTempoMap(input), [input]);
  const patternSteps = input.stepCount ?? NUM_STEPS;
  const songSteps = song && input.arrangement ? Math.ceil(lastClipEnd(input.arrangement) / patternSteps) * patternSteps : 0;
  const songBars = songSteps > 0 ? map.gridAt(songSteps - 1).bar + 1 : 0;
  const secondsTo = (step: number): number => map.beatToSeconds(Math.min(step, songSteps) / STEPS_PER_BEAT);
  const from = Math.min(Math.max(1, bars[0]), Math.max(1, songBars));
  const to = Math.min(Math.max(from, bars[1]), Math.max(1, songBars));
  const seconds = source === 'song' ? secondsTo(songSteps)
    : source === 'bars' ? secondsTo(map.barStartStep(to)) - secondsTo(map.barStartStep(from - 1))
      : passes * patternPeriod(input) * (60 / state.tempo / 4);
  const busy = progress !== null;

  const run = async (): Promise<void> => {
    const controller = new AbortController();
    abort.current = controller;
    setError(null);
    setProgress({ done: 0, label: 'Starting…' });
    const { w, h } = SHAPES.find((s) => s.id === shape) ?? SHAPES[0];
    const unit = short / Math.min(w, h);
    try {
      const result = await exportVideo(source === 'pattern' ? patternAsSong(input, patternPeriod(input) * passes) : input, {
        scene: settings.scene, width: Math.round(w * unit), height: Math.round(h * unit), fps,
        bars: source === 'bars' ? [from - 1, to] : undefined,
        calm: settings.motion === 'calm' || (settings.motion === 'system' && getPrefersReducedMotion()),
        flashes: settings.flashes, signal: controller.signal,
        onProgress: (done, label) => setProgress({ done, label }),
      });
      downloadBlob(result.blob, `hyphon-${settings.scene}-${shape.replace(':', 'x')}.mp4`);
      state.showToast(`Video saved: ${minutes(result.seconds)}, ${result.video}${result.audio ? ` + ${result.audio}` : ', without sound (this browser encodes neither AAC nor Opus)'}`, result.audio ? 'success' : 'info');
      close();
    } catch (e) {
      if (!controller.signal.aborted) {
        console.error('Video export failed:', e);
        setError(e instanceof Error ? e.message : 'The export failed.');
      }
    } finally {
      abort.current = null;
      if (!controller.signal.aborted) setProgress(null);
    }
  };
  const cancel = (): void => {
    abort.current?.abort();
    setProgress(null);
  };

  return (
    <OverlayPortal>
      <div ref={trap} className="fixed inset-0 z-blocking flex items-center justify-center bg-black/70 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="video-export-title">
        <div className="absolute inset-0" onClick={busy ? undefined : close} aria-hidden="true" />
        <div className="relative w-full max-w-md mx-4 bg-[#0f1218] border border-cyan-800/40 rounded-xl shadow-2xl p-5 space-y-4">
          <h2 id="video-export-title" className="text-sm font-bold text-cyan-300 tracking-wider">EXPORT VIDEO</h2>
          {gap ? <p role="note" className="text-xs text-amber-400">{gap}</p> : (
            <div className="grid grid-cols-2 gap-3">
              <Choice label="Scene" value={settings.scene} disabled={busy} onChange={(scene) => stageSettings.update({ scene })} options={STAGE_SCENES.map((s) => ({ value: s.id, label: s.label }))} />
              <Choice label="Shape" value={shape} disabled={busy} onChange={setShape} options={SHAPES.map((s) => ({ value: s.id, label: s.label }))} />
              <Choice label="Size" value={short} disabled={busy} onChange={setShort} options={[{ value: 1080, label: '1080p' }, { value: 720, label: '720p' }]} />
              <Choice label="Frames per second" value={fps} disabled={busy} onChange={setFps} options={[{ value: 60, label: '60' }, { value: 30, label: '30' }]} />
              <Choice
                label="What" value={source} disabled={busy} onChange={setSource}
                options={[...(song ? [{ value: 'song' as const, label: `Whole song (${songBars} bars)` }, { value: 'bars' as const, label: 'Bars of the song' }] : []), { value: 'pattern' as const, label: 'Current pattern, looped' }]}
              />
              {source === 'pattern' && <Choice label="Times" value={passes} disabled={busy} onChange={setPasses} options={PATTERN_PASSES.map((n) => ({ value: n, label: `${n}×` }))} />}
              {source === 'bars' && (
                <fieldset className="text-xs text-gray-400">
                  <legend>From – to bar</legend>
                  <div className="flex gap-2">
                    {([0, 1] as const).map((i) => (
                      <input
                        key={i} type="number" min={1} max={songBars} value={bars[i]} disabled={busy} aria-label={i === 0 ? 'First bar' : 'Last bar'} className={SELECT}
                        onChange={(e) => setBars(i === 0 ? [Number(e.target.value), bars[1]] : [bars[0], Number(e.target.value)])}
                      />
                    ))}
                  </div>
                </fieldset>
              )}
            </div>
          )}
          {!gap && !busy && <p className="text-[11px] text-gray-400">{minutes(seconds)} with the offline master as its sound. Flashes are held to three per second.</p>}
          {progress && (
            <div role="status">
              <progress className="w-full h-2 accent-cyan-500" max={1} value={progress.done} aria-label="Video export" />
              <p className="text-[11px] text-gray-400">{progress.label}</p>
            </div>
          )}
          {error && <p role="alert" className="text-xs text-red-400">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="px-3 py-1.5 rounded border border-gray-700 text-xs text-gray-300 hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500" onClick={busy ? cancel : close}>{busy ? 'Cancel' : 'Close'}</button>
            {!gap && <button type="button" className="px-3 py-1.5 rounded bg-cyan-700 text-xs font-bold text-white hover:bg-cyan-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 disabled:opacity-40" disabled={busy} onClick={() => void run()}>Export MP4</button>}
          </div>
        </div>
      </div>
    </OverlayPortal>
  );
}
