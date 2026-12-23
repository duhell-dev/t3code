import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  ClaudeCompactionDeferrals,
  compactionDeferralBlocks,
} from "./Adapters/ClaudeCompactionDeferrals.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** The PreCompact hook reads the stored thread, so a deferral holds across restarts. */
export const layer = Layer.effect(
  ClaudeCompactionDeferrals,
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const blocksAutoCompaction = Effect.fn("ClaudeCompactionDeferrals.blocksAutoCompaction")(
      function* (threadId: ThreadId) {
        return compactionDeferralBlocks(yield* projections.findThread(threadId));
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("compaction deferral unreadable", { threadId, cause }).pipe(
              Effect.as(false),
            ),
          ),
        ),
    );
    return { blocksAutoCompaction };
  }),
).pipe(Layer.provide(ProjectionStore.layer));
