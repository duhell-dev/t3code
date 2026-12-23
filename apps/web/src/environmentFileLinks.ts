import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentNameCandidate,
  type EnvironmentQualifiedFileLink,
  parseEnvironmentQualifiedHref,
} from "@t3tools/shared/environmentFileLinks";
import { isHostPath } from "@t3tools/shared/path";
import * as Atom from "effect/reactivity/Atom";
import { useContext } from "react";

import { FileMetadataThreadContext } from "./hooks/FileMetadataThreadProvider";
import { getFileMetadataQueryAtom } from "./hooks/useFileMetadata";

import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentPresentations } from "./state/presentation";
import { useEnvironmentQuery } from "./state/query";
import { useEnvironmentScope } from "./state/session";

/** Every environment this client knows, by its saved label and the label it reports itself. */
const environmentNameCandidatesAtom = Atom.make((get) => {
  const candidates: EnvironmentNameCandidate[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    const labels = [presentation.entry.target.label];
    const ownLabel = presentation.serverConfig?.environment.label;
    if (ownLabel && ownLabel !== labels[0]) labels.push(ownLabel);
    candidates.push({ environmentId, labels });
  }
  return candidates;
}).pipe(Atom.withLabel("environment-file-link-names"));

export function useEnvironmentFileLink(
  href: string | null | undefined,
): EnvironmentQualifiedFileLink | null {
  const candidates = useAtomValue(environmentNameCandidatesAtom);
  return href ? parseEnvironmentQualifiedHref(href, candidates) : null;
}

/** The environment's name as this client shows it, and whether it is connected now. */
export function useEnvironmentReach(
  environmentId: EnvironmentId | string | null | undefined,
  fallbackName = "",
): { readonly name: string; readonly connected: boolean } {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const presentation = environmentId ? presentations.get(environmentId as EnvironmentId) : null;
  return {
    name: presentation?.entry.target.label ?? fallbackName,
    connected: presentation?.connection.phase === "connected",
  };
}

export function readEnvironmentName(environmentId: EnvironmentId | string, fallbackName = "") {
  return (
    appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(environmentId as EnvironmentId)?.entry.target.label ?? fallbackName
  );
}

/**
 * Whether the host reported no file at an absolute path. Unknown (still loading, unreadable, or a
 * relative path) is not missing.
 */
export function useHostFileMissing(
  environmentId: EnvironmentId | null | undefined,
  path: string,
): boolean {
  const canRead = useEnvironmentScope(environmentId ?? null, AuthFilesystemReadScope);
  const threadRef = useContext(FileMetadataThreadContext);
  const query = useEnvironmentQuery(
    environmentId && canRead && isHostPath(path)
      ? getFileMetadataQueryAtom(environmentId, path, undefined, threadRef, true)
      : null,
  );
  return query.isSuccess && query.data === null;
}
