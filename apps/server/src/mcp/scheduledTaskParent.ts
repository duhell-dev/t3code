import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { assertTargetWithinLimits, type CallerLimits, threadNotFound } from "./threadAccess.ts";

type CallerThread = Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;

/**
 * A thread a scheduled task's new threads can show under: one that exists, is not archived,
 * and that the caller could send to, since a failed run reports there.
 */
export const makeRequireScheduledTaskParent = (services: {
  readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  readonly threadManagementFailure: (error: unknown) => OrchestratorMcpFailure;
  readonly assertLiveCaller: (
    scope: McpInvocationScope,
    parent: CallerThread,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
}) =>
  Effect.fn("OrchestratorMcpService.requireScheduledTaskParent")(function* (
    scope: McpInvocationScope,
    caller: { readonly parent: CallerThread | undefined; readonly limits: CallerLimits },
    threadId: ThreadId,
  ) {
    const shell = yield* services.threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(services.threadManagementFailure));
    if (shell === null || shell.deletedAt !== null) {
      return yield* threadNotFound(
        services.threadManagement,
        scope,
        threadId,
        `Thread ${threadId} was not found.`,
      );
    }
    if (shell.archivedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Thread ${threadId} is archived, so threads under it would not show.`,
      });
    }
    if (caller.parent !== undefined && caller.parent.thread.id !== threadId) {
      yield* services.assertLiveCaller(scope, caller.parent);
    }
    yield* assertTargetWithinLimits(caller.limits, shell);
    return threadId;
  });
