import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type * as ServerSettings from "../serverSettings.ts";

type WorktreeStrategy = Extract<
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  { readonly type: "worktree" }
>;
type CheckoutInput = Pick<
  OrchestratorMcpDelegateTaskInput,
  "baseRef" | "branch" | "startFromOrigin"
>;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const namesCheckout = (input: CheckoutInput) =>
  input.baseRef !== undefined || input.branch !== undefined || input.startFromOrigin !== undefined;

/** A `delegate_task` that names a base or a branch asks for a separate checkout by that. */
export const delegatedCheckoutInput = (
  input: OrchestratorMcpDelegateTaskInput,
): Effect.Effect<OrchestratorMcpDelegateTaskInput, OrchestratorMcpFailure> => {
  if (!namesCheckout(input)) return Effect.succeed(input);
  if (input.isolation === "shared")
    return Effect.fail(
      invalid(
        'baseRef, branch and startFromOrigin need a separate checkout. Pass isolation "worktree", or omit them to work in the parent\'s folder.',
      ),
    );
  if (input.startFromOrigin !== undefined && input.baseRef === undefined)
    return Effect.fail(invalid("startFromOrigin needs baseRef."));
  return Effect.succeed({ ...input, isolation: "worktree" });
};

/** The checkout of a delegated task that names its own base or branch. */
export const makeDelegatedCheckout = (services: {
  readonly threadLaunch: ThreadLaunchService.ThreadLaunchService["Service"];
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
}) => ({
  fromBase: Effect.fn("DelegatedCheckout.fromBase")(function* (
    input: CheckoutInput & { readonly baseRef: string },
    parent: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath">,
    childRepositories: () => Effect.Effect<
      Pick<WorktreeStrategy, "repositories" | "discoveredOptional">,
      OrchestratorMcpFailure
    >,
  ) {
    // As in t3_thread_launch, an omitted startFromOrigin follows the new-worktree setting.
    const startFromOrigin =
      input.startFromOrigin ??
      resolveProjectSettings(
        yield* services.serverSettings.getSettings.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("could not read server settings", { cause }),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Unable to read server settings.",
              }),
          ),
        ),
        parent.projectId,
      ).settings.newWorktreesStartFromOrigin;
    return {
      type: "worktree",
      baseRef: input.baseRef,
      startFromOrigin,
      ...(parent.worktreePath === null ||
      (yield* services.threadLaunch.isNonGitProject(parent.projectId))
        ? yield* childRepositories()
        : {}),
    } satisfies WorktreeStrategy;
  }),
  /** Names the branch. A wrong base or a taken name would otherwise only fail inside the child. */
  checked: Effect.fn("DelegatedCheckout.checked")(function* (
    input: CheckoutInput,
    projectId: ProjectId,
    strategy: WorktreeStrategy,
  ) {
    if (!namesCheckout(input)) return strategy;
    const workspaceStrategy =
      input.branch === undefined ? strategy : { ...strategy, branch: input.branch };
    yield* services.threadLaunch
      .checkWorktreeBase({ projectId, workspaceStrategy })
      .pipe(Effect.mapError((error) => invalid(`${error.message} No task was started.`)));
    return workspaceStrategy;
  }),
});
