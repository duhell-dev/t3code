import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { hostDirectoryOf } from "@t3tools/shared/environmentFileLinks";
import { isHostPath } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { useEnvironmentReach } from "../../environmentFileLinks";
import type { RightPanelSurface } from "../../rightPanelStore";

type FileSurface = Extract<RightPanelSurface, { kind: "file" | "files" }>;

/**
 * How the panel reads a file tab that has no workspace to stand on: a file on another environment,
 * or an absolute path in a thread without a project folder. Null means the workspace path applies.
 */
export function hostFileSurfaceTarget(input: {
  readonly surface: FileSurface;
  readonly threadEnvironmentId: EnvironmentId;
  readonly hasWorkspace: boolean;
}): { readonly environmentId: EnvironmentId; readonly path: string; readonly cwd: string } | null {
  const { surface } = input;
  if (surface.kind !== "file" || surface.attachment) return null;
  const otherEnvironment =
    surface.environmentId !== undefined && surface.environmentId !== input.threadEnvironmentId;
  if (!otherEnvironment && input.hasWorkspace) return null;
  if (!isHostPath(surface.relativePath)) return null;
  return {
    environmentId: (otherEnvironment
      ? surface.environmentId
      : input.threadEnvironmentId) as EnvironmentId,
    path: surface.relativePath,
    cwd: hostDirectoryOf(surface.relativePath),
  };
}

function PanelNotice(props: { readonly children: ReactNode }) {
  return (
    <div role="alert" className="flex min-h-0 flex-1 flex-col overflow-auto">
      <div className="my-auto flex flex-col gap-2 px-6 py-6 text-center text-xs leading-relaxed text-muted-foreground">
        {props.children}
      </div>
    </div>
  );
}

/** Shows the file once its environment is connected; says where it is when it is not. */
export function HostFileSurfaceGate(props: {
  readonly environmentId: EnvironmentId;
  readonly path: string;
  readonly children: (environmentName: string) => ReactNode;
}) {
  const gt = useGT();
  const reach = useEnvironmentReach(props.environmentId, props.environmentId);
  if (!reach.connected) {
    return (
      <PanelNotice>
        <p className="text-foreground">{gt`On ${{ machine: reach.name }}, not connected here`}</p>
        <code className="block break-all font-mono select-all">{props.path}</code>
      </PanelNotice>
    );
  }
  return props.children(reach.name);
}

/** A workspace path in a thread without a project folder has nothing to resolve against. */
export function NoWorkspaceFileNotice(props: { readonly path: string | null }) {
  const gt = useGT();
  return (
    <PanelNotice>
      <p className="text-foreground">
        {gt`This thread has no project folder, so relative paths cannot be opened.`}
      </p>
      {props.path ? (
        <code className="block break-all font-mono select-all">{props.path}</code>
      ) : null}
    </PanelNotice>
  );
}
