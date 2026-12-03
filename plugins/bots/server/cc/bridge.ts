/**
 * The Claude Code side of a bot (engine contract U3): how the bot's Claude Code gets the inbox's messages and how its
 * mods reach the memory. It types each message into the TUI (deliver.ts) or sends it to the SDK session, matches the
 * ack (the mods' prompt.submit hook, the transcript, or the SDK's id), gives up on one never seen, and serves the
 * mods' HTTP calls (routes), turning them into the memory host's calls (memory-host.ts) and CcEngine's events.
 *
 * Behaviour is CcEngine's as it was: this is its Claude Code half, moved.
 */
import { plainPrompt, sameText, transcriptHas, type CcDelivery, type CcDeliveryEvent } from "./deliver";
import { BUSY_TURN_MS, retypable, type CcEngineOptions, type CcImage, type InboxItem, type MemoryHost } from "./memory-host";
import type { CcRunUsage } from "./usage";

/** A tool's images as the view mod posts them, those with bytes: `{ images }`, or nothing. */
const images = (v: unknown): { images?: CcImage[] } => {
  const list = (Array.isArray(v) ? v : []).flatMap((i): CcImage[] =>
    i && typeof i.data === "string" && i.data ? [typeof i.mimeType === "string" && i.mimeType ? { data: i.data, mimeType: i.mimeType } : { data: i.data }] : [],
  );
  return list.length ? { images: list } : {};
};

const ACK_MS = 8_000;
/** How long a given-up item can still be acked late (its hook after all). */
const LATE_MS = 30 * 60_000;
const MAX_TYPED = 3;
const BACKOFF_MAX_MS = 30_000;

/** A posted run report, checked: numbers only where numbers belong. */
export function runUsage(body: any): CcRunUsage | null {
  if (!body || typeof body.run !== "string" || !body.run) return null;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined);
  const c = body.context && typeof body.context === "object" ? body.context : {};
  const t = body.tokens && typeof body.tokens === "object" ? body.tokens : undefined;
  const context = { window: n(c.window), tokens: n(c.tokens), estimate: n(c.estimate) };
  return {
    run: body.run.slice(0, 200),
    context: Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined)),
    ...(n(body.costUsd) !== undefined ? { costUsd: n(body.costUsd) } : {}),
    ...(t
      ? {
          tokens: {
            input_tokens: n(t.input_tokens) ?? 0,
            output_tokens: n(t.output_tokens) ?? 0,
            cache_read_input_tokens: n(t.cache_read_input_tokens) ?? 0,
            cache_creation_input_tokens: n(t.cache_creation_input_tokens) ?? 0,
          },
        }
      : {}),
    ...(Array.isArray(body.rateLimits)
      ? {
          rateLimits: body.rateLimits
            .filter((r: any) => r && typeof r.kind === "string" && n(r.percentUsed) !== undefined)
            .slice(0, 8)
            .map((r: any) => ({ kind: r.kind, percentUsed: r.percentUsed, ...(typeof r.resetsAt === "string" ? { resetsAt: r.resetsAt } : {}) })),
        }
      : {}),
  };
}

export class CcBridge {
  /** The item typed and not yet acked; one at a time. */
  /** unmatched: the TUI took a typed prompt meanwhile that did not match the item (the item, changed past matching?). */
  private inflight: { item: InboxItem; typedAt: number; deadline: number; unmatched?: boolean } | null = null;
  /** Items given up lately (undelivered), by id: a hook that reports one after all runs it as its turn (late). */
  private givenUp = new Map<string, InboxItem & { at: number }>();
  private pumping = false;
  private retryAt = 0;
  private failures = 0;
  private blockedSince = 0;
  private lastWait = "";
  private pumpTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly h: MemoryHost,
    private readonly opts: CcEngineOptions,
  ) {}

  /** Looks for an item to type every `tickMs`. */
  start() {
    this.pumpTimer = setInterval(() => void this.pump(), this.opts.tickMs ?? 500);
    (this.pumpTimer as { unref?: () => void }).unref?.();
  }

  stop() {
    if (this.pumpTimer) clearInterval(this.pumpTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** An item is typed and not yet acked. */
  get typing() {
    return this.inflight !== null;
  }

  /**
   * The model and effort the TUI runs on, from the chat (the app's picker): the inbox mod's turn.step hook asks /run
   * at each main-loop step, so a switch applies from the next step, with no restart (unset: the TUI's own).
   */
  private run: { model?: string; effort?: string } = {};
  setRun(run: { model?: string; effort?: string }) {
    this.run = { ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}) };
  }

  private unsubscribe: (() => void) | null = null;
  /** The TUI to type into (the provider sets it once it knows the bot's herdr agent), or the SDK session to send to. */
  setDelivery(delivery: CcDelivery | undefined) {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.opts.delivery = delivery;
    if (delivery?.subscribe) this.unsubscribe = delivery.subscribe((e) => this.deliveryEvent(e));
  }

  /** A delivery that sees its own acks (the SDK runtime): the item by its id; no text is matched. */
  private deliveryEvent(e: CcDeliveryEvent) {
    if (this.h.closed) return;
    if (e.type === "permission" || e.type === "permission-done" || e.type === "rate-limits") return this.h.emit(e);
    // Being sent, or sent before and put back for a resend (a session gone, a refusal): its ack either way.
    const item = this.h.items.find((i) => i.id === e.id && (i.state === "delivering" || retypable(i)));
    if (item) {
      item.state = "delivering";
      return e.into ? this.merged(item, "id") : this.acked(item, "id");
    }
    const late = this.givenUp.get(e.id);
    if (late) this.lateAck(late, e.into);
  }

  private backoff(now = Date.now()) {
    this.failures++;
    this.retryAt = now + Math.min(BACKOFF_MAX_MS, 1000 * 2 ** (this.failures - 1));
  }

  /** The typed item was seen (the hook, or the transcript): it runs as the turn it started. */
  private acked(item: InboxItem, how: string) {
    if (item.state !== "delivering") return;
    item.state = "submitted";
    const f = this.inflight?.item === item ? this.inflight : null;
    if (f) this.inflight = null;
    this.failures = 0;
    this.retryAt = 0;
    Object.assign(this.h.turn, { running: true, since: Date.now() });
    this.h.saveInbox();
    this.h.deliveryLog({ ev: "acked", id: item.id, how, ms: f ? Date.now() - f.typedAt : null, typed: item.typed });
    this.h.emit({ type: "started", id: item.id, text: item.text });
  }

  /**
   * The typed item went into a turn that was running (a turn of the TUI's own started between the idle check and the
   * Enter): Claude Code answers it in that turn, but the turn's compaction does not carry it, so it is logged here.
   */
  private merged(item: InboxItem, how: string) {
    if (item.state !== "delivering") return;
    if (this.inflight?.item === item) this.inflight = null;
    this.failures = 0;
    this.retryAt = 0;
    this.h.memory.append("user", item.text, undefined, item.id);
    this.h.receipts.add(item.id);
    this.h.items = this.h.items.filter((i) => i !== item);
    this.h.saveInbox();
    this.h.deliveryLog({ ev: "merged", id: item.id, how, typed: item.typed });
    this.h.emit({ type: "merged", id: item.id, text: item.text });
  }

  /**
   * An item given up (undelivered) that the TUI took after all (its hook came late): it runs as its turn, or goes into
   * the running one, so the chat's error clears with that turn and its receipt is logged.
   */
  private lateAck(g: InboxItem & { at: number }, into: boolean) {
    this.givenUp.delete(g.id);
    const item: InboxItem = { id: g.id, text: g.text, date: g.date, typed: g.typed, state: "delivering" };
    this.h.items.push(item);
    this.h.deliveryLog({ ev: "late", id: item.id, ms: Date.now() - g.at });
    if (into) return this.merged(item, "late");
    item.state = "submitted";
    this.h.saveInbox();
    Object.assign(this.h.turn, { running: true, since: Date.now() });
    this.h.emit({ type: "started", id: item.id, text: item.text });
  }

  /** Types the next item, or follows up the one typed. One at a time; the engine's own timer calls it. */
  async pump(): Promise<void> {
    if (this.pumping || this.h.closed || !this.opts.delivery) return;
    this.pumping = true;
    try {
      await this.deliverStep(this.opts.delivery);
    } catch (error) {
      this.h.warn(`cc ${this.h.bot}: delivery: ${(error as Error).message}`);
    } finally {
      this.pumping = false;
    }
  }

  private async deliverStep(d: CcDelivery) {
    const now = Date.now();
    const f = this.inflight;
    if (f) {
      if (f.item.state !== "delivering" || !this.h.items.includes(f.item)) {
        this.inflight = null;
        return;
      }
      if (now < f.deadline) return;
      // No ack in time. Never type blindly: first the transcript (the hook's post may have been lost).
      const file = await d.sessionFile().catch(() => null);
      const seen = file ? transcriptHas(file, f.item.text, f.typedAt) : null;
      if (seen === "queued") return this.merged(f.item, "transcript");
      if (seen) return this.acked(f.item, "transcript");
      const st = await d.state().catch(() => "unknown");
      if (st === "working" || st === "blocked") {
        // A turn runs (ours with a lost ack, or another): look again when it is over.
        if (now - f.typedAt < BUSY_TURN_MS || d.selfAck?.()) {
          f.deadline = now + (this.opts.ackMs ?? ACK_MS);
          return;
        }
      }
      this.inflight = null;
      if (st === "gone") {
        // The TUI is gone: its next start says /hello and the item goes again.
        f.item.state = "queued";
        this.h.deliveryLog({ ev: "no-ack", id: f.item.id, state: st });
        return;
      }
      if (!file && f.unmatched) {
        // No transcript to look in, and the TUI took a prompt the engine could not match since the typing: most likely
        // this one, changed past matching. Typing it again could put it in twice, so it is taken as delivered.
        this.h.items = this.h.items.filter((i) => i !== f.item);
        this.h.saveInbox();
        this.h.deliveryLog({ ev: "assumed", id: f.item.id, typed: f.item.typed });
        this.h.emit({ type: "merged", id: f.item.id, text: f.item.text });
        return;
      }
      if ((f.item.typed ?? 0) >= (this.opts.maxTyped ?? MAX_TYPED)) {
        this.h.items = this.h.items.filter((i) => i !== f.item);
        this.h.saveInbox();
        for (const [id, g] of this.givenUp) if (now - g.at > LATE_MS) this.givenUp.delete(id);
        this.givenUp.set(f.item.id, { ...f.item, at: now });
        const reason = `typed ${f.item.typed} times into the bot's Claude Code and never seen`;
        this.h.deliveryLog({ ev: "undelivered", id: f.item.id, reason });
        this.h.emit({ type: "undelivered", id: f.item.id, reason });
        return;
      }
      // Whatever is left in the composer goes before the text is typed again.
      await d.clear(f.item.text).catch(() => {});
      f.item.state = "queued";
      this.h.deliveryLog({ ev: "no-ack", id: f.item.id, state: st, retype: true });
      this.backoff(now);
      return;
    }

    if (!this.h.idle(now) || now < this.retryAt) return;
    const item = this.h.items.find((i) => i.state === "queued");
    if (!item) return;
    const st = await d.state().catch(() => "unknown");
    if (st !== "idle" && st !== "done") {
      // working: a turn of the TUI's own (typed there, a task notification) the hooks have not reported yet;
      // blocked: a permission prompt or a question waits in the terminal. Never type into either.
      // The SDK runtime sends its permission requests itself (permission events), answered in the app.
      if (st === "blocked" && !this.blockedSince && !d.selfAck?.()) {
        this.blockedSince = now;
        this.h.emit({ type: "blocked", since: now });
      }
      if (this.lastWait !== st) this.h.deliveryLog({ ev: "wait", id: item.id, state: st });
      this.lastWait = st;
      // Polled, not backed off: the item goes as soon as the TUI is free.
      this.retryAt = now + (st === "blocked" ? 2000 : 1000);
      return;
    }
    this.blockedSince = 0;
    this.lastWait = "";
    if (this.h.turn.stopped) {
      // A stopped prompt Claude Code put back in the composer (nothing there if the turn had answered: no harm).
      const stopped = this.h.turn.stopped;
      this.h.turn.stopped = "";
      await d.clear(stopped).catch(() => {});
      this.h.deliveryLog({ ev: "cleared", id: item.id });
    }
    // A turn may have started while herdr was asked; a canceled item is gone.
    if (!this.h.idle() || item.state !== "queued" || !this.h.items.includes(item)) return;
    if (retypable(item)) {
      // Typed before and not acked: Claude Code may have taken it late (its submit hook ran past the deadline, the
      // transcript written after the check). It is typed again only if the transcript, read from the first typing,
      // does not have it; there, it is this item's delivery, never a second copy.
      const file = await d.sessionFile().catch(() => null);
      const seen = file ? transcriptHas(file, item.text, item.firstTypedAt ?? 0) : null;
      if (!this.h.idle() || item.state !== "queued" || !this.h.items.includes(item)) return;
      if (seen) {
        item.state = "delivering";
        this.h.deliveryLog({ ev: "seen-before-retype", id: item.id, as: seen });
        return seen === "queued" ? this.merged(item, "transcript") : this.acked(item, "transcript");
      }
    }
    item.state = "delivering";
    const typedAt = Date.now();
    // In flight before typing: the hook's ack can come back before herdr returns.
    this.inflight = { item, typedAt, deadline: typedAt + (this.opts.ackMs ?? ACK_MS) };
    const r = await d.prompt(item.text, item.id).catch((error: Error) => ({ ok: false as const, code: "error", message: error.message }));
    if (!r.ok) {
      // Nothing was typed (herdr refuses before it types: agent_blocked, agent_not_ready, not found).
      if (this.inflight?.item === item) this.inflight = null;
      if (item.state === "delivering") item.state = "queued";
      this.h.deliveryLog({ ev: "refused", id: item.id, code: r.code, message: r.message });
      this.backoff();
      return;
    }
    item.typed = (item.typed ?? 0) + 1;
    item.firstTypedAt ??= typedAt;
    if (item.typed === 1) this.h.saveInbox();
    this.h.deliveryLog({ ev: "typed", id: item.id, n: item.typed, ms: Date.now() - typedAt });
  }

  // ------------------------------------------------------------------ the mods' calls

  async handle(method: string, path: string, query: URLSearchParams, body: any): Promise<{ status: number; json: unknown }> {
    const ok = (json: unknown) => ({ status: 200, json });
    switch (`${method} ${path}`) {
      case "GET /run":
        return ok(this.run);
      case "GET /prompt":
        return ok({ text: this.h.systemPrompt() });
      case "POST /hello":
        // A (re)started TUI: what the old one had typed goes again, what its turn died with is logged; its unanswered jobs go again.
        this.inflight = null;
        this.retryAt = 0;
        this.failures = 0;
        return ok({ inbox: this.h.restarted() });
      // An inbox mod from before typed delivery (a TUI not yet started again): it gets nothing to submit, so no
      // message goes twice.
      case "GET /inbox/next":
        return ok({ item: null });
      case "POST /inbox/submitted":
      case "POST /inbox/requeue":
        return ok({ ok: false });
      case "POST /turn": {
        const now = Date.now();
        if (body.running) {
          const wasRunning = this.h.idle(now) ? false : this.h.turn.running;
          if (body.origin === "sdk") {
            // A message the SDK runtime sent: its ack comes by id (deliveryEvent); here only the turn runs.
            const into = typeof body.into === "boolean" ? body.into : wasRunning;
            Object.assign(this.h.turn, { running: true, since: wasRunning ? this.h.turn.since : now });
            if (!into) this.h.turn.prompt = plainPrompt(String(body.text ?? ""));
            return ok({ ok: true });
          }
          // Into the running turn: Claude Code says so (the inbox mod's `into`, from the submit's turnId); an older
          // mod does not, and the engine's own running turn stands in.
          const into = typeof body.into === "boolean" ? body.into : wasRunning;
          Object.assign(this.h.turn, { running: true, since: wasRunning ? this.h.turn.since : now });
          // Without Claude Code's pasted_content wrapping (a long or multi-line typed text) or a view in front.
          const text = body.typed ? plainPrompt(String(body.text ?? "")) : "";
          if (!into && body.typed) this.h.turn.prompt = text;
          // The item the engine typed: its ack. Anything else the TUI submitted itself (typed in the terminal, or
          // Claude Code's own like a background task's notification) starts a turn of its own, unless it went into
          // the running turn: then that turn's one turn.complete ends it, so it starts none.
          const f = this.inflight;
          const origin = typeof body.origin === "string" && body.origin ? { origin: body.origin } : {};
          const own = body.typed && body.origin !== "task-notification";
          const ours = own && f && f.item.state === "delivering" && sameText(String(body.text ?? ""), f.item.text);
          // Typed, not acked in time and put back to be typed again: this hook is its ack after all (DS3: Claude Code
          // took it 7.5 s after the Enter; run as a turn of the TUI's own it was answered, then typed and answered again).
          const back = own && !ours ? this.h.items.find((i) => retypable(i) && sameText(String(body.text ?? ""), i.text)) : undefined;
          const late = own && !ours && !back ? [...this.givenUp.values()].find((g) => sameText(String(body.text ?? ""), g.text)) : undefined;
          if (ours) {
            // Into a turn already running (one of the TUI's own started just before the Enter): merged into it.
            if (into) this.merged(f!.item, "hook");
            else this.acked(f!.item, "hook");
          } else if (back) {
            back.state = "delivering";
            this.h.deliveryLog({ ev: "late-hook", id: back.id });
            if (into) this.merged(back, "late-hook");
            else this.acked(back, "late-hook");
          } else if (late) this.lateAck(late, into);
          else {
            // Typed in the terminal, or the item changed past matching: the deadline check will not type it again blind.
            if (own && f && f.item.state === "delivering") f.unmatched = true;
            if (body.typed && into) this.h.emit({ type: "into", text, ...origin });
            else if (body.typed) this.h.emit({ type: "started", id: null, text, ...origin });
          }
        } else {
          // Every turn ends with the trigger mod's compaction (stopped and failed ones too): the inbox waits for it.
          Object.assign(this.h.turn, { running: false, endedAt: now, compactDue: true, stopped: body.answered ? "" : this.h.turn.prompt, prompt: "" });
          // No trigger mod on the SDK runtime: the daemon starts the compaction (a /compact message).
          void this.opts.delivery?.startCompaction?.().catch((error: Error) => this.h.warn(`cc ${this.h.bot}: compact: ${error.message}`));
          const detail = typeof body.refusal?.explanation === "string" ? body.refusal.explanation : typeof body.error === "string" ? body.error : "";
          this.h.emit({
            type: "complete",
            aborted: !body.answered,
            reason: typeof body.reason === "string" ? body.reason : null,
            ...(detail.trim() ? { detail: detail.trim().slice(0, 1000) } : {}),
          });
        }
        return ok({ ok: true });
      }
      case "POST /event": {
        if (body.type === "step") this.h.emit({ type: "step", answer: String(body.answer ?? ""), ...(body.partial === true ? { partial: true } : {}) });
        else if (body.type === "thinking") {
          const text = String(body.text ?? "");
          if (text.trim()) this.h.emit({ type: "thinking", block: String(body.block ?? ""), text: text.slice(0, 64_000) });
        }        else if (body.type === "tool")
          this.h.emit({
            type: "tool",
            phase: body.phase === "done" ? "done" : "running",
            id: String(body.id ?? ""),
            name: String(body.name ?? ""),
            input: body.input ?? null,
            ...(body.phase === "done"
              ? { output: String(body.output ?? ""), isError: body.isError === true, ...images(body.images) }
              : typeof body.output === "string" && body.output
                ? { output: body.output.slice(-64_000) }
                : {}),
          });
        return ok({ ok: true });
      }
      case "POST /append":
        return ok(this.h.append(body.messages, (item) => {
          if (this.inflight?.item === item) this.inflight = null;
          this.failures = 0;
          this.retryAt = 0;
        }));
      case "GET /view":
        return this.h.view(query.get("settle"));
      case "GET /jobs":
        return ok({ jobs: this.h.takeJobs(Math.max(1, Math.min(8, Number(query.get("max")) || 4))) });
      case "POST /job":
        return ok({ ok: this.h.jobAnswer(body) });
      case "POST /usage": {
        const usage = runUsage(body);
        if (usage) this.h.emit({ type: "usage", usage });
        return ok({ ok: !!usage });
      }
      case "POST /tool":
        return ok(this.h.tool(body));
      case "GET /status":
        return ok({
          total: this.h.memory.root.length,
          pending: this.h.memory.pending,
          jobs: this.h.jobs.size,
          inbox: this.h.items.length,
          turn: this.h.turn,
          compactor: this.h.compactorStatus(),
          delivering: this.inflight ? { id: this.inflight.item.id, typedAt: this.inflight.typedAt } : null,
          retryAt: this.retryAt,
        });
    }
    return { status: 404, json: { error: "no route" } };
  }
}
