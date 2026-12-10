// Screenshot comparison with a tolerance.
//
// A pixel counts as changed when it differs from the baseline pixel by more than `threshold` on
// some channel and is not just shifted by a pixel: unchanged when the actual pixel matches one of
// the baseline's 8 neighbours and the baseline pixel matches one of the actual's (anti-aliasing and
// one-pixel layout jitter are not changes; a thin line appearing or vanishing is). The
// image fails when changed pixels outside the masks exceed `maxDiffRatio` of the unmasked area.
// Masks are rectangles in fractions of the image ({ x, y, w, h } in 0..1), so one manifest serves
// every simulator scale.
import { decodePng, encodePng } from "./png.mjs";

export const DEFAULTS = { threshold: 32, maxDiffRatio: 0.004 };

function maskGrid(width, height, masks = []) {
  const m = new Uint8Array(width * height);
  for (const r of masks) {
    const x0 = Math.max(0, Math.floor(r.x * width)), y0 = Math.max(0, Math.floor(r.y * height));
    const x1 = Math.min(width, Math.ceil((r.x + r.w) * width)), y1 = Math.min(height, Math.ceil((r.y + r.h) * height));
    for (let y = y0; y < y1; y++) m.fill(1, y * width + x0, y * width + x1);
  }
  return m;
}

function close(a, i, b, j, t) {
  return Math.abs(a[i] - b[j]) <= t && Math.abs(a[i + 1] - b[j + 1]) <= t && Math.abs(a[i + 2] - b[j + 2]) <= t;
}

/**
 * @param {Buffer} basePng @param {Buffer} actualPng
 * @param {{ threshold?: number, maxDiffRatio?: number, masks?: {x:number,y:number,w:number,h:number}[] }} opts
 * @returns {{ ok: boolean, reason?: string, changed: number, area: number, ratio: number, diffPng?: Buffer }}
 */
export function compareScreens(basePng, actualPng, opts = {}) {
  const { threshold, maxDiffRatio } = { ...DEFAULTS, ...opts };
  const a = decodePng(basePng);
  const b = decodePng(actualPng);
  if (a.width !== b.width || a.height !== b.height) {
    return { ok: false, reason: `size ${b.width}x${b.height} != baseline ${a.width}x${a.height}`, changed: 0, area: 0, ratio: 1 };
  }
  const { width: w, height: h } = a;
  const mask = maskGrid(w, h, opts.masks);
  const diff = new Uint8Array(w * h * 4);
  let changed = 0, area = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      // dim copy of the actual image as the diff background
      diff[i] = diff[i + 1] = diff[i + 2] = (b.data[i] + b.data[i + 1] + b.data[i + 2]) / 12 + 160;
      diff[i + 3] = 255;
      if (mask[p]) { diff[i + 2] = 255; continue; }
      area++;
      if (close(a.data, i, b.data, i, threshold)) continue;
      // Shifted by a pixel, not changed: the actual pixel is in the baseline's 3x3 neighbourhood and
      // the baseline pixel is in the actual's (so a thin line that appears or vanishes still counts).
      let inBase = false, inActual = false;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if ((dx || dy) && xx >= 0 && yy >= 0 && xx < w && yy < h) {
            const j = (yy * w + xx) * 4;
            inBase ||= close(a.data, j, b.data, i, threshold);
            inActual ||= close(a.data, i, b.data, j, threshold);
          }
        }
      }
      const near = inBase && inActual;
      if (near) continue;
      changed++;
      diff[i] = 255; diff[i + 1] = 0; diff[i + 2] = 0;
    }
  }
  const ratio = area ? changed / area : 0;
  const ok = ratio <= maxDiffRatio;
  return { ok, ...(ok ? {} : { reason: `${changed} px changed (${(ratio * 100).toFixed(2)}% > ${(maxDiffRatio * 100).toFixed(2)}%)` }), changed, area, ratio, diffPng: changed ? encodePng({ width: w, height: h, data: diff }) : undefined };
}
