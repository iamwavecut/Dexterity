// One second per bar. Split a step across bucket boundaries, including an
// unfinished step at the reporting deadline. Never wait for the GPU to sample.
const WINDOW = 60;
export class RunMeter {
  constructor(start) {
    this.start = start;
    this.next = start + 5000;
    this.busyFrom = null;
    this.busyMs = 0;
    this.ticks = 0;
    this.slots = new Float64Array(WINDOW);
    this.ids = new Int32Array(WINDOW).fill(-1);
  }

  begin(now) { this.busyFrom = now; }
  finish(now) {
    if (this.busyFrom === null) return;
    const from = this.busyFrom - this.start, to = now - this.start;
    this.busyFrom = null;
    this.busyMs += to - from;
    const end = Math.ceil(to / 1000);
    for (let i = Math.max(end - WINDOW, Math.floor(from / 1000)); i < end; i++) {
      const slot = i % WINDOW;
      if (this.ids[slot] !== i) { this.ids[slot] = i; this.slots[slot] = 0; }
      this.slots[slot] += Math.min(to, (i + 1) * 1000) - Math.max(from, i * 1000);
    }
  }

  sample(now, frames, steps, medianMs, final) {
    if (this.busyFrom !== null) { this.finish(now); this.begin(now); }
    this.next = now + 5000;
    const elapsed = Math.max(1, now - this.start);
    const end = Math.ceil(elapsed / 1000), first = Math.max(0, end - WINDOW);
    const bars = [];
    for (let i = first; i < end; i++) {
      const slot = i % WINDOW;
      const duration = Math.min(1000, elapsed - i * 1000);
      bars.push(this.ids[slot] === i ? Math.round(100 * this.slots[slot] / duration) : 0);
    }
    const seconds = elapsed / 1000;
    return { bars, first, seconds, final, steps, medianMs, busy: Math.round(100 * this.busyMs / elapsed),
      hz: this.ticks / seconds, fps: frames / seconds, rate: steps / seconds };
  }
}

// Render only when Settings is visible. The last report stays in memory.
export function showPerformance(info, sample, running, planner = null) {
  const put = (id, value) => { document.getElementById('perf-' + id).textContent = value ?? '–'; };
  put('state', running ? 'Live' : sample ? 'Last run' : info ? 'Ready' : 'Not loaded');
  put('empty', running ? 'Collecting the first sample…' : 'Start a run to see inference activity.');
  put('gpu', info && info.gpuMB + ' MB');
  put('cpu', info && info.cpuMB + ' MB');
  put('planner', planner && planner.gpuMB + ' MB');
  put('device', info ? [info.adapter || 'WebGPU', info.half ? 'FP16' : 'FP32', 'Loaded in ' + info.ms + ' ms'].join(' · ') : 'Load a model to see weight memory.');
  const chart = document.getElementById('perf-chart');
  chart.hidden = !sample;
  document.getElementById('perf-empty').hidden = !!sample;
  if (!sample) return;

  put('busy', sample.busy + '%');
  put('tick', sample.hz.toFixed(1) + ' Hz');
  put('capture', sample.fps.toFixed(1) + ' fps');
  put('rate', sample.rate.toFixed(2) + ' /s');
  put('step', sample.medianMs == null ? null : Math.round(sample.medianMs) + ' ms');
  put('start', sample.first + ' s');
  put('end', +sample.seconds.toFixed(1) + ' s');
  const plot = document.getElementById('perf-bars');
  plot.replaceChildren(...sample.bars.map((value, i) => {
    const bar = document.createElement('span');
    bar.style.height = value + '%';
    bar.title = (sample.first + i) + ' s · ' + value + '% busy';
    return bar;
  }));
  plot.setAttribute('aria-label', 'Inference time per second, in percent. ' + sample.bars.join(', '));
}
