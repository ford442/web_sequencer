import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { OverlayPortal } from '@/components/OverlayPortal';
import { getPrefersReducedMotion, subscribeReducedMotion } from '@/components/knobMotion';
import { useAppStateSlice } from '@/contexts/AppStateContext';
import { automationStore } from '@/stores/automationStore';
import { modulationStore } from '@/stores/modulationStore';
import { noteFxStore } from '@/stores/noteFxStore';
import { samplerBanksStore } from '@/stores/samplerBanksStore';
import { stageStore } from '@/stores/stageStore';
import { tempoMapStore } from '@/stores/tempoMapStore';
import { trackMuteSoloStore } from '@/stores/trackMuteSoloStore';
import { transportMixStore } from '@/stores/transportMixStore';
import { useValueStore } from '@/stores/valueStore';
import { stageFontReady } from './gpu/glyphAtlas';
import { startLiveStage, type LiveStage, type StageStatus } from './liveStage';
import { STAGE_SCENES } from './scenes';
import { stageSettings } from './stageSettings';
import { STAGE_STATE_KEYS, liveTimeline } from './stageSong';
import { openOnSecondScreen } from './stageWindow';

const HIDE_CONTROLS_MS = 2500;
/** A knob turn sends many states a second; the timeline follows once it rests. */
const REBUILD_DELAY_MS = 120;
const LIVE_KEYS = [...STAGE_STATE_KEYS, 'isPlaying', 'handlePlayToggle'] as const;

const leave = (): void => stageStore.set('closed');

export const STAGE_BUTTON = 'h-8 px-3 rounded-md border font-orbitron text-xs font-bold tracking-wide transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400';
const buttonClass = (on: boolean): string => `${STAGE_BUTTON} ${on ? 'bg-cyan-600 text-white border-cyan-400' : 'bg-zinc-900/80 text-gray-300 border-zinc-700 hover:bg-zinc-800'}`;

function statusText(status: StageStatus | null): string | null {
  if (status?.kind === 'simple') return `Simple STAGE: ${status.reason}.`;
  if (status?.kind === 'gpu-audio') return 'Simple STAGE for now: a sound engine is using the GPU, and the sound goes first.';
  return null;
}

/** Where STAGE is shown: over the app, or in its own window on the other screen. */
function Surface({ view, children }: { view: Window; children: ReactNode }) {
  if (view === window) return <OverlayPortal><div className="fixed inset-0 z-blocking bg-black">{children}</div></OverlayPortal>;
  return createPortal(<div className="font-sans text-gray-200" style={{ position: 'absolute', inset: 0, background: '#000' }}>{children}</div>, view.document.body);
}

export function StageLive() {
  const state = useAppStateSlice(LIVE_KEYS);
  const settings = useValueStore(stageSettings);
  const [view, setView] = useState<Window | null>(null);
  const [status, setStatus] = useState<StageStatus | null>(null);
  const [controls, setControls] = useState(true);
  const [reduced, setReduced] = useState(getPrefersReducedMotion);
  const calm = settings.motion === 'calm' || (settings.motion === 'system' && reduced);
  const [timeline, setTimeline] = useState(() => liveTimeline(state));
  const stage = useRef<LiveStage | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const gpuCanvas = useRef<HTMLCanvasElement>(null);
  const flatCanvas = useRef<HTMLCanvasElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const hideTimer = useRef(0);

  // What the frame loop reads; it never waits for React.
  const latest = useRef({ state, timeline, look: { scene: settings.scene, calm, flashes: settings.flashes } });
  useEffect(() => {
    latest.current = { state, timeline, look: { scene: settings.scene, calm, flashes: settings.flashes } };
    stage.current?.refresh();
  }, [state, timeline, settings, calm]);

  useEffect(() => subscribeReducedMotion(setReduced), []);

  useEffect(() => {
    let timer = 0;
    const rebuild = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setTimeline(liveTimeline(latest.current.state)), REBUILD_DELAY_MS);
    };
    rebuild();
    const off = [noteFxStore, samplerBanksStore, transportMixStore, trackMuteSoloStore, automationStore, modulationStore, tempoMapStore].map((store) => store.subscribe(rebuild));
    return () => {
      window.clearTimeout(timer);
      for (const stop of off) stop();
    };
  }, [state]);

  // The other screen if there is one, else full screen here.
  useEffect(() => {
    let opened: Window | null = null;
    let gone = false;
    void openOnSecondScreen().then((other) => {
      if (gone) return other?.close();
      opened = other;
      setView(other ?? window);
    });
    return () => {
      gone = true;
      opened?.close();
    };
  }, []);

  useEffect(() => {
    if (!view) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // With STAGE on the other screen, a dialog open in the app takes its own Escape.
      if (view !== window && e.view === window && document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      // Capture phase: keep it from the transport too (Escape = tape stop).
      e.stopPropagation();
      leave();
    };
    const windows = view === window ? [window] : [window, view];
    for (const w of windows) w.addEventListener('keydown', onKey, true);
    // The browser takes Escape for itself in full screen: leaving that leaves STAGE.
    const page = view.document;
    const onFullscreen = (): void => {
      if (!page.fullscreenElement) leave();
    };
    const element = page.documentElement;
    page.addEventListener('fullscreenchange', onFullscreen);
    let left = false;
    const leaveFullscreen = (): void => {
      if (page.fullscreenElement) void page.exitFullscreen().catch(() => undefined);
    };
    // The browser may grant it after STAGE has been left again.
    if (view === window) element.requestFullscreen?.().then(() => left && leaveFullscreen(), () => undefined);
    else view.addEventListener('pagehide', leave);
    root.current?.focus();
    return () => {
      for (const w of windows) w.removeEventListener('keydown', onKey, true);
      page.removeEventListener('fullscreenchange', onFullscreen);
      view.removeEventListener('pagehide', leave);
      left = true;
      if (view === window) leaveFullscreen();
    };
  }, [view]);

  useEffect(() => {
    const [gpu, flat] = [gpuCanvas.current, flatCanvas.current];
    if (!view || !gpu || !flat) return;
    let ended = false;
    void stageFontReady().then(() => {
      if (ended) return;
      stage.current = startLiveStage({
        view, gpuCanvas: gpu, flatCanvas: flat,
        timeline: () => latest.current.timeline,
        look: () => latest.current.look,
        audioEngine: () => latest.current.state.audioEngine,
        onStatus: setStatus,
      });
    });
    return () => {
      ended = true;
      stage.current?.stop();
      stage.current = null;
    };
  }, [view]);

  const showControls = useCallback(() => {
    setControls(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(function hide() {
      // A mouse resting on a button is about to use it.
      if (matchMedia('(hover: hover)').matches && bar.current?.matches(':hover')) hideTimer.current = window.setTimeout(hide, HIDE_CONTROLS_MS);
      else setControls(false);
    }, HIDE_CONTROLS_MS);
  }, []);
  useEffect(() => {
    showControls();
    return () => window.clearTimeout(hideTimer.current);
  }, [showControls]);

  if (!view) return null;
  const notes = [
    statusText(status),
    settings.scene === 'words' && timeline.words.length === 0 ? 'No lyrics yet: give a sampler bank a TTS phrase and play it, and the words appear here as they are sung.' : null,
  ].filter((note) => note !== null);
  const canvasClass = 'absolute inset-0 w-full h-full';
  return (
    <>
      <Surface view={view}>
        <div
          ref={root} role="dialog" aria-modal={view === window} aria-label="STAGE" tabIndex={-1} data-testid="stage"
          className={`absolute inset-0 outline-none ${controls ? '' : 'cursor-none'}`}
          onPointerMove={showControls} onPointerDown={showControls} onFocusCapture={showControls} onKeyDown={showControls}
        >
          <canvas ref={gpuCanvas} className={canvasClass} style={{ visibility: 'hidden' }} aria-hidden="true" />
          <canvas ref={flatCanvas} className={canvasClass} style={{ visibility: 'hidden' }} aria-hidden="true" />
          <div
            ref={bar} data-testid="stage-controls"
            className={`absolute inset-x-0 bottom-0 p-4 flex flex-col items-center gap-3 bg-gradient-to-t from-black/80 to-transparent transition-opacity duration-300 ${controls ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
          >
            {notes.length > 0 && <div role="status" className="text-xs text-gray-300 text-center max-w-xl">{notes.map((note) => <p key={note}>{note}</p>)}</div>}
            <div className="flex flex-wrap justify-center gap-2">
              <button type="button" className={buttonClass(state.isPlaying)} onClick={() => void state.handlePlayToggle()}>{state.isPlaying ? 'STOP' : 'PLAY'}</button>
              {STAGE_SCENES.map(({ id, label }) => (
                <button key={id} type="button" className={buttonClass(settings.scene === id)} aria-pressed={settings.scene === id} onClick={() => stageSettings.update({ scene: id })}>{label}</button>
              ))}
              <button
                type="button" className={buttonClass(calm)} aria-pressed={calm}
                title="No flashes, no camera, slow fades"
                onClick={() => stageSettings.update({ motion: calm ? 'full' : 'calm' })}
              >CALM</button>
              <button
                type="button" className={buttonClass(settings.flashes && !calm)} aria-pressed={settings.flashes && !calm} aria-disabled={calm}
                title={calm ? 'CALM has no flashes' : 'Flash on the strongest hits, three a second at most'}
                onClick={() => !calm && stageSettings.update({ flashes: !settings.flashes })}
              >FLASHES</button>
              <button type="button" className={buttonClass(false)} onClick={() => stageStore.set('export')}>EXPORT VIDEO</button>
              <button type="button" className={buttonClass(false)} onClick={leave} title="Leave STAGE (Esc)">EXIT</button>
            </div>
          </div>
        </div>
      </Surface>
      {view !== window && (
        <OverlayPortal>
          <button type="button" className={`fixed bottom-16 right-4 z-toast ${buttonClass(true)}`} onClick={leave} title="Leave STAGE (Esc)">STAGE IS ON THE OTHER SCREEN — EXIT</button>
        </OverlayPortal>
      )}
    </>
  );
}
