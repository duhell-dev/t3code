import type {
  OrchestrationV2AppThread,
  ThreadRepositoryPin,
} from "@t3tools/contracts/orchestrationV2";

/**
 * Adds a repository to the thread's details once, after the ones already there, or removes it.
 * A repeated click leaves the list as it is.
 */
export function setThreadRepositoryPin<Thread extends OrchestrationV2AppThread>(
  thread: Thread,
  repository: ThreadRepositoryPin,
  pinned: boolean,
): Thread {
  const current = thread.repositoryPins ?? [];
  const present = current.some((entry) => entry.repositoryPath === repository.repositoryPath);
  if (pinned === present) return thread;
  return {
    ...thread,
    repositoryPins: pinned
      ? [...current, repository]
      : current.filter((entry) => entry.repositoryPath !== repository.repositoryPath),
  };
}
