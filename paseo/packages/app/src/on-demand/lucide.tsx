import { createElement, forwardRef, useEffect, useState, type ReactElement } from "react";
import Svg, { Circle, Ellipse, Line, Path, Polygon, Polyline, Rect } from "react-native-svg";
import type { LucideIcon, LucideProps } from "lucide-react-native";
import { useLucideContext } from "lucide-react-native/context";
import LUCIDE_TABLE_ASSET from "./lucide-icons.txt";
import { readTextAsset } from "./text-asset";

/**
 * Lucide icons named at run time (plugin and bot icons). Code imports the icons it knows one by one
 * (`lucide-react-native/icons/<name>`); every other drawing lives in lucide-icons.txt, an asset read
 * on first use (R6), written by scripts/build-lucide-table.mjs.
 */
export type LucideNode = ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]>;

interface LucideTable {
  version: string;
  names: Record<string, string>;
  icons: Record<string, LucideNode>;
}

let table: LucideTable | null = null;
let pending: Promise<LucideTable> | null = null;

/** Reads lucide-icons.txt; the app reads the asset, a test may pass a reader of the file. */
export type LucideTableReader = () => Promise<string>;
const readTableAsset: LucideTableReader = () => readTextAsset(LUCIDE_TABLE_ASSET);

export function loadLucideTable(read: LucideTableReader = readTableAsset): Promise<LucideTable> {
  if (table) return Promise.resolve(table);
  pending ??= read().then((text) => {
    table = JSON.parse(text) as LucideTable;
    return table;
  });
  pending.catch(() => {
    pending = null;
  });
  return pending;
}

/** The drawing of a Lucide icon by any exported name (`Package`, `PackageIcon`, `LucidePackage`). */
export async function lucideNodeByName(
  name: string,
  read?: LucideTableReader,
): Promise<LucideNode | null> {
  const loaded = await loadLucideTable(read);
  const file = Object.hasOwn(loaded.names, name) ? loaded.names[name] : undefined;
  return file ? (loaded.icons[file] ?? null) : null;
}

/** Lucide export names are PascalCase identifiers; the table says later whether one exists. */
export function isLucideIconName(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

const ELEMENTS: Record<string, Parameters<typeof createElement>[0]> = {
  path: Path,
  circle: Circle,
  rect: Rect,
  line: Line,
  polyline: Polyline,
  polygon: Polygon,
  ellipse: Ellipse,
};

function camel(attribute: string): string {
  return attribute.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function useLucideNode(name: string): LucideNode | null {
  const [node, setNode] = useState<LucideNode | null>(() => {
    const file = table && Object.hasOwn(table.names, name) ? table.names[name] : undefined;
    return file && table ? (table.icons[file] ?? null) : null;
  });
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const found = await lucideNodeByName(name);
        if (!found) console.warn(`[lucide] unknown icon ${name}`);
        if (live) setNode(found);
      } catch (error) {
        console.warn("[lucide] icon table failed to load", error);
      }
    })();
    return () => {
      live = false;
    };
  }, [name]);
  return node;
}

function NamedLucideGlyph({
  name,
  size = 24,
  color = "currentColor",
  strokeWidth,
  absoluteStrokeWidth,
  ...rest
}: LucideProps & { name: string }): ReactElement {
  const node = useLucideNode(name);
  // The app's LucideProvider (app/_layout.tsx) sets the stroke for every icon; honour it here too.
  const context = useLucideContext();
  strokeWidth ??= context?.strokeWidth ?? 2;
  const numericSize = Number(size);
  const stroke = absoluteStrokeWidth ? (Number(strokeWidth) * 24) / numericSize : strokeWidth;
  return (
    <Svg
      {...rest}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {(node ?? []).map(([tag, attrs], index) => {
        const element = ELEMENTS[tag];
        if (!element) return null;
        const props: Record<string, unknown> = { key: String(attrs.key ?? index) };
        for (const [attribute, value] of Object.entries(attrs)) {
          if (attribute !== "key") props[camel(attribute)] = value;
        }
        return createElement(element, props);
      })}
    </Svg>
  );
}

const components = new Map<string, LucideIcon>();

/** A component for a Lucide icon named at run time; it draws once the table has loaded. */
export function lucideIconByName(name: string): LucideIcon {
  let component = components.get(name);
  if (!component) {
    const NamedIcon = forwardRef<unknown, LucideProps>(function NamedIcon(props, _ref) {
      return <NamedLucideGlyph {...props} name={name} />;
    });
    NamedIcon.displayName = name;
    component = NamedIcon as unknown as LucideIcon;
    components.set(name, component);
  }
  return component;
}
