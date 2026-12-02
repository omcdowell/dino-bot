import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { clampMobilePanelPosition, resolveMobilePanelGestureTarget } from "@/mobile-panels/model";
import { selectMobilePanel, type MobilePanelSelection } from "@/stores/panel-store/state";

// Phones once reached the old workspace sidebar (the compact left drawer) from a chat: by an edge
// swipe or the menu button while the home was still loading, by a keyboard or command-center
// toggle, or by a drag left a little open. Phones have no drawer now: it cannot be selected,
// dragged in or mounted. These checks fail if any of the three returns.

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PHONE = { hasCompactSidebar: false };
const COMPACT_WEB = { hasCompactSidebar: true };

function parse(relative: string): ts.SourceFile {
  return ts.createSourceFile(
    relative,
    readFileSync(path.join(SRC, relative), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function walk(source: ts.SourceFile, visit: (node: ts.Node) => void) {
  function step(node: ts.Node) {
    visit(node);
    ts.forEachChild(node, step);
  }
  step(source);
}

function jsxAttribute(element: ts.JsxSelfClosingElement, name: string): string | undefined {
  for (const property of element.attributes.properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === name) {
      return property.initializer?.getText();
    }
  }
  return undefined;
}

describe("phones have no compact left drawer", () => {
  const atAgent: MobilePanelSelection = { target: "agent", revision: 0 };

  it("refuses to select the drawer, and still opens the explorer", () => {
    expect(selectMobilePanel(atAgent, "agent-list", PHONE)).toBe(atAgent);
    expect(selectMobilePanel(atAgent, "file-explorer", PHONE)).toEqual({
      target: "file-explorer",
      revision: 1,
    });
  });

  it("selects compact panels only through selectMobilePanel, told whether the drawer exists", () => {
    const store = parse(path.join("stores", "panel-store", "index.ts"));
    const layouts: string[] = [];
    let directSelections = 0;
    walk(store, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression.getText(store);
      if (callee === "selectMobilePanel") layouts.push(node.arguments[2]?.getText(store) ?? "");
      if (callee === "setMobilePanelTarget") directSelections += 1;
    });
    expect(directSelections).toBe(0);
    expect(layouts.length).toBeGreaterThan(0);
    for (const layout of layouts) {
      expect(layout.replace(/\s+/g, " ")).toBe("{ hasCompactSidebar: supportsCompactSidebar(), }");
    }
  });

  it("cannot drag the drawer in, not even a strip of it", () => {
    expect(clampMobilePanelPosition(-0.09, false)).toBe(0);
    expect(clampMobilePanelPosition(-1, false)).toBe(0);
    expect(clampMobilePanelPosition(0.4, false)).toBe(0.4);
    expect(resolveMobilePanelGestureTarget("agent-list", false)).toBe("agent");
    expect(resolveMobilePanelGestureTarget("file-explorer", false)).toBe("file-explorer");
  });

  it("never mounts the sidebar in the compact app layout on phones", () => {
    const layout = parse(path.join("app", "_layout.tsx"));
    const mounts: ts.JsxSelfClosingElement[] = [];
    let compactMount: string | undefined;
    walk(layout, (node) => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(layout) === "SidebarChrome") {
        mounts.push(node);
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(layout) === "compactSidebarMounted" &&
        node.initializer
      ) {
        compactMount = node.initializer.getText(layout);
      }
    });

    expect(compactMount).toMatch(/&& supportsCompactSidebar\(\)$/);
    expect(mounts.length).toBeGreaterThan(0);
    for (const mount of mounts) {
      expect(jsxAttribute(mount, "mounted")).toMatch(
        /^\{isCompactLayout \? compactSidebarMounted :/,
      );
      expect(jsxAttribute(mount, "visible")).toMatch(
        /^\{isCompactLayout \? compactSidebarMounted :/,
      );
    }
  });
});

describe("compact web keeps its drawer", () => {
  it("selects and drags the drawer as before", () => {
    expect(selectMobilePanel({ target: "agent", revision: 0 }, "agent-list", COMPACT_WEB)).toEqual({
      target: "agent-list",
      revision: 1,
    });
    expect(clampMobilePanelPosition(-0.5, true)).toBe(-0.5);
    expect(resolveMobilePanelGestureTarget("agent-list", true)).toBe("agent-list");
  });
});
