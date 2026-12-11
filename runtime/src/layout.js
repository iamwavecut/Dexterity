// Prefix layout of one Dexter step (port of dexter_model.prefix): token order, segments, slot
// indices, 3-axis mRoPE positions, and the image-token geometry the pointer head reads.
// Order: [prompt] [vs][frame][ve] [vs][fovea][ve] [timestamps + 60 cursor states] [4 head tokens].

export const Segment = { TEXT: 0, STATE: 1, FOVEA: 2, HEAD: 4, FRAME: 5 };
const f = Math.fround;

export function roundHalfEven(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// Python "{:.2f}" (round half to even on the exact binary value).
export function formatTimestamp(seconds) {
  const scaled = seconds * 100;
  let s = seconds.toFixed(2);
  if (Number.isInteger(seconds * 200) && !Number.isInteger(scaled)) {
    const n = roundHalfEven(scaled);
    s = (n / 100).toFixed(2);
  }
  return `<${s} seconds>`;
}

// Row times (seconds) -> timestamps relative to the oldest row, in float32 like obs_frame_dt.
export function rowTimestamps(times) {
  const t32 = times.map(t => f(t));
  const last = t32[t32.length - 1];
  const dt = t32.map(t => f(t - last));
  return dt.map(d => f(d - dt[0]));
}

// Fovea crop origin (pixels) and box [x0, y0, w, h] in unit coordinates (crop_clamped).
export function foveaBox(cursor, width, height, window = 224) {
  const cx = roundHalfEven(f(f(cursor[0]) * width)), cy = roundHalfEven(f(f(cursor[1]) * height));
  const clamp = (v, slack) => Math.min(Math.max(v, Math.min(slack, 0)), Math.max(slack, 0));
  const x0 = clamp(cx - (window >> 1), width - window), y0 = clamp(cy - (window >> 1), height - window);
  return { origin: [x0, y0], box: [f(x0 / width), f(y0 / height), f(window / width), f(window / height)] };
}

function patchUnder(point, grid) {
  const [rows, cols] = grid;
  const clampUnit = v => Math.min(Math.max(f(v), 0), 1);
  const col = Math.min(Math.floor(f(clampUnit(point[0]) * cols)), cols - 1);
  const row = Math.min(Math.floor(f(clampUnit(point[1]) * rows)), rows - 1);
  return [row, col];
}

export function buildLayout({ promptIds, frameGrid, foveaGrid, foveaBox: fbox, cursors, timestamps, timestampIds,
  visionStart, visionEnd, headTokens = 4, actionOffset = 2, chunkSize = 4 }) {
  const tokenIds = [], segment = [], index = [], pt = [], ph = [], pw = [], geometry = [];
  let pos = 0;
  const push = (seg, idx, t, h, w) => { segment.push(seg); index.push(idx); pt.push(t); ph.push(h); pw.push(w); };
  const addText = ids => { for (const id of ids) { push(Segment.TEXT, tokenIds.length, pos, pos, pos); tokenIds.push(id); pos++; } };
  const addImage = (seg, grid, box, inside) => {
    const [h, w] = grid;
    const start = pos;
    const sx = f(box[2] / w), sy = f(box[3] / h);
    for (let r = 0, i = 0; r < h; r++) {
      for (let c = 0; c < w; c++, i++) {
        const cx = f(box[0] + f((c + 0.5) * sx)), cy = f(box[1] + f((r + 0.5) * sy));
        geometry.push([segment.length, cx, cy, sx, sy]);
        if (inside) {
          const [rr, cc] = patchUnder([cx, cy], inside.grid);
          push(seg, i, inside.start, inside.start + rr, inside.start + cc);
        } else push(seg, i, start, start + r, start + c);
      }
    }
    pos += Math.max(h, w);
    return { start, grid };
  };

  addText(promptIds);
  const promptLength = tokenIds.length;
  addText([visionStart]);
  const frame = addImage(Segment.FRAME, frameGrid, [0, 0, 1, 1], null);
  addText([visionEnd]);
  addText([visionStart]);
  addImage(Segment.FOVEA, foveaGrid, fbox, frame);
  addText([visionEnd]);
  const n = timestamps.length;
  for (let row = 0; row < n; row++) {
    const before = n - 1 - row;
    if (before && (before - actionOffset) % chunkSize === 0) addText(timestampIds(formatTimestamp(timestamps[row])));
    const [rr, cc] = patchUnder(cursors[row], frame.grid);
    push(Segment.STATE, row, frame.start, frame.start + rr, frame.start + cc);
  }
  for (let i = 0; i < headTokens; i++) { push(Segment.HEAD, i, pos, pos, pos); pos++; }

  const L = segment.length;
  const positions = new Int32Array(3 * L);
  positions.set(pt, 0); positions.set(ph, L); positions.set(pw, 2 * L);
  const imagePositions = new Float32Array(2 * L), imageSizes = new Float32Array(2 * L);
  for (const [i, cx, cy, sx, sy] of geometry) {
    imagePositions[2 * i] = cx; imagePositions[2 * i + 1] = cy;
    imageSizes[2 * i] = sx; imageSizes[2 * i + 1] = sy;
  }
  return { L, tokenIds, segment: Int32Array.from(segment), index: Int32Array.from(index), positions, imagePositions, imageSizes, promptLength };
}
