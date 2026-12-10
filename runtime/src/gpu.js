// WebGPU device setup, buffers, pipeline cache, and a dispatch list that one compute pass replays.

export const REQUIRED_FEATURES = ['shader-f16'];
export const OPTIONAL_FEATURES = ['subgroups', 'timestamp-query'];

export async function createDevice() {
  if (!navigator.gpu) throw new Error('WebGPU is not available in this context');
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('no WebGPU adapter');
  const missing = REQUIRED_FEATURES.filter(f => !adapter.features.has(f));
  if (missing.length) throw new Error(`the WebGPU adapter lacks ${missing.join(', ')}`);
  const features = [...REQUIRED_FEATURES, ...OPTIONAL_FEATURES.filter(f => adapter.features.has(f))];
  const limits = {};
  for (const name of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxComputeWorkgroupStorageSize', 'maxComputeInvocationsPerWorkgroup', 'maxComputeWorkgroupSizeX', 'maxStorageBuffersPerShaderStage']) {
    limits[name] = adapter.limits[name];
  }
  const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: limits });
  device.lost.then(info => console.error('WebGPU device lost:', info.message));
  return new Gpu(device, adapter, new Set(features));
}

export class Gpu {
  constructor(device, adapter, features) {
    this.device = device;
    this.adapter = adapter;
    this.features = features;
    this.pipelines = new Map();
    this.allocated = 0;
  }

  get subgroups() { return this.features.has('subgroups'); }

  buffer(size, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, label) {
    const padded = Math.max(16, Math.ceil(size / 16) * 16);
    this.allocated += padded;
    return this.device.createBuffer({ size: padded, usage, label });
  }

  upload(data, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, label) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const buffer = this.buffer(bytes.byteLength, usage, label);
    if (bytes.byteLength % 4 === 0) this.device.queue.writeBuffer(buffer, 0, bytes);
    else {
      const padded = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4);
      padded.set(bytes);
      this.device.queue.writeBuffer(buffer, 0, padded);
    }
    return buffer;
  }

  uniform(words) {
    const data = words instanceof ArrayBuffer ? new Uint8Array(words) : new Uint8Array(words.buffer, words.byteOffset, words.byteLength);
    return this.upload(data, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  }

  pipeline(code, label = 'kernel') {
    let entry = this.pipelines.get(code);
    if (!entry) {
      const module = this.device.createShaderModule({ code, label });
      entry = { module, pipeline: this.device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' }, label }), label, code };
      this.pipelines.set(code, entry);
    }
    return entry;
  }

  async checkPipelines() {
    const errors = [];
    for (const { module, label, code } of this.pipelines.values()) {
      const info = await module.getCompilationInfo();
      for (const m of info.messages) if (m.type === 'error') errors.push(`${label}: ${m.message} (line ${m.lineNum})\n${code.split('\n').slice(Math.max(0, m.lineNum - 3), m.lineNum + 2).join('\n')}`);
    }
    if (errors.length) throw new Error(errors.join('\n'));
  }

  async read(buffer, size = buffer.size, offset = 0) {
    const staging = this.device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = this.device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, offset, staging, 0, size);
    this.device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const copy = staging.getMappedRange().slice(0);
    staging.unmap();
    staging.destroy();
    return copy;
  }
}

// A recorded list of dispatches with prebuilt bind groups. run() encodes them into one compute
// pass; with timing it splits passes per label group and reads timestamps.
export class Program {
  constructor(gpu) {
    this.gpu = gpu;
    this.steps = [];
  }

  add(kernel, buffers, workgroups, label = kernel.label) {
    const entries = buffers.map((b, i) => ({ binding: i, resource: b.buffer ? b : { buffer: b } }));
    const bindGroup = this.gpu.device.createBindGroup({ layout: kernel.pipeline.getBindGroupLayout(0), entries, label });
    const wg = Array.isArray(workgroups) ? workgroups : [workgroups];
    for (const n of wg) if (n > 65535 || n < 1) throw new Error(`${label}: workgroup count ${wg} is out of range`);
    this.steps.push({ pipeline: kernel.pipeline, bindGroup, workgroups: [wg[0], wg[1] ?? 1, wg[2] ?? 1], label });
  }

  encode(encoder, from = 0, to = this.steps.length) {
    const pass = encoder.beginComputePass();
    for (let i = from; i < to; i++) {
      const s = this.steps[i];
      pass.setPipeline(s.pipeline);
      pass.setBindGroup(0, s.bindGroup);
      pass.dispatchWorkgroups(...s.workgroups);
    }
    pass.end();
  }

  run() {
    const encoder = this.gpu.device.createCommandEncoder();
    this.encode(encoder);
    this.gpu.device.queue.submit([encoder.finish()]);
  }

  // Time each dispatch group (consecutive steps with the same label prefix) with timestamp queries.
  async profile(groupOf = label => label.split(':')[0]) {
    const device = this.gpu.device;
    if (!this.gpu.features.has('timestamp-query')) throw new Error('timestamp-query is unavailable');
    const groups = [];
    for (let i = 0; i < this.steps.length; i++) {
      const name = groupOf(this.steps[i].label);
      if (!groups.length || groups[groups.length - 1].name !== name) groups.push({ name, from: i, to: i + 1 });
      else groups[groups.length - 1].to = i + 1;
    }
    const count = groups.length * 2;
    const querySet = device.createQuerySet({ type: 'timestamp', count });
    const resolve = device.createBuffer({ size: count * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const encoder = device.createCommandEncoder();
    groups.forEach((g, k) => {
      const pass = encoder.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: 2 * k, endOfPassWriteIndex: 2 * k + 1 } });
      for (let i = g.from; i < g.to; i++) {
        const s = this.steps[i];
        pass.setPipeline(s.pipeline); pass.setBindGroup(0, s.bindGroup); pass.dispatchWorkgroups(...s.workgroups);
      }
      pass.end();
    });
    encoder.resolveQuerySet(querySet, 0, count, resolve, 0);
    device.queue.submit([encoder.finish()]);
    const times = new BigUint64Array(await this.gpu.read(resolve));
    querySet.destroy(); resolve.destroy();
    const totals = {};
    groups.forEach((g, k) => { totals[g.name] = (totals[g.name] || 0) + Number(times[2 * k + 1] - times[2 * k]) / 1e6; });
    return totals;
  }
}
