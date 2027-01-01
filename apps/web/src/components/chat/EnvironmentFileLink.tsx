import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentQualifiedFileLink } from "@t3tools/shared/environmentFileLinks";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { useGT } from "gt-react";
import type { ComponentProps, ReactNode } from "react";

import { useEnvironmentReach, useHostFileMissing } from "../../environmentFileLinks";
import { cn } from "../../lib/utils";
import { documentChipKindForFileName } from "../../pierre-icons";
import { useRightPanelStore } from "../../rightPanelStore";
import { ContextChip } from "../ContextChip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { FileTagChipContent } from "./FileTagChip";

/**
 * A link to a file on a named environment (`<environment>:/path`). It opens there, never on the
 * thread's own environment, and says so when that environment is not connected or has no such file.
 */
export function EnvironmentFileLinkChip(props: {
  readonly link: EnvironmentQualifiedFileLink;
  readonly copyMarkdown: string;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly theme: "light" | "dark";
  readonly onOpenMedia?: ((path: string, environmentId: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const { link } = props;
  const environmentId = link.environmentId as EnvironmentId | null;
  const reach = useEnvironmentReach(environmentId, link.environmentName);
  const position = splitFilePathPosition(link.path);
  const path = position.path;
  const missing = useHostFileMissing(reach.connected ? environmentId : null, path);
  const basename = path.split("/").findLast(Boolean) ?? path;
  const label = `${reach.name}: ${basename}${position.line === undefined ? "" : `:${position.line}`}`;
  const status = !reach.connected
    ? gt`On ${{ machine: reach.name }}, not connected here`
    : missing
      ? gt`Not found on ${{ machine: reach.name }}`
      : null;
  const mediaKind = mediaKindFromPath(path);

  const open = () => {
    if (environmentId === null || !reach.connected) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: gt`File is on ${{ machine: reach.name }}`,
          description: gt`${{ path }} is on ${{ machine: reach.name }}, which is not connected here. Connect it to open the file.`,
        }),
      );
      return;
    }
    if (missing) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`File not found`,
          description: gt`Not found on ${{ machine: reach.name }}: ${{ path }}`,
        }),
      );
      return;
    }
    if ((mediaKind === "image" || mediaKind === "video") && props.onOpenMedia) {
      props.onOpenMedia(path, environmentId);
      return;
    }
    if (props.threadRef) {
      useRightPanelStore
        .getState()
        .openFile(props.threadRef, path, position.line, undefined, undefined, environmentId);
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: gt`Unable to open file`,
        description: gt`Open this message in its thread to view ${{ path }} on ${{ machine: reach.name }}.`,
      }),
    );
  };

  const chip = (
    <ContextChip
      kind={documentChipKindForFileName(path) ?? "mention"}
      dir="ltr"
      render={<button type="button" />}
      className={cn("chat-markdown-file-link", status !== null && "opacity-60")}
      data-markdown-copy={props.copyMarkdown}
      data-environment-file-status={!reach.connected ? "unreachable" : missing ? "missing" : "ok"}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
    >
      <FileTagChipContent
        path={path}
        environmentId={reach.connected ? environmentId : null}
        label={label}
        theme={props.theme}
      />
    </ContextChip>
  );
  return (
    <SharedTooltipTrigger
      render={chip}
      label={status === null ? `${reach.name}:${link.path}` : `${status} · ${link.path}`}
      variant="code"
      className="pointer-events-auto"
    />
  );
}

/** The link as written, then the file's chip; only the chip when the text just repeats the path. */
export function EnvironmentFileAnchor({
  href,
  written,
  children,
  ...chipProps
}: Omit<ComponentProps<typeof EnvironmentFileLinkChip>, "copyMarkdown"> & {
  readonly href: string;
  readonly written: string;
  readonly children: ReactNode;
}) {
  const { path } = chipProps.link;
  const copy = `[${(written || path).replace(/[\\[\]]/g, "\\$&")}](${href})`;
  const chip = <EnvironmentFileLinkChip {...chipProps} copyMarkdown={copy} />;
  const names = [path, splitFilePathPosition(path).path].map((name) => name.split("/").at(-1));
  if (
    !written ||
    written === href ||
    written === path ||
    names.some((name) => written === name || written.endsWith(`/${name}`))
  ) {
    return chip;
  }
  return (
    <span data-markdown-copy={copy}>
      <span className="whitespace-normal">{children} </span>
      {chip}
    </span>
  );
}
