/// <reference types="@webgpu/types" />
/**
 * Every buffer and texture STAGE makes comes from a scope, and closing the
 * scope destroys them all. The renderer never waits for the garbage collector
 * to give device memory back, and a test can count what is still open.
 */
let liveTotal = 0;

/** Buffers and textures STAGE holds right now, over all scopes. */
export function stageGpuObjects(): number {
  return liveTotal;
}

export class GpuResourceScope {
  private readonly live = new Set<{ destroy(): void }>();
  private readonly device: GPUDevice;

  constructor(device: GPUDevice) {
    this.device = device;
  }

  private keep<T extends { destroy(): void }>(resource: T): T {
    this.live.add(resource);
    liveTotal++;
    return resource;
  }

  buffer(size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    return this.keep(this.device.createBuffer({ size, usage }));
  }

  texture(width: number, height: number, format: GPUTextureFormat, usage: GPUTextureUsageFlags, sampleCount = 1): GPUTexture {
    return this.keep(this.device.createTexture({ size: [Math.max(1, width), Math.max(1, height)], format, usage, sampleCount }));
  }

  release(resource: { destroy(): void } | null | undefined): void {
    if (!resource || !this.live.delete(resource)) return;
    liveTotal--;
    resource.destroy();
  }

  close(): void {
    for (const resource of [...this.live]) this.release(resource);
  }
}
