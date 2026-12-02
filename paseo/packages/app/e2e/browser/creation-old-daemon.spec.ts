/* eslint-disable no-empty-pattern -- Playwright reads fixture dependencies from destructured parameters. */
import { randomUUID } from "node:crypto";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { metroTest, expect } from "../support/fixtures";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { withProjectOwnership } from "../support/helpers/project-ownership";
import { createTempGitRepo } from "../support/helpers/workspace";

for (const version of ["0.2.5", "0.7.2", "0.8.0"]) {
  let daemon: Awaited<ReturnType<typeof startIsolatedHostDaemon>>;
  const test = metroTest.extend<{
    client: DaemonClient;
    repo: Awaited<ReturnType<typeof createTempGitRepo>>;
  }>({
    client: async ({}, provide) => {
      const client = withProjectOwnership(
        await connectDaemonClient<DaemonClient>({
          clientIdPrefix: "legacy-creation",
          port: daemon.port,
        }),
      );
      await provide(client);
      await client.close();
    },
    repo: async ({}, provide) => {
      const repo = await createTempGitRepo("legacy-creation-");
      await provide(repo);
      await repo.cleanup();
    },
  });
  test.describe(`published daemon ${version}`, () => {
    test.beforeAll(async () => {
      test.setTimeout(120_000);
      daemon = await startIsolatedHostDaemon(`srv_creation_${randomUUID()}`, {
        publishedVersion: version,
      });
    });
    test.afterAll(async () => {
      await daemon?.close();
    });

    for (const kind of ["workspace", "agent"] as const) {
      test(`current client creates a keyed ${kind} and initial prompt on a published old daemon`, async ({
        repo,
        client,
      }) => {
        const prompt = `Create ${kind}: emit 1 coalesced agent stream updates`;
        const features = client.getLastServerInfoMessage()?.features;
        expect(features?.creationLifecycle).not.toBe(true);
        expect(features?.workspaceRequestReceipts).not.toBe(true);
        expect(features?.agentRequestReceipts === true).toBe(version === "0.8.0");

        const create = await prepareCreation(client, kind, repo.path, prompt);
        const [agent, duplicate] = await Promise.all([create(), create()]);
        expect(duplicate.id).toBe(agent.id);
        expect(agent.title).toBe(prompt);
        await client.waitForFinish(agent.id, 20_000);
        const agents = await client.fetchAgents();
        expect(agents.entries).toHaveLength(1);
        expect(agents.entries[0]!.agent.title).toBe(prompt);
        const timeline = await client.fetchAgentTimeline(agent.id);
        expect(
          timeline.entries.filter(
            ({ item }) => item.type === "user_message" && item.text === prompt,
          ),
        ).toHaveLength(1);
      });
    }

    async function prepareCreation(
      client: DaemonClient,
      kind: "workspace" | "agent",
      cwd: string,
      prompt: string,
    ) {
      const input = { provider: "mock", cwd, initialPrompt: prompt };
      if (kind === "workspace")
        return async () => {
          const result = await client.createWorkspace({
            idempotencyKey: "workspace-intent",
            source: { kind: "worktree", cwd, worktreeSlug: "created-once" },
            agent: input,
          });
          expect(result.error).toBeNull();
          expect(result.workspace?.workspaceDirectory).not.toBe(cwd);
          return result.agent!;
        };
      const workspace = await client.createWorkspace({
        idempotencyKey: "empty-workspace",
        source: { kind: "directory", path: cwd },
      });
      return () =>
        client.createAgent({
          ...input,
          workspaceId: workspace.workspace!.id,
          idempotencyKey: "agent-intent",
        });
    }
  });
}
