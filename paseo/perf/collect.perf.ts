// Perf freeze suite collector: measures every metric once and writes them as JSON to
// $PERF_OUT. Run through perf/perf.mjs (perf:check, perf:ratchet, perf:calibrate), not directly.
// Every "before" here is the real production module; nothing is re-typed.
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { buildAgentStreamRenderModel } from "@/agent-stream/model";
import { splitHtmlishMarkdown } from "@/components/markdown/html-ish";
import { hydrateStreamState, type StreamItem } from "@/types/stream";
import { buildLineDiff } from "@/utils/tool-call-parsers";
import { highlightCode } from "../packages/highlight/src/index";
import { validateWSOutboundMessage } from "../packages/protocol/src/validation/ws-outbound-node";
import { highlightDiffFromHunks } from "@server/server/utils/diff-highlighter";
import { InMemoryAgentTimelineStore } from "@server/server/agent/agent-timeline-store";
import {
  projectTimelineRows,
  type TimelineSeqRange,
} from "@server/server/agent/timeline-projection";
import { searchTimeline } from "@server/server/agent/chat-search/index";
import { VersionedCollection } from "@server/server/directory-sync/internal/versioned-collection";
import { PrioritySendQueue } from "@server/server/priority-send-queue";
import {
  makeAppStreamTail,
  makeEditedTsFile,
  makeFetchAgentsResponse,
  makeHydrationEvents,
  makeLargeTsFile,
  makeLongLinePair,
  makeMarkdownBlocks,
  makeServerTimelineRows,
  makeSparseParsedDiff,
} from "./fixtures";
import { countModules, timeOp, timeProcess } from "./measure";
import { runReconnectTrace } from "./wire-trace";
import { auditDependencies } from "./deps";

const PASEO = path.resolve(__dirname, "..");
const REPO = path.resolve(PASEO, "..");
const SERVER_ENTRY = path.join(PASEO, "packages/server/dist/server/server/exports.js");
const CLI_ENTRY = path.join(PASEO, "packages/cli/dist/index.js");
const HIGHLIGHT_ENTRY = path.join(PASEO, "packages/highlight/dist/index.js");

type Kind = "count" | "bytes" | "timing";
interface Metric {
  value: number;
  unit: string;
  kind: Kind;
  what: string;
  list?: string[];
}
const out: Record<string, Metric> = {};
const put = (
  id: string,
  kind: Kind,
  unit: string,
  what: string,
  value: number,
  list?: string[],
) => {
  out[id] = {
    value: kind === "timing" ? Number(value.toFixed(4)) : value,
    unit,
    kind,
    what,
    ...(list ? { list } : {}),
  };
};
const only = process.env.PERF_ONLY ? new RegExp(process.env.PERF_ONLY) : null;
const want = (id: string) => !only || only.test(id);

async function timing(id: string, what: string, fn: () => unknown) {
  if (want(id)) put(id, "timing", "ms", what, await timeOp(fn));
}

function bad3gMs(t: { roundTrips: number; upBytes: number; downBytes: number }): number {
  const profiles = JSON.parse(fs.readFileSync(path.join(REPO, "test/lab/profiles.json"), "utf8"));
  const p = profiles.bad3g as { netem: string; rttMs: number };
  const rate = /rate (\d+)kbit/.exec(p.netem);
  if (!rate) throw new Error("bad3g profile has no rate");
  const bitsPerMs = Number(rate[1]);
  // Serialisation of the larger direction on the link, plus one RTT per round trip.
  return Math.round(t.roundTrips * p.rttMs + (Math.max(t.upBytes, t.downBytes) * 8) / bitsPerMs);
}

test("collect perf metrics", { timeout: 600_000 }, async () => {
  // ---- deterministic: dependencies ----
  if (want("deps")) {
    const deps = auditDependencies();
    put(
      "deps.direct",
      "count",
      "deps",
      "unique direct runtime dependencies (12 package.json)",
      deps.directDeps,
    );
    put(
      "deps.zeroImport",
      "count",
      "deps",
      "direct runtime deps no source file imports",
      deps.zeroImportDeps.length,
      deps.zeroImportDeps,
    );
  }

  // ---- deterministic: module counts ----
  if (want("daemon.bootModules"))
    put(
      "daemon.bootModules",
      "count",
      "modules",
      "modules loaded by import of the daemon entry (server dist exports.js)",
      countModules(`await import(${JSON.stringify(SERVER_ENTRY)});`),
    );
  if (want("cli.versionModules"))
    put(
      "cli.versionModules",
      "count",
      "modules",
      "modules loaded by `paseo --version` (cli dist)",
      countModules(
        `process.argv.splice(1, 0, ${JSON.stringify(CLI_ENTRY)}); await import(${JSON.stringify(CLI_ENTRY)});`,
        ["--version"],
      ),
    );

  // ---- deterministic: reconnect wire trace ----
  for (const mode of ["inband", "carrier"] as const) {
    const id = `wire.${mode}`;
    if (!want(id)) continue;
    const t = await runReconnectTrace(mode);
    const label = mode === "inband" ? "msg1 in-band" : "msg1 in the upgrade";
    put(
      `${id}.roundTrips`,
      "count",
      "rtt",
      `reconnect + 200-agent snapshot, ${label}: round trips (upgrade counted)`,
      t.roundTrips,
    );
    put(
      `${id}.upBytes`,
      "bytes",
      "B",
      `same, client->daemon bytes (frames ${t.upFrames})`,
      t.upBytes,
    );
    put(
      `${id}.downBytes`,
      "bytes",
      "B",
      `same, daemon->client bytes (frames ${t.downFrames})`,
      t.downBytes,
    );
    put(
      `${id}.snapshotBytes`,
      "bytes",
      "B",
      "same, the CompactV2+zstd+Noise snapshot frame",
      t.snapshotFrameBytes,
    );
    put(
      `${id}.bad3gMs`,
      "count",
      "ms",
      "same on bad3g (test/lab/profiles.json): RTTs x rttMs + bytes at link rate, computed",
      bad3gMs(t),
    );
  }

  // ---- timings: app render / diff / highlight ----
  const tail500 = makeAppStreamTail(500);
  const baseDate = new Date("2026-12-14T01:00:00.000Z");
  const heads: StreamItem[][] = Array.from({ length: 200 }, (_, i) => [
    {
      kind: "assistant_message",
      id: "live",
      text: "Streaming token ".repeat(i + 1),
      timestamp: baseDate,
      turnId: "turn-live",
    },
  ]);
  await timing(
    "app.streamRender",
    "buildAgentStreamRenderModel: 200 streamed heads over a 500-item tail, historyStart 40",
    () => {
      for (const head of heads)
        buildAgentStreamRenderModel({
          isTurnActive: true,
          activeTurnStartedAt: baseDate,
          tail: tail500,
          head,
          platform: "web",
          isMobileBreakpoint: false,
          historyStart: 40,
        });
    },
  );
  const hydration = makeHydrationEvents(60, 12);
  await timing("app.hydrateStream", "hydrateStreamState: 900 events / 60 turns", () =>
    hydrateStreamState(hydration),
  );
  const blocks = makeMarkdownBlocks(100);
  await timing("app.splitHtmlish", "splitHtmlishMarkdown: 100 plain markdown blocks", () => {
    for (const b of blocks) splitHtmlishMarkdown(b);
  });
  const original = makeLargeTsFile(1_500);
  const edited = makeEditedTsFile(original, [10, 400, 750, 1100, 1490]);
  await timing("app.lineDiff", "buildLineDiff: 1,500-line file, 5 edits", () =>
    buildLineDiff(original, edited),
  );
  const pair = makeLongLinePair(400);
  const a = `header\n${pair.oldLine}\nfooter`;
  const b = `header\n${pair.newLine}\nfooter`;
  await timing("app.wordDiff", "buildLineDiff: one 400-word modified line (word-level diff)", () =>
    buildLineDiff(a, b),
  );
  const ts42k = makeLargeTsFile(320);
  await timing("highlight.code", "@getpaseo/highlight highlightCode: 42 KB TypeScript", () =>
    highlightCode(ts42k, "bench.ts"),
  );
  const sparse = makeSparseParsedDiff(40_000);
  await timing(
    "server.highlightSparseDiff",
    "highlightDiffFromHunks: 2 hunks 40,000 lines apart",
    () => highlightDiffFromHunks(sparse),
  );

  // ---- timings: server timeline / search / sync / send queue ----
  const store = new InMemoryAgentTimelineStore();
  store.initialize("agent-1", { rows: makeServerTimelineRows(3_000) });
  await timing(
    "server.timelineTail",
    "InMemoryAgentTimelineStore.fetch tail 40 of 3,000 rows",
    () => store.fetch("agent-1", { direction: "tail", limit: 40 }),
  );
  const wide = Array.from({ length: 40 }, (_, i) => ({
    seq: (i + 1) * 500,
    seqStart: i * 500 + 1,
    seqEnd: (i + 1) * 500,
    sourceSeqRanges: [{ startSeq: i * 500 + 1, endSeq: (i + 1) * 500 }] as TimelineSeqRange[],
    collapsed: [] as const,
    timestamp: "2026-12-14T00:00:00.000Z",
    turnId: "turn-wide",
    item: { type: "assistant_message" as const, text: `Part ${i} ` },
  }));
  await timing(
    "server.projectWideRanges",
    "projectTimelineRows: 40 rows whose ranges span 20,000 seqs",
    () => projectTimelineRows({ rows: wide as never, mode: "projected" }),
  );
  const rows600 = makeServerTimelineRows(600);
  await timing(
    "server.searchTimeline",
    "searchTimeline: 600 rows, 200 markdown messages, 1 hit",
    () => searchTimeline({ rows: rows600, query: "UNIQUE_NEEDLE_XYZ987" }),
  );
  const vc = new VersionedCollection<{ id: string; title: string }>({ getId: (v) => v.id });
  for (let i = 0; i < 2_000; i += 1)
    vc.replace({ id: `agent-${String(i).padStart(4, "0")}`, title: `Agent ${i}` });
  const cursor = vc.headSeq;
  for (let i = 0; i < 3; i += 1)
    vc.replace({ id: `agent-${String(i).padStart(4, "0")}`, title: `Agent ${i} upd` });
  await timing(
    "server.versionedReadAfter",
    "VersionedCollection.readAfter: 2,000 entries, 3 changed",
    () => vc.readAfter(cursor),
  );
  const payload = JSON.stringify({
    type: "session",
    message: { type: "agent_stream", payload: { agentId: "a1", text: "hello world token" } },
  });
  await timing("server.sendQueue", "PrioritySendQueue: 3,000 frames queued then drained", () => {
    let buffered = 10_000_000;
    const q = new PrioritySendQueue({
      send: () => {},
      pendingBytes: () => buffered,
      lowWaterBytes: 500_000,
      schedule: () => null,
      cancel: () => {},
    });
    for (let i = 0; i < 3_000; i += 1)
      q.enqueue(payload, 2, i % 3 === 0 ? "active-chat" : `bg-${i % 10}`);
    q.enqueue(payload, 1, "active-chat");
    buffered = 0;
    q.drain();
    q.close();
  });
  const snapshot = makeFetchAgentsResponse(200);
  await timing(
    "protocol.validateOutbound",
    "validateWSOutboundMessage (daemon, Zod): 200-agent fetch_agents_response",
    () => {
      const r = validateWSOutboundMessage(snapshot);
      if (!r.success) throw new Error(`fixture no longer valid: ${r.error.message.slice(0, 300)}`);
    },
  );

  // ---- timings: cold start (fresh processes) ----
  if (want("daemon.bootImport"))
    put(
      "daemon.bootImport",
      "timing",
      "ms",
      "fresh node: import the daemon entry (CPU ms, fastest of 7)",
      timeProcess(["--input-type=module", "-e", `await import(${JSON.stringify(SERVER_ENTRY)});`]),
    );
  if (want("cli.version"))
    put(
      "cli.version",
      "timing",
      "ms",
      "fresh node: `paseo --version` (CPU ms, fastest of 7)",
      timeProcess([CLI_ENTRY, "--version"]),
    );
  if (want("highlight.coldImport"))
    put(
      "highlight.coldImport",
      "timing",
      "ms",
      "fresh node: import @getpaseo/highlight (CPU ms, fastest of 7)",
      timeProcess([
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(HIGHLIGHT_ENTRY)});`,
      ]),
    );

  const file = process.env.PERF_OUT;
  if (file) fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  else console.log(JSON.stringify(out, null, 2));
});
