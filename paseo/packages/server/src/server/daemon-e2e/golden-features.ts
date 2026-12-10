/**
 * server_info `features` is an additive map: an old client ignores flags it does not know, so a new
 * flag cannot change what it does. Every new feature used to fail this golden (TS1: a chronic failure
 * in unrelated merges). Here a frame's features keep only the flags the golden recorded, in the
 * received order; a recorded flag that is removed or changes value still fails the comparison.
 */
export function onlyRecordedFeatures(got: string[], golden: string[]): string[] {
  const featuresOf = (frame: string) => {
    const parsed = JSON.parse(frame) as {
      message?: {
        type?: string;
        payload?: { status?: string; features?: Record<string, unknown> };
      };
    };
    const payload = parsed.message?.payload;
    return parsed.message?.type === "status" &&
      payload?.status === "server_info" &&
      payload.features
      ? { parsed, payload }
      : null;
  };
  return got.map((frame, index) => {
    const mine = featuresOf(frame);
    const recorded = golden[index] === undefined ? null : featuresOf(golden[index]);
    if (!mine || !recorded) return frame;
    const keep = new Set(Object.keys(recorded.payload.features ?? {}));
    mine.payload.features = Object.fromEntries(
      Object.entries(mine.payload.features ?? {}).filter(([key]) => keep.has(key)),
    );
    return JSON.stringify(mine.parsed);
  });
}
