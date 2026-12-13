// Which dance the Dexterity mouse does (clips of mascot.js): after a run whose lines all went through,
// and for a `Dance` line without a name. It does not repeat the dance before; the first run that goes
// through ends with the dab, and every tenth with the horse ride and its lasso. The counts stay in
// api.storage.local ('fun').
const api = globalThis.browser ?? globalThis.chrome;
export const DANCES = ['chacha', 'beesKnees', 'floss', 'carlton', 'hype', 'banana', 'takeTheL'];
export const FIRST_WIN = 'dab', TENTH_WIN = 'horse';

export async function pickDance({ win = false } = {}) {
  const { fun = { wins: 0, last: null } } = await api.storage.local.get('fun');
  let clip = null;
  if (win) {
    fun.wins = (fun.wins || 0) + 1;
    clip = fun.wins === 1 ? FIRST_WIN : fun.wins % 10 === 0 ? TENTH_WIN : null;
  }
  if (!clip) {
    const pool = DANCES.filter(d => d !== fun.last);
    clip = pool[Math.floor(Math.random() * pool.length)];
  }
  fun.last = clip;
  await api.storage.local.set({ fun });
  return clip;
}
