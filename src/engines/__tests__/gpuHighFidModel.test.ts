import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as model from '../gpuHighFidModel';
import * as engine from '../WebGpu303Engine';

describe('gpuHighFidModel', () => {
  it('is what WebGpu303Engine re-exports, so existing importers see the same values', () => {
    expect(engine.GPU_HIGHFID_MODEL_ID).toBe(model.GPU_HIGHFID_MODEL_ID);
    expect(engine.isGpuHighFidModel).toBe(model.isGpuHighFidModel);
  });

  it('recognises the GPU tier and nothing else', () => {
    expect(model.isGpuHighFidModel('gpu-highfid')).toBe(true);
    expect(model.isGpuHighFidModel('highfid-cpu')).toBe(false);
    expect(model.isGpuHighFidModel('stock-open303')).toBe(false);
  });

  // The worker is its own bundle: one import of WebGpu303Engine puts the telemetry
  // collector, the loading / degradation stores and React back into it (~20 KB,
  // dist-budget.json `assetsDirMaxBytes`).
  it('keeps the offline render worker off WebGpu303Engine', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/workers/Offline303Renderer.worker.ts'), 'utf8');
    const imports = src.match(/^\s*(?:import|export)\b[^;]*?from\s+['"][^'"]+['"]/gm) ?? [];
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((line) => line.includes('WebGpu303Engine'))).toEqual([]);
  });
});
