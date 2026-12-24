// One download of a weights file, in a worker: the file is written in place, and the page that shows
// the progress or runs a model does not have to wait. To stop it, terminate the worker: what came is kept.
import { MODELS, download, finish } from './weights.js';

onmessage = async ({ data: { store, url, strict } }) => {
  const model = MODELS[store];
  try {
    await download(url, { onProgress: (done, total, rate) => postMessage({ state: 'download', done, total, rate }) }, model);
    postMessage({ state: 'check' });
    postMessage({ state: 'done', ...(await finish({ strict, url }, model)) });
  } catch (e) {
    postMessage({ state: 'failed', error: e.name === 'NoModificationAllowedError' ? 'this download already runs in another window' : String(e.message || e) });
  }
};
