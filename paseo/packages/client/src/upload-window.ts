/**
 * R11 (L14, G6): the acknowledged upload window.
 *
 * The daemon acks each upload chunk with the bytes it holds. The client keeps at most `window()`
 * bytes sent but not acked, so the uplink queue stays short: a JSON frame (a reply, a heartbeat, the
 * TCP acks of the token stream) waits behind about one bandwidth-delay product of photo bytes, not
 * behind the whole photo.
 *
 * Window = 1.25 × max delivery rate × min RTT + one chunk, clamped to [MIN, MAX]. Delivery rate is
 * measured per chunk as in BBR: the bytes acked between sending a chunk and its ack, over that
 * time. While the window limits sending, the rate sample is the window over the RTT, so 1.25 lets
 * the window grow until the queue (the RTT) grows with it.
 */
export const UPLOAD_CHUNK_BYTES = 16 * 1024;
export const UPLOAD_WINDOW_MIN_BYTES = UPLOAD_CHUNK_BYTES;
export const UPLOAD_WINDOW_INITIAL_BYTES = 2 * UPLOAD_CHUNK_BYTES;
export const UPLOAD_WINDOW_MAX_BYTES = 1024 * 1024;
const WINDOW_GAIN = 1.25;
/** Rate samples kept for the max filter (about the last 10 chunks). */
const RATE_SAMPLES = 10;

interface SentChunk {
  end: number;
  sentAt: number;
  ackedAtSend: number;
  ackedTimeAtSend: number;
}

export class UploadWindow {
  private readonly sent: SentChunk[] = [];
  private readonly rates: number[] = [];
  private minRttMs = Number.POSITIVE_INFINITY;
  private ackedBytes: number;
  private lastAckAt: number;

  constructor(
    startOffset: number,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.ackedBytes = startOffset;
    this.lastAckAt = this.now();
  }

  get acked(): number {
    return this.ackedBytes;
  }

  get rttMs(): number | null {
    return Number.isFinite(this.minRttMs) ? this.minRttMs : null;
  }

  /** Bytes per millisecond (best recent sample), or null before the first sample. */
  get rateBytesPerMs(): number | null {
    return this.rates.length > 0 ? Math.max(...this.rates) : null;
  }

  window(): number {
    const rate = this.rateBytesPerMs;
    const rtt = this.rttMs;
    if (rate === null || rtt === null) return UPLOAD_WINDOW_INITIAL_BYTES;
    const target = WINDOW_GAIN * rate * rtt + UPLOAD_CHUNK_BYTES;
    return Math.round(Math.min(UPLOAD_WINDOW_MAX_BYTES, Math.max(UPLOAD_WINDOW_MIN_BYTES, target)));
  }

  /** Whether a chunk ending at `end` may go now (sent-but-unacked stays within the window). */
  canSend(nextEnd: number): boolean {
    const inFlight =
      this.sent.length > 0 ? this.sent[this.sent.length - 1]!.end - this.ackedBytes : 0;
    if (inFlight === 0) return true;
    return nextEnd - this.ackedBytes <= this.window();
  }

  onSent(end: number): void {
    this.sent.push({
      end,
      sentAt: this.now(),
      ackedAtSend: this.ackedBytes,
      ackedTimeAtSend: this.lastAckAt,
    });
  }

  onAck(offset: number): void {
    if (offset <= this.ackedBytes) return;
    const at = this.now();
    let newest: SentChunk | null = null;
    while (this.sent.length > 0 && this.sent[0]!.end <= offset) newest = this.sent.shift()!;
    this.ackedBytes = offset;
    this.lastAckAt = at;
    if (!newest) return;
    this.minRttMs = Math.min(this.minRttMs, Math.max(1, at - newest.sentAt));
    const interval = Math.max(at - newest.sentAt, at - newest.ackedTimeAtSend);
    if (interval <= 0) return;
    this.rates.push((offset - newest.ackedAtSend) / interval);
    if (this.rates.length > RATE_SAMPLES) this.rates.shift();
  }

  /** Milliseconds since the daemon last acked (for the no-progress timeout). */
  sinceLastAck(): number {
    return this.now() - this.lastAckAt;
  }
}

/** No-progress timeout: no ack for this long means the link is gone; the caller retries and resumes. */
export function uploadStallTimeoutMs(smoothedRttMs: number | null): number {
  return Math.min(60_000, Math.max(15_000, 8 * (smoothedRttMs ?? 0)));
}
