import { log } from '@/utils/log';
import type { MutableRefObject } from 'react';
import { WebGpuOscillator } from '../../engines/WebGpuOscillator';
import { WasmOscillator } from '../../engines/WasmOscillator';
import { RustOscillator } from '../../engines/RustOscillator';
import { WamFilter, setWamFilter } from '../../engines/WamFilter';
import { WamDistortion, setWamDistortion } from '../../engines/WamDistortion';
import { RustFilter, setRustFilter } from '../../engines/RustFilter';
import { RustDistortion, setRustDistortion } from '../../engines/RustDistortion';
import { DwgsDistortion, setDwgsDistortion } from '../../engines/DwgsDistortion';
import { CppFilter, setCppFilter } from '../../engines/CppFilter';
import { CppDistortion, setCppDistortion } from '../../engines/CppDistortion';
import { DwgsFilter, setDwgsFilter } from '../../engines/DwgsFilter';
import { WebGpuFilter } from '../../engines/WebGpuFilter';
import { WebGpuDistortion } from '../../engines/WebGpuDistortion';
import { getGpuDistortion, getPyodideDistortion, setGpuDistortion, setPyodideDistortion } from '../../engines/distortionStages';
import { getGpuFilter, getPyodideFilter, setGpuFilter, setPyodideFilter } from '../../engines/filterStages';
import { PyodideFilter } from '../../engines/PyodideFilter';
import { PyodideDistortion } from '../../engines/PyodideDistortion';
import { CppOscillator } from '../../engines/CppOscillator';
import { DwgsOscillator } from '../../engines/DwgsOscillator';
import { BackendRegistry, setOscillatorRegistry } from '../../engines/backends/BackendRegistry';
import {
    CppWorkletBackend,
    DwgsWorkletBackend,
    JsOscillatorBackend,
    PyodideBackend,
    RustWorkletBackend,
    WamWasmBackend,
    WavPcmBackend,
    WebGpuBackend,
} from '../../engines/backends/adapters';
import { Open303Manager } from '../../engines/Open303Manager';
import { ProphecyManager } from '../../engines/ProphecyManager';
import { MacroManager } from '../../engines/MacroManager';
import { DrumKitEngine } from '../../engines/DrumKitEngine';
import { isDrumSound } from '../../engines/DrumKitCharacter';
import { SingingVoiceManager } from '../../engines/SingingVoiceManager';
import { VoiceManager } from '../../engines/VoiceManager';
import { MultisampleGenerator } from '../../engines/MultisampleGenerator';
import { DEFAULT_DRUM_KIT } from '../../constants';
import { PhonemeBufferPool } from '../../services/PhonemeBufferPool';
import { loadLiveVowelLibrary } from '../../services/vowelLibraryService';
import { engineTelemetry, isAppleWebKit, logEngineFallback } from '../../utils/engineTelemetry';
import { loadingProgressStore } from '../../stores/loadingProgressStore';
import { startGlitchMonitor, stopGlitchMonitor } from '../../utils/workletPerfBridge';
import { buildClassicElectribeGraph } from '../../audio/graph';
import { findEngineVoice } from '../../audio/graph/engineVoices';
import { audioClips } from '../../audio/audioTracks/audioClips';
import {
    PatchController,
    buildPreset,
    getActivePatchController,
    setActivePatchController,
} from '../../audio/graph';
import { WamHost, setWamHost } from '../../audio/wam';
import { MixerHost, liveStripProvider, setMixerHost } from '../../audio/mixer/MixerHost';
import {
    createMasterLoudnessStage,
    getMasterLoudnessStage,
    setMasterLoudnessStage,
} from '../../audio/loudness';
import { createMasterPcf, createPcfLaneWatcher, getMasterPcf, setMasterPcf } from '../../audio/pcf/masterPcf';
import {
    createMasterPcfProvider,
    createPcfNodeProvider,
    disposeLivePcfInserts,
    pcfLaneFanout,
} from '../../audio/pcf/pcfInsert';
import { createOpenrbLowpassProvider } from '../../audio/openrb/openrbLowpassHost';
import { automationStore } from '../../stores/automationStore';
import type { TrackAnalysers } from '../../types';
import { getStoredLatencyMode, type LatencyMode } from '../../utils/audioLatencyMode';
import { applyAudioOutputSink } from '../../utils/audioOutputDevice';
import type { AudioContextCreation } from './audioContextFactory';
import { audioRuntime, ensureRunning } from '../../audio/runtime/AudioRuntime';
import {
    createNoiseBuffer,
    initializeHarmonizer,
    initializeSustainProcessor,
    loadWavBuffer,
} from './initialization';

type AudioWindow = Window & typeof globalThis & {
    audioContext?: AudioContext;
};

export interface EngineLifecycleRefs {
    analyserNodeRef: MutableRefObject<AnalyserNode | null>;
    trackAnalysersRef: MutableRefObject<TrackAnalysers>;
    synthABusRef: MutableRefObject<GainNode | null>;
    synthBBusRef: MutableRefObject<GainNode | null>;
    samplerBusRef: MutableRefObject<GainNode | null>;
    samplerStripRef: MutableRefObject<AudioNode | null>;
    masterGainRef: MutableRefObject<GainNode | null>;
    masterPannerRef: MutableRefObject<StereoPannerNode | null>;
    masterSaturationRef: MutableRefObject<WaveShaperNode | null>;
    masterCompressorRef: MutableRefObject<DynamicsCompressorNode | null>;
    sidechainGainRef: MutableRefObject<BiquadFilterNode | null>;
    bassSidechainEQBusRef: MutableRefObject<BiquadFilterNode | null>;
    sidechainBusRef: MutableRefObject<GainNode | null>;
    reverbNodesRef: MutableRefObject<Record<string, ConvolverNode>>;
    reverbNodeRef: MutableRefObject<ConvolverNode | null>;
    reverbTypeRef: MutableRefObject<'room' | 'plate' | 'hall'>;
    delayNodeRef: MutableRefObject<DelayNode | null>;
    delayFeedbackRef: MutableRefObject<GainNode | null>;
    gpuEngineRef: MutableRefObject<WebGpuOscillator | null>;
    wasmEngineRef: MutableRefObject<WasmOscillator | null>;
    open303ManagerRef: MutableRefObject<Open303Manager | null>;
    prophecyManagerRef: MutableRefObject<ProphecyManager | null>;
    macroManagerRef: MutableRefObject<MacroManager | null>;
    drumKitEngineRef: MutableRefObject<DrumKitEngine | null>;
    voiceManagerARef: MutableRefObject<VoiceManager | null>;
    voiceManagerBRef: MutableRefObject<VoiceManager | null>;
    sustainNodeRef: MutableRefObject<AudioWorkletNode | null>;
    singingVoiceManagerRef: MutableRefObject<SingingVoiceManager | null>;
    choirLeftGainRef: MutableRefObject<GainNode | null>;
    choirRightGainRef: MutableRefObject<GainNode | null>;
    choirLeftPannerRef: MutableRefObject<StereoPannerNode | null>;
    choirRightPannerRef: MutableRefObject<StereoPannerNode | null>;
    phonemeBufferPoolRef: MutableRefObject<PhonemeBufferPool | null>;
    harmonizerRef: MutableRefObject<import('../../engines/Harmonizer').Harmonizer | null>;
    noiseBufferRef: MutableRefObject<AudioBuffer | null>;
    multisampleGeneratorRef: MutableRefObject<MultisampleGenerator | null>;
    wavSawBufferRef: MutableRefObject<AudioBuffer | null>;
    wavSqrBufferRef: MutableRefObject<AudioBuffer | null>;
    pyodideRef: MutableRefObject<unknown>;
}

export interface EngineLifecycleUrls {
    sustainProcessorUrl: string;
    open303ProcessorUrl: string;
    prophecyProcessorUrl: string;
    macroProcessorUrl: string;
    drumkitProcessorUrl: string;
    /** `rust-*` oscillator voices (#1664). */
    rustOscProcessorUrl: string;
    /** The "WASM OSC filter" worklet (#1663) and the wasm it runs. */
    wamFilterProcessorUrl: string;
    wamFilterWasmUrl: string;
    /** The "WASM OSC distortion" worklet (#1663); its wasm is `wamFilter.wasm`, the filter's own module. */
    wamDistortionProcessorUrl: string;
    /** The "Rust filter" worklet (#1672); its wasm is `rust_osc.wasm`, the oscillator's own module. */
    rustFilterProcessorUrl: string;
    /** The "Rust distortion" worklet (#1663); its wasm is `rust_osc.wasm`, the oscillator's own module. */
    rustDistortionProcessorUrl: string;
    /** The "C++ filter" worklet (#1673); its wasm is `cpp_osc.wasm`, the oscillator's own module. */
    cppFilterProcessorUrl: string;
    /** The "C++ distortion" worklet (#1663); its wasm is `cpp_osc.wasm`, the oscillator's own module. */
    cppDistortionProcessorUrl: string;
    /** The "DWGS filter" worklet (#1674); its wasm is `dwgs_osc.wasm`, the oscillator's own module. */
    dwgsFilterProcessorUrl: string;
    /** The "DWGS distortion" worklet (#1663); its wasm is `dwgs_osc.wasm`, the oscillator's own module. */
    dwgsDistortionProcessorUrl: string;
    /** `cpp-*` oscillator voices (#1665). */
    cppOscProcessorUrl: string;
    /** `dwgs-*` oscillator voices (#1666). */
    dwgsOscProcessorUrl: string;
}

export interface EngineLifecycleResult {
    context: AudioContext;
    masterBusInput: WaveShaperNode;
}

/** Unsubscribes the live master PCF from the automation store (one engine at a time). */
let stopPcfLaneWatch: (() => void) | null = null;

export async function initializeAudioContextAndEngines(
    refs: EngineLifecycleRefs,
    urls: EngineLifecycleUrls,
    latencyHint: LatencyMode = getStoredLatencyMode(),
    /**
     * A context already built (and resumed) inside a user gesture — the HUD
     * "Apply" path. When omitted the context is constructed here, which is
     * only gesture-safe because nothing is awaited before `resume()` below.
     */
    precreated?: AudioContextCreation,
): Promise<EngineLifecycleResult> {
    const audioWindow = window as AudioWindow;
    loadingProgressStore.startStep('audioContext');
    const created = precreated ?? audioRuntime.createLiveContext(latencyHint);
    audioRuntime.adopt(created);
    const context = created.context;
    loadingProgressStore.completeStep('audioContext');
    audioWindow.audioContext = context;
    startGlitchMonitor(context, {
        latencyHint: created.latencyHint,
        requestedSampleRate: created.requestedSampleRate,
        sampleRateFallback: created.sampleRateFallback,
        renderSizeHintRequested: created.requestedRenderSizeHint,
        renderQuantumSize: created.renderQuantumSize,
        contextOptionFallback: created.optionFallback,
    });
    void applyAudioOutputSink(context).then((sink) => {
        if (sink) engineTelemetry.recordAudioOutputSink(sink);
    });

    // --- CRITICAL FIX: Ensure AudioContext is running ---
    if (context.state === 'suspended') {
        await ensureRunning('programmatic');
        log.debug("AudioContext resumed");
    }

    loadingProgressStore.startStep('masterChain');
    // The master true-peak limiter / loudness meter is an AudioWorklet, so its
    // module has to be registered before the graph is compiled. If it fails to
    // load the graph is compiled without it and playback continues unmetered.
    const loudnessStage = await createMasterLoudnessStage(context);
    setMasterLoudnessStage(loudnessStage);
    // Master PCF (ReBirth pattern filter) — the `masterPcf` patch-bay node,
    // post-pan / pre-limiter. Also a worklet, so it is built before compiling.
    const masterPcf = await createMasterPcf(context);
    setMasterPcf(masterPcf);
    if (masterPcf) {
        // Placed PCFs that follow the master lanes are cleared with the master.
        const watchLanes = createPcfLaneWatcher(pcfLaneFanout(masterPcf));
        stopPcfLaneWatch?.();
        stopPcfLaneWatch = automationStore.subscribe((state) => watchLanes(state.lanes, state.playbackEnabled));
    }
    // openrb low-pass mode (ReBirth PCF filter) for patch-bay low-pass nodes.
    // Only an opt-in build that serves openrb338.wasm gets a provider; without
    // one every low-pass node plays its RBJ biquad.
    const openrbLowpass = await createOpenrbLowpassProvider(context);
    // The patch bay edits this controller's config; the engine compiles it.
    // Until a song load supplies a saved patch, it holds the stock preset.
    // A song loaded before the engine started may already have published a
    // controller holding its saved patch; otherwise start from the preset.
    const patchController =
        getActivePatchController() ?? new PatchController(buildPreset(undefined));
    setActivePatchController(patchController);

    const { masterBusInput, graph } = buildClassicElectribeGraph(context, refs, {
        masterLimiterNode: loudnessStage?.node ?? null,
        // The master PCF and any PCF the user placed: live knobs, the openrb
        // low-pass mode, the transport and (for followers) the master lanes.
        createMasterPcf: createMasterPcfProvider(masterPcf, { openrb: openrbLowpass, register: true }),
        createPcfNode: createPcfNodeProvider({ openrb: openrbLowpass, register: true }),
        createOpenrbLowpass: openrbLowpass,
        createChannelStrip: liveStripProvider,
        patchController,
    });
    const wamHost = new WamHost(context);
    wamHost.attachCompiledGraph(graph);
    setWamHost(wamHost);
    wamHost.publishTelemetry();
    loadingProgressStore.completeStep('masterChain');

    // Initialize oscillator backends through the shared registry. Every engine
    // is wrapped in an OscillatorBackend adapter so readiness is typed and the
    // fallback chain (WebGPU → Rust OSC → C++ OSC → WASM OSC → Pyodide →
    // WAV PCM → JS) lives in one place — including for the realtime note path
    // (#1294).
    //
    // There is exactly one WASM wavetable engine: the AssemblyScript kernel
    // behind `WamWasmBackend`. `rust-*` (#1664) and `cpp-*` (#1665) are not
    // more of them: each is a live AudioWorklet voice, never a main-thread table.
    // Neither is `dwgs-*` (#1666), which is not a basic-wave engine either: it
    // heads the chain as an entry-only backend no other family falls onto.
    const registry = new BackendRegistry();
    const dwgsBackend = new DwgsWorkletBackend(new DwgsOscillator(urls.dwgsOscProcessorUrl));
    const webGpuBackend = new WebGpuBackend(new WebGpuOscillator());
    const rustBackend = new RustWorkletBackend(new RustOscillator(urls.rustOscProcessorUrl));
    const cppBackend = new CppWorkletBackend(new CppOscillator(urls.cppOscProcessorUrl));
    const wamBackend = new WamWasmBackend(new WasmOscillator());
    const pyodideBackend = new PyodideBackend();
    const wavBackend = new WavPcmBackend();
    registry.register(dwgsBackend);
    registry.register(webGpuBackend);
    registry.register(rustBackend);
    registry.register(cppBackend);
    registry.register(wamBackend);
    registry.register(pyodideBackend);
    registry.register(wavBackend);
    registry.register(new JsOscillatorBackend());
    setOscillatorRegistry(registry);

    // The WAV backend only becomes supported once its tables are decoded, and
    // Pyodide attaches later still (see `attachPyodideOscillator`); the
    // GPU/WASM backends init here.
    loadingProgressStore.startStep('webGpuEngine');
    await webGpuBackend.init(context);
    loadingProgressStore.completeStep('webGpuEngine');
    // The "WebGPU filter" (#1675): not a worklet stage (a GPU cannot run in one) but a
    // bank cache over the same device — a voice that selects it asks `getGpuFilter()` for a
    // filtered table, and plays its native filter, said out loud, when WebGPU is not usable.
    setGpuFilter(new WebGpuFilter(webGpuBackend.raw));
    // The "WebGPU distortion" (#1663): the same kind of table source. The GPU bakes one
    // waveshaper curve per drive step in a single dispatch, off the boot path (nothing
    // here waits for it); a note plays the curve through a `WaveShaperNode`, and plays the
    // JS distortion instead, said out loud, until it is baked or when WebGPU is not usable.
    const gpuDistortion = new WebGpuDistortion(webGpuBackend.raw);
    setGpuDistortion(gpuDistortion);
    void gpuDistortion.init();
    // The "Pyodide filter" (#1676): the same kind of table filter over the Python runtime,
    // which loads on demand — so nothing here loads it or waits for it; a voice asks, and
    // plays its native filter until the runtime is there.
    setPyodideFilter(new PyodideFilter());
    // The "Pyodide distortion" (#1663): a table source over the same runtime. SciPy renders one
    // erf waveshaper curve per drive step in a single call, the first time a voice that selects
    // it finds the runtime ready; nothing here loads Python or waits for it, and a note plays
    // the JS distortion instead, said out loud, until then. (The JS distortion itself is
    // not built here: `getNativeDistortion()` is always there.)
    setPyodideDistortion(new PyodideDistortion());

    loadingProgressStore.startStep('wasmEngine');
    await wamBackend.init(context);
    // Independent worklets, probed concurrently. A failure is logged by its
    // bridge and the registry walks that family down the chain: `rust-*` to
    // C++ OSC (then the AS table), `cpp-*` to the AS table, `dwgs-*` to each
    // wave's nearest basic shape on the first live engine below it.
    await Promise.all([rustBackend.init(context), cppBackend.init(context), dwgsBackend.init(context)]);

    // The "WASM OSC filter" (#1663): a filter *stage*, not an oscillator, so it is
    // not in the backend chain. A voice that selects it asks `getFilterStage('wam')`;
    // if this init failed it runs its native filter and reports the substitution.
    const wamFilter = new WamFilter(urls.wamFilterProcessorUrl, urls.wamFilterWasmUrl);
    setWamFilter(wamFilter);
    await wamFilter.init(context);
    // The "WASM OSC distortion" (#1663): a post-filter waveshaper stage in the same
    // module, independent of whether the filter above came up. A voice that selects it
    // asks `getWamDistortion()`; if this init failed it plays the JS distortion and says so.
    const wamDistortion = new WamDistortion(urls.wamDistortionProcessorUrl, urls.wamFilterWasmUrl);
    setWamDistortion(wamDistortion);
    await wamDistortion.init(context);
    // The "Rust filter" (#1672): the same kind of stage, in the Rust kernel's module
    // (compiled once and shared with the `rust-*` voices above). Independent of
    // whether the `rust-*` oscillator itself came up.
    const rustFilter = new RustFilter(urls.rustFilterProcessorUrl);
    setRustFilter(rustFilter);
    await rustFilter.init(context);
    // The "Rust distortion" (#1663): a post-filter waveshaper stage in the same Rust
    // module (compiled once and shared with the voices and filter above), independent
    // of whether either of them came up. A voice that selects it asks
    // `getDistortionStage('rust')`; if this init failed it plays the JS distortion and says so.
    const rustDistortion = new RustDistortion(urls.rustDistortionProcessorUrl);
    setRustDistortion(rustDistortion);
    await rustDistortion.init(context);
    // The "C++ filter" (#1673): the same kind of stage, in the C++ kernel's module
    // (compiled once and shared with the `cpp-*` voices above). Independent of
    // whether the `cpp-*` oscillator itself came up.
    const cppFilter = new CppFilter(urls.cppFilterProcessorUrl);
    setCppFilter(cppFilter);
    await cppFilter.init(context);
    // The "C++ distortion" (#1663): a post-filter SIMD tanh waveshaper in that same
    // module (shared with the `cpp-*` voices and the filter above), independent of
    // whether either of them came up. A voice that selects it asks
    // `getDistortionStage('cpp')`; if this init failed it plays the JS distortion and says so.
    const cppDistortion = new CppDistortion(urls.cppDistortionProcessorUrl);
    setCppDistortion(cppDistortion);
    await cppDistortion.init(context);
    // The "DWGS filter" (#1674): the same kind of stage in the DWGS kernel's
    // module (shared with the `dwgs-*` voices), but its own 24 dB/oct ladder
    // sound. Independent of whether the `dwgs-*` oscillator itself came up.
    const dwgsFilter = new DwgsFilter(urls.dwgsFilterProcessorUrl);
    setDwgsFilter(dwgsFilter);
    await dwgsFilter.init(context);
    // The "DWGS distortion" (#1663): a post-filter diode saturation in that same
    // module. A voice that selects it asks `getDistortionStage('dwgs')`; if this
    // init failed it plays the JS distortion and says so.
    const dwgsDistortion = new DwgsDistortion(urls.dwgsDistortionProcessorUrl);
    setDwgsDistortion(dwgsDistortion);
    await dwgsDistortion.init(context);
    loadingProgressStore.completeStep('wasmEngine');

    // Fails until a runtime attaches — the point of the call is to hand the
    // backend the AudioContext it will allocate tables in.
    await pyodideBackend.init(context);

    refs.gpuEngineRef.current = webGpuBackend.raw;
    refs.wasmEngineRef.current = wamBackend.raw;

    // Initialize Open303 Manager
    loadingProgressStore.startStep('open303Engine');
    const open303Manager = new Open303Manager();
    let open303Ready = false;

    try {
        // No config: the hyphon_native build is picked from the environment
        // (pthread when crossOriginIsolated, single-threaded on WebKit / without
        // COOP+COEP). Prophecy below joins whichever build this binds.
        open303Ready = await open303Manager.init(context, urls.open303ProcessorUrl);

        if (open303Ready) {
            // The voices plug into their `open303Voice` nodes; volume, drive and
            // pan are the patch's strip nodes, not a mixer of the manager's.
            open303Manager.attachToGraph(graph, masterBusInput);
            refs.open303ManagerRef.current = open303Manager;
            log.debug('[useAudioEngine] Open303Manager Ready');
            try { engineTelemetry.registerResolution('jc303','open303','ready'); } catch { /* noop */ }
        } else {
            console.warn('[useAudioEngine] Open303Manager failed to initialize');
            try { engineTelemetry.registerResolution('jc303','fallback','notReady'); } catch { /* noop */ }
        }
    } catch (e) {
        console.error('[useAudioEngine] Open303Manager crashed during init:', e);
        open303Ready = false;
    }

    if (!open303Ready) {
        log.debug('[useAudioEngine] Open303 bypassed - using fallback bass synthesis');
        loadingProgressStore.failStep('open303Engine', new Error('Open303 not ready'), true);
    } else {
        loadingProgressStore.completeStep('open303Engine');
    }

    // Initialize Prophecy formant engine (SYNTH A / SYNTH B prophecy-* waveforms)
    loadingProgressStore.startStep('prophecyEngine');
    const prophecyManager = new ProphecyManager();
    try {
        const prophecyReady = await prophecyManager.init(context, urls.prophecyProcessorUrl);
        if (prophecyReady) {
            const partADest = refs.synthABusRef.current ?? refs.masterSaturationRef.current!;
            const partBDest = refs.synthBBusRef.current ?? refs.masterSaturationRef.current!;
            prophecyManager.attachToGraph(graph, { partA: partADest, partB: partBDest });
            refs.prophecyManagerRef.current = prophecyManager;
            log.debug('[useAudioEngine] ProphecyManager Ready');
            try { engineTelemetry.registerResolution('prophecy', 'wasm-worklet', 'ready'); } catch { /* noop */ }
        } else {
            console.warn('[useAudioEngine] ProphecyManager failed to initialize');
            try { engineTelemetry.registerResolution('prophecy', 'fallback', 'notReady'); } catch { /* noop */ }
        }
    } catch (e) {
        console.error('[useAudioEngine] ProphecyManager crashed during init:', e);
        loadingProgressStore.failStep(
            'prophecyEngine',
            e instanceof Error ? e : new Error(String(e)),
            true,
        );
        try { engineTelemetry.registerResolution('prophecy', 'fallback', String(e)); } catch { /* noop */ }
    }
    if (refs.prophecyManagerRef.current) {
        loadingProgressStore.completeStep('prophecyEngine');
    } else if (loadingProgressStore.getState().steps.prophecyEngine.status === 'active') {
        loadingProgressStore.failStep('prophecyEngine', new Error('Prophecy not ready'), true);
    }

    // Macro engine family (SYNTH A / SYNTH B macro-* waveforms, Plaits DSP).
    // The manager is published even when a part fails: the note path asks it
    // which parts can play, and substitutes + reports for the rest.
    loadingProgressStore.startStep('macroEngine');
    const macroManager = new MacroManager();
    refs.macroManagerRef.current = macroManager;
    try {
        const macroReady = await macroManager.init(context, urls.macroProcessorUrl);
        if (macroReady) {
            const partADest = refs.synthABusRef.current ?? refs.masterSaturationRef.current!;
            const partBDest = refs.synthBBusRef.current ?? refs.masterSaturationRef.current!;
            macroManager.attachToGraph(graph, { partA: partADest, partB: partBDest });
            log.debug('[useAudioEngine] MacroManager Ready');
            loadingProgressStore.completeStep('macroEngine');
        } else {
            console.warn('[useAudioEngine] MacroManager failed to initialize — macro-* parts will substitute');
            try { engineTelemetry.registerResolution('macro', 'fallback', 'notReady'); } catch { /* noop */ }
            loadingProgressStore.failStep('macroEngine', new Error('Macro engine not ready'), true);
        }
    } catch (e) {
        console.error('[useAudioEngine] MacroManager crashed during init:', e);
        loadingProgressStore.failStep('macroEngine', e instanceof Error ? e : new Error(String(e)), true);
        try { engineTelemetry.registerResolution('macro', 'fallback', String(e)); } catch { /* noop */ }
    }

    loadingProgressStore.startStep('wavFiles');
    const [sawBuf, sqrBuf] = await Promise.all([
        // Committed at public/saw.wav and public/square.wav (public/assets/ is gitignored).
        loadWavBuffer(context, 'saw.wav'),
        loadWavBuffer(context, 'square.wav')
    ]);
    refs.wavSawBufferRef.current = sawBuf;
    refs.wavSqrBufferRef.current = sqrBuf;
    loadingProgressStore.completeStep('wavFiles');

    // Resolve the active oscillator backend from the ordered chain. The result
    // is published to telemetry + the degradation store, so any fallback is
    // logged and shows up in EngineHUD rather than degrading silently.
    wavBackend.setBuffers({ saw: sawBuf, sqr: sqrBuf });
    await wavBackend.init(context);
    registry.resolveAndPublish();

    // Initialize Voice Managers (routed through per-track monitor buses for expression LEDs)
    const synthADest = refs.synthABusRef.current ?? refs.masterSaturationRef.current!;
    const synthBDest = refs.synthBBusRef.current ?? refs.masterSaturationRef.current!;
    // Voices take no engine handles: they ask `BackendRegistry` for the family
    // they were given and it decides which backend renders it.
    refs.voiceManagerARef.current = new VoiceManager(context, synthADest, 8, false, refs.delayNodeRef.current || undefined);
    refs.voiceManagerBRef.current = new VoiceManager(context, synthBDest, 1, true, refs.delayNodeRef.current || undefined);

    if (isAppleWebKit()) {
        logEngineFallback('sustain', 'wasm-worklet', 'AudioWorklet addModule skipped on WebKit');
    } else {
        const sustainSocket = findEngineVoice(graph, 'samplerVoice', 'sustain');
        await initializeSustainProcessor(context, urls.sustainProcessorUrl, refs.sustainNodeRef, (node) => {
            if (sustainSocket) sustainSocket.attach(node);
            else node.connect(refs.masterGainRef.current!);
        });
    }

    // --- Singing Voice Manager Init ---
    loadingProgressStore.startStep('singingVoice');
    try {
        if (isAppleWebKit()) {
            logEngineFallback(
                'singingVoice',
                'wasm',
                'rubberband AudioWorklet aborts Playwright WebKit / Safari',
            );
            throw new Error('singing voice skipped on WebKit');
        }

        let wasmBinary: ArrayBuffer | undefined = undefined;
        try {
            const response = await fetch(import.meta.env.BASE_URL + 'rubberband.wasm');
            if (response.ok) wasmBinary = await response.arrayBuffer();
        } catch (e) {
            console.warn('Failed to pre-fetch rubberband.wasm', e);
        }

        const manager = new SingingVoiceManager(context, 12, {
            useHighQuality: false,
            preserveFormants: true,
            channels: 1,
            bufferSize: 16384,
            enablePhonemeStretching: true,
            enableFormantShifting: true,
            enableCtcAlignment: true,
        });

        await manager.init(wasmBinary);
        refs.singingVoiceManagerRef.current = manager;
        try { engineTelemetry.registerResolution('singingVoice','wasm','loaded'); } catch { /* noop */ }

        // Rubber Band voices enter the patch at the `samplerVoice` stretch node.
        const stretchSocket = findEngineVoice(graph, 'samplerVoice', 'stretch');
        const samplerDest = refs.samplerBusRef.current ?? refs.masterSaturationRef.current!;
        const voices = manager.getAllVoices();
        // ⚡ Bolt Optimization: Replacing forEach with for loop to prevent closure allocations on hot path
        for (let i = 0; i < voices.length; i++) {
            const voice = voices[i];
            if (stretchSocket) stretchSocket.attach({ connect: (dest) => voice.connectOutput(dest) });
            else voice.connectOutput(samplerDest);
        }

        // Initialise the phoneme buffer pool and wire it to every voice
        const pool = new PhonemeBufferPool();
        pool.init(context);
        refs.phonemeBufferPoolRef.current = pool;
        // ⚡ Bolt Optimization: Replacing forEach with for loop to prevent closure allocations on hot path
        for (let i = 0; i < voices.length; i++) {
            voices[i].setPool(pool);
        }

        if (refs.pyodideRef.current) {
            // Pre-cache logic
        }
        loadingProgressStore.completeStep('singingVoice');
        // V2 vowel pack, in the background: notes stay TTS until it is ready,
        // and a missing pack is reported in the HUD rather than thrown.
        void loadLiveVowelLibrary(context);
    } catch (e) {
        try { engineTelemetry.registerResolution('singingVoice','js','failed to init: ' + String(e)); } catch { /* noop */ }
        console.warn('SingingVoiceManager failed to init:', e);
        loadingProgressStore.failStep(
            'singingVoice',
            e instanceof Error ? e : new Error(String(e)),
            true,
        );
    }

    initializeHarmonizer(refs.harmonizerRef);
    refs.noiseBufferRef.current = createNoiseBuffer(context);
    refs.multisampleGeneratorRef.current = new MultisampleGenerator(context);
    refs.drumKitEngineRef.current = new DrumKitEngine(DEFAULT_DRUM_KIT);
    const drumDest = findEngineVoice(graph, 'drumkitVoice')?.output ?? refs.masterGainRef.current;
    if (drumDest && urls.drumkitProcessorUrl) {
        const drumReady = await refs.drumKitEngineRef.current.init(
            context,
            urls.drumkitProcessorUrl,
            drumDest,
        );
        if (drumReady) {
            try { engineTelemetry.registerResolution('drumkit', 'wasm-worklet', 'ready'); } catch { /* noop */ }
        } else {
            try { engineTelemetry.registerResolution('drumkit', 'webaudio', refs.drumKitEngineRef.current.fallbackReason ?? 'notReady'); } catch { /* noop */ }
        }
    }

    // The mixer (#1796): strips for the channels the song uses. The kit's sounds
    // and the sampler's one-shots enter theirs directly, not by cable.
    setMixerHost(new MixerHost(patchController, graph, (track, input) => {
        if (track === 'sampler') refs.samplerStripRef.current = input;
        else if (isDrumSound(track)) refs.drumKitEngineRef.current?.setSoundOutput(track, input);
    }));

    // Audio clips (#1629): the player plugs into the patch's audio track sockets
    // and builds its worklet once the song has an audio clip.
    audioClips.attach(context, graph);

    return { context, masterBusInput };
}

/**
 * Tear the running engine down so `initializeAudioContextAndEngines` can build
 * a fresh one (HUD "Apply" for sample rate / latency / render size / sink).
 *
 * Worklet nodes are disconnected and their ports closed before the context is
 * closed: closing the context is what actually releases the AudioWorklet
 * global scope, and with it the one hyphon_native heap the voice processors
 * share (#1229) — the next context instantiates a fresh one.
 */
export async function teardownAudioEngine(
    refs: EngineLifecycleRefs,
    context: AudioContext | null,
): Promise<void> {
    const safely = (label: string, fn: () => void): void => {
        try {
            fn();
        } catch (e) {
            console.warn(`[engineLifecycle] teardown ${label} failed:`, e);
        }
    };

    safely('open303', () => refs.open303ManagerRef.current?.cleanup());
    safely('prophecy', () => refs.prophecyManagerRef.current?.cleanup());
    safely('macro', () => refs.macroManagerRef.current?.cleanup());
    safely('drumkit', () => refs.drumKitEngineRef.current?.dispose());
    safely('audioClips', () => audioClips.detach());
    safely('sustain', () => {
        const node = refs.sustainNodeRef.current;
        if (node) {
            node.disconnect();
            node.port.close();
        }
    });
    safely('loudness', () => {
        getMasterLoudnessStage()?.dispose();
        setMasterLoudnessStage(null);
    });
    safely('pcf', () => {
        stopPcfLaneWatch?.();
        stopPcfLaneWatch = null;
        disposeLivePcfInserts();
        getMasterPcf()?.dispose();
        setMasterPcf(null);
    });
    safely('wam', () => setWamHost(null));
    safely('mixer', () => setMixerHost(null));
    // The banks hold tables for the old context's sample rate; the next init builds a new cache.
    safely('gpuFilter', () => {
        getGpuFilter()?.dispose();
        setGpuFilter(null);
    });
    // The distortion bank is baked through the old engine's device; the next init bakes its own.
    safely('gpuDistortion', () => {
        getGpuDistortion()?.dispose();
        setGpuDistortion(null);
    });
    safely('pyodideDistortion', () => {
        getPyodideDistortion()?.dispose();
        setPyodideDistortion(null);
    });
    safely('pyodideFilter', () => {
        getPyodideFilter()?.dispose();
        setPyodideFilter(null);
    });
    stopGlitchMonitor();

    refs.open303ManagerRef.current = null;
    refs.prophecyManagerRef.current = null;
    refs.macroManagerRef.current = null;
    refs.drumKitEngineRef.current = null;
    refs.sustainNodeRef.current = null;
    refs.samplerStripRef.current = null;
    refs.singingVoiceManagerRef.current = null;
    refs.phonemeBufferPoolRef.current = null;
    refs.voiceManagerARef.current = null;
    refs.voiceManagerBRef.current = null;
    refs.multisampleGeneratorRef.current = null;

    const audioWindow = window as AudioWindow;
    if (context && audioWindow.audioContext === context) {
        audioWindow.audioContext = undefined;
    }
    if (context && context.state !== 'closed') {
        try {
            await context.close();
        } catch (e) {
            console.warn('[engineLifecycle] AudioContext.close() failed:', e);
        }
    }
}
