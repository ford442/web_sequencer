import { log } from '@/utils/log';
import processorUrl from "../../audio-worklets/rubberband-processor.ts?worker&url";
import type { SingingVoiceHost } from "./host";
import { attachWorkletPerf, registerRubberbandNode } from "../../utils/workletPerfBridge";
import { readVocalFxOverride, recordVocalFxBackend } from "./vocalFxTelemetry";
import { loadWorkletModule } from "../../audio/runtime/workletRegistry";
import { typedPort } from "../../shared/rt/workletPort";
import type { RubberBandInMessage } from "../../shared/rt/rubberbandProtocol";

export const WorkletSetupMixin = {
  /**
   * Initialize the Rubber Band AudioWorklet processor.
   * Must be called before processing audio.
   * AudioWorklet is now the only supported path - ScriptProcessorNode fallback removed.
   * @param _forceScriptProcessor Deprecated parameter - no longer used
   * @param wasmBinary Optional pre-loaded WASM binary to avoid refetching
   */
  async initWorklet(
    this: SingingVoiceHost,
    _forceScriptProcessor: boolean = false,
    wasmBinary?: ArrayBuffer,
  ): Promise<void> {
    // Clean up existing node if reinitializing
    this.detachWorkletPerf?.();
    this.detachWorkletPerf = null;
    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode = null;
    }

    // AudioWorklet is the only supported path
    if (!this.audioContext.audioWorklet) {
      throw new Error(
        "AudioWorklet is not supported in this browser. SingingVoice requires AudioWorklet.",
      );
    }

    try {
      await loadWorkletModule(this.audioContext, processorUrl, "RubberBandProcessor");

      // Fetch the WASM binary on the main thread to bypass worklet restrictions
      // OR use the pre-loaded one if provided (for multi-voice optimization)
      let binary = wasmBinary;
      if (!binary) {
        const response = await fetch(
          import.meta.env.BASE_URL + "rubberband.wasm",
        );
        if (!response.ok) {
          throw new Error(
            `Failed to fetch rubberband.wasm: ${response.statusText}`,
          );
        }
        binary = await response.arrayBuffer();
      }

      // Create shared buffers for ring buffers
      const inputBuffer = new SharedArrayBuffer(this.config.bufferSize! * 4);
      const outputBuffer = new SharedArrayBuffer(this.config.bufferSize! * 4);

      this.workletNode = new AudioWorkletNode(
        this.audioContext,
        "RubberBandProcessor",
        {
          outputChannelCount: [2],
        }
      );

      const fxOverride = readVocalFxOverride();

      // Initialize the worklet with the fetched binary and buffers (flat structure)
      typedPort<never, RubberBandInMessage>(this.workletNode.port).postMessage({
        type: "INIT_WASM",
        inputBuffer,
        outputBuffer,
        wasmBinary: binary,
        baseUrl: import.meta.env.BASE_URL,
        drumSidechainSAB: this.config.drumSidechainSAB,
        bassSidechainSAB: this.config.bassSidechainSAB,
        fxBackend: fxOverride,
      });

      // Wait for ready signal.
      // IMPORTANT: use port.onmessage (not addEventListener) — setting onmessage
      // automatically calls port.start(), which is required to begin message delivery
      // on a MessagePort. addEventListener alone does NOT start delivery.
      await new Promise<void>((resolve, reject) => {
        const timeoutId = setTimeout(() => {
          this.workletNode!.port.onmessage = null;
          reject(new Error("timeout"));
        }, 5000);
        const handler = (event: MessageEvent) => {
          const type = (event.data as { type?: string } | null)?.type;
          // process() runs while INIT_WASM is still compiling, so a perf report
          // can arrive before READY. Settling only on READY / ERROR keeps it from
          // leaving this wait (and SingingVoiceManager.init) pending forever.
          if (type !== "READY" && type !== "ERROR") return;
          clearTimeout(timeoutId);
          this.workletNode!.port.onmessage = null;
          if (type === "READY") {
            const ready = event.data as { fxBackend?: string; fxReason?: string };
            if (!this.config.offline) recordVocalFxBackend(
              { backend: ready.fxBackend === "native" ? "native" : "ts", reason: ready.fxReason },
              fxOverride === "ts",
            );
            resolve();
          } else {
            const error = (event.data as { error?: unknown } | null)?.error;
            reject(
              new Error(typeof error === "string" && error ? error : "Worklet initialization failed"),
            );
          }
        };
        this.workletNode!.port.onmessage = handler;
      });

      log.debug("SingingVoice: AudioWorklet initialized successfully");
      // An offline (freeze) voice is not part of the live engine's telemetry.
      if (this.config.offline) return;
      this.detachWorkletPerf = attachWorkletPerf(this.workletNode, 'rubberband');
      // Mid-session native FX failures switch the worklet to the TS chain.
      this.workletNode.port.addEventListener("message", (event: MessageEvent) => {
        const msg = event.data as { type?: string; backend?: string; reason?: string } | null;
        if (msg?.type === "FX_BACKEND") {
          recordVocalFxBackend({ backend: msg.backend === "native" ? "native" : "ts", reason: msg.reason });
        }
      });
      registerRubberbandNode(this.workletNode);
    } catch (e) {
      console.error("SingingVoice: AudioWorklet initialization failed:", e);
      this.detachWorkletPerf?.();
      this.detachWorkletPerf = null;
      this.workletNode = null;
      throw new Error(
        `AudioWorklet initialization failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};
