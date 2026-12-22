/**
 * What the bot has written in the running turn and the memory's log does not have yet. An engine logs a turn when it
 * ends; when the engine's process or the daemon ends first, this is all that is left of it (memory-host.ts cutOff).
 * It is kept in the profile (`turn-text.json`) too, for a daemon that is killed: each finished text at once, the one
 * being written at most every SAVE_MS, never per token.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SAVE_MS = 500;
/** The receipt of a text logged from here: a resumed session's transcript may have it too (memory-host.ts append). */
const RECEIPT = "cut:";
/** What the bot and the chat read after a text that was cut off. */
const MARK = "\n\n[Cut off here: this turn was ended before the answer was finished.]";

export const cutReceipt = (id: string) => RECEIPT + id;
export const isCut = (e: { kind: string; receipt?: string } | undefined) => e?.kind === "talk" && !!e.receipt?.startsWith(RECEIPT);
export const marked = (text: string) => text + MARK;
export const unmarked = (text: string) => (text.endsWith(MARK) ? text.slice(0, -MARK.length) : text);

export class TurnText {
  private texts: string[] = [];
  /** The last text is still being written. */
  private open = false;
  /** The turn ended by itself; only its log is missing. */
  private ended = false;
  private savedAt = 0;
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, "turn-text.json");
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as { texts?: unknown; open?: unknown; ended?: unknown };
      if (Array.isArray(saved.texts)) this.texts = saved.texts.filter((t) => typeof t === "string");
      this.open = saved.open === true;
      this.ended = saved.ended === true;
    } catch {}
  }

  /** A text of the turn, the whole of it so far; `partial`: more of it comes. */
  add(text: string, partial: boolean) {
    if (!text.trim()) return;
    if (this.open) this.texts.pop();
    this.texts.push(text.trim());
    this.open = partial;
    this.ended = false;
    if (partial && Date.now() - this.savedAt < SAVE_MS) return;
    if (partial) this.savedAt = Date.now();
    this.save();
  }

  end() {
    this.ended = true;
    if (this.texts.length) this.save();
  }

  clear() {
    if (this.texts.length) rmSync(this.file, { force: true });
    this.texts = [];
    this.open = this.ended = false;
    this.savedAt = 0;
  }

  /** The texts to log, the one the turn was cut off at marked; none are left. */
  take(): string[] {
    const texts = this.texts;
    if (texts.length && (this.open || !this.ended)) texts.push(marked(texts.pop()!));
    this.clear();
    return texts;
  }

  /** A failed write costs only what a killed daemon would leave: the turn goes on. */
  private save() {
    try {
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ texts: this.texts, open: this.open, ended: this.ended }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {}
  }
}
