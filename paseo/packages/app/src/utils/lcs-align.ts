// Alignment of two sequences for the line and word diffs, without an M×N table.
//
// The diff views were written against one exact walk of the classic LCS table: from the start,
// take a match whenever the two items are equal, otherwise drop from the old side when that
// keeps the common subsequence longest (ties go to the old side), else take from the new side.
// This module reproduces that walk exactly (same output on every input), in three parts:
//
// 1. Common prefix: the walk always takes equal items, so the prefix is all matches.
// 2. Middle: a backward Myers search (O((N+M)·D)) records, per edit count d and diagonal, the
//    earliest point from which the end is reachable in at most d edits. Distance-to-end never
//    grows along a diagonal toward the end, so "is (x, y) within d edits of the end" is one
//    lookup, and the forward walk asks exactly that to decide "drop old" vs "take new".
//    When d gets so large that this would store more than the table, it uses the table
//    (flat typed array) instead.
// 3. Common suffix: once one side of the middle runs out, the rest of that side is the common
//    suffix, a subsequence of what is left of the other side. The table walk then matches it
//    greedily (leftmost), which is linear.

export const ALIGN_MATCH = 0;
export const ALIGN_REMOVE = 1;
export const ALIGN_ADD = 2;
export type AlignOp = typeof ALIGN_MATCH | typeof ALIGN_REMOVE | typeof ALIGN_ADD;

const UNREACHED = 0x7fffffff;

interface Layer {
  lo: number; // lowest diagonal stored
  x: Int32Array; // earliest x per diagonal (lo + 2·index), UNREACHED when none
}

function layerGet(layer: Layer | undefined, k: number): number {
  if (!layer) return UNREACHED;
  const offset = k - layer.lo;
  if (offset < 0 || offset & 1) return UNREACHED;
  const index = offset >> 1;
  return index < layer.x.length ? layer.x[index] : UNREACHED;
}

/**
 * Earliest x on diagonal k within d edits of the end, before sliding back along equal items:
 * one step back from layer d-1 (a forward remove lands on k+1 at x+1, a forward add on k-1 at
 * x), or the layer d-2 point on k itself.
 */
function earliestStart(
  prev: Layer | undefined,
  prev2: Layer | undefined,
  k: number,
  n: number,
  m: number,
): number {
  const xMin = Math.max(0, k);
  let best = layerGet(prev2, k);
  const viaRemove = layerGet(prev, k + 1);
  const fromRemove = Math.max(viaRemove - 1, xMin);
  if (viaRemove !== UNREACHED && fromRemove <= Math.min(n - 1, m + k) && fromRemove < best) {
    best = fromRemove;
  }
  const viaAdd = layerGet(prev, k - 1);
  const fromAdd = Math.max(viaAdd, xMin);
  if (viaAdd !== UNREACHED && fromAdd <= Math.min(n, m + k - 1) && fromAdd < best) {
    best = fromAdd;
  }
  return best;
}

/**
 * Backward Myers over a[a0..a1) × b[b0..b1) (local coordinates 0..n, 0..m). Returns the layers,
 * or null when they would cost more cells than `budget`.
 */
function backwardLayers<T>(
  a: readonly T[],
  a0: number,
  n: number,
  b: readonly T[],
  b0: number,
  m: number,
  budget: number,
): Layer[] | null {
  const kEnd = n - m;
  const layers: Layer[] = [];
  let cells = 0;
  for (let d = 0; ; d += 1) {
    const lo = Math.max(kEnd - d, -m);
    const loAligned = lo + ((lo - (kEnd - d)) & 1);
    const hi = Math.min(kEnd + d, n);
    const count = hi >= loAligned ? ((hi - loAligned) >> 1) + 1 : 0;
    cells += count;
    if (cells > budget) return null;
    const xs = new Int32Array(count);
    const prev = layers[d - 1];
    const prev2 = layers[d - 2];
    for (let index = 0; index < count; index += 1) {
      const k = loAligned + 2 * index;
      const xMax = Math.min(n, m + k);
      const best = d === 0 ? n : earliestStart(prev, prev2, k, n, m);
      if (best !== UNREACHED && best <= xMax) {
        let x = best;
        let y = x - k;
        while (x > 0 && y > 0 && a[a0 + x - 1] === b[b0 + y - 1]) {
          x -= 1;
          y -= 1;
        }
        xs[index] = x;
      } else {
        xs[index] = UNREACHED;
      }
    }
    layers.push({ lo: loAligned, x: xs });
    if (layerGet(layers[d], 0) === 0) return layers;
  }
}

/** The forward table walk over the middle, using Myers layers. Stops when a side runs out. */
function walkWithLayers<T>(
  a: readonly T[],
  a0: number,
  n: number,
  b: readonly T[],
  b0: number,
  m: number,
  layers: Layer[],
  ops: AlignOp[],
): [number, number] {
  let d = layers.length - 1;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) {
      ops.push(ALIGN_MATCH);
      i += 1;
      j += 1;
      continue;
    }
    // Removing keeps the walk optimal iff (i+1, j) is within d-1 edits of the end.
    const removeX = layerGet(layers[d - 1], i + 1 - j);
    if (removeX !== UNREACHED && removeX <= i + 1) {
      ops.push(ALIGN_REMOVE);
      i += 1;
    } else {
      ops.push(ALIGN_ADD);
      j += 1;
    }
    d -= 1;
  }
  return [i, j];
}

/** The same walk with the LCS table (suffix lengths), for middles with a large edit distance. */
function walkWithTable<T>(
  a: readonly T[],
  a0: number,
  n: number,
  b: readonly T[],
  b0: number,
  m: number,
  ops: AlignOp[],
): [number, number] {
  const width = m + 1;
  const table =
    n < 0xffff && m < 0xffff ? new Uint16Array((n + 1) * width) : new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const below = row + width;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[a0 + i] === b[b0 + j]) {
        table[row + j] = table[below + j + 1] + 1;
      } else {
        const down = table[below + j];
        const right = table[row + j + 1];
        table[row + j] = down >= right ? down : right;
      }
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[a0 + i] === b[b0 + j]) {
      ops.push(ALIGN_MATCH);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push(ALIGN_REMOVE);
      i += 1;
    } else {
      ops.push(ALIGN_ADD);
      j += 1;
    }
  }
  return [i, j];
}

/**
 * Edit operations turning `a` into `b`: identical to walking the full LCS table from the start
 * (match on equal, else remove when that keeps the LCS, ties to remove, else add).
 * `layerBudget` (cells) caps the Myers layers before it switches to the table; tests pass 0 or
 * Infinity to force one path.
 */
export function alignSequences<T>(
  a: readonly T[],
  b: readonly T[],
  layerBudget?: number,
): AlignOp[] {
  const ops: AlignOp[] = [];
  const total = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < total && a[prefix] === b[prefix]) {
    ops.push(ALIGN_MATCH);
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < total - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1;
  }
  const n = a.length - prefix - suffix;
  const m = b.length - prefix - suffix;

  let i = prefix;
  let j = prefix;
  if (n > 0 && m > 0) {
    const layers = backwardLayers(a, prefix, n, b, prefix, m, layerBudget ?? Math.max(n * m, 1024));
    const [di, dj] = layers
      ? walkWithLayers(a, prefix, n, b, prefix, m, layers, ops)
      : walkWithTable(a, prefix, n, b, prefix, m, ops);
    i += di;
    j += dj;
  }

  // One side of the middle is used up; what is left of it is the common suffix, and the table
  // walk matches it greedily against the rest of the other side.
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push(ALIGN_MATCH);
      i += 1;
      j += 1;
    } else if (a.length - i > b.length - j) {
      ops.push(ALIGN_REMOVE);
      i += 1;
    } else {
      ops.push(ALIGN_ADD);
      j += 1;
    }
  }
  while (i < a.length) {
    ops.push(ALIGN_REMOVE);
    i += 1;
  }
  while (j < b.length) {
    ops.push(ALIGN_ADD);
    j += 1;
  }
  return ops;
}
