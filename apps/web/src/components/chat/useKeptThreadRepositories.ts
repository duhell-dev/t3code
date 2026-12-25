import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  keptThreadRepositories,
  type PinnedThreadRepository,
} from "@t3tools/client-runtime/state/thread-repositories";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useProject } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  useThreadRepositoryPins,
  useThreadRepositoryPinsStore,
} from "../../threadRepositoryPinsStore";

/** The repositories a thread keeps: on the server once it started, for the session as a draft. */
export function useKeptThreadRepositories(input: {
  readonly threadRef: ScopedThreadRef;
  readonly projectId: ProjectId;
  readonly isServerThread: boolean;
  readonly serverPins: ReadonlyArray<PinnedThreadRepository> | undefined;
}) {
  const { threadRef, isServerThread } = input;
  const draftPins = useThreadRepositoryPins(threadRef);
  const pinDraft = useThreadRepositoryPinsStore((state) => state.pin);
  const unpinDraft = useThreadRepositoryPinsStore((state) => state.unpin);
  const setRepositoryPin = useOrchestrationCommand(threadEnvironment.setRepositoryPin, {
    label: "thread repository pin",
  });
  const project = useProject(scopeProjectRef(threadRef.environmentId, input.projectId));
  const pinned = keptThreadRepositories({
    isServerThread,
    serverPins: input.serverPins,
    draftPins,
    project,
  });
  const save = (repository: PinnedThreadRepository, isPinned: boolean) =>
    void setRepositoryPin({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, repository, pinned: isPinned },
    });
  return {
    pinned,
    pin: (_ref: ScopedThreadRef, repository: PinnedThreadRepository) =>
      isServerThread ? save(repository, true) : pinDraft(threadRef, repository),
    unpin: (_ref: ScopedThreadRef, repositoryPath: string) => {
      if (!isServerThread) return unpinDraft(threadRef, repositoryPath);
      const repository = pinned.find((entry) => entry.repositoryPath === repositoryPath);
      if (repository !== undefined) save(repository, false);
    },
  };
}
