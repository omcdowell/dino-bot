/**
 * worker-compact-cap — compaction cap for herdr pi WORKERS only.
 *
 * Was ~/.agents/pi-extensions/worker-compact-cap.ts (host-only); bundled with
 * the workers skill since 28 Nov 2026. A pi extension, loaded by pi (its own
 * package resolves the imports): excluded from the plugin's tsc.
 *
 * Opus 5.5 has a 1M-token window, so pi's built-in threshold
 * (contextWindow - reserveTokens ≈ 984k) effectively never fires. Workers
 * launched with this extension compact once context passes
 * PI_WORKER_COMPACT_AT tokens (default 200000 since 18 Nov 2026; was 300000).
 *
 * Load ONLY via the CLI flag on worker launches (the workers skill's launch.sh
 * does this for pi workers; this file sits next to it):
 *   pi --extension <skills dir>/workers/worker-compact-cap.ts ...
 * Never put it in ~/.pi/agent/extensions, a project .pi/, settings.json
 * `extensions`, or a package: terminal pi and OptChat bots must not load it.
 *
 * Mechanism: at the documented `turn_end` boundary (all tool results are
 * persisted, before the next model request) the extension builds pi's own
 * compaction preparation (`prepareCompaction`, same cut-point rules and
 * keepRecentTokens as pi), runs pi's own `compact()` summariser with extra
 * custom instructions, and returns the result as a `compaction` entry draft.
 * pi appends it and rebuilds the request context from the session projection,
 * so the run continues on the compacted context without aborting the turn.
 * (`ctx.compact()` is NOT used: it aborts the running agent first.)
 *
 * Worker contract preservation (Emmet's condition): the summariser is told to
 * keep the brief path, launching bot and report command verbatim, AND the
 * worker's first user prompt (which carries the brief path + report
 * instruction) is appended verbatim to every summary, so it survives even if
 * the model drops it.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { compact, DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";

const DEFAULT_THRESHOLD = 200_000;
const ENTRY_TYPE = "worker-compact-cap";
const CONTRACT_MARKER = "## Worker contract (verbatim, preserved by worker-compact-cap)";
const MAX_CONTRACT_CHARS = 4000;
const MAX_CONSECUTIVE_FAILURES = 3;

const CUSTOM_INSTRUCTIONS = [
	"This is an autonomous worker agent launched by a bot.",
	"In Critical Context you MUST preserve VERBATIM: (1) the path of the worker's task brief file,",
	"(2) the name of the bot that launched this worker, and (3) the exact report command the worker must run when done or blocked",
	"(e.g. `bot-dm <bot> --from worker:<name> --kind report --text \"...\"`), plus any report file path it must write.",
	"Never paraphrase or drop these.",
].join(" ");

type PrepareFn = (entries: unknown[], settings: typeof DEFAULT_COMPACTION_SETTINGS) => any;

function resolveThreshold(): { value: number; warning?: string } {
	const raw = process.env.PI_WORKER_COMPACT_AT;
	if (raw === undefined || raw.trim() === "") return { value: DEFAULT_THRESHOLD };
	const n = Number(raw.trim());
	if (!Number.isSafeInteger(n) || n <= 0) {
		return {
			value: DEFAULT_THRESHOLD,
			warning: `worker-compact-cap: invalid PI_WORKER_COMPACT_AT=${JSON.stringify(raw)}; using default ${DEFAULT_THRESHOLD}`,
		};
	}
	return { value: n };
}

/** prepareCompaction is not re-exported from the package root; load it from the installed dist. */
async function loadPrepareCompaction(): Promise<PrepareFn> {
	const candidates: string[] = [];
	try {
		// pi entry: <pkg>/dist/bundle/cli.js or <pkg>/dist/cli.js
		let dir = dirname(realpathSync(process.argv[1] ?? ""));
		for (let i = 0; i < 4; i++) {
			candidates.push(join(dir, "dist/core/compaction/compaction.js"), join(dir, "core/compaction/compaction.js"));
			dir = dirname(dir);
		}
	} catch {
		/* ignore */
	}
	candidates.push(
		join(process.env.HOME ?? "", ".local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js"),
	);
	for (const file of candidates) {
		if (!existsSync(file)) continue;
		const mod = await import(file);
		if (typeof mod.prepareCompaction === "function") return mod.prepareCompaction as PrepareFn;
	}
	throw new Error(`prepareCompaction not found (tried: ${candidates.join(", ")})`);
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b: any) => b && b.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("\n");
	}
	return "";
}

/** The worker's first user prompt = its brief pointer + report instruction. */
function workerContract(ctx: ExtensionContext): string | undefined {
	for (const entry of ctx.sessionManager.getBranch() as any[]) {
		if (entry?.type === "message" && entry.message?.role === "user") {
			const text = textOf(entry.message.content).trim();
			if (!text) continue;
			return text.length > MAX_CONTRACT_CHARS ? `${text.slice(0, MAX_CONTRACT_CHARS)}\n…[truncated]` : text;
		}
	}
	return undefined;
}

function withContract(summary: string, contract: string | undefined): string {
	const idx = summary.indexOf(CONTRACT_MARKER);
	const base = (idx >= 0 ? summary.slice(0, idx) : summary).trimEnd();
	if (!contract) return base;
	return `${base}\n\n${CONTRACT_MARKER}\nThe worker's original task prompt (brief path + report instructions):\n\n${contract}\n`;
}

export default function (pi: ExtensionAPI) {
	const { value: threshold, warning } = resolveThreshold();
	let warned = false;
	let armed = true; // re-armed only after usage drops below threshold
	let failures = 0;
	let loggedSkip = false;
	let preparePromise: Promise<PrepareFn> | undefined;

	const notify = (ctx: ExtensionContext, msg: string, level: "info" | "warning" | "error" = "info") => {
		if (ctx.hasUI) ctx.ui.notify(msg, level);
	};

	pi.on("session_start", async (_event, ctx) => {
		if (warning && !warned) {
			warned = true;
			notify(ctx, warning, "warning");
			pi.appendEntry(ENTRY_TYPE, { event: "invalid_threshold", message: warning });
		}
		if (ctx.hasUI) ctx.ui.setStatus(ENTRY_TYPE, `compact@${Math.round(threshold / 1000)}k`);
	});

	pi.on("turn_end", async (event: TurnEndEvent, ctx) => {
		const msg = event.message as any;
		if (msg?.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null) return;
		if (tokens <= threshold) {
			armed = true;
			failures = 0;
			return;
		}
		if (!armed) return;
		const model = ctx.model;
		if (!model) return;

		armed = false; // guard against loops: one compaction per crossing
		try {
			preparePromise ??= loadPrepareCompaction();
			const prepareCompaction = await preparePromise;
			const configured = (pi.getSettings() as any)?.compaction ?? {};
			const settings = {
				...DEFAULT_COMPACTION_SETTINGS,
				...(typeof configured.reserveTokens === "number" ? { reserveTokens: configured.reserveTokens } : {}),
				...(typeof configured.keepRecentTokens === "number" ? { keepRecentTokens: configured.keepRecentTokens } : {}),
				enabled: true,
			};
			const preparation = prepareCompaction(ctx.sessionManager.getBranch() as unknown[], settings);
			if (!preparation) {
				// Everything is still inside keepRecentTokens: no LLM call made; try again next turn.
				armed = true;
				if (!loggedSkip) {
					loggedSkip = true;
					pi.appendEntry(ENTRY_TYPE, { event: "skipped", reason: "nothing to compact yet", tokens, threshold });
				}
				return;
			}
			loggedSkip = false;
			notify(ctx, `worker-compact-cap: context ${tokens} > ${threshold}, compacting…`);
			const streamFn = (m: any, c: any, o: any) => ctx.modelRegistry.streamSimple(m, c, o);
			const result = await compact(
				preparation,
				model,
				undefined,
				undefined,
				CUSTOM_INSTRUCTIONS,
				ctx.signal,
				ctx.thinkingLevel,
				streamFn as any,
			);
			failures = 0;
			pi.appendEntry(ENTRY_TYPE, {
				event: "compacted",
				tokens,
				threshold,
				tokensBefore: preparation.tokensBefore,
				firstKeptEntryId: result.firstKeptEntryId,
			});
			return {
				entries: [
					{
						type: "compaction",
						summary: withContract(result.summary, workerContract(ctx)),
						firstKeptEntryId: result.firstKeptEntryId,
						details: result.details,
						usage: result.usage,
					},
				],
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			failures++;
			// Retry on a later turn a few times; after that wait for usage to drop.
			if (failures < MAX_CONSECUTIVE_FAILURES) armed = true;
			pi.appendEntry(ENTRY_TYPE, { event: "failed", tokens, threshold, failures, message });
			notify(ctx, `worker-compact-cap: compaction failed (${failures}): ${message}`, "error");
			return;
		}
	});
}
