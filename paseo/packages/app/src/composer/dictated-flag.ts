import { useDraftStore } from "@/stores/draft-store";

/**
 * "Some of this composer's text was dictated." The message sent from it carries `dictated`, and
 * the daemon starts it with the dictation marker for the agent.
 *
 * The flag belongs to the text, not to a mounted input: an agent composer keeps it in its saved
 * draft (draftDictatedFlag), so text dictated before a chat switch, a remount or an app restart
 * still goes out marked. A composer without a saved draft keeps it for as long as it is mounted
 * (localDictatedFlag).
 */
export interface DictatedFlag {
  isDictated(): boolean;
  /** Dictated text is about to land (set first: an "insert and send" sends at once). */
  mark(): void;
  /** The message left the composer (sent or queued): what is written next starts undictated. */
  clear(): void;
  /**
   * True when the flag drops by itself once the text is emptied (the draft store does it).
   * False: the input clears it when its text becomes empty.
   */
  readonly followsDraft: boolean;
}

export function localDictatedFlag(): DictatedFlag {
  let dictated = false;
  return {
    isDictated: () => dictated,
    mark: () => {
      dictated = true;
    },
    clear: () => {
      dictated = false;
    },
    followsDraft: false,
  };
}

/** The flag kept with a saved draft (stores/draft-store: DraftRecord.dictated). */
export function draftDictatedFlag(draftKey: string): DictatedFlag {
  return {
    isDictated: () => useDraftStore.getState().isDraftDictated(draftKey),
    mark: () => useDraftStore.getState().markDraftDictated({ draftKey }),
    clear: () => useDraftStore.getState().unmarkDraftDictated({ draftKey }),
    followsDraft: true,
  };
}
