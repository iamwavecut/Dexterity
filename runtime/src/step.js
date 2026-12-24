// Host side of one Dexter step: from the instruction, the screen size, two frames and the cursor
// history to the inputs of a runtime Plan (model.js), and from its outputs to action rows.
//   prompt   "Device: pc. Screen: {W}x{H}. Task: {instruction}\n" (BPE, tokenizer.js)
//   states   up to 60 rows [x, y, left, right, scroll] (unit xy, buttons 0/1, scroll -1/0/1) at 30 Hz,
//            normalized as 2s - 1, xy mapped to pixels around pixel_mean_xy / pixel_scale_px
//   rows     embeddings of the text, state and head slots (image slots come from the vision tower)

import { plainText } from './tokenizer.js';
import { buildLayout, foveaBox, rowTimestamps, Segment } from './layout.js';
import { textRopeTables } from './model.js';
import { frameSize, PATCH, pixelTable, prepareFrames, PROFILES } from './preprocess.js';
import { crossedStatus, decodeStep, globalFirstPointer, softmax } from './heads.js';

export const HISTORY_ROWS = 60;
export const PIXEL_MEAN_XY = [650.0169387569567, 382.25309131441554];
export const PIXEL_SCALE_PX = 296.3851072094528;
const f = Math.fround;

export function promptText(instruction, width, height, device = 'pc') {
  return `Device: ${device}. Screen: ${width}x${height}. Task: ${plainText(instruction)}\n`;
}

// Float32Array(states.length * 5) of the state_proj inputs.
export function projectStates(states, width, height) {
  const out = new Float32Array(states.length * 5);
  const wh = [f(width), f(height)];
  states.forEach((s, r) => {
    for (let d = 0; d < 5; d++) {
      const n = f(f(2 * f(s[d])) - 1);
      out[r * 5 + d] = d < 2 ? f(f(f(f(f(n + 1) * 0.5) * wh[d]) - f(PIXEL_MEAN_XY[d])) / f(PIXEL_SCALE_PX)) : n;
    }
  });
  return out;
}

export class StepBuilder {
  // config: bundle meta (text_config, vision_config, vision_start/end ids); embed(id, out, offset)
  // writes one token embedding; stateProj {w: [1024, 5], b: [1024]}; headTokens [4, 1024].
  constructor({ config, tokenizer, embed, stateProj, headTokens, half = true }) {
    this.config = config;
    this.tokenizer = tokenizer;
    this.embed = embed;
    this.stateProj = stateProj;
    this.headTokens = headTokens;
    this.H = config.text_config.hidden_size;
    this.table = pixelTable(half);
    this.prompts = new Map();
  }

  promptIds(text) {
    let ids = this.prompts.get(text);
    if (!ids) { ids = this.tokenizer.encode(text); this.prompts.set(text, ids); }
    return ids;
  }

  // earlier/newest: interleaved uint8 frames (channels 3 or 4) of size width x height, prepared on
  // the CPU; without them the patches are left to GpuPixels (inputs.patches is null and
  // foveaOrigin says where to crop). states/times: the newest 60 cursor rows and their capture
  // times in seconds. A focus point changes only the crop, never the state history.
  build({ instruction, width, height, channels = 4, earlier, newest, states, times, focus, profile = PROFILES.full }) {
    if (states.length !== HISTORY_ROWS || times.length !== HISTORY_ROWS) throw new Error(`expected ${HISTORY_ROWS} history rows`);
    states = states.slice(-profile.history);
    times = times.slice(-profile.history);
    const H = this.H;
    const newestState = states[states.length - 1];
    const fb = foveaBox(focus ?? newestState, width, height, profile.crop);
    const pixels = earlier && newest ? prepareFrames(earlier, newest, width, height, channels, focus ?? newestState, this.table, profile) : {
      frame: { patches: null, grid: frameSize(height, width, profile).map(x => x / PATCH) },
      fovea: { patches: null, grid: [profile.render / PATCH, profile.render / PATCH] },
    };
    const merge = this.config.vision_config.spatial_merge_size;
    const prefixKey = promptText(instruction, width, height);
    const layout = buildLayout({
      promptIds: this.promptIds(prefixKey),
      frameGrid: pixels.frame.grid.map(x => x / merge), foveaGrid: pixels.fovea.grid.map(x => x / merge),
      foveaBox: fb.box, cursors: states.map(s => [s[0], s[1]]), timestamps: rowTimestamps(times),
      timestampIds: text => this.promptIds(text),
      visionStart: this.config.vision_start_token_id, visionEnd: this.config.vision_end_token_id,
    });
    const projection = projectStates(states, width, height);
    const { L, segment, index } = layout;
    const imageRows = [], scatter = [];
    for (let i = 0; i < L; i++) (segment[i] === Segment.FRAME || segment[i] === Segment.FOVEA ? imageRows : scatter).push(i);
    const rows = new Float32Array(scatter.length * H);
    const { w, b } = this.stateProj;
    scatter.forEach((r, j) => {
      const o = j * H, k = index[r];
      if (segment[r] === Segment.TEXT) this.embed(layout.tokenIds[k], rows, o);
      else if (segment[r] === Segment.HEAD) rows.set(this.headTokens.subarray(k * H, (k + 1) * H), o);
      else if (segment[r] === Segment.STATE) {
        const s = projection.subarray(k * 5, k * 5 + 5);
        for (let d = 0; d < H; d++) rows[o + d] = b[d] + w[d * 5] * s[0] + w[d * 5 + 1] * s[1] + w[d * 5 + 2] * s[2] + w[d * 5 + 3] * s[3] + w[d * 5 + 4] * s[4];
      }
    });
    const imagePositions = new Float32Array(imageRows.length * 2), imageSizes = new Float32Array(imageRows.length * 2);
    const isCrop = new Uint8Array(imageRows.length);
    imageRows.forEach((r, j) => {
      imagePositions[2 * j] = layout.imagePositions[2 * r]; imagePositions[2 * j + 1] = layout.imagePositions[2 * r + 1];
      imageSizes[2 * j] = layout.imageSizes[2 * r]; imageSizes[2 * j + 1] = layout.imageSizes[2 * r + 1];
      isCrop[j] = segment[r] === Segment.FOVEA ? 1 : 0;
    });
    const rope = textRopeTables(this.config.text_config, layout.positions, L);
    const shape = {
      L, frameGrid: pixels.frame.grid, foveaGrid: pixels.fovea.grid,
      frameRow: segment.indexOf(Segment.FRAME), foveaRow: segment.indexOf(Segment.FOVEA), promptLength: layout.promptLength,
      imageRows: Uint32Array.from(imageRows), imagePositions, scatterRows: scatter.length,
    };
    return {
      shape, profile, key: `${L}:${pixels.frame.grid}:${pixels.fovea.grid}:${profile.crop}:${layout.promptLength}`,
      inputs: { prefixKey, patches: pixels.frame.patches ? [pixels.frame.patches, pixels.fovea.patches] : null, rows, imagePositions, rowIndex: Uint32Array.from(scatter), cos: rope.cos, sin: rope.sin },
      foveaOrigin: fb.origin,
      readout: { imagePositions, imageSizes, isCrop, leftHeld: newestState[2] > 0.5 },
      layout, projection,
    };
  }
}

// Plan outputs -> pointer (unit xy waypoint), gesture, status probabilities and 4 action rows.
export function readStep(out, readout) {
  const pointer = globalFirstPointer(out.heatmap, readout.imagePositions, readout.imageSizes, readout.isCrop);
  const status = softmax(out.status);
  const step = decodeStep(pointer.xy, out.gesture, readout.leftHeld);
  return { pointer: pointer.xy, usedFovea: pointer.usedFovea, gesture: step.gesture, rows: step.rows, status, done: crossedStatus(status) };
}
