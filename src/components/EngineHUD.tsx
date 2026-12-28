// Side-effecting HUD mount. Lightweight DOM overlay that polls engineTelemetry.
import { engineTelemetry, workletBaseName } from '../utils/engineTelemetry';
import { LATENCY_MODES, getStoredLatencyMode, setStoredLatencyMode, type LatencyMode } from '../utils/audioLatencyMode';
import {
  RENDER_SIZE_HINT_PREFS,
  SAMPLE_RATE_PREFS,
  getStoredRenderSizeHintPref,
  getStoredSampleRatePref,
  parseRenderSizeHintPref,
  setStoredRenderSizeHintPref,
  setStoredSampleRatePref,
  supportsRenderSizeHint,
  toAudioContextRenderSizeHint,
  type SampleRatePref,
} from '../utils/audioContextPolicy';
import { canReinitAudioEngine, reinitAudioEngineFromGesture } from '../hooks/audioEngine/audioEngineReinit';
import {
  applyAudioOutputSink,
  listAudioOutputDevices,
  requestAudioOutputPermission,
  setStoredAudioOutput,
  supportsSetSinkId,
} from '../utils/audioOutputDevice';
import { createHudInputSection } from './engineHudInput';
import { getOscillatorRegistry } from '../engines/backends/BackendRegistry';
import { BACKEND_LABELS } from '../engines/backends/OscillatorBackend';
import { getLastWebGpuProbe, restartWebGpuDevice } from '../engines/backends/webgpuProbe';
import {
  GPU_POWER_PREFERENCES,
  getStoredGpuPowerPreference,
  parseGpuPowerPreference,
  setStoredGpuPowerPreference,
} from '../webgpu/powerPreference';
import {
  GRAPHICS_QUALITIES,
  getGraphicsQuality,
  parseGraphicsQuality,
  setGraphicsQuality,
} from '../webgpu/graphicsQuality';
import { configuredCanvasSummary } from '../webgpu/configureCanvas';
import { transportSyncStore, syncStateLabel } from '../stores/transportSyncStore';
import { getWamHost } from '../audio/wam/WamHost';

const CONTAINER_ID = 'engine-hud-root';
if (typeof window !== 'undefined' && !document.getElementById(CONTAINER_ID)) {
  const container = document.createElement('div');
  container.id = CONTAINER_ID;

  // A11y: This is a developer-only diagnostic overlay (Ctrl+Shift+E to toggle).
  // Never announced to screen readers; not part of primary content.
  container.setAttribute('aria-hidden', 'true');
  container.setAttribute('role', 'region');
  container.setAttribute('aria-label', 'Engine diagnostics');
  container.setAttribute('data-nosnippet', 'true');
  // Inert is progressive enhancement (hides from a11y tree + input in supporting browsers)
  if ('inert' in container) {
    container.inert = true;
  }

  document.body.appendChild(container);

  const style = document.createElement('style');
  style.textContent = `
  #${CONTAINER_ID} { position: fixed; right: 12px; top: 12px; width: 380px; max-height: 70vh; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, 'Roboto Mono', 'Courier New', monospace; font-size:12px; background: rgba(0,0,0,0.65); color:#fff; padding:8px; border-radius:8px; z-index:99999; }
  #${CONTAINER_ID} .row { display:flex; align-items:center; gap:8px; padding:4px 0; border-bottom: 1px solid rgba(255,255,255,0.03); }
  #${CONTAINER_ID} .header { font-weight:700; margin-bottom:6px; }
  #${CONTAINER_ID} .subheader { font-size:11px; opacity:0.7; margin:6px 0 4px; text-transform:uppercase; letter-spacing:0.05em; }
  #${CONTAINER_ID} .badge { padding:2px 8px; border-radius:6px; font-weight:700; font-size:11px; }
  #${CONTAINER_ID} .backend-webgpu { background:#16a34a; }
  #${CONTAINER_ID} .backend-wasm { background:#0ea5e9; }
  #${CONTAINER_ID} .backend-js { background:#6b7280; }
  #${CONTAINER_ID} .backend-wav { background:#f59e0b; color:#000 }
  #${CONTAINER_ID} .backend-wam { background:#0ea5e9; }
  #${CONTAINER_ID} .backend-pyodide { background:#ca8a04; color:#000 }
  /* Web Audio Modules 2.0 slots — a different system to the \`wam\` oscillator
     backend above (ADR 0001), so it gets its own badge colour. */
  #${CONTAINER_ID} .backend-wam2 { background:#7c3aed; }
  #${CONTAINER_ID} .backend-open303 { background:#7c3aed }
  #${CONTAINER_ID} .cpu-ok { color:#86efac; }
  #${CONTAINER_ID} .cpu-warn { color:#fde047; }
  #${CONTAINER_ID} .cpu-hot { color:#f87171; }
  #${CONTAINER_ID} .hud-actions { display:flex; gap:8px; margin-top:8px; border-top:1px solid rgba(255,255,255,0.1); padding-top:8px; }
  #${CONTAINER_ID} button { background: rgba(255,255,255,0.1); border:1px solid rgba(255,255,255,0.2); color:#fff; padding:4px 8px; border-radius:4px; cursor:pointer; font-size:11px; }
  #${CONTAINER_ID} button:hover { background: rgba(255,255,255,0.2); }
  #${CONTAINER_ID} button:focus-visible, #${CONTAINER_ID} select:focus-visible { outline: 2px solid #0ea5e9; outline-offset: 2px; }
  #${CONTAINER_ID} button[disabled] { opacity:0.4; cursor:default; }
  #${CONTAINER_ID} .hud-wam-actions { display:flex; gap:4px; margin-left:8px; }
  #${CONTAINER_ID} .hud-wam-actions button { padding:2px 6px; font-size:10px; }
  `;
  document.head.appendChild(style);

  let visible = new URLSearchParams(location.search).get('hud') === '1';
  let audioOutputDevices: MediaDeviceInfo[] = [];
  let sinkListError: string | null = null;
  const inputSection = createHudInputSection(() => render());
  let reinitError: string | null = null;
  let gpuRestartPending = false;

  function cpuClass(pct: number): string {
    if (pct >= 80) return 'cpu-hot';
    if (pct >= 50) return 'cpu-warn';
    return 'cpu-ok';
  }

  function render() {
    if (!visible) {
      container.style.display = 'none';
      // Keep it inert while hidden so it stays out of the a11y tree / input.
      if ('inert' in container) { (container as HTMLElement & { inert: boolean }).inert = true; }
      container.setAttribute('aria-hidden', 'true');
      return;
    }
    container.style.display = 'block';
    // Clear inert while shown so the action buttons are operable (inert blocks clicks).
    if ('inert' in container) { (container as HTMLElement & { inert: boolean }).inert = false; }
    container.removeAttribute('aria-hidden');

    const data = engineTelemetry.snapshot();
    const runtime = engineTelemetry.getRuntimeSnapshot();
    const keys = Object.keys(data).sort();

    const budgetClass = cpuClass(runtime.masterBudgetPercent);
    const summary = `<div class="subheader">Audio thread</div>
      <div class="row"><div style="flex:1">Master budget</div><div class="${budgetClass}" style="min-width:72px;text-align:right">${runtime.masterBudgetPercent.toFixed(1)}%</div></div>
      <div class="row"><div style="flex:1">Underruns</div><div style="min-width:72px;text-align:right">${runtime.totalUnderruns}</div></div>
      <div class="row"><div style="flex:1">Sample rate (actual)</div><div style="min-width:72px;text-align:right">${runtime.sampleRate != null ? runtime.sampleRate + ' Hz' : '—'}</div></div>
      <div class="row"><div style="flex:1">Sample rate (requested)</div><div style="min-width:72px;text-align:right">${runtime.requestedSampleRate != null ? runtime.requestedSampleRate + ' Hz' : 'native'}</div></div>
      ${runtime.sampleRateFallback ? `<div class="row"><div style="flex:1">Rate fallback</div><div class="cpu-warn" style="min-width:72px;text-align:right;font-size:10px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${runtime.sampleRateFallback}">mismatch</div></div>` : ''}
      <div class="row"><div style="flex:1">Output sink</div><div style="min-width:72px;text-align:right;font-size:10px">${runtime.sinkLabel ?? (runtime.sinkId ? runtime.sinkId : 'default')}</div></div>
      <div class="row"><div style="flex:1">Base latency</div><div style="min-width:72px;text-align:right">${runtime.baseLatencyMs != null ? runtime.baseLatencyMs.toFixed(1) + ' ms' : '—'}</div></div>
      <div class="row"><div style="flex:1">Output latency</div><div style="min-width:72px;text-align:right">${runtime.outputLatencyMs != null ? runtime.outputLatencyMs.toFixed(1) + ' ms' : '—'}</div></div>
      <div class="row"><div style="flex:1">Latency hint (active)</div><div style="min-width:72px;text-align:right">${runtime.latencyHint ?? '—'}</div></div>
      <div class="row"><div style="flex:1">Step lookahead</div><div style="min-width:72px;text-align:right" title="base + output latency + main-thread margin, clamped">${runtime.stepLookaheadMs != null ? runtime.stepLookaheadMs.toFixed(1) + ' ms' : '—'}</div></div>
      <div class="row"><div style="flex:1">Render quantum</div><div style="min-width:72px;text-align:right" title="renderSizeHint requested: ${runtime.renderSizeHintRequested ?? 'default'}">${runtime.renderQuantumSize != null ? runtime.renderQuantumSize + ' fr' : '—'} (${runtime.renderSizeHintRequested ?? 'default'})</div></div>
      ${runtime.contextOptionFallback ? `<div class="row"><div style="flex:1">Option fallback</div><div class="cpu-warn" style="min-width:72px;text-align:right;font-size:10px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${runtime.contextOptionFallback}">dropped</div></div>` : ''}
      <div class="row"><div style="flex:1">Glitches</div><div style="min-width:72px;text-align:right">${runtime.glitches.length}</div></div>`;

    const storedMode = getStoredLatencyMode();
    const modeButtons = LATENCY_MODES.map((mode) => {
      const active = mode === storedMode;
      const style = active
        ? 'background:#0ea5e9;border-color:#0ea5e9;'
        : '';
      return `<button type="button" aria-label="${mode} latency mode" class="hud-latency-btn" data-mode="${mode}" style="${style}">${mode}</button>`;
    }).join('');
    const storedRate = getStoredSampleRatePref();
    const rateButtons = SAMPLE_RATE_PREFS.map((pref) => {
      const active = pref === storedRate;
      const style = active ? 'background:#0ea5e9;border-color:#0ea5e9;' : '';
      const label = pref === 'native' ? 'native' : pref === 44100 ? '44.1 kHz' : '48 kHz';
      return `<button type="button" aria-label="${label} sample rate" class="hud-rate-btn" data-rate="${pref}" style="${style}">${label}</button>`;
    }).join('');
    const requestedMatchesStored = storedRate === 'native'
      ? runtime.requestedSampleRate == null
      : runtime.requestedSampleRate === storedRate;
    const renderSizeSupported = supportsRenderSizeHint();
    const storedRenderSize = getStoredRenderSizeHintPref();
    const renderSizeButtons = RENDER_SIZE_HINT_PREFS.map((pref) => {
      const active = pref === storedRenderSize;
      const style = active ? 'background:#0ea5e9;border-color:#0ea5e9;' : '';
      return `<button type="button" aria-label="${pref} render size" class="hud-rsize-btn" data-rsize="${pref}" style="${style}">${pref}</button>`;
    }).join('');
    const storedRenderHint = renderSizeSupported ? toAudioContextRenderSizeHint(storedRenderSize) ?? null : null;
    const needsRestart =
      (runtime.latencyHint != null && storedMode !== runtime.latencyHint)
      || (runtime.sampleRate != null && !requestedMatchesStored)
      || (runtime.sampleRate != null && storedRenderHint !== runtime.renderSizeHintRequested);
    const restartNote = needsRestart
      ? `<button type="button" id="hud-apply-restart" aria-label="Apply and re-initialise the audio engine" style="margin-top:4px">${canReinitAudioEngine() ? 'Apply (re-init engine)' : 'Apply &amp; reload'}</button>`
      : '';
    // GPU power preference (#1345): takes effect on the next adapter request,
    // so applying it swaps the shared device (every GPU consumer rebuilds).
    const storedGpuPower = getStoredGpuPowerPreference();
    const activeGpuPower = getLastWebGpuProbe()?.powerPreference ?? null;
    const gpuPowerButtons = GPU_POWER_PREFERENCES.map((pref) => {
      const active = pref === storedGpuPower;
      const style = active ? 'background:#0ea5e9;border-color:#0ea5e9;' : '';
      return `<button type="button" aria-label="${pref} GPU power preference" class="hud-gpu-power-btn" data-gpu-power="${pref}" style="${style}">${pref}</button>`;
    }).join('');
    const gpuPowerApply = activeGpuPower != null && activeGpuPower !== storedGpuPower
      ? `<button type="button" id="hud-gpu-apply" aria-label="Apply GPU power preference and restart the GPU device" style="margin-top:4px" ${gpuRestartPending ? 'disabled' : ''}>Apply (restart GPU device)</button>`
      : '';
    // Graphics quality (#1795): every canvas redraws at once, nothing to apply.
    const graphicsQuality = getGraphicsQuality();
    const graphicsQualityButtons = GRAPHICS_QUALITIES.map((quality) => {
      const active = quality === graphicsQuality;
      const style = active ? 'background:#0ea5e9;border-color:#0ea5e9;' : '';
      return `<button type="button" aria-label="${quality} graphics quality" aria-pressed="${active}" class="hud-gfx-quality-btn" data-gfx-quality="${quality}" style="${style}">${quality}</button>`;
    }).join('');
    const latencySection = `<div class="subheader">Latency mode</div>
      <div class="row" style="gap:4px">${modeButtons}</div>
      <div class="subheader">Sample rate</div>
      <div class="row" style="gap:4px">${rateButtons}</div>${renderSizeSupported ? `
      <div class="subheader">Render size hint</div>
      <div class="row" style="gap:4px">${renderSizeButtons}</div>` : ''}${reinitError ? `
      <div style="font-size:10px;color:#f87171">${reinitError.replace(/</g, '&lt;')}</div>` : ''}${restartNote}
      <div class="subheader">GPU power</div>
      <div class="row" style="gap:4px">${gpuPowerButtons}</div>${gpuPowerApply}
      <div class="subheader">Graphics quality</div>
      <div class="row" style="gap:4px">${graphicsQualityButtons}</div>`;

    const sinkSection = supportsSetSinkId()
      ? `<div class="subheader">Audio output</div>
      <div class="row" style="gap:4px;flex-wrap:wrap">
        <button type="button" id="hud-sink-grant" aria-label="List audio output devices">List outputs</button>
        <select id="hud-sink-select" aria-label="Audio output device" style="flex:1;min-width:140px;background:#111;color:#fff;border:1px solid rgba(255,255,255,0.2);font-size:11px">
          <option value="">Default device</option>
          ${audioOutputDevices.map((d) => `<option value="${d.deviceId.replace(/"/g, '&quot;')}">${(d.label || d.deviceId).replace(/</g, '&lt;')}</option>`).join('')}
        </select>
      </div>
      ${sinkListError ? `<div style="font-size:10px;color:#f87171">${sinkListError.replace(/</g, '&lt;')}</div>` : ''}`
      : '';

    const probe = getLastWebGpuProbe();
    const probeSnap = runtime.webgpuProbe;
    const probeTitle = probeSnap
      ? JSON.stringify(probeSnap).replace(/"/g, '&quot;')
      : '';
    const gpuSessionSection = (() => {
      if (!probeSnap && !probe) {
        return `<div class="subheader">WebGPU session</div>
      <div class="row"><div style="flex:1">Probe</div><div style="min-width:72px;text-align:right">—</div></div>`;
      }
      const snap = probeSnap ?? {
        ok: probe!.ok,
        reason: probe!.reason,
        browser: probe!.browser,
        adapter: probe!.adapter,
        ts: probe!.ts,
      };
      const health = runtime.webgpuDevice;
      const healthRows = health
        ? `
      <div class="row" title="${(health.lastLoss ? `${health.lastLoss.reason}: ${health.lastLoss.message}` : 'no loss this session').replace(/"/g, '&quot;')}"><div style="flex:1">Device losses</div><div class="${health.losses > 0 ? 'cpu-warn' : ''}" style="min-width:72px;text-align:right">${health.losses} (${health.recoveries} recovered)</div></div>
      <div class="row" title="${(health.lastError ? `${health.lastError.type}: ${health.lastError.message}` : 'none').replace(/"/g, '&quot;')}"><div style="flex:1">Uncaptured errors</div><div class="${health.uncapturedErrors > 0 ? 'cpu-hot' : ''}" style="min-width:72px;text-align:right">${health.uncapturedErrors}</div></div>`
        : '';
      if (snap.ok) {
        const desc = snap.adapter?.description || snap.adapter?.vendor || 'adapter';
        const info = snap.deviceInfo;
        const canvasRows = [...configuredCanvasSummary()].map(([label, count]) => `
      <div class="row hud-canvas-config"><div style="flex:1">Canvas ×${count}</div><div style="min-width:72px;text-align:right;font-size:10px">${label}</div></div>`).join('');
        return `<div class="subheader">WebGPU session</div>
      <div class="row" title="${probeTitle}"><div style="flex:1">Status</div><div class="cpu-ok" style="min-width:72px;text-align:right">device-ready</div></div>
      <div class="row"><div style="flex:1">Adapter</div><div style="min-width:72px;text-align:right;font-size:10px">${desc}</div></div>
      <div class="row"><div style="flex:1">Power</div><div style="min-width:72px;text-align:right;font-size:10px">${snap.powerPreference ?? '—'}</div></div>${canvasRows}
      <div class="row" title="${(info?.features ?? []).join(', ')}"><div style="flex:1">Device</div><div style="min-width:72px;text-align:right;font-size:10px">${info?.label ?? '—'} #${snap.generation ?? 1}</div></div>
      <div class="row"><div style="flex:1">timestamp-query</div><div style="min-width:72px;text-align:right">${info?.timestampQuery ? 'yes' : 'no'}</div></div>${healthRows}`;
      }
      const reason = (snap.reason ?? 'WebGPU unavailable').replace(/</g, '&lt;').replace(/"/g, '&quot;');
      const browser = snap.browser?.engineHint ?? 'unknown';
      return `<div class="subheader">WebGPU session</div>
      <div class="row" title="${probeTitle}"><div style="flex:1">Status</div><div class="cpu-hot" style="min-width:120px;text-align:right">WebGPU unavailable</div></div>
      <div class="row" title="${reason}"><div style="flex:1">Reason</div><div class="cpu-hot" style="min-width:72px;text-align:right;font-size:10px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${reason}</div></div>
      <div class="row"><div style="flex:1">Browser</div><div style="min-width:72px;text-align:right;font-size:10px">${browser}</div></div>${healthRows}`;
    })();

    const ts = runtime.transportSync;
    const syncSection = ts ? `<div class="subheader">Transport sync</div>
      <div class="row"><div style="flex:1">Mode</div><div style="min-width:72px;text-align:right">${ts.mode}</div></div>
      <div class="row"><div style="flex:1">State</div><div style="min-width:72px;text-align:right">${syncStateLabel(ts.state)}</div></div>
      <div class="row"><div style="flex:1">Device</div><div style="min-width:72px;text-align:right;font-size:10px">${ts.deviceName ?? '—'}</div></div>
      <div class="row"><div style="flex:1">Measured BPM</div><div style="min-width:72px;text-align:right">${ts.measuredBpm != null ? ts.measuredBpm.toFixed(1) : '—'}</div></div>
      <div class="row"><div style="flex:1">Phase err</div><div style="min-width:72px;text-align:right">${ts.phaseErrorMs.toFixed(1)} ms</div></div>
      <div class="row"><div style="flex:1">Jitter p95</div><div style="min-width:72px;text-align:right">${ts.jitterMs.toFixed(1)} ms</div></div>
      <div class="row"><div style="flex:1">Dropouts</div><div style="min-width:72px;text-align:right">${ts.droppedClocks}</div></div>
      <div class="hud-actions" style="margin-top:4px;border-top:none;padding-top:0"><button type="button" id="hud-resync-btn" aria-label="Resync transport clock">Resync</button></div>` : '';

    const offlineOs = runtime.offlineRenderOversample != null ? `${runtime.offlineRenderOversample}×` : '—';
    const offlineThreads = runtime.offlineRenderThreadCount != null ? String(runtime.offlineRenderThreadCount) : '—';
    const offlineLat = runtime.offlineRenderLatencyMs != null ? `${runtime.offlineRenderLatencyMs.toFixed(1)} ms` : '—';
    const gpuLat = runtime.gpuRenderLatencyMs != null ? `${runtime.gpuRenderLatencyMs.toFixed(1)} ms` : '—';
    const gpuBackend =
      runtime.gpuUsedGpu === true
        ? 'webgpu'
        : runtime.gpuUsedGpu === false
          ? 'cpu-fb'
          : '—';
    const gpuFb =
      runtime.gpuFallbackReason != null
        ? runtime.gpuFallbackReason.slice(0, 42)
        : '—';
    const gpuAvail =
      runtime.gpuAvailable === true ? 'yes' : runtime.gpuAvailable === false ? 'no' : '—';
    const hfReq = runtime.highFidRequested ?? '—';
    const hfActive = runtime.highFidActiveEngine ?? '—';
    const hfSelFb =
      runtime.highFidFallbackReason != null
        ? runtime.highFidFallbackReason.slice(0, 42)
        : '—';
    // Phase-L1 — which realtime 303 path is actually audible.
    const liveHfActive = runtime.liveHighFidActive === true;
    const liveHfBadge = liveHfActive
        ? 'LIVE HIFID'
        : runtime.liveHighFidActive === false
          ? 'stock (degraded)'
          : '—';
    const liveHfClass = liveHfActive ? 'cpu-ok' : runtime.liveHighFidActive === false ? 'cpu-hot' : '';
    const liveHfCpu =
        runtime.liveHighFidCpuPercent != null ? `${runtime.liveHighFidCpuPercent.toFixed(0)}%` : '—';
    const liveHfOs = runtime.liveHighFidOversample != null ? `${runtime.liveHighFidOversample}×` : '—';
    const liveHfReason = runtime.liveHighFidFallbackReason ?? '';
    // Phase-L2 — live A/B: one CPU row per side, the gate only ever trips B.
    const pct = (v: number | null) => (v != null ? `${v.toFixed(0)}%` : '—');
    const abMix = runtime.liveAbMix != null ? `${Math.round(runtime.liveAbMix * 100)}% B` : '—';
    const abRows = runtime.liveAbEngaged !== true ? '' : `
      <div class="row" title="Live A/B blend: 0% = stock Open303 (A), 100% = live high-fid (B)"><div style="flex:1">A/B blend</div><div style="min-width:72px;text-align:right">${abMix}</div></div>
      <div class="row"><div style="flex:1">A stock CPU</div><div style="min-width:72px;text-align:right">${pct(runtime.liveAbStockCpuPercent)}</div></div>
      <div class="row"><div style="flex:1">B hifi CPU</div><div style="min-width:72px;text-align:right">${pct(runtime.liveAbHighFidCpuPercent)}</div></div>`;
    const liveSection = runtime.liveHighFidActive == null ? '' : `<div class="subheader">Live 303 path</div>
      <div class="row" title="${liveHfReason}"><div style="flex:1">Audible</div><div class="${liveHfClass}" style="min-width:96px;text-align:right;font-size:10px">${liveHfBadge}</div></div>
      <div class="row"><div style="flex:1">HiFi CPU</div><div style="min-width:72px;text-align:right">${liveHfCpu} @ ${liveHfOs}</div></div>${abRows}
      ${liveHfReason ? `<div class="row" title="${liveHfReason}"><div style="flex:1">Fallback</div><div class="cpu-hot" style="min-width:72px;text-align:right;font-size:10px;max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${liveHfReason}</div></div>` : ''}`;

    // One shared hyphon_native heap for 303 + Prophecy + live high-fid.
    const heap = runtime.hyphonNativeHeap;
    const heapMb = (pages: number) => `${Math.round((pages * 65536) / 1048576)} MB`;
    const heapSection = heap == null ? '' : `<div class="subheader">Voice WASM heap</div>
      <div class="row" title="hyphon_native link profile: pthread (shared memory, crossOriginIsolated) or single-threaded (WebKit / no COOP+COEP / forceSingleThreaded)"><div style="flex:1">Build</div><div style="min-width:72px;text-align:right">${heap.threading === 'st' ? 'single-threaded' : heap.threading}</div></div>
      <div class="row" title="hyphon_native memories in this audio session (expected 1)"><div style="flex:1">Heaps</div><div class="${heap.heapCount === 1 ? 'cpu-ok' : 'cpu-hot'}" style="min-width:72px;text-align:right">${heap.heapCount}</div></div>
      <div class="row"><div style="flex:1">Initial</div><div style="min-width:72px;text-align:right">${heap.initialPages} pg (${heapMb(heap.initialPages)})</div></div>
      <div class="row"><div style="flex:1">Current</div><div style="min-width:72px;text-align:right">${heapMb(heap.currentPages)} · ${heap.growEvents} grow</div></div>
      <div class="row"><div style="flex:1">Voices</div><div style="min-width:72px;text-align:right">${heap.voices}</div></div>`;

    const offlineSection = `<div class="subheader">Offline 303</div>
      <div class="row"><div style="flex:1">Oversample</div><div style="min-width:72px;text-align:right">${offlineOs}</div></div>
      <div class="row"><div style="flex:1">Threads</div><div style="min-width:72px;text-align:right">${offlineThreads}</div></div>
      <div class="row"><div style="flex:1">Last render</div><div style="min-width:72px;text-align:right">${offlineLat}</div></div>
      <div class="row"><div style="flex:1">WebGPU</div><div style="min-width:72px;text-align:right">${gpuAvail}</div></div>
      <div class="row"><div style="flex:1">HiFi select</div><div style="min-width:72px;text-align:right;font-size:10px" title="${runtime.highFidRequested ?? ''}">${hfReq}</div></div>
      <div class="row"><div style="flex:1">HiFi active</div><div style="min-width:72px;text-align:right;font-size:10px">${hfActive}</div></div>
      <div class="row" title="${runtime.highFidFallbackReason ?? ''}"><div style="flex:1">HiFi fallback</div><div style="min-width:72px;text-align:right;font-size:10px">${hfSelFb}</div></div>
      <div class="row"><div style="flex:1">GPU 303</div><div style="min-width:72px;text-align:right">${gpuBackend} ${gpuLat}</div></div>
      <div class="row" title="${runtime.gpuFallbackReason ?? ''}"><div style="flex:1">GPU fallback</div><div style="min-width:72px;text-align:right;font-size:10px">${gpuFb}</div></div>`;

    // Oscillator backend chain (#1034): shows every backend in preference order,
    // which one is active, and why the higher-preference ones were skipped.
    const registry = getOscillatorRegistry();
    const resolution = registry?.getLastResolution() ?? null;
    const backendSection = (() => {
      if (!resolution) return '';
      const attemptRows = resolution.attempts.map((a) => {
        const active = a.id === resolution.active;
        const state = active ? 'ACTIVE' : a.reason ?? (a.ready ? 'ready' : 'not ready');
        const color = active ? '#86efac' : a.reason ? '#f87171' : '#9ca3af';
        return `<div class="row" title="${a.reason ?? ''}">
          <div class="badge backend-${a.id}" title="${BACKEND_LABELS[a.id] ?? a.id}">${BACKEND_LABELS[a.id] ?? a.id}</div>
          <div style="flex:1"></div>
          <div style="color:${color};font-size:10px;text-align:right;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${state}</div>
        </div>`;
      }).join('');
      const header = resolution.degraded
        ? `<div style="font-size:11px;color:#fde047" title="${resolution.reason ?? ''}">fallback: ${resolution.requested} → ${resolution.active}</div>`
        : `<div style="font-size:11px;opacity:0.7">preferred backend active (${resolution.active})</div>`;
      return `<div class="subheader">Oscillator backends</div>${header}${attemptRows}`;
    })();

    const workletNames = ['clock', 'open303', 'macro', 'rubberband', 'vocoder'];
    const workletRows = workletNames.map((name) => {
      // Pooled kinds (rubberband, open303, macro) report one key per node.
      const nodes = Object.entries(runtime.worklets).filter(([key]) => workletBaseName(key) === name);
      const cpuSum = nodes.reduce((acc, [, n]) => acc + n.cpuPercent, 0);
      const w = nodes.length > 0;
      const cpu = w ? cpuSum.toFixed(1) : '—';
      const und = w ? String(nodes.reduce((acc, [, n]) => acc + n.underruns, 0)) : '—';
      const cls = w ? cpuClass(cpuSum) : '';
      const label = nodes.length > 1 ? `${name} ×${nodes.length}` : name;
      return `<div class="row"><div style="flex:1">${label}</div><div class="${cls}" style="min-width:56px;text-align:right">${cpu}%</div><div style="width:48px;text-align:right" title="underruns">${und}</div></div>`;
    }).join('');

    const rows = keys.map(k => {
      const v = data[k];
      const backend = v?.resolution?.backend || 'unknown';
      const p50 = v?.p50 != null ? v.p50.toFixed(1) : '-';
      const p95 = v?.p95 != null ? v.p95.toFixed(1) : '-';
      const err = v?.errors?.count ? `${v.errors.count} err` : '';
      const wCpu = v?.worklet?.cpuPercent != null ? `${v.worklet.cpuPercent.toFixed(0)}%` : '';
      return `<div class="row"><div class="badge backend-${backend}">${backend}</div><div style="flex:1">${k}</div><div style="min-width:48px;text-align:right">${wCpu}</div><div style="min-width:72px;text-align:right">${p50}/${p95} ms</div><div style="width:48px;text-align:right">${err}</div></div>`;
    }).join('');

    const degradeNote = runtime.degradations.length
      ? `<div class="subheader">Degradations</div><div style="font-size:11px;opacity:0.85">${runtime.degradations.slice(-3).map(d => `${d.step}: ${d.active ? 'ON' : 'off'}`).join(' · ')}</div>`
      : '';

    const wamRows = (runtime.wam2Slots ?? []).map((slot) => {
      const cls = slot.status === 'ready' ? 'cpu-ok' : slot.status === 'bypassed' ? 'cpu-warn' : 'cpu-hot';
      const err = slot.lastError ? ` title="${slot.lastError.replace(/"/g, '&quot;')}"` : '';
      const freeze = slot.offline === 'native'
        ? '<span title="Renders natively in an OfflineAudioContext" style="opacity:0.7">freeze ok</span>'
        : '<span title="Cannot be rendered in an OfflineAudioContext — track freeze is unavailable for this slot" style="color:#fbbf24">no freeze</span>';
      const mounted = slot.status === 'ready' || slot.status === 'bypassed';
      const bypassLabel = slot.status === 'bypassed' ? 'Unbypass' : 'Bypass';
      const controls = `<button type="button" aria-label="${bypassLabel} slot ${slot.slotId}" class="hud-wam-bypass" data-slot="${slot.slotId}" ${mounted ? '' : 'disabled'}>${bypassLabel}</button><button type="button" aria-label="Restart slot ${slot.slotId}" class="hud-wam-restart" data-slot="${slot.slotId}">Restart</button><button type="button" aria-label="Edit slot ${slot.slotId}" class="hud-wam-edit" data-slot="${slot.slotId}" ${mounted ? '' : 'disabled'}>Edit</button>`;
      return `<div class="row"${err}><div class="badge backend-wam2">wam2</div><div style="flex:1">${slot.slotId}<div style="font-size:10px;opacity:0.7">${slot.packageId}@${slot.version} · ${slot.origin} · ${freeze}</div></div><div class="${cls}" style="min-width:72px;text-align:right">${slot.status}</div><div style="width:48px;text-align:right" title="${slot.cpuPercent == null ? 'no per-slot meter (plugin exposes none)' : 'plugin-reported DSP load'}">${slot.cpuPercent == null ? '—' : `${slot.cpuPercent.toFixed(0)}%`}</div><div style="width:56px;text-align:right">${slot.latencyMs.toFixed(1)}ms</div><div class="hud-wam-actions">${controls}</div></div>`;
    }).join('');
    const coop = runtime.wam2Constraints
      ? `<div class="row"><div style="flex:1">COOP isolated</div><div style="min-width:72px;text-align:right">${runtime.wam2Constraints.crossOriginIsolated ? 'yes' : 'no'}</div></div>
         <div class="row"><div style="flex:1">Worklet / Worker</div><div style="min-width:72px;text-align:right">${runtime.wam2Constraints.audioWorklet ? 'AW' : '—'} / ${runtime.wam2Constraints.worker ? 'W' : '—'}</div></div>
         <div class="row"><div style="flex:1">BASE_URL</div><div style="min-width:72px;text-align:right;font-size:10px">${runtime.wam2Constraints.baseUrl}</div></div>`
      : '';
    const wamSection = `<div class="subheader">WAM2 slots</div>${wamRows || '<div class="row"><div style="flex:1;opacity:0.7">none mounted</div></div>'}${coop}`;

    container.innerHTML = `<div class="header">Engine HUD</div>${summary}${syncSection}${latencySection}${sinkSection}${inputSection.html()}${gpuSessionSection}${liveSection}${heapSection}${offlineSection}${backendSection}<div class="subheader">Worklets</div>${workletRows}${degradeNote}${wamSection}<div class="subheader">Subsystems</div>${rows}<div class="hud-actions"><button type="button" id="hud-export-btn" aria-label="Download engine telemetry report">Download Report</button><button type="button" id="hud-copy-btn" aria-label="Copy engine telemetry to clipboard">Copy JSON</button></div>`;
  }

  // Event delegation: render() replaces innerHTML every 500ms, so per-render
  // listeners would be discarded. Bind once on the persistent container instead.
  container.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (inputSection.onClick(target)) return;
    if (target.classList.contains('hud-wam-edit')) {
      const slotId = target.getAttribute('data-slot');
      const host = getWamHost();
      if (!slotId || !host) return;
      // The descriptor-driven editor (ADR 0001); lazy so the HUD stays small.
      void import('./openWam2Editor').then(({ openWam2Editor }) => openWam2Editor(host, slotId));
      return;
    }
    if (target.classList.contains('hud-wam-bypass') || target.classList.contains('hud-wam-restart')) {
      const slotId = target.getAttribute('data-slot');
      const host = getWamHost();
      if (!slotId || !host) return;
      if (target.classList.contains('hud-wam-bypass')) {
        // Read current state from the host rather than the rendered label: the
        // HUD re-renders on a timer and could be up to one tick stale.
        host.setBypass(slotId, host.getSlotStatus(slotId) !== 'bypassed');
        render();
      } else {
        target.setAttribute('disabled', 'true');
        void host.restartSlot(slotId).finally(render);
      }
      return;
    }
    if (target.id === 'hud-export-btn') {
      engineTelemetry.exportReport();
    } else if (target.id === 'hud-resync-btn') {
      transportSyncStore.resync();
      render();
    } else if (target.classList.contains('hud-latency-btn')) {
      const mode = target.getAttribute('data-mode') as LatencyMode | null;
      if (mode) {
        setStoredLatencyMode(mode);
        render();
      }
    } else if (target.classList.contains('hud-rate-btn')) {
      const raw = target.getAttribute('data-rate');
      const pref: SampleRatePref | null = raw === 'native' ? 'native' : raw === '44100' ? 44100 : raw === '48000' ? 48000 : null;
      if (pref) {
        setStoredSampleRatePref(pref);
        render();
      }
    } else if (target.classList.contains('hud-gpu-power-btn')) {
      const pref = parseGpuPowerPreference(target.getAttribute('data-gpu-power'));
      if (pref) {
        setStoredGpuPowerPreference(pref);
        render();
      }
    } else if (target.classList.contains('hud-gfx-quality-btn')) {
      const quality = parseGraphicsQuality(target.getAttribute('data-gfx-quality'));
      if (quality) {
        setGraphicsQuality(quality);
        render();
      }
    } else if (target.id === 'hud-gpu-apply') {
      gpuRestartPending = true;
      render();
      void restartWebGpuDevice('GPU power preference changed').finally(() => {
        gpuRestartPending = false;
        render();
      });
    } else if (target.classList.contains('hud-rsize-btn')) {
      const pref = parseRenderSizeHintPref(target.getAttribute('data-rsize'));
      if (pref) {
        setStoredRenderSizeHintPref(pref);
        render();
      }
    } else if (target.id === 'hud-apply-restart') {
      if (!canReinitAudioEngine()) {
        location.reload();
        return;
      }
      // Synchronous call from the click: the new context is built and
      // resumed inside this gesture, before any await (see audioEngineReinit).
      target.setAttribute('disabled', 'true');
      reinitError = null;
      reinitAudioEngineFromGesture()
        .catch((err: unknown) => {
          reinitError = err instanceof Error ? err.message : 'Audio engine re-init failed';
        })
        .finally(render);
    } else if (target.id === 'hud-sink-grant') {
      void (async () => {
        try {
          await requestAudioOutputPermission();
          audioOutputDevices = await listAudioOutputDevices();
          sinkListError = null;
        } catch (err) {
          sinkListError = err instanceof Error ? err.message : 'Could not list audio outputs';
        }
        render();
      })();
    } else if (target.id === 'hud-copy-btn') {
      const json = engineTelemetry.generateReportJSON();
      if (navigator.clipboard?.writeText) {
        const orig = target.textContent;
        navigator.clipboard.writeText(json).then(() => {
          target.textContent = 'Copied!';
          setTimeout(() => { target.textContent = orig; }, 1500);
        }).catch(() => { /* clipboard denied; no-op */ });
      }
    }
  });

  container.addEventListener('change', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && inputSection.onChange(target)) return;
    if (!target || target.id !== 'hud-sink-select') return;
    const select = target as HTMLSelectElement;
    const deviceId = select.value;
    const device = audioOutputDevices.find((d) => d.deviceId === deviceId);
    setStoredAudioOutput(device ? { groupId: device.groupId, label: device.label, deviceId: device.deviceId } : null);
    const ctx = (window as Window & { audioContext?: AudioContext }).audioContext;
    if (ctx) {
      void applyAudioOutputSink(ctx, deviceId).then((sink) => {
        if (sink) engineTelemetry.recordAudioOutputSink(sink);
        render();
      });
    }
  });

  render();
  setInterval(() => {
    // A number being typed would be thrown away with the old markup.
    const active = document.activeElement;
    if (active instanceof HTMLInputElement && container.contains(active)) return;
    render();
  }, 500);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
      visible = !visible;
      render();
    }
  });

  // Cleanup not necessary for dev overlay; keep mounted for session lifetime.
}
