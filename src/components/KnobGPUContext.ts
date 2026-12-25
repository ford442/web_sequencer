/**
 * Shared holographic-knob GPU context.
 *
 * Ceiling note: a texture-atlas / single-canvas approach would make active GPU
 * cost fully independent of N, but moves layout/z-order/scroll/drag-hit-testing/a11y
 * out of the DOM. Deferred — not worth it for quads + a bloom pass. This module
 * keeps per-knob canvases and collapses cost via dirty-tracking + idle-static
 * material (time uniform locked when not actively interacting).
 *
 * React integration: `subscribe` / `getSnapshot` are useSyncExternalStore-compatible
 * for pause/status. `markDirty` mutates the dirty-set only and does NOT notify
 * React subscribers — the rAF loop reads the store/refs directly.
 */

import { KNOB_MATERIAL, type KnobMaterial } from './knobMaterial';
import { getPrefersReducedMotion, shouldAnimateKnob } from './knobMotion';
import { engineDegradationStore } from '../stores/engineDegradationStore';
import { onWebGpuDeviceChange, probeWebGPU, type WebGpuDeviceChange } from '../engines/backends/webgpuProbe';
import { preferredCanvasFormat, type ConfiguredCanvas } from '../webgpu/configureCanvas';
import { reportKnobFallback, resolveKnobFallback, type KnobGpuStatus } from './knobGpu/knobFallback';
import { drawKnobFrame, type KnobSlot } from './knobGpu/knobFrame';
import { KnobPipelineCache } from './knobGpu/knobPipelines';
import { createKnobSurface, releaseKnobSurface } from './knobGpu/knobSurface';
import { watchKnobEnvironment } from './knobGpu/knobEnvironment';

export { buildKnobShaderCode } from './knobGpu/knobShader';
export type { KnobGpuStatus };

export interface SlotHandle {
    id: number;
}

interface Registration {
    canvas: HTMLCanvasElement;
    getValue: () => number;
    animated: boolean;
    material: KnobMaterial;
}

/** Snapshot for useSyncExternalStore — bumped only on pause/status/registry size. */
export interface KnobSchedulerSnapshot {
    isPaused: boolean;
    status: KnobGpuStatus;
    registrySize: number;
    version: number;
}

/** Test/debug counters — not for production UI. */
export interface KnobGpuDebugStats {
    submitCount: number;
    frameCount: number;
    isLoopRunning: boolean;
    registrySize: number;
    dirtyCount: number;
    animatedCount: number;
}

type StatusListener = (status: KnobGpuStatus) => void;
type SnapshotListener = () => void;

class KnobGPUContextClass {
    private device: GPUDevice | null = null;
    /** Pipelines on `device`; null until the default material's has compiled. */
    private pipelines: KnobPipelineCache | null = null;
    private slots = new Map<number, KnobSlot>();
    private registrations = new Map<number, Registration>();
    private pendingIds = new Set<number>();
    private nextId = 1;
    private rafId: number | null = null;
    private initPromise: Promise<boolean> | null = null;
    private status: KnobGpuStatus = 'unavailable';
    private statusListeners = new Set<StatusListener>();
    private snapshotListeners = new Set<SnapshotListener>();
    private snapshot: KnobSchedulerSnapshot = {
        isPaused: true,
        status: 'unavailable',
        registrySize: 0,
        version: 0,
    };
    private consecutiveRenderFailures = 0;
    private recoverScheduled = false;
    private consecutiveRecoveries = 0;
    private watchingEnvironment = false;
    private submitCount = 0;
    private frameCount = 0;
    /** Ids pending a render this frame (also includes animated knobs that stay dirty). */
    private dirtyIds = new Set<number>();

    /** @internal Reset singleton state between unit tests. */
    __resetForTests(): void {
        this.teardownDevice();
        this.registrations.clear();
        this.pendingIds.clear();
        this.dirtyIds.clear();
        this.nextId = 1;
        this.initPromise = null;
        this.status = 'unavailable';
        this.consecutiveRenderFailures = 0;
        this.recoverScheduled = false;
        this.consecutiveRecoveries = 0;
        this.submitCount = 0;
        this.frameCount = 0;
        this.snapshot = {
            isPaused: true,
            status: 'unavailable',
            registrySize: 0,
            version: 0,
        };
    }

    constructor() {
        this.ensureEnvironmentListeners();
        // Device loss is recovered by the shared probe (one re-probe for the
        // whole session); the knobs only tear down and re-attach.
        onWebGpuDeviceChange((change) => this.onDeviceChange(change));
    }

    private onDeviceChange(change: WebGpuDeviceChange): void {
        switch (change.type) {
            case 'lost':
                if (this.device !== change.device) return;
                this.teardownDevice();
                this.initPromise = null;
                if (change.willRecover) {
                    this.setStatus('recovering');
                    reportKnobFallback(change.message, true);
                } else {
                    this.setStatus('degraded');
                    reportKnobFallback(change.message);
                }
                return;
            case 'restored':
                if (this.registrations.size === 0) return;
                void this.reattach('device restored');
                return;
            case 'unavailable':
                if (this.registrations.size === 0) return;
                this.teardownDevice();
                this.initPromise = null;
                this.setStatus('degraded');
                reportKnobFallback(change.probe.reason ?? 'WebGPU unavailable');
                return;
        }
    }

    getStatus(): KnobGpuStatus {
        return this.status;
    }

    isSlotActive(handle: SlotHandle | null): boolean {
        if (!handle) return false;
        return this.slots.has(handle.id);
    }

    /** useSyncExternalStore subscribe — notified on pause/status/registry, NOT markDirty. */
    subscribe = (listener: SnapshotListener): (() => void) => {
        this.snapshotListeners.add(listener);
        return () => {
            this.snapshotListeners.delete(listener);
        };
    };

    getSnapshot = (): KnobSchedulerSnapshot => this.snapshot;

    onStatusChange(listener: StatusListener): () => void {
        this.statusListeners.add(listener);
        listener(this.status);
        return () => {
            this.statusListeners.delete(listener);
        };
    }

    getDebugStats(): KnobGpuDebugStats {
        let animatedCount = 0;
        for (const slot of this.slots.values()) {
            if (slot.animated) animatedCount++;
        }
        return {
            submitCount: this.submitCount,
            frameCount: this.frameCount,
            isLoopRunning: this.rafId !== null,
            registrySize: this.registrations.size,
            dirtyCount: this.countDirtySlots(),
            animatedCount,
        };
    }

    resetDebugStats(): void {
        this.submitCount = 0;
        this.frameCount = 0;
    }

    getRegistrySize(): number {
        return this.registrations.size;
    }

    private countDirtySlots(): number {
        let n = 0;
        for (const [id, slot] of this.slots) {
            if (slot.dirty || this.dirtyIds.has(id) || shouldAnimateKnob(slot.animated)) n++;
        }
        return n;
    }

    private bumpSnapshot(patch: Partial<KnobSchedulerSnapshot> = {}): void {
        const prev = this.snapshot;
        this.snapshot = {
            ...this.snapshot,
            ...patch,
            status: this.status,
            registrySize: this.registrations.size,
            isPaused: this.rafId === null,
            version: this.snapshot.version + 1,
        };
        // React subscribers only care about status/registry — never markDirty/loop churn.
        if (this.snapshot.status !== prev.status || this.snapshot.registrySize !== prev.registrySize) {
            this.snapshotListeners.forEach((l) => l());
        }
    }

    /** Update isPaused for debug/snapshot readers without notifying React. */
    private syncPausedFlag(): void {
        const paused = this.rafId === null;
        if (this.snapshot.isPaused === paused) return;
        this.snapshot = { ...this.snapshot, isPaused: paused };
    }

    private setStatus(next: KnobGpuStatus): void {
        if (this.status === next) return;
        this.status = next;
        this.statusListeners.forEach((l) => l(next));
        this.bumpSnapshot({ status: next });
    }

    private ensureEnvironmentListeners(): void {
        if (this.watchingEnvironment || typeof window === 'undefined' || typeof document === 'undefined') return;
        this.watchingEnvironment = true;
        watchKnobEnvironment({
            onHidden: () => this.pauseLoop(),
            onVisible: () => {
                this.markAllDirty();
                this.kickLoop();
            },
            onRepaint: () => this.markAllDirty(),
        });
    }

    register(
        canvas: HTMLCanvasElement,
        getValue: () => number,
        material: KnobMaterial = KNOB_MATERIAL,
    ): SlotHandle | null {
        this.ensureEnvironmentListeners();

        if (!navigator.gpu) {
            this.setStatus('unavailable');
            reportKnobFallback('navigator.gpu unavailable');
            return null;
        }

        const id = this.nextId++;
        this.registrations.set(id, { canvas, getValue, animated: false, material });
        this.pendingIds.add(id);
        this.setStatus('initializing');
        this.bumpSnapshot();

        // ensureInit/doInit and attachSlot catch internally and report degradation.
        void this.ensureInit().then(async (success) => {
            if (!this.pendingIds.has(id) && !this.registrations.has(id)) return;
            this.pendingIds.delete(id);

            if (!success || !this.device || !this.pipelines) {
                // Recovering: the device was lost while it compiled, and its replacement attaches every knob.
                if (this.status !== 'recovering') this.setStatus('degraded');
                return;
            }

            if (await this.attachSlot(id)) {
                this.setStatus('active');
                resolveKnobFallback();
                this.consecutiveRenderFailures = 0;
                this.markDirty(id);
            }
        });

        return { id };
    }

    private observeViewport(id: number, slot: KnobSlot): void {
        if (typeof IntersectionObserver === 'undefined') {
            slot.inViewport = true;
            return;
        }
        slot.observer?.disconnect();
        slot.observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    const was = slot.inViewport;
                    slot.inViewport = entry.isIntersecting;
                    if (slot.inViewport && !was) {
                        this.markDirty(id);
                    }
                }
            },
            { root: null, threshold: 0 },
        );
        slot.observer.observe(slot.canvas);
        // Assume visible until first callback (avoids missing initial paint).
        slot.inViewport = true;
    }

    /**
     * Give knob `id` a GPU canvas once its material's pipeline has compiled;
     * until then it stays on Canvas2D. False when it could not attach (the
     * status says so) or when the knob or the device went away meanwhile.
     */
    private async attachSlot(id: number): Promise<boolean> {
        const { device, pipelines } = this;
        const reg = this.registrations.get(id);
        if (!device || !pipelines || !reg) return false;
        let surface: ConfiguredCanvas | null = null;
        try {
            const pipeline = await pipelines.load(reg.material);
            if (this.pipelines !== pipelines || this.registrations.get(id) !== reg) return false;
            if (this.slots.has(id)) return true;

            surface = createKnobSurface(reg.canvas, device, pipelines.format);
            if (!surface) throw new Error('canvas has no webgpu context');

            const uniformBuffer = device.createBuffer({
                size: 32,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
            });

            const bindGroup = device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
            });

            const slot: KnobSlot = {
                canvas: reg.canvas,
                surface,
                getValue: reg.getValue,
                uniformBuffer,
                pipeline,
                bindGroup,
                dirty: true,
                shown: false,
                animated: reg.animated,
                inViewport: true,
                observer: null,
            };
            this.slots.set(id, slot);
            this.observeViewport(id, slot);
            this.dirtyIds.add(id);
            this.kickLoop();
            this.bumpSnapshot();
            return true;
        } catch (err) {
            if (surface) releaseKnobSurface(reg.canvas, surface);
            if (this.pipelines !== pipelines) return false;
            const reason = err instanceof Error ? err.message : String(err);
            this.setStatus('degraded');
            reportKnobFallback(`slot attach failed: ${reason}`);
            return false;
        }
    }

    /** Free what a slot holds and hand its knob back to Canvas2D. */
    private releaseSlot(slot: KnobSlot): void {
        slot.observer?.disconnect();
        slot.observer = null;
        slot.uniformBuffer?.destroy?.();
        releaseKnobSurface(slot.canvas, slot.surface);
    }

    unregister(handle: SlotHandle | null): void {
        if (!handle) return;

        this.pendingIds.delete(handle.id);
        this.registrations.delete(handle.id);
        this.dirtyIds.delete(handle.id);

        const slot = this.slots.get(handle.id);
        if (slot) {
            this.releaseSlot(slot);
            this.slots.delete(handle.id);
        }

        if (this.slots.size === 0) {
            this.pauseLoop();
        }
        this.bumpSnapshot();
        // Sweep guard: drop any stale dirty ids that no longer map to registrations.
        for (const id of [...this.dirtyIds]) {
            if (!this.registrations.has(id)) this.dirtyIds.delete(id);
        }
    }

    /**
     * Mark a knob dirty. Kick-starts the shared loop when dormant.
     * Does NOT notify React subscribers (loop reads dirty-set directly).
     *
     * Modulation (LFO → cutoff, etc.): prefer push — call markDirty from the
     * audio/automation change notification rather than polling DSP in the rAF
     * loop, so idle cost stays zero.
     */
    markDirty(handleOrId: SlotHandle | number | null | undefined): void {
        if (handleOrId == null) return;
        const id = typeof handleOrId === 'number' ? handleOrId : handleOrId.id;
        if (!this.registrations.has(id) && !this.slots.has(id)) return;
        this.dirtyIds.add(id);
        const slot = this.slots.get(id);
        if (slot) slot.dirty = true;
        this.kickLoop();
    }

    /** Mark every registered knob dirty (device restore, visibility resume, DPR, theme). */
    markAllDirty(): void {
        for (const id of this.registrations.keys()) {
            this.dirtyIds.add(id);
            const slot = this.slots.get(id);
            if (slot) slot.dirty = true;
        }
        this.kickLoop();
    }

    /**
     * Enter/exit the animated state (drag / hover / keyboard-focus).
     * Only the actively-interacting knob advances the time uniform.
     */
    setAnimated(handleOrId: SlotHandle | number | null | undefined, animated: boolean): void {
        if (handleOrId == null) return;
        const id = typeof handleOrId === 'number' ? handleOrId : handleOrId.id;
        const reg = this.registrations.get(id);
        if (reg) reg.animated = animated;
        const slot = this.slots.get(id);
        if (slot) slot.animated = animated;
        this.markDirty(id);
    }

    /**
     * Render one knob immediately (pointermove path) so input-to-photon latency
     * is one frame, not "next shared pass".
     */
    renderImmediate(handleOrId: SlotHandle | number | null | undefined): void {
        if (handleOrId == null) return;
        if (!this.device || !this.pipelines || document.hidden) return;
        const id = typeof handleOrId === 'number' ? handleOrId : handleOrId.id;
        const slot = this.slots.get(id);
        if (!slot || !slot.inViewport) return;
        this.renderSlots([id], performance.now() / 1000);
        // Keep animated knobs dirty so the shared loop continues advancing time.
        if (shouldAnimateKnob(slot.animated)) {
            slot.dirty = true;
            this.dirtyIds.add(id);
            this.kickLoop();
        } else {
            slot.dirty = false;
            this.dirtyIds.delete(id);
        }
    }

    async retryInit(): Promise<boolean> {
        return this.reattach('manual retry requested');
    }

    /** Drop every slot and attach them again on the (possibly new) shared device. */
    private async reattach(reason: string): Promise<boolean> {
        this.setStatus('recovering');
        reportKnobFallback(reason, true);
        this.teardownDevice();
        this.consecutiveRenderFailures = 0;
        this.recoverScheduled = false;
        this.initPromise = null;

        const ok = await this.ensureInit();
        if (!ok) {
            this.setStatus('degraded');
            reportKnobFallback('retry failed');
            return false;
        }

        const attached = await Promise.all([...this.registrations.keys()].map((id) => this.attachSlot(id)));

        if (attached.includes(true)) {
            this.setStatus('active');
            resolveKnobFallback();
            // consecutiveRecoveries resets on the first clean frame, not here: a
            // device that attaches fine but fails every frame must still hit the
            // retry limit.
            this.markAllDirty();
            return true;
        }

        this.setStatus('degraded');
        reportKnobFallback('retry succeeded but no slots attached');
        return false;
    }

    private teardownDevice(): void {
        for (const slot of this.slots.values()) {
            try {
                this.releaseSlot(slot);
            } catch { /* noop */ }
        }
        this.slots.clear();
        this.dirtyIds.clear();
        this.pauseLoop();
        this.device = null;
        this.pipelines = null;
    }

    private scheduleRecovery(reason: string): void {
        if (this.recoverScheduled) return;
        this.recoverScheduled = true;
        this.consecutiveRecoveries++;
        // Off the GPU before the status changes: that is what makes the knobs repaint on Canvas2D.
        this.teardownDevice();
        this.setStatus('degraded');
        reportKnobFallback(reason);
        // Render failures on a device the probe still considers live. After
        // repeated attempts, stay on the Canvas2D fallback (status degraded).
        if (this.consecutiveRecoveries >= 3) {
            this.recoverScheduled = false;
            reportKnobFallback(`${reason} (giving up after ${this.consecutiveRecoveries} attempts)`);
            return;
        }
        const backoff = 400 * this.consecutiveRecoveries;
        window.setTimeout(() => {
            this.recoverScheduled = false;
            void this.retryInit();
        }, backoff);
    }

    private async ensureInit(): Promise<boolean> {
        // Not `device`: that is set while the pipelines still compile.
        if (this.pipelines) return true;
        if (this.initPromise) return this.initPromise;

        this.initPromise = this.doInit();
        return this.initPromise;
    }

    private async doInit(): Promise<boolean> {
        const probe = await probeWebGPU();
        if (!probe.ok || !probe.device) {
            this.setStatus('unavailable');
            reportKnobFallback(probe.reason ?? 'navigator.gpu unavailable');
            return false;
        }
        try {
            this.device = probe.device;
            // Compile the default material now, so a shader failure degrades here rather than per slot.
            const pipelines = new KnobPipelineCache(probe.device, preferredCanvasFormat());
            await pipelines.load(KNOB_MATERIAL);
            // Lost while it compiled: the restored device starts its own init.
            if (this.device !== probe.device) return false;
            this.pipelines = pipelines;

            return true;
        } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            this.setStatus('degraded');
            reportKnobFallback(`WebGPU init failed: ${reason}`);
            return false;
        }
    }

    private pauseLoop(): void {
        if (this.rafId !== null) {
            cancelAnimationFrame(this.rafId);
            this.rafId = null;
            this.syncPausedFlag();
        }
    }

    /** Kick-start the shared loop when dormant. Self-terminates when nothing is dirty. */
    private kickLoop(): void {
        if (this.rafId !== null) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        if (this.slots.size === 0 && this.dirtyIds.size === 0) return;

        const loop = () => {
            this.rafId = null;
            const needsAnother = this.renderDirtyFrame();
            if (needsAnother && !(typeof document !== 'undefined' && document.hidden)) {
                this.rafId = requestAnimationFrame(loop);
            } else {
                this.syncPausedFlag();
            }
        };
        this.rafId = requestAnimationFrame(loop);
        this.syncPausedFlag();
    }

    /**
     * Render dirty + in-viewport knobs. Animated knobs stay dirty so time advances.
     * Returns true if the loop should continue.
     */
    private renderDirtyFrame(): boolean {
        this.frameCount++;
        if (!this.device || !this.pipelines || this.slots.size === 0) return false;
        if (typeof document !== 'undefined' && document.hidden) return false;

        const reduced = getPrefersReducedMotion();
        const now = performance.now() / 1000;

        // Collect work: dirty ids + animated knobs that must keep ticking.
        const ids: number[] = [];
        const animatedFirst: number[] = [];

        for (const [id, slot] of this.slots) {
            const animate = shouldAnimateKnob(slot.animated);
            if (animate) {
                slot.dirty = true;
                this.dirtyIds.add(id);
            }
            if ((slot.dirty || this.dirtyIds.has(id)) && slot.inViewport) {
                if (slot.animated) animatedFirst.push(id);
                else ids.push(id);
            }
        }

        // Drag priority: actively-interacting knobs render first.
        const ordered = animatedFirst.concat(ids);
        if (ordered.length === 0) return false;

        this.renderSlots(ordered, now);

        // Clear dirty for static knobs; keep animated dirty for next frame.
        let stillDirty = false;
        for (const id of ordered) {
            const slot = this.slots.get(id);
            if (!slot) {
                this.dirtyIds.delete(id);
                continue;
            }
            if (shouldAnimateKnob(slot.animated) && !reduced) {
                slot.dirty = true;
                this.dirtyIds.add(id);
                stillDirty = true;
            } else {
                slot.dirty = false;
                this.dirtyIds.delete(id);
            }
        }

        // Any remaining dirty (e.g. offscreen that became relevant) keeps loop alive.
        if (!stillDirty) {
            for (const id of this.dirtyIds) {
                const slot = this.slots.get(id);
                if (slot?.dirty) {
                    stillDirty = true;
                    break;
                }
            }
        }

        return stillDirty;
    }

    /** Draw `ids` in one submit and count the outcome towards recovery. */
    private renderSlots(ids: number[], nowSeconds: number): void {
        if (!this.device || !this.pipelines || ids.length === 0) return;

        const { submitted, failures } = drawKnobFrame(this.device, this.slots, ids, nowSeconds);
        if (submitted) {
            this.submitCount++;
            this.consecutiveRenderFailures = 0;
            if (failures === 0) this.consecutiveRecoveries = 0;
        }
        if (failures > 0) {
            this.consecutiveRenderFailures += failures;
            if (this.consecutiveRenderFailures >= 3) {
                this.scheduleRecovery(`${this.consecutiveRenderFailures} consecutive render failures`);
            }
        }
    }
}

export const KnobGPUContext = new KnobGPUContextClass();

engineDegradationStore.registerRetryHandler('gpu-knobs', () => {
    void KnobGPUContext.retryInit();
});
