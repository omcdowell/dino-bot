import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Settings → Your data (the phone and web app). The host side is DinoBot's installer module
 * (DINOBOT_HOME/app/installer/lib/data-commands.mjs), the same code as `dinobot data export|delete`.
 * On a plain Paseo host `available` is false and the card is hidden.
 */
const BotIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "not a bot id");

const ExportFileSchema = z.object({ file: z.string(), name: z.string(), bytes: z.number() });

export const dataSummaryRpc = defineRpc({
  name: "data.summary",
  input: z.object({}),
  output: z.object({
    available: z.boolean(),
    root: z.string().nullable(),
    bots: z.array(z.string()),
    chats: z.number(),
    bytes: z.object({ bots: z.number(), chats: z.number(), media: z.number(), ledger: z.number() }),
    exports: z.array(ExportFileSchema),
    error: z.string().nullable(),
  }),
});

/** One .tar.gz of the user's data (or one bot's), written to DINOBOT_HOME/exports; never with secrets. */
export const dataExportRpc = defineRpc({
  name: "data.export",
  input: z.object({ bot: BotIdSchema.nullable().default(null) }),
  output: ExportFileSchema.extend({ files: z.number(), chats: z.number() }),
});

/**
 * Erases one bot for good: its folder, chats (closed first), chat logs, ledger lines, engine
 * transcripts, and the images and uploads no other chat uses. `confirmName` must equal the bot's id
 * (typed by the user).
 */
export const dataDeleteRpc = defineRpc({
  name: "data.delete",
  input: z.object({ bot: BotIdSchema, confirmName: z.string() }),
  output: z.object({ ok: z.literal(true), chats: z.number(), paths: z.number(), bytes: z.number(), ledgerLines: z.number() }),
});
