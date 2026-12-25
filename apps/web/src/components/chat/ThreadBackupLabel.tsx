import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isPaidProvider } from "@t3tools/shared/paidProvider";
import { T, Var } from "gt-react";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { useThreadShell } from "../../state/entities";

/** duHell fork: the account this thread moves to when its own is full, beside the model picker. */
export function ThreadBackupLabel(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
}) {
  const backupId = useThreadShell(props.threadRef)?.backupProviderInstanceId;
  if (backupId == null) return null;
  const entry = props.entries.find((candidate) => candidate.instanceId === backupId);
  const name = entry?.displayName ?? backupId;
  return (
    <span
      data-thread-backup={backupId}
      className="flex min-w-0 gap-1 px-1 text-muted-foreground text-sm max-md:hidden"
    >
      <span className="max-w-56 truncate">
        <T>
          Backup: <Var>{name}</Var>
        </T>
      </span>
      {entry !== undefined && isPaidProvider(entry.snapshot) ? (
        <span className="shrink-0">
          <T>(paid API)</T>
        </span>
      ) : null}
    </span>
  );
}
