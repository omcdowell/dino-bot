// "Text wider than its box": finds text that is clipped, cut off, or wider than its container on a
// simulator screen. Two sources, both from the same moment:
//   - the accessibility hierarchy (`maestro hierarchy`): every element's frame and its full text;
//   - Apple Vision OCR of the screenshot (ocr.swift): the text actually drawn, and where.
// Kinds:
//   wider      a text element's frame sticks out of its parent's frame, or the drawn text sticks
//              out past the element's trailing edge (margin WIDER)
//   offscreen  a text element is cut by the left or right screen edge
//   clipped    the drawn text stops before the element's text ends, at the element's edge, with no
//              ellipsis (glyphs cut by a box)
//   truncated  the drawn text ends in an ellipsis before the element's text ends (numberOfLines)
// Coordinates are normalised to fractions of the screen so points and pixels never mix.
// What Vision draws a line box over after a text is not always that text: an icon right after it
// (a message time's tick) is read as a symbol or taken into the box. The drawn end is cut back to
// the text's own characters and to the next element on the row (ownText, nextOnRow).
// `allow` entries ({ kind?, id?, text?, reason }) waive a finding: id and text are regex sources.
// One line by design: a text whose testID ends in `-one-line` (ONE_LINE_ID) is declared
// numberOfLines={1} with a tail ellipsis, so its ellipsis is not reported as `truncated` (it goes in
// `waived`). The declaration covers that element only; `wider`, `offscreen` and `clipped` still apply.
// React Native puts the testID on the outer view of a Text and repeats the text, without the id, on
// the element inside it, so a child with the same text inherits the declaration.

const EDGE = 0.006; // ~2.5 pt on a 390 pt wide screen
// "wider" margin. Vision's line boxes take in an icon drawn just before the text (copy, spinner)
// and pad a few points, and row frames overhang their parents by a little padding: first-run noise.
// Text that overflows sticks out at its trailing (right) edge, by more than this.
const WIDER = 0.02; // ~8 pt
export const ONE_LINE_ID = /(?:^|-)one-line$/;

export function parseBounds(b) {
  if (!b) return null;
  if (typeof b === "object" && "x" in b) return { x1: b.x, y1: b.y, x2: b.x + (b.width ?? b.w), y2: b.y + (b.height ?? b.h) };
  const m = String(b).match(/\[(-?[\d.]+),(-?[\d.]+)\]\[(-?[\d.]+),(-?[\d.]+)\]/);
  return m ? { x1: +m[1], y1: +m[2], x2: +m[3], y2: +m[4] } : null;
}

const textOf = (a) => String(a?.text || a?.accessibilityText || a?.value || "").trim();
const norm = (s) => s.toLowerCase().replace(/[…]|\.\.\.$/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Flattens a maestro hierarchy into [{ text, id, box (fractions), parentBox, depth, oneLine }] */
export function flatten(root) {
  const all = [];
  const frames = []; // every element with a frame (icons too), for what is drawn beside a text
  // The screen is the outermost frame (an element off the edge must not stretch it); a tree without
  // one falls back to the widest frame inside.
  let W = 0, H = 0;
  (function size(n) {
    const b = parseBounds(n?.attributes?.bounds);
    if (b && b.x2 > 0 && b.y2 > 0) { W = Math.max(W, b.x2); H = Math.max(H, b.y2); return; }
    for (const c of n?.children ?? []) size(c);
  })(root);
  if (!W || !H) return { nodes: [], frames: [], W, H };
  const f = (b) => b && { x1: b.x1 / W, y1: b.y1 / H, x2: b.x2 / W, y2: b.y2 / H };
  (function walk(n, parentBox, depth, declared) {
    const a = n?.attributes ?? {};
    const b = f(parseBounds(a.bounds));
    const has = b && b.x2 > b.x1 && b.y2 > b.y1;
    const text = textOf(a);
    const id = a["resource-id"] || "";
    // One line by design: declared here, or by the parent that carries the same text.
    const oneLine = Boolean(text) && (ONE_LINE_ID.test(id) || declared === text);
    if (has && text) all.push({ text, id, box: b, parentBox, depth, oneLine });
    if (has && (b.x2 - b.x1 < 0.999 || b.y2 - b.y1 < 0.999)) frames.push(b);
    // A parent that is the whole screen tells nothing; keep the nearest smaller one.
    const next = has && (b.x2 - b.x1 < 0.999 || b.y2 - b.y1 < 0.999) ? b : parentBox;
    for (const c of n?.children ?? []) walk(c, next, depth + 1, oneLine ? text : null);
  })(root, null, 0, null);
  return { nodes: all, frames, W, H };
}

function allowed(allow, issue) {
  return (allow ?? []).find(
    (r) => (!r.kind || r.kind === issue.kind) && (!r.id || new RegExp(r.id).test(issue.id)) && (!r.text || new RegExp(r.text).test(issue.text)),
  );
}

/**
 * @param {{ hierarchy: object, ocr?: { lines: { text: string, confidence: number, box: {x:number,y:number,w:number,h:number} }[] }, allow?: object[] }} input
 * @returns {{ issues: object[], waived: object[], nodes: number, ocrLines: number }}
 */
export function checkText({ hierarchy, ocr, allow }) {
  const { nodes, frames } = flatten(hierarchy);
  const found = [];
  const add = (kind, node, detail) => found.push({ kind, id: node.id, text: node.text.slice(0, 120), detail, oneLine: node.oneLine });
  const visible = (b) => b.y2 > 0 && b.y1 < 1 && b.x2 > 0 && b.x1 < 1;

  for (const n of nodes) {
    if (!visible(n.box)) continue;
    if ((n.box.x1 < -EDGE && n.box.x2 > 0) || (n.box.x2 > 1 + EDGE && n.box.x1 < 1)) add("offscreen", n, "cut by the screen edge");
    const p = n.parentBox;
    if (p && (n.box.x1 < p.x1 - WIDER || n.box.x2 > p.x2 + WIDER)) add("wider", n, `frame ${fmt(n.box)} outside its parent ${fmt(p)}`);
  }

  for (const line of ocr?.lines ?? []) {
    if (line.confidence < 0.5) continue;
    const read = line.text.trim();
    const t = norm(read);
    if (t.length < 4) continue;
    const lb = { x1: line.box.x, y1: line.box.y, x2: line.box.x + line.box.w, y2: line.box.y + line.box.h };
    const cy = (lb.y1 + lb.y2) / 2;
    // The element that drew this line: overlaps vertically and its text contains the drawn text.
    const owners = nodes
      .filter((n) => cy >= n.box.y1 - EDGE && cy <= n.box.y2 + EDGE && lb.x2 > n.box.x1 && lb.x1 < n.box.x2 && norm(n.text).includes(t))
      .sort((a, b) => b.depth - a.depth);
    const n = owners[0];
    if (!n) continue;
    // A box that runs on into the next element on the row took in that element's icon: its far
    // edge says nothing about this text (the frame checks above still apply).
    // What the element drew: the line without symbols read in from beside it (ownText).
    const { text: raw, glyphs } = ownText(read, n.text);
    const end = lb.x2 > nextOnRow(frames, n.box, cy) + EDGE ? n.box.x2 : lb.x1 + (lb.x2 - lb.x1) * (glyphs / read.length);
    if (end > n.box.x2 + WIDER) add("wider", n, `drawn text ${fmt(lb)} outside its frame ${fmt(n.box)}`);
    const full = norm(n.text);
    const ellipsis = /(…|\.\.\.)$/.test(raw);
    // Text continues after what is drawn on the element's last drawn line (a line that ends where the box ends).
    const atBottom = lb.y2 >= n.box.y2 - (lb.y2 - lb.y1) * 1.2;
    const continues = full.length > t.length && full.endsWith(t) === false && full.indexOf(t) >= 0 && atBottom;
    if (ellipsis && full.length > t.length && atBottom) add("truncated", n, `shows "${raw.slice(-40)}" of ${n.text.length} characters`);
    else if (!ellipsis && continues && lb.x2 >= n.box.x2 - EDGE * 2) add("clipped", n, `drawn text stops at the frame edge: "${raw.slice(-40)}"`);
  }

  const seen = new Set();
  const issues = [];
  const waived = [];
  for (const i of found) {
    const key = `${i.kind}|${i.id}|${i.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { oneLine, ...issue } = i;
    const w = oneLine && i.kind === "truncated" ? { reason: "one line by design (testID ends in -one-line)" } : allowed(allow, issue);
    (w ? waived : issues).push(w ? { ...issue, reason: w.reason } : issue);
  }
  return { issues, waived, nodes: nodes.length, ocrLines: ocr?.lines?.length ?? 0 };
}

/**
 * The part of an OCR line that the element itself drew. Vision reads an icon drawn just after the
 * text into the same line as a symbol: a message time's delivery tick ("01:09 ~"), an unread dot
 * ("mocku... •"), a row's chevron ("long name f... >"). Trailing symbols the element's own text
 * does not have there are cut off; an ellipsis right after the text is kept (the element drew
 * it). Letters and digits are never cut: text that really runs on still counts. `glyphs` is how
 * much of the line is the element's, for cutting the line's box back in proportion (Vision's
 * boxes are close to monospaced for short lines).
 */
function ownText(raw, text) {
  const core = raw.replace(/[^\p{L}\p{N}]+$/u, "");
  const tail = raw.slice(core.length);
  const whole = { text: raw, glyphs: raw.length };
  if (!core || !tail) return whole;
  const squash = (s) => s.replace(/\s+/g, "");
  const own = squash(text);
  const at = own.indexOf(squash(core));
  const next = at >= 0 ? own.slice(at + squash(core).length) : "";
  // The longest start of the tail that is the element's own text ("mockups/" then "..."), then an ellipsis.
  let k = tail.length;
  while (k > 0 && !next.startsWith(squash(tail.slice(0, k)))) k -= 1;
  if (k === tail.length) return whole;
  while (k > 0 && /\s/u.test(tail[k - 1])) k -= 1;
  const dots = tail.slice(k).match(/^\s*(?:…|\.\.\.)/u);
  // The box ends at the element's last own character: one "…" glyph is often read as three dots.
  return { text: core + tail.slice(0, k) + (dots ? dots[0] : ""), glyphs: core.length + k };
}

/**
 * The leading edge of the first element drawn after `box` on its row (a delivery tick, a button):
 * Vision's line box can run on over an icon there, which is that element's drawing, not this text.
 */
function nextOnRow(frames, box, cy) {
  let x = Infinity;
  for (const f of frames) {
    if (f.x1 >= box.x2 - EDGE && cy >= f.y1 && cy <= f.y2 && f.x1 < x) x = f.x1;
  }
  return x;
}

function fmt(b) {
  return `[${b.x1.toFixed(3)},${b.y1.toFixed(3)}..${b.x2.toFixed(3)},${b.y2.toFixed(3)}]`;
}
