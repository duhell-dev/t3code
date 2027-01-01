import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import { Suspense } from "react";

import type { DraftId } from "../../composerDraftStore";
import { lazyPanel } from "../../lib/lazyPanel";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import {
  HostFileSurfaceGate,
  hostFileSurfaceTarget,
  NoWorkspaceFileNotice,
} from "./HostFileSurfaceNotice";

const FilePreviewPanel = lazyPanel(() => import("../files/FilePreviewPanel"));
const NO_EDITORS: ReadonlyArray<EditorId> = [];

/** A file tab that no workspace panel shows: a file on another host, or a path nothing resolves. */
export function HostFileSurface(props: {
  readonly surface: Extract<RightPanelSurface, { kind: "file" | "files" }>;
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly workspaceMutationId: string | null;
  readonly files: {
    readonly projectName: string | null;
    readonly workspaceRoot: string | undefined;
    readonly pendingSurfaceIds: ReadonlySet<string>;
    readonly onPendingChange: (relativePath: string, pending: boolean) => void;
  };
}) {
  const { surface, threadRef, files } = props;
  const file = surface.kind === "file" ? surface : null;
  const hasWorkspace = files.projectName !== null && Boolean(files.workspaceRoot);
  const hostFile = hostFileSurfaceTarget({
    surface,
    threadEnvironmentId: props.environmentId,
    hasWorkspace,
  });
  if (hostFile === null) {
    return file?.attachment || hasWorkspace ? null : (
      <NoWorkspaceFileNotice path={file?.relativePath ?? null} />
    );
  }
  const openHere = (relativePath: string) =>
    useRightPanelStore
      .getState()
      .openFile(threadRef, relativePath, undefined, undefined, undefined, hostFile.environmentId);
  return (
    <HostFileSurfaceGate environmentId={hostFile.environmentId} path={hostFile.path}>
      {(environmentName) => (
        <Suspense fallback={null}>
          <FilePreviewPanel
            key={`${hostFile.environmentId}:host:${hostFile.cwd}`}
            environmentId={hostFile.environmentId}
            cwd={hostFile.cwd}
            projectName={environmentName}
            threadRef={{ ...threadRef, environmentId: hostFile.environmentId }}
            composerDraftTarget={props.composerDraftTarget}
            keybindings={props.keybindings}
            availableEditors={NO_EDITORS}
            openInShortcutEnabled={props.visible}
            relativePath={hostFile.path}
            revealLine={file?.revealLine ?? null}
            revealRequestId={file?.revealRequestId ?? 0}
            onOpenFile={openHere}
            onNavigateFolder={(relativePath) => openHere(relativePath)}
            folderTrail={undefined}
            onPendingChange={files.onPendingChange}
            selectedFilePending={files.pendingSurfaceIds.has(surface.id)}
            workspaceMutationId={props.workspaceMutationId}
          />
        </Suspense>
      )}
    </HostFileSurfaceGate>
  );
}
