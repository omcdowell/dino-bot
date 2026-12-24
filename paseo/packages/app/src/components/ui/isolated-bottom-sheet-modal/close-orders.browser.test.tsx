/**
 * A close of a sheet, asked for at every point of its opening and closing, on the real
 * `@gorhom/bottom-sheet` with its animation frames held: each frame is let through by the test, so an
 * order that takes one unlucky frame in the app is an ordinary, repeatable case here.
 */
import React, { useCallback, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { Text, View, type ViewStyle } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

const frames = vi.hoisted(() => {
  const real = globalThis.requestAnimationFrame.bind(globalThis);
  const realCancel = globalThis.cancelAnimationFrame.bind(globalThis);
  const realNow = performance.now.bind(performance);
  let queue = new Map<number, FrameRequestCallback>();
  let nextId = 1_000_000;
  let held = false;
  let clock = 0;
  /** Steps that still need a frame of the browser, which is where it measures what changed. */
  let unmeasured = 0;
  const tick = () =>
    new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.addEventListener("message", () => {
        channel.port1.close();
        resolve();
      });
      channel.port1.start();
      channel.port2.postMessage(null);
    });
  const measure = () => {
    unmeasured = 8;
  };
  new MutationObserver(measure).observe(document, { childList: true, subtree: true });
  globalThis.requestAnimationFrame = (callback) => {
    if (!held) return real(callback);
    nextId += 1;
    queue.set(nextId, callback);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => {
    if (!queue.delete(id)) realCancel(id);
  };
  performance.now = () => (held ? clock : realNow());
  return {
    measure,
    hold() {
      clock = realNow();
      held = true;
    },
    release() {
      held = false;
      const callbacks = [...queue.values()];
      queue = new Map();
      for (const callback of callbacks) real(callback);
    },
    /** One frame of the app. React commits and layout events in between are the browser's own. */
    async step() {
      if (unmeasured > 0) {
        unmeasured -= 1;
        await new Promise((resolve) => real(resolve));
      }
      await tick();
      await tick();
      clock += 1000 / 60;
      const callbacks = [...queue.values()];
      queue = new Map();
      for (const callback of callbacks) callback(clock);
    },
  };
});

import { BottomSheetModalProvider, BottomSheetView } from "@gorhom/bottom-sheet";
import { IsolatedBottomSheetModal, useIsolatedBottomSheetVisibility } from ".";

const FILL: ViewStyle = { flex: 1 };
const WIDTH = 390;
const HEIGHT = 844;
/** More frames than an opening or a closing takes. */
const SETTLED = 70;
/** No i18n instance is set up here, so a label is its key. */
const BACKDROP = '[aria-label="common.bottomSheetBackdrop"]';

/** Reanimated styles DOM nodes through `require`, which this runner has not; it falls back to this. */
type AnimatedStyle = Record<string, unknown> & { transform?: Record<string, number>[] };
Object.assign(HTMLElement.prototype, {
  setNativeProps(this: HTMLElement, { style }: { style: AnimatedStyle }) {
    for (const [key, value] of Object.entries(style)) {
      if (key === "transform") {
        this.style.transform = (style.transform ?? [])
          .flatMap((entry) => Object.entries(entry))
          .map(([name, amount]) => `${name}(${amount}${name.startsWith("translate") ? "px" : ""})`)
          .join(" ");
      } else if (key !== "pointerEvents") {
        const unit = typeof value === "number" && key !== "opacity" ? "px" : "";
        this.style.setProperty(
          key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`),
          `${String(value)}${unit}`,
        );
      }
    }
  },
});

interface SheetState {
  isMounted: boolean;
  visible: boolean;
  contentHeight: number;
}
const CLOSED: SheetState = { isMounted: true, visible: false, contentHeight: 200 };

function Sheet({
  name,
  visible,
  contentHeight,
  onClose,
  onHidden,
}: SheetState & { name: string; onClose: () => void; onHidden: () => void }) {
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible,
    isEnabled: true,
    onClose,
  });
  const handleChange = useCallback(
    (index: number) => {
      handleSheetChange(index);
      if (index === -1) onHidden();
    },
    [handleSheetChange, onHidden],
  );
  const contentStyle = useMemo(() => ({ height: contentHeight }), [contentHeight]);
  return (
    <IsolatedBottomSheetModal
      ref={sheetRef}
      contextBridge={null}
      enableDynamicSizing
      onChange={handleChange}
      onDismiss={handleSheetDismiss}
      backdropOpacity={0.45}
      enablePanDownToClose
      accessible={false}
    >
      <BottomSheetView>
        <View testID={name} style={contentStyle}>
          <Text>{`${name} ${contentHeight}`}</Text>
        </View>
      </BottomSheetView>
    </IsolatedBottomSheetModal>
  );
}

/** An app of its own with two sheets, `menu` and `above`. Several can share the page. */
class Stage {
  readonly element = document.createElement("div");
  readonly closeRequests: string[] = [];
  /** Runs when a sheet reports that it is down, before the library reports its dismissal. */
  onHidden: () => void = () => {};
  private readonly root: Root;
  private readonly setters: Record<string, (next: Partial<SheetState>) => void> = {};

  constructor() {
    this.element.style.cssText = `position:fixed;top:0;left:0;width:${WIDTH}px;height:${HEIGHT}px;display:flex`;
    document.body.append(this.element);
    this.root = createRoot(this.element);
    const { setters, closeRequests } = this;
    const reportHidden = () => this.onHidden();
    const Owner = ({ name }: { name: string }) => {
      const [state, setState] = useState(CLOSED);
      setters[name] = (next) => setState((previous) => ({ ...previous, ...next }));
      const handleClose = useCallback(() => {
        closeRequests.push(name);
        setState((previous) => ({ ...previous, visible: false }));
      }, [name]);
      const handleHidden = useCallback(() => reportHidden(), []);
      return state.isMounted ? (
        <Sheet name={name} {...state} onClose={handleClose} onHidden={handleHidden} />
      ) : null;
    };
    flushSync(() =>
      this.root.render(
        <GestureHandlerRootView style={FILL}>
          <BottomSheetModalProvider>
            <Owner name="menu" />
            <Owner name="above" />
          </BottomSheetModalProvider>
        </GestureHandlerRootView>,
      ),
    );
  }

  /** What the owner does, committed at once. */
  set(next: Partial<SheetState>, name = "menu"): void {
    flushSync(() => this.setters[name]?.(next));
  }

  open(name = "menu"): void {
    this.set({ visible: true }, name);
  }

  close(name = "menu"): void {
    this.set({ visible: false }, name);
  }

  /** A finger that drags the sheet down by its content and lets go. */
  async swipeDown(name = "menu"): Promise<void> {
    const content = this.element.querySelector(`[data-bottom-sheet-host] [data-testid="${name}"]`);
    const from = HEIGHT - 150;
    const move = (type: string, clientY: number) =>
      content?.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: type === "pointermove" ? -1 : 0,
          buttons: type === "pointerup" ? 0 : 1,
          clientX: WIDTH / 2,
          clientY,
        }),
      );
    move("pointerdown", from);
    for (let distance = 20; distance <= 140; distance += 20) {
      move("pointermove", from + distance);
      await step();
    }
    move("pointerup", from + 140);
  }

  resize(height: number): void {
    this.element.style.height = `${height}px`;
    frames.measure();
  }

  backdrops(): HTMLElement[] {
    return [...this.element.querySelectorAll<HTMLElement>(BACKDROP)];
  }

  /** The names of the sheets whose content is within the screen, lowest first. */
  shown(): string[] {
    return [...this.element.querySelectorAll<HTMLElement>("[data-bottom-sheet-host] [data-testid]")]
      .filter((content) => {
        const { bottom, height } = content.getBoundingClientRect();
        return height > 0 && Math.round(bottom) <= HEIGHT;
      })
      .map((content) => content.dataset.testid ?? "");
  }

  /** How far the sheet's content is above the bottom edge; `null` when it is not laid out. */
  risen(name = "menu"): number | null {
    const content = this.element.querySelector(`[data-bottom-sheet-host] [data-testid="${name}"]`);
    return content && HEIGHT - content.getBoundingClientRect().top;
  }

  /** Runs once the sheet is in the page, before the browser has measured it. */
  onceMounted(run: () => void): Promise<void> {
    return new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (this.backdrops().length === 0) return;
        observer.disconnect();
        run();
        resolve();
      });
      observer.observe(this.element, { childList: true, subtree: true });
    });
  }

  unmount(): void {
    this.root.unmount();
    this.element.remove();
  }
}

let stages: Stage[] = [];
function stage(): Stage {
  const next = new Stage();
  stages.push(next);
  return next;
}

async function step(count = 1): Promise<void> {
  for (let index = 0; index < count; index += 1) await frames.step();
}

async function stepUntil(reached: () => boolean): Promise<void> {
  for (let index = 0; index < SETTLED; index += 1) {
    if (reached()) return;
    await step();
  }
  throw new Error("The sheet did not get there");
}

/** The sheet is gone, its owner did not have to say so twice, and the next one works. */
async function expectClosedAndUsable(sheet: Stage): Promise<void> {
  await step(SETTLED);
  expect(sheet.backdrops()).toHaveLength(0);
  expect(sheet.closeRequests).toEqual([]);
  await expectOpensAndCloses(sheet);
}

async function expectOpensAndCloses(sheet: Stage): Promise<void> {
  sheet.set({ isMounted: true, visible: true });
  await step(SETTLED);
  await expectShownAndClosable(sheet);
}

async function expectShownAndClosable(sheet: Stage): Promise<void> {
  expect(sheet.shown()).toEqual(["menu"]);
  expect(sheet.closeRequests).toEqual([]);
  sheet.backdrops().at(-1)?.click();
  await step(SETTLED);
  expect(sheet.backdrops()).toHaveLength(0);
  expect(sheet.closeRequests).toEqual(["menu"]);
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(WIDTH, HEIGHT);
  stages = [];
  frames.hold();
});

afterEach(() => {
  for (const each of stages) each.unmount();
  frames.release();
});

/** Brings a sheet to a point of its life and runs `act` exactly there. */
type Point = (sheet: Stage, act: () => void) => Promise<void>;
const POINTS: Record<string, Point> = {
  "before the sheet is mounted": async (sheet, act) => {
    sheet.open();
    act();
  },
  "mounted, before its first layout": async (sheet, act) => {
    const mounted = sheet.onceMounted(act);
    sheet.open();
    await step(3);
    await mounted;
  },
  "laid out, before it moves": async (sheet, act) => {
    sheet.open();
    await stepUntil(() => sheet.risen() !== null);
    act();
  },
  "in the first frame it moves": async (sheet, act) => {
    sheet.open();
    await stepUntil(() => (sheet.risen() ?? 0) > 0);
    act();
  },
  "half way up": async (sheet, act) => {
    sheet.open();
    await stepUntil(() => (sheet.risen() ?? 0) > 100);
    act();
  },
  "a frame before its opening ends": async (sheet, act) => {
    sheet.open();
    await stepUntil(() => (sheet.risen() ?? 0) > CLOSED.contentHeight - 0.02);
    expect(sheet.risen()).toBeLessThan(CLOSED.contentHeight);
    act();
  },
  "in the frame its opening ends": async (sheet, act) => {
    sheet.open();
    await stepUntil(() => sheet.risen() === CLOSED.contentHeight);
    act();
  },
  "while it is already closing": async (sheet, act) => {
    sheet.open();
    await step(SETTLED);
    sheet.close();
    await step(4);
    act();
  },
};

describe.each(Object.entries(POINTS))("a sheet closed %s", (_name, reach) => {
  it("is gone", async () => {
    const sheet = stage();
    await reach(sheet, () => sheet.close());
    await expectClosedAndUsable(sheet);
  });

  it("is gone when its content changes with the close", async () => {
    const sheet = stage();
    await reach(sheet, () => sheet.set({ visible: false, contentHeight: 240 }));
    await expectClosedAndUsable(sheet);
  });

  it("is gone when its owner leaves the page", async () => {
    const sheet = stage();
    await reach(sheet, () => sheet.set({ isMounted: false, visible: false }));
    await step(SETTLED);
    expect(sheet.backdrops()).toHaveLength(0);
    // The sheet never heard its owner say `visible: false`, so it may report its own closing.
    sheet.closeRequests.length = 0;
    await expectOpensAndCloses(sheet);
  });

  it("is gone when the screen changes size while it closes", async () => {
    const sheet = stage();
    await reach(sheet, () => sheet.close());
    await step(2);
    sheet.resize(HEIGHT - 60);
    await step(SETTLED);
    expect(sheet.backdrops()).toHaveLength(0);
    sheet.resize(HEIGHT);
    await expectOpensAndCloses(sheet);
  });

  it("is open and usable when it is opened again at once", async () => {
    const sheet = stage();
    await reach(sheet, () => {
      sheet.close();
      sheet.open();
    });
    await step(2 * SETTLED);
    await expectShownAndClosable(sheet);
  });
});

describe("a sheet closed in any frame of its opening", () => {
  /** One sheet per frame, side by side: sheet `n` is closed in frame `n`. */
  async function framesLeftOpen(
    contentHeight: number,
    changesAfterClose: number,
  ): Promise<number[]> {
    const sheets = Array.from({ length: 50 }, stage);
    for (const sheet of sheets) sheet.open();
    for (let frame = -5; frame < sheets.length + 5; frame += 1) {
      sheets[frame - changesAfterClose]?.set({ contentHeight });
      sheets[frame]?.close();
      if (frame >= 0) await step();
    }
    await step(SETTLED);
    return sheets.flatMap((sheet, frame) => (sheet.backdrops().length > 0 ? [frame] : []));
  }

  it.each([
    ["with the same content", 200, 0],
    ["with taller content", 230, 0],
    ["with shorter content", 160, 0],
    ["four frames after its content grew", 230, -4],
    ["a frame after its content grew", 230, -1],
    ["a frame after its content shrank", 160, -1],
    ["a frame before its content grows", 230, 1],
    ["a frame before its content shrinks", 160, 1],
    ["four frames before its content grows", 230, 4],
  ])("is gone, %s", async (_name, contentHeight, changesAfterClose) => {
    expect(await framesLeftOpen(contentHeight, changesAfterClose)).toEqual([]);
  });
});

describe("a backdrop pressed", () => {
  it.each(Object.entries(POINTS))("%s closes the sheet once", async (name, reach) => {
    const sheet = stage();
    let wasPressed = false;
    await reach(sheet, () => {
      const backdrop = sheet.backdrops().at(-1);
      wasPressed = backdrop !== undefined;
      backdrop?.click();
      if (!wasPressed) sheet.close();
    });
    await step(SETTLED);
    expect(sheet.backdrops()).toHaveLength(0);
    // The owner that already closed it is not told.
    const isTold = wasPressed && name !== "while it is already closing";
    expect(sheet.closeRequests).toEqual(isTold ? ["menu"] : []);
    sheet.closeRequests.length = 0;
    await expectOpensAndCloses(sheet);
  });
});

describe("stacked sheets", () => {
  it.each(Object.entries(POINTS))(
    "keep the lower one when the upper is closed %s",
    async (_name, reach) => {
      const sheet = stage();
      sheet.open("menu");
      await step(SETTLED);
      const upper = Object.assign(Object.create(sheet) as Stage, {
        open: () => sheet.open("above"),
        close: () => sheet.close("above"),
        risen: () => sheet.risen("above"),
        onceMounted: (run: () => void) =>
          new Promise<void>((resolve) => {
            const observer = new MutationObserver(() => {
              if (sheet.backdrops().length < 2) return;
              observer.disconnect();
              run();
              resolve();
            });
            observer.observe(sheet.element, { childList: true, subtree: true });
          }),
      });
      await reach(upper, () => sheet.close("above"));
      await step(SETTLED);
      expect(sheet.shown()).toEqual(["menu"]);
      expect(sheet.backdrops()).toHaveLength(1);

      sheet.open("above");
      await step(SETTLED);
      expect(sheet.shown()).toEqual(["menu", "above"]);
      sheet.backdrops().at(-1)?.click();
      await step(SETTLED);
      expect(sheet.shown()).toEqual(["menu"]);
      expect(sheet.closeRequests).toEqual(["above"]);
      sheet.closeRequests.length = 0;
      await expectShownAndClosable(sheet);
    },
  );
});

describe("a sheet swiped down", () => {
  /** Swipes an open sheet and runs `act` when it is down and its dismissal is not reported yet. */
  async function swipe(sheet: Stage, act: () => void): Promise<void> {
    sheet.open();
    await step(SETTLED);
    let timesDown = 0;
    sheet.onHidden = () => {
      timesDown += 1;
      if (timesDown === 1) act();
    };
    await sheet.swipeDown();
    expect(timesDown).toBe(0);
    await step(2 * SETTLED);
    expect(timesDown).toBe(1);
  }

  it("is gone and tells its owner once", async () => {
    const sheet = stage();
    await swipe(sheet, () => {});
    expect(sheet.backdrops()).toHaveLength(0);
    expect(sheet.closeRequests).toEqual(["menu"]);
    sheet.closeRequests.length = 0;
    await expectOpensAndCloses(sheet);
  });

  it("is gone when its owner closes it before the dismissal is reported", async () => {
    const sheet = stage();
    await swipe(sheet, () => sheet.close());
    await expectClosedAndUsable(sheet);
  });

  it("is open and usable when its owner closes it and opens it again before that", async () => {
    const sheet = stage();
    await swipe(sheet, () => {
      sheet.close();
      sheet.open();
    });
    await expectShownAndClosable(sheet);
  });
});
