// The screen as Maestro 2.13 sees it, from the XCTest driver's raw accessibility tree: the same
// TreeNode JSON as `maestro hierarchy` (attribute names and order, bounds, off-screen elements
// dropped) and the same element lookup as Maestro's selectors (text / id regexes, deepest match),
// so a flow finds and taps exactly what it found and tapped under Maestro.
// Sources: maestro-client IOSDriver.mapViewHierarchy, ViewHierarchy.filterOutOfBounds,
// UiElement.getVisiblePercentage, Filters.textMatches/idMatches/deepestMatchingElement,
// Orchestra.buildFilter, ViewHierarchy.refreshElement.

// XCUIElementType values Maestro treats as checkable (checkBox, switch, toggle).
const CHECKABLE = new Set([12, 40, 41]);

/** The driver's AXElement tree -> Maestro's TreeNode (IOSDriver.mapViewHierarchy). */
export function axToTree(e) {
  const f = e.frame ?? {};
  const x = f.X ?? 0, y = f.Y ?? 0, w = f.Width ?? 0, h = f.Height ?? 0;
  // Kotlin Float.toInt(): truncation toward zero.
  const bounds = `[${Math.trunc(x)},${Math.trunc(y)}][${Math.trunc(x + w)},${Math.trunc(y + h)}]`;
  const title = e.title ?? null;
  const value = e.value ?? null;
  const checked = CHECKABLE.has(e.elementType) && value === "1";
  const enabled = Boolean(e.enabled), focused = Boolean(e.hasFocus), selected = Boolean(e.selected);
  return {
    attributes: {
      accessibilityText: e.label ?? "",
      title: title ?? "",
      value: value ?? "",
      // title?.ifEmpty { value } ?: ""
      text: title == null ? "" : (title === "" ? (value ?? "") : title),
      hintText: e.placeholderValue ?? "",
      "resource-id": e.identifier ?? "",
      bounds,
      enabled: String(enabled),
      focused: String(focused),
      selected: String(selected),
      checked: String(checked),
    },
    children: (e.children ?? []).map(axToTree),
    enabled,
    focused,
    checked,
    selected,
  };
}

/** "[x1,y1][x2,y2]" -> { x, y, width, height } (UiElement), or null without bounds. */
export function boundsOf(node) {
  const s = node?.attributes?.bounds;
  if (s == null) return null;
  const a = s.replace("][", ",").replace(/^\[/, "").replace(/\]$/, "").split(",").map((v) => {
    if (!/^-?\d+$/.test(v.trim())) throw new Error(`bad bounds ${s}`);
    return Number(v);
  });
  return { x: a[0], y: a[1], width: a[2] - a[0], height: a[3] - a[1] };
}

/** Bounds.center() with Kotlin Int division. */
export function center(b) {
  return { x: b.x + Math.trunc(b.width / 2), y: b.y + Math.trunc(b.height / 2) };
}

export function visiblePercentage(b, sw, sh) {
  if (b.width === 0 && b.height === 0) return 0;
  if (b.x <= 0 && b.y <= 0 && b.x + b.width >= sw && b.y + b.height >= sh) return 1;
  const vx = Math.max(0, Math.min(b.x + b.width, sw) - Math.max(b.x, 0));
  const vy = Math.max(0, Math.min(b.y + b.height, sh) - Math.max(b.y, 0));
  return (vx * vy) / (b.width * b.height);
}

/** TreeNode.filterOutOfBounds: drops elements under 10 % on screen with nothing kept inside. */
export function filterOutOfBounds(node, sw, sh) {
  if (node.attributes?.ignoreBoundsFiltering === "true") return node;
  const kids = (node.children ?? []).map((c) => filterOutOfBounds(c, sw, sh)).filter(Boolean);
  let b = null;
  try { b = boundsOf(node); } catch { b = null; }
  const pct = b ? visiblePercentage(b, sw, sh) : 0;
  if (pct < 0.1 && kids.length === 0) return null;
  return { ...node, children: kids };
}

/** ViewHierarchy.from: the raw tree filtered to the screen, or whole when nothing is on it. */
export function screenTree(raw, device) {
  return filterOutOfBounds(raw, device.widthPoints, device.heightPoints) ?? raw;
}

export function aggregate(node) {
  const out = [];
  (function walk(n) { out.push(n); for (const c of n.children ?? []) walk(c); })(node);
  return out;
}

/** Kotlin Regex(pattern, IGNORE_CASE, DOT_MATCHES_ALL, MULTILINE).matches(): the whole string.
 * An invalid pattern matches its literal text (toRegexSafe). */
export function maestroRegex(pattern) {
  let re;
  try {
    re = new RegExp(`(?:${pattern})(?![\\s\\S])`, "imsy");
  } catch {
    re = new RegExp(`(?:${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?![\\s\\S])`, "imsy");
  }
  return {
    pattern,
    matches(v) { re.lastIndex = 0; return re.test(v); },
  };
}

function textValueMatches(rx, value) {
  if (value == null) return false;
  const stripped = value.replace(/\n/g, " ");
  return rx.matches(value) || rx.pattern === value || rx.matches(stripped) || rx.pattern === stripped;
}

/** Filters.textMatches for one node: text, hintText or accessibilityText. */
export function textMatchesNode(rx, n) {
  const a = n.attributes ?? {};
  return textValueMatches(rx, a.text) || textValueMatches(rx, a.hintText) || textValueMatches(rx, a.accessibilityText);
}

/** Filters.idMatches for one node: the whole id, or the part after its last "/". */
export function idMatchesNode(rx, n) {
  const v = n.attributes?.["resource-id"];
  if (v == null) return false;
  return rx.matches(v) || rx.matches(v.slice(v.lastIndexOf("/") + 1));
}

/** A flow selector ("text" string, or { text?, id?, optional? }) -> { describe, matches(node) }. */
export function selectorOf(sel) {
  const s = typeof sel === "string" ? { text: sel } : sel ?? {};
  for (const k of Object.keys(s)) {
    if (!["text", "id", "optional", "waitToSettleTimeoutMs", "point"].includes(k)) throw new Error(`unsupported selector field ${k}`);
  }
  const text = s.text != null ? maestroRegex(String(s.text)) : null;
  const id = s.id != null ? maestroRegex(String(s.id)) : null;
  const parts = [];
  if (text) parts.push(`Text matching regex: ${s.text}`);
  if (id) parts.push(`Id matching regex: ${s.id}`);
  // Maestro's step names: Tap on "X" / Tap on id: X.
  const short = text && !id ? `"${s.text}"` : id && !text ? `id: ${s.id}` : parts.join(", ");
  return {
    description: parts.join(", "),
    short,
    optional: s.optional === true,
    matches: (n) => (!text || textMatchesNode(text, n)) && (!id || idMatchesNode(id, n)),
  };
}

/** Filters.deepestMatchingElement over the aggregate list, first hit: in each subtree the matches
 * of its children win over the node itself. The root's result already holds every other node's. */
export function findDeepest(root, matches) {
  function deepest(n) {
    const kids = [];
    for (const c of n.children ?? []) kids.push(...deepest(c));
    if (kids.length) return kids;
    return matches(n) ? [n] : [];
  }
  const hit = deepest(root)[0] ?? null;
  // toUiElementOrNull: a node without bounds is no element.
  return hit && hit.attributes?.bounds != null ? hit : null;
}

function withoutBounds(a) {
  const rest = { ...a };
  delete rest.bounds;
  return rest;
}

function sameMap(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

/** ViewHierarchy.refreshElement: the one node whose attributes other than bounds equal node's. */
export function refreshElement(root, node) {
  const want = withoutBounds(node.attributes);
  const hits = aggregate(root).filter((n) => sameMap(withoutBounds(n.attributes), want));
  return hits.length === 1 ? hits[0] : null;
}

/** Structural equality of two trees (Kotlin data class equals). */
export function sameTree(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
