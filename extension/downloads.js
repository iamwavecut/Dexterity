// The downloads of the weights: one at a time, in the order of the starts. In Chromium they live in the
// offscreen document, so they go on while the side panel is closed; in Firefox they live as long as the
// sidebar. emit({ store, state, ... }) tells the panel: 'wait' (another one runs), 'download' { done,
// total, rate }, 'check', and at the end 'done' { bytes, verified }, 'failed' { error } or 'stopped'.
// `store` is the name of the file (weights.js).
export const ACTIVE = /^(wait|download|check)$/;
export class Downloads {
  constructor(emit) { this.emit = emit; this.jobs = new Map(); this.failed = new Map(); }
  get state() { return [...this.failed.values(), ...[...this.jobs.values()].map(job => job.last)]; } // also a failure that no panel saw
  start(store, url, strict) {
    if (this.jobs.has(store)) return;
    this.failed.delete(store);
    this.jobs.set(store, { url, strict, worker: null, last: null });
    this.tell(store, { state: 'wait' });
    this.next();
  }
  stop(store) { this.failed.delete(store); this.tell(store, { state: 'stopped' }); }
  next() {
    const [store, job] = this.jobs.entries().next().value ?? [];
    if (!job || job.worker) return;
    job.worker = new Worker(new URL('./weights-worker.js', import.meta.url), { type: 'module' });
    job.worker.onmessage = ({ data }) => this.tell(store, data);
    job.worker.onerror = e => this.tell(store, { state: 'failed', error: e.message || 'the worker did not start' });
    job.worker.postMessage({ store, url: job.url, strict: job.strict });
    this.tell(store, { state: 'download', done: 0, total: 0, rate: 0 });
  }
  tell(store, data) {
    const job = this.jobs.get(store);
    if (!job) return; // stopped meanwhile
    job.last = { store, ...data };
    const over = !ACTIVE.test(data.state);
    if (over) { job.worker?.terminate(); this.jobs.delete(store); }
    if (data.state === 'failed') this.failed.set(store, job.last);
    this.emit(job.last);
    if (over) this.next();
  }
}
