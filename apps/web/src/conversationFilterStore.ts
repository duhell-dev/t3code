import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

const STORAGE_KEY = "t3code:conversation-filter:v1";
// Each entry is one thread key, but storage shares its quota with drafts.
const MAX_THREADS = 500;

interface ConversationFilterState {
  /** Threads showing only the reader's part, oldest choice first. */
  readonly threadKeys: ReadonlyArray<string>;
  readonly setFiltered: (thread: ScopedThreadRef, filtered: boolean) => void;
}

const useConversationFilterStore = create<ConversationFilterState>()(
  persist(
    (set) => ({
      threadKeys: [],
      setFiltered: (thread, filtered) =>
        set(({ threadKeys }) => {
          const key = scopedThreadKey(thread);
          const others = threadKeys.filter((held) => held !== key);
          return { threadKeys: filtered ? [...others, key].slice(-MAX_THREADS) : others };
        }),
    }),
    {
      name: STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: ({ threadKeys }) => ({ threadKeys }),
    },
  ),
);

export const setConversationFiltered = (thread: ScopedThreadRef, filtered: boolean) =>
  useConversationFilterStore.getState().setFiltered(thread, filtered);

export function useConversationFiltered(thread: ScopedThreadRef | null): boolean {
  return useConversationFilterStore(
    (state) => thread !== null && state.threadKeys.includes(scopedThreadKey(thread)),
  );
}
