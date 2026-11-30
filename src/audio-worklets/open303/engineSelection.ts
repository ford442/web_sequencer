// src/audio-worklets/open303/engineSelection.ts
// Which DSP engine (open303 / jc303 / live high-fid / openrb-338) is currently
// active for a processor instance, and the model-registry, live high-fid and
// openrb-338 lifecycles that decide it. Delegates all hyphon_native
// instance/handle access to Open303EngineSession; the openrb-338 voice lives on
// the separate, optional openrb338.wasm (openrb338Host.ts).

import { wlog } from '../wlog';
import {
    LIVE_HIGHFID_MODEL_ID,
    LiveHighFid303Voice,
    LiveHighFidGuard,
    clampLiveOversample,
    supportsLiveHighFid,
    type LiveHighFidOversample,
} from '../liveHighFid303';
import {
    CANONICAL_HIGHFID_COEFFICIENTS,
    HIGHFID_COEFFICIENT_KEYS,
    HIGHFID_COEFFICIENT_PARAM_IDS,
    HighFidCoefficientTable,
    normalizeHighFidCoefficients,
    type HighFidCoefficients,
} from '../liveHighFidCoefficients';
import {
    OPENRB338_UNAVAILABLE_REASON,
    isOpenrb338Model,
    openrb338ModeForModel,
} from '../openrb338';
import { acquireOpenrb338Host, type Openrb338Host } from './openrb338Host';
import { Openrb338LiveVoice, ParamShadow } from './openrb338LiveVoice';
import type { Open303EngineSession } from './engineSession';
import type { EngineFamily, RequestedEngineFamily } from './shared';

/** Blocks between `live-ab-cpu` reports (~250 ms at 128 frames / 48 kHz). */
const AB_CPU_REPORT_BLOCKS = 94;
const AB_CPU_EMA_ALPHA = 0.2;

export class Open303EngineSelection {
    private engine: EngineFamily = 'open303';
    private model: string = 'stock-open303';

    /** Live high-fid voice — created lazily, only when a track selects it. */
    private highFid: LiveHighFid303Voice | null = null;
    private readonly highFidGuard = new LiveHighFidGuard();
    private highFidOversample: LiveHighFidOversample = 1;
    /** Set once the CPU/glitch gate has stepped this processor down to stock. */
    private highFidDegraded = false;

    /**
     * Live A/B (Phase L2): the custom open303 instance plays stock Open303 on
     * output 0 while the live diode ladder plays on output 1, from the same
     * note stream. Armed by the main thread only for a part on `live-highfid`.
     */
    private abArmed = false;
    private abStockCpuEma = 0;
    private abBlocks = 0;

    /** Diode-ladder coefficients (Phase L3) — canonical until the song says otherwise. */
    private coefficients: HighFidCoefficients = { ...CANONICAL_HIGHFID_COEFFICIENTS };
    /** UI-written table, polled once per high-fid block (crossOriginIsolated only). */
    private coefficientTable: HighFidCoefficientTable | null = null;

    // ── openrb-338 (#1729): only once the main thread posts the module ──
    private openrbHost: Openrb338Host | null = null;
    /** `init-openrb338` arrived and the instance is still coming up. */
    private openrbLoading = false;
    /** Why the last `init-openrb338` failed (instantiate / ABI), if it did. */
    private openrbLoadFailure: string | null = null;
    /** An openrb voice selected while the module was still loading. */
    private openrbPendingModel: string | null = null;
    /** This part's handle on the shared instance (created on first selection). */
    private openrb: Openrb338LiveVoice | null = null;
    private disposed = false;
    /** Every param this part was sent, for an openrb voice created later. */
    readonly params = new ParamShadow();

    private readonly session: Open303EngineSession;
    private readonly port: MessagePort;

    private readonly engineChangedMessage = { type: 'engine-changed' as const, data: { engine: 'open303' as EngineFamily } };
    private readonly modelChangedMessage = { type: 'model-changed' as const, data: { model: 'stock-open303', engine: 'open303' as EngineFamily } };
    private readonly abChangedMessage = { type: 'live-ab-changed' as const, data: { armed: false } };
    private readonly abCpuMessage = { type: 'live-ab-cpu' as const, data: { stockPercent: 0, highFidPercent: 0 } };
    private readonly highFidUnavailableMessage = { type: 'live-highfid-unavailable' as const, data: { model: '', reason: '', fallbackModel: 'stock-open303' } };
    private readonly openrb338UnavailableMessage = { type: 'openrb338-unavailable' as const, data: { model: '', reason: '', fallbackModel: 'stock-open303' } };
    private readonly openrb338ReadyMessage = { type: 'openrb338-ready' as const, data: { model: '', bitExact: false, rest: false, sampleRate: 0 } };
    private readonly highFidDegradedMessage = { type: 'live-highfid-degraded' as const, data: { reason: '', cpuPercent: 0, underruns: 0, fallbackModel: 'stock-open303', ab: false } };
    private readonly clearAllNotes: () => void;

    constructor(
        session: Open303EngineSession,
        port: MessagePort,
        clearAllNotes: () => void,
    ) {
        this.session = session;
        this.port = port;
        this.clearAllNotes = clearAllNotes;
    }

    get activeEngine(): EngineFamily {
        return this.engine;
    }

    get activeModel(): string {
        return this.model;
    }

    get liveHighFid(): LiveHighFid303Voice | null {
        return this.highFid;
    }

    /** This part's openrb-338 voice, while one exists (idle or rendered). */
    get liveOpenrb338(): Openrb338LiveVoice | null {
        return this.openrb;
    }

    /** A/B requested by the main thread (may outlive a CPU-gate step-down). */
    get isAbArmed(): boolean {
        return this.abArmed;
    }

    /** Both sides are audible: stock on output 0, live high-fid on output 1. */
    get abActive(): boolean {
        return this.abArmed && this.engine === 'highfid' && this.highFid?.isReady === true;
    }

    get highFidCoefficients(): HighFidCoefficients {
        return this.coefficients;
    }

    /** Switch the active DSP engine for this processor instance.
     *  Clears any held notes before switching to avoid stuck notes. */
    setEngine(engine: EngineFamily): void {
        if (engine === this.engine) return;
        // set-engine predates the voices registry; openrb-338 is a voice (set-303-model).
        if (engine === 'openrb338') return;

        if (engine === 'jc303' && !this.session.hasJc303MultiApi) {
            console.warn('[Open303] Authentic JC303 engine not available — ignoring set-engine request');
            return;
        }

        if (engine === 'highfid' && !this.ensureLiveHighFid()) {
            console.warn('[Open303] Live high-fid engine unavailable — ignoring set-engine request');
            return;
        }

        // Release any held notes on the current engine before switching
        this.clearAllNotes();
        this.leaveOpenrb338();

        this.engine = engine;
        wlog(`[Open303] Engine switched to: ${engine}`);
        this.engineChangedMessage.data.engine = engine;
        this.port.postMessage(this.engineChangedMessage);
    }

    /** Select the active 303 voice/model. Resolves the engine family from the
     *  native registry when available, otherwise trusts the fallbackEngine hint
     *  sent by Open303Oscillator (mirrored TS registry). */
    setModel(
        model: string,
        fallbackEngine?: RequestedEngineFamily,
        oversample?: number,
    ): void {
        if (fallbackEngine === 'openrb338' || isOpenrb338Model(model)) {
            this.setOpenrb338Model(model);
            return;
        }
        // A later pick wins over an openrb voice still waiting for its module.
        this.openrbPendingModel = null;

        const entry = this.session.modelRegistry?.get(model);
        const isLiveHighFid = model === LIVE_HIGHFID_MODEL_ID || fallbackEngine === 'highfid';
        const engine: EngineFamily = isLiveHighFid ? 'highfid' : entry?.engine ?? fallbackEngine ?? 'open303';

        if (engine === 'jc303' && !this.session.hasJc303MultiApi) {
            console.warn(`[Open303] Model "${model}" needs the JC303 engine which is unavailable — ignoring`);
            return;
        }

        if (engine === 'highfid') {
            if (oversample !== undefined) {
                this.highFidOversample = clampLiveOversample(oversample);
                this.highFid?.setOversample(this.highFidOversample);
            }
            // A previous CPU-gate step-down stays in force for the session:
            // re-arming it automatically would just glitch again.
            if (this.highFidDegraded) {
                console.warn('[Open303] Live high-fid stays disabled (CPU gate tripped this session)');
                this.reportLiveHighFidUnavailable(model, 'CPU gate tripped earlier this session');
                return;
            }
            if (!this.ensureLiveHighFid()) {
                this.reportLiveHighFidUnavailable(model, 'highfid303_* exports missing from this WASM build');
                return;
            }
        }

        const exports = this.session.getExports();

        // Apply the coefficient profile to the custom open303 instance.
        if (entry && engine === 'open303' && this.session.isNativeApi &&
            typeof exports.open303_set_model === 'function') {
            try {
                exports.open303_set_model(this.session.toWasmHandle(this.session.instanceHandle), entry.index);
            } catch (e) {
                console.warn(`[Open303] open303_set_model("${model}") failed:`, e);
            }
        }

        if (engine !== this.engine) {
            // Release any held notes on the current engine before switching
            this.clearAllNotes();
            this.leaveOpenrb338();
            this.engine = engine;
        }

        this.model = model;
        this.syncAbStockProfile();
        wlog(`[Open303] 303 model set to: ${model} (engine=${engine}, native=${entry !== undefined})`);
        this.modelChangedMessage.data.model = model;
        this.modelChangedMessage.data.engine = engine;
        this.port.postMessage(this.modelChangedMessage);
    }

    // ── openrb-338 (optional GPL module, #1537 / #1729) ──────────────────────

    /**
     * `init-openrb338`: the main thread compiled openrb338.wasm and posted the
     * module. Instantiate it (shared by every 303 part of this context), check
     * the ABI, then play the openrb voice that was waiting for it, if any. A
     * failure is reported for that voice, which then plays stock.
     */
    async attachOpenrb338Module(module: unknown): Promise<void> {
        if (this.openrbHost && !this.openrbHost.poisoned) return;
        this.openrbLoading = true;
        const result = await acquireOpenrb338Host(module);
        this.openrbLoading = false;
        if (this.disposed) return;
        const pending = this.openrbPendingModel;
        this.openrbPendingModel = null;
        if (!result.ok) {
            this.openrbLoadFailure = result.reason;
            console.warn(`[Open303] openrb-338 module unavailable: ${result.reason}`);
            if (pending !== null) this.openrb338Unavailable(pending, result.reason);
            return;
        }
        this.openrbHost = result.host;
        this.openrbLoadFailure = null;
        wlog('[Open303] openrb-338 module ready');
        if (pending !== null) this.setOpenrb338Model(pending);
    }

    /**
     * openrb-338 Vintage / 2.0: the single routing / fallback point. With the
     * module, the part gets its own voice handle (created once, then switched
     * between Vintage and 2.0 in place, so held notes keep sounding). Without
     * it — never posted, failed to load, or trapped — the voice plays Stock
     * Open303 and the main thread is told why; the song keeps the openrb id.
     */
    private setOpenrb338Model(model: string): void {
        const host = this.openrbHost;
        if (!host || host.poisoned) {
            if (this.openrbLoading) {
                // init-openrb338 is ahead of this message: play it once the module is up.
                this.openrbPendingModel = model;
                return;
            }
            this.openrb338Unavailable(model, host?.poisonReason ?? this.openrbLoadFailure ?? OPENRB338_UNAVAILABLE_REASON);
            return;
        }
        this.openrbPendingModel = null;

        const mode = openrb338ModeForModel(model) ?? 'v2';
        let voice = this.openrb;
        if (voice && !voice.isReady) {
            voice.destroy();
            voice = this.openrb = null;
        }
        if (!voice) {
            const created = new Openrb338LiveVoice(host);
            const failure = created.create(this.session.sampleRateHz, mode, this.params);
            if (failure !== null) {
                this.openrb338Unavailable(model, failure);
                return;
            }
            voice = this.openrb = created;
        } else if (voice.mode !== mode) {
            voice.setMode(mode);
        }

        if (this.engine !== 'openrb338') {
            this.clearAllNotes();
            this.engine = 'openrb338';
        }
        this.model = model;
        wlog(`[Open303] 303 model set to: ${model} (engine=openrb338, bitExact=${voice.bitExact})`);
        this.modelChangedMessage.data.model = model;
        this.modelChangedMessage.data.engine = 'openrb338';
        this.port.postMessage(this.modelChangedMessage);
        this.openrb338ReadyMessage.data.model = model;
        this.openrb338ReadyMessage.data.bitExact = voice.bitExact;
        this.openrb338ReadyMessage.data.rest = voice.supportsRest;
        this.openrb338ReadyMessage.data.sampleRate = this.session.sampleRateHz;
        this.port.postMessage(this.openrb338ReadyMessage);
    }

    /** Tell the main thread `model` plays Stock Open303, and why. */
    private openrb338Unavailable(model: string, reason: string): void {
        this.openrb338UnavailableMessage.data.model = model;
        this.openrb338UnavailableMessage.data.reason = reason;
        this.port.postMessage(this.openrb338UnavailableMessage);
        this.setModel('stock-open303', 'open303');
    }

    /** The part leaves openrb-338 (after its notes were cleared): free the handle. */
    private leaveOpenrb338(): void {
        if (this.engine !== 'openrb338') return;
        this.openrb?.destroy();
        this.openrb = null;
    }

    /**
     * Called by process() when the openrb voice could not render: the shared
     * instance trapped. Step the part down to stock for good (until a new
     * module is posted) and say why.
     */
    openrb338Failed(): void {
        const voice = this.openrb;
        const reason = voice?.failure ?? 'openrb338.wasm stopped responding';
        voice?.destroy();
        this.openrb = null;
        console.warn(`[Open303] openrb-338 degraded to stock: ${reason}`);
        if (this.engine === 'openrb338') this.openrb338Unavailable(this.model, reason);
    }

    // ── Live high-fid (Phase L1) ─────────────────────────────────────────────

    /** Create the live diode-ladder voice on first use. Idempotent. */
    private ensureLiveHighFid(): boolean {
        if (this.highFid?.isReady) return true;
        if (this.highFidDegraded) return false;
        if (!this.session.isNativeApi) return false;

        const exports = this.session.getExports();
        if (!supportsLiveHighFid(exports)) {
            wlog('[Open303] Live high-fid engine not available in this WASM build');
            return false;
        }

        const voice = new LiveHighFid303Voice(exports, (h) => this.session.toWasmHandle(h));
        if (!voice.init(this.session.sampleRateHz, this.session.nativeBufFrames, this.highFidOversample)) {
            console.warn('[Open303] Live high-fid init failed');
            return false;
        }

        this.highFid = voice;
        this.highFidGuard.reset();
        this.pollCoefficientTable();
        this.applyCoefficients();
        wlog(`[Open303] Live high-fid voice ready (oversample=${voice.activeOversample}×)`);
        return true;
    }

    // ── Live A/B (Phase L2) ──────────────────────────────────────────────────

    /**
     * Arm / disarm A/B. Arming allocates nothing: the diode ladder already
     * exists (the part selected `live-highfid`) and the stock side is the
     * processor's own open303 instance, so stock-only sessions stay free.
     */
    setLiveAb(armed: boolean): void {
        if (armed === this.abArmed) return;
        this.abArmed = armed;
        this.abStockCpuEma = 0;
        this.abBlocks = 0;
        this.syncAbStockProfile();
        this.abChangedMessage.data.armed = armed;
        this.port.postMessage(this.abChangedMessage);
    }

    /** Side A is Stock Open303 — whatever profile the instance carried before. */
    private syncAbStockProfile(): void {
        if (this.abActive) this.applyStockProfile();
    }

    private applyStockProfile(): void {
        const stockEntry = this.session.modelRegistry?.get('stock-open303');
        const exports = this.session.getExports();
        if (stockEntry && this.session.isNativeApi && typeof exports.open303_set_model === 'function') {
            try {
                exports.open303_set_model(this.session.toWasmHandle(this.session.instanceHandle), stockEntry.index);
            } catch (e) {
                console.warn('[Open303] Applying the stock profile failed:', e);
            }
        }
    }

    /**
     * Per-side timing for one A/B block. The high-fid time alone still feeds
     * the CPU/glitch gate, so the gate can only ever trip side B.
     */
    recordAbTiming(stockUs: number, highFidUs: number, quantumUs: number): void {
        if (quantumUs > 0 && Number.isFinite(stockUs)) {
            const percent = Math.min(400, (stockUs / quantumUs) * 100);
            this.abStockCpuEma = this.abBlocks === 0
                ? percent
                : this.abStockCpuEma + AB_CPU_EMA_ALPHA * (percent - this.abStockCpuEma);
        }
        this.abBlocks += 1;
        if (this.abBlocks % AB_CPU_REPORT_BLOCKS === 0) {
            this.abCpuMessage.data.stockPercent = this.abStockCpuEma;
            this.abCpuMessage.data.highFidPercent = this.highFidGuard.cpuPercent;
            this.port.postMessage(this.abCpuMessage);
        }
        this.recordHighFidTiming(highFidUs, quantumUs);
    }

    // ── Diode-ladder coefficients (Phase L3) ─────────────────────────────────

    /** `postMessage` path: `values` is a coefficient object, `null` = canonical. */
    setHighFidCoefficients(values: unknown): void {
        this.coefficients = normalizeHighFidCoefficients(values) ?? { ...CANONICAL_HIGHFID_COEFFICIENTS };
        this.applyCoefficients();
    }

    /** SharedArrayBuffer path: the UI morphs the table, the worklet polls it. */
    attachCoefficientTable(buffer: unknown): void {
        if (typeof SharedArrayBuffer === 'undefined' || !(buffer instanceof SharedArrayBuffer)) return;
        try {
            this.coefficientTable = new HighFidCoefficientTable(buffer);
        } catch (e) {
            console.warn('[Open303] High-fid coefficient table rejected:', e);
            return;
        }
        this.pollCoefficientTable();
    }

    /** One Atomics.load per high-fid block; applies only when the UI published. */
    pollCoefficientTable(): void {
        const next = this.coefficientTable?.readIfChanged();
        if (!next) return;
        this.coefficients = next;
        this.applyCoefficients();
    }

    /** Push the current coefficients into the live voice. Old WASM builds ignore the ids. */
    private applyCoefficients(): void {
        const voice = this.highFid;
        if (!voice?.isReady) return;
        for (const key of HIGHFID_COEFFICIENT_KEYS) {
            voice.setParam(HIGHFID_COEFFICIENT_PARAM_IDS[key], this.coefficients[key]);
        }
    }

    /** Destroy the live high-fid handle (processor teardown). */
    dispose(): void {
        this.disposed = true;
        this.openrb?.destroy();
        this.openrb = null;
        this.openrbPendingModel = null;
        this.highFid?.destroy();
        this.highFid = null;
        this.engine = 'open303';
        this.abArmed = false;
        this.coefficientTable = null;
    }

    /** Tell the main thread the requested live high-fid voice cannot be used. */
    private reportLiveHighFidUnavailable(model: string, reason: string): void {
        this.highFidUnavailableMessage.data.model = model;
        this.highFidUnavailableMessage.data.reason = reason;
        this.port.postMessage(this.highFidUnavailableMessage);
    }

    /** Feed one block's high-fid render timing to the CPU/glitch gate, and
     *  degrade to stock if it trips. Called once per block from process(). */
    recordHighFidTiming(renderUs: number, quantumUs: number): void {
        const verdict = this.highFidGuard.record(renderUs, quantumUs);
        if (verdict.degrade && verdict.reason) {
            this.degradeLiveHighFid(verdict.reason, verdict.cpuPercent, verdict.underruns);
        }
    }

    /**
     * CPU/glitch gate tripped — step down to the stock voice for the rest of
     * the session and tell the main thread which path is now audible.
     */
    private degradeLiveHighFid(reason: string, cpuPercent: number, underruns: number): void {
        const wasAb = this.abActive;
        this.highFidDegraded = true;
        if (wasAb) {
            // A/B: side A is already stock and already sounding — leave its
            // notes and profile alone, only silence side B.
            this.highFid?.allNotesOff();
        } else {
            this.clearAllNotes();
        }
        this.highFid?.destroy();
        this.highFid = null;
        this.engine = 'open303';
        this.model = 'stock-open303';
        // The custom open303 instance may still carry whatever coefficient
        // profile was selected before the high-fid voice — put it back on stock.
        if (!wasAb) this.applyStockProfile();
        console.warn(`[Open303] Live high-fid degraded to stock: ${reason}`);
        this.highFidDegradedMessage.data.reason = reason;
        this.highFidDegradedMessage.data.cpuPercent = cpuPercent;
        this.highFidDegradedMessage.data.underruns = underruns;
        this.highFidDegradedMessage.data.ab = wasAb;
        this.port.postMessage(this.highFidDegradedMessage);
        this.modelChangedMessage.data.model = 'stock-open303';
        this.modelChangedMessage.data.engine = 'open303';
        this.port.postMessage(this.modelChangedMessage);
    }
}
