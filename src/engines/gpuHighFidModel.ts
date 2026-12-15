/**
 * The WebGPU high-fidelity 303 tier's model id and its predicate (#976).
 *
 * A module of its own so the offline render worker can ask "is this the GPU
 * tier?" without importing `WebGpu303Engine`, which is a main-thread WebGPU
 * engine: through its telemetry import it pulled the telemetry collector, the
 * loading and degradation stores and React into the worker bundle (about 20 KB
 * of `Offline303Renderer.worker`, none of it reachable from a worker).
 * `WebGpu303Engine` re-exports both names, so every other importer is unchanged.
 */

export const GPU_HIGHFID_MODEL_ID = 'gpu-highfid' as const;

export function isGpuHighFidModel(modelId: string): boolean {
  return modelId === GPU_HIGHFID_MODEL_ID || modelId === 'gpu-highfid';
}
