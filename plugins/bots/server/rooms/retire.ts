/**
 * One-off sweep at plugin start (GD1 §6.2): archive every live Paseo agent labelled `room` or `room-member`, the
 * room sessions of the 13 Oct build. Group messages now go to the bots' main chats, so these agents are not needed.
 * Idempotent; writes nothing to `.groups.json`, the ledgers or the old router.json / sessions.json.
 */
export const RETIRE_LABELS = ["room", "room-member"] as const;

export interface RetirePaseo {
  agents: {
    list(options?: { filter?: { includeArchived?: boolean } }): Promise<{ entries: Array<{ agent: { id: string; labels?: Record<string, string> | null; archivedAt?: string | null } }> }>;
    ref(id: string): { archive(): Promise<unknown> };
  };
}

/** Archives the room-session agents; returns their ids. One failure does not stop the others. */
export async function retireRoomAgents(paseo: RetirePaseo, onError?: (error: unknown) => void): Promise<string[]> {
  const { entries } = await paseo.agents.list();
  const done: string[] = [];
  for (const { agent } of entries) {
    if (agent.archivedAt) continue;
    if (!RETIRE_LABELS.some((label) => agent.labels?.[label])) continue;
    try {
      await paseo.agents.ref(agent.id).archive();
      done.push(agent.id);
    } catch (error) {
      onError?.(error);
    }
  }
  return done;
}
