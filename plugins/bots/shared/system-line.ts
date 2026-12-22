import { z } from "zod";

/** A plain line the host appends to a bot's chat (server: timeline.append; client: client/system-line.tsx). */
export const SYSTEM_LINE_KIND = "system-line";
export const SYSTEM_LINE_VERSION = 1;
export const SystemLineSchema = z.object({ text: z.string() });
export type SystemLine = z.infer<typeof SystemLineSchema>;
