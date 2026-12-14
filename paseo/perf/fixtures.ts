import type { hydrateStreamState, StreamItem } from "@/types/stream";
import type { AgentTimelineRow } from "@server/server/agent/agent-timeline-store-types";
import { parseDiff } from "@server/server/utils/diff-highlighter";

// Workload generators for the perf freeze suite. Synthetic and deterministic: same input every run.
export function makeLargeTsFile(lineCount: number): string {
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i += 1) {
    lines.push(
      `export function computeWidgetMetric_${i}(input: { id: string; count: number }): number { return input.count * ${(i % 17) + 1} + ${i}; }`,
    );
  }
  return lines.join("\n");
}

export function makeEditedTsFile(original: string, editLines: number[]): string {
  const lines = original.split("\n");
  for (const idx of editLines) {
    if (idx < lines.length) {
      lines[idx] =
        lines[idx]!.replace("computeWidgetMetric_", "computeFastWidgetMetric_").replace(
          "input.count *",
          "Math.imul(input.count,",
        ) + ")";
    }
  }
  return lines.join("\n");
}

export function makeLongLinePair(wordCount: number): { oldLine: string; newLine: string } {
  const words: string[] = [];
  for (let i = 0; i < wordCount; i += 1) {
    words.push(`token_${i}_alpha`);
  }
  const oldLine = words.join(", ");
  const modified = words.slice();
  modified[Math.floor(wordCount / 2)] = "CHANGED_MIDDLE_TOKEN";
  modified[Math.floor(wordCount / 2) + 1] = "SECOND_CHANGED_TOKEN";
  return { oldLine, newLine: modified.join(", ") };
}

export function makeSparseParsedDiff(gapLines = 40_000) {
  const unified = [
    "diff --git a/src/huge-generated.ts b/src/huge-generated.ts",
    "index 1111111..2222222 100644",
    "--- a/src/huge-generated.ts",
    "+++ b/src/huge-generated.ts",
    "@@ -5,4 +5,4 @@",
    " export const VERSION = 1;",
    "-export const OLD_FLAG = false;",
    "+export const NEW_FLAG = true;",
    " export const KEEP = 'ok';",
    `@@ -${gapLines},4 +${gapLines},4 @@`,
    " export function tailHelper(x: number): number {",
    "-  return x + 1;",
    "+  return x * 2;",
    " }",
  ].join("\n");
  return parseDiff(unified)[0]!;
}

export function makeAppStreamTail(count: number): StreamItem[] {
  const items: StreamItem[] = [];
  const baseTime = Date.parse("2026-12-14T00:00:00.000Z");
  for (let i = 0; i < count; i += 1) {
    const turnId = `turn-${Math.floor(i / 4)}`;
    const ts = new Date(baseTime + i * 1000);
    if (i % 4 === 0) {
      items.push({
        kind: "user_message",
        id: `u-${i}`,
        text: `Please inspect module ${i} and optimize the query path.`,
        timestamp: ts,
        turnId,
      });
    } else if (i % 4 === 1) {
      items.push({
        kind: "thought",
        id: `t-${i}`,
        text: `Checking module ${i} dependencies and data flow...`,
        status: "ready",
        timestamp: ts,
        turnId,
      });
    } else if (i % 4 === 2) {
      items.push({
        kind: "tool_call",
        id: `tc-${i}`,
        payload: {
          source: "agent",
          data: {
            provider: "pi",
            name: "read",
            callId: `call-${i}`,
            status: "completed",
            error: null,
            detail: {
              type: "read",
              filePath: `/work/repo/src/mod_${i}.ts`,
              content: "export const ok = true;",
            },
          },
        },
        timestamp: ts,
        turnId,
      });
    } else {
      items.push({
        kind: "assistant_message",
        id: `a-${i}`,
        text: `Analyzed module ${i}. The bottleneck is a redundant array copy inside the inner loop.`,
        timestamp: ts,
        turnId,
      });
    }
  }
  return items;
}

type AgentStreamEventPayload = Parameters<typeof hydrateStreamState>[0][number]["event"];

export function makeHydrationEvents(turnCount: number, chunksPerTurn = 12) {
  const events: Array<{
    event: AgentStreamEventPayload;
    timestamp: Date;
    timelineCursor: { epoch: string; seq: number };
  }> = [];
  let seq = 1;
  const baseTime = Date.parse("2026-12-14T00:00:00.000Z");
  for (let t = 0; t < turnCount; t += 1) {
    events.push({
      event: {
        type: "timeline",
        provider: "claude",
        item: { type: "user_message", text: `Task ${t}`, messageId: `msg-${t}` },
      },
      timestamp: new Date(baseTime + seq * 50),
      timelineCursor: { epoch: "perf-epoch", seq },
    });
    seq += 1;

    // Tool call running -> completed
    const callId = `call-${t}`;
    events.push({
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "tool_call",
          callId,
          name: "read",
          status: "running",
          detail: { type: "read", filePath: `/src/file-${t}.ts` },
          error: null,
        },
      },
      timestamp: new Date(baseTime + seq * 50),
      timelineCursor: { epoch: "perf-epoch", seq },
    });
    seq += 1;
    events.push({
      event: {
        type: "timeline",
        provider: "claude",
        item: {
          type: "tool_call",
          callId,
          name: "read",
          status: "completed",
          detail: { type: "read", filePath: `/src/file-${t}.ts`, content: "const x = 1;" },
          error: null,
        },
      },
      timestamp: new Date(baseTime + seq * 50),
      timelineCursor: { epoch: "perf-epoch", seq },
    });
    seq += 1;

    // Streamed assistant chunks
    for (let c = 0; c < chunksPerTurn; c += 1) {
      events.push({
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "assistant_message", text: `Chunk ${c} for turn ${t}. ` },
        },
        timestamp: new Date(baseTime + seq * 50),
        timelineCursor: { epoch: "perf-epoch", seq },
      });
      seq += 1;
    }
  }
  return events;
}

export function makeServerTimelineRows(count: number): AgentTimelineRow[] {
  const rows: AgentTimelineRow[] = [];
  const baseTime = Date.parse("2026-12-14T00:00:00.000Z");
  for (let i = 1; i <= count; i += 1) {
    const turnId = `turn-${Math.floor(i / 3)}`;
    const ts = new Date(baseTime + i * 1000).toISOString();
    if (i % 3 === 1) {
      rows.push({
        seq: i,
        timestamp: ts,
        turnId,
        item: { type: "user_message", text: `User prompt number ${i} about distributed caching` },
      });
    } else if (i % 3 === 2) {
      rows.push({
        seq: i,
        timestamp: ts,
        turnId,
        item: {
          type: "tool_call",
          callId: `c-${i}`,
          name: "shell",
          status: "completed",
          detail: { type: "shell", command: "git status", output: "On branch main" },
          error: null,
        },
      });
    } else {
      const special = i === count - 3 ? " UNIQUE_NEEDLE_XYZ987 found in checkpoint." : "";
      rows.push({
        seq: i,
        timestamp: ts,
        turnId,
        item: {
          type: "assistant_message",
          text:
            `### Step ${i}\n\nReviewed **module_${i}** and verified:\n- \`latency\` stays bounded\n- \`memory\` remains flat\n\n` +
            "```ts\nconst answer = 42;\n```\n" +
            special,
        },
      });
    }
  }
  return rows;
}

export function makeMarkdownBlocks(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) =>
      `Paragraph ${i}: Here is a **detailed** explanation of \`buildLineDiff\` and why *Myers diff* beats 2D DP tables by orders of magnitude on large files [see docs](https://example.com/diff/${i}).`,
  );
}

export function makeFetchAgentsResponse(agentCount: number) {
  const sharedProjects = Array.from({ length: Math.min(5, Math.max(1, agentCount)) }, (_, idx) => ({
    projectKey: `proj-${idx}`,
    projectName: `Project ${idx}`,
    checkout: {
      cwd: `/work/repo-${idx}`,
      isGit: true as const,
      currentBranch: "main",
      remoteUrl: `https://github.com/org/repo-${idx}.git`,
      isPaseoOwnedWorktree: false as const,
      mainRepoRoot: `/work/repo-${idx}`,
    },
  }));
  const sharedModes = [
    { id: "default", label: "Default", description: "Standard coding mode" },
    { id: "plan", label: "Plan", description: "Read-only planning mode" },
  ];

  const entries = Array.from({ length: agentCount }, (_, i) => ({
    agent: {
      id: `agent-${i}`,
      provider: "claude",
      cwd: `/work/repo-${i % sharedProjects.length}`,
      model: "claude-sonnet-4-6",
      thinkingOptionId: "high",
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T03:00:00.000Z",
      lastUserMessageAt: "2026-12-14T02:59:00.000Z",
      status: i % 4 === 0 ? ("running" as const) : ("idle" as const),
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: "default",
      availableModes: sharedModes,
      pendingPermissions: [],
      persistence: { provider: "claude", sessionId: `sess-${i}` },
      lastUsage: {
        inputTokens: 12_000 + i * 10,
        cachedInputTokens: 4_000,
        outputTokens: 1_500,
        totalCostUsd: 0.045,
      },
      title: `Session ${i}`,
      labels: { env: "prod" },
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    },
    project: sharedProjects[i % sharedProjects.length]!,
    syncSeq: i + 1,
  }));

  return {
    type: "session" as const,
    message: {
      type: "fetch_agents_response" as const,
      payload: {
        requestId: "req-agents-1",
        entries,
        pageInfo: {
          nextCursor: null,
          prevCursor: null,
          hasMore: false,
        },
        sync: {
          generation: "gen-1",
          headSeq: agentCount,
          mode: "snapshot" as const,
          removals: [] as string[],
        },
      },
    },
  };
}
