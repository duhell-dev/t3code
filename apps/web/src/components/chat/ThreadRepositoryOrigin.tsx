import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SourceControlRepositoryOrigin } from "@t3tools/contracts/sourceControl";
import {
  Building2Icon,
  FolderGitIcon,
  GlobeIcon,
  HardDriveIcon,
  LockIcon,
  UserIcon,
  type LucideIcon,
} from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useEnvironmentQuery } from "~/state/query";
import { textDirection } from "~/textDirection";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/**
 * Where the repository at `cwd` lives. Undefined while loading or when the server cannot say
 * (an older server), null for a folder without a remote.
 */
export function useRepositoryOrigin(
  environmentId: EnvironmentId,
  cwd: string | null,
): SourceControlRepositoryOrigin | null | undefined {
  const query = useEnvironmentQuery(
    cwd === null
      ? null
      : sourceControlEnvironment.repositoryOrigin({ environmentId, input: { cwd } }),
  );
  return query.isSuccess ? query.data : undefined;
}

export function repositoryOriginName(origin: SourceControlRepositoryOrigin | null | undefined) {
  return origin?.owner !== undefined && origin.name !== undefined
    ? `${origin.owner}/${origin.name}`
    : null;
}

interface OriginMark {
  readonly Icon: LucideIcon;
  readonly label: string;
  readonly warn?: boolean;
}

/** `where` adds a mark for a repository off GitHub's kind of hosts, for rows without a host icon. */
function useOriginMarks(origin: SourceControlRepositoryOrigin | null, where = false) {
  const gt = useGT();
  const facts = origin?.facts ?? null;
  const owner = origin?.owner ?? "";
  const visibility: OriginMark | null =
    facts === null
      ? null
      : facts.visibility === "public"
        ? { Icon: GlobeIcon, label: gt`Public`, warn: true }
        : facts.visibility === "internal"
          ? { Icon: LockIcon, label: gt`Internal to the organization` }
          : { Icon: LockIcon, label: gt`Private` };
  const ownership: OriginMark | null =
    facts === null
      ? null
      : facts.ownerKind === "organization"
        ? { Icon: Building2Icon, label: gt`Organization ${{ owner }}` }
        : facts.ownedByViewer
          ? { Icon: UserIcon, label: gt`Your own account` }
          : { Icon: UserIcon, label: gt`Personal account of ${{ owner }}` };
  const place: OriginMark | null = !where
    ? null
    : origin === null
      ? { Icon: HardDriveIcon, label: gt`Only on this machine, no remote` }
      : origin.provider === "unknown"
        ? { Icon: FolderGitIcon, label: gt`On ${{ host: origin.host ?? origin.provider }}` }
        : null;
  return [place, visibility, ownership].filter((mark): mark is OriginMark => mark !== null);
}

/** Visibility and owner as quiet icons, each named for screen readers. */
export function RepositoryOriginMarks(props: {
  origin: SourceControlRepositoryOrigin | null;
  className?: string;
  /** Shown on hover, for a row whose own tooltip says something else. */
  tooltip?: string;
  /** Also mark a repository without a remote or on another host. */
  showPlace?: boolean;
}) {
  const marks = useOriginMarks(props.origin, props.showPlace);
  if (marks.length === 0) return null;
  const icons = marks.map(({ Icon, label, warn }) => (
    <Icon
      key={label}
      role="img"
      aria-label={label}
      className={cn("size-3.5 shrink-0", warn ? "text-warning" : "text-muted-foreground")}
    />
  ));
  const className = cn("flex shrink-0 items-center gap-1.5", props.className);
  return props.tooltip === undefined ? (
    <span className={className}>{icons}</span>
  ) : (
    <SharedTooltipTrigger label={props.tooltip} render={<span className={className} />}>
      {icons}
    </SharedTooltipTrigger>
  );
}

/** The full wording of a row's origin, for its tooltip. */
export function useRepositoryOriginDescription(origin: SourceControlRepositoryOrigin | null) {
  const gt = useGT();
  const marks = useOriginMarks(origin);
  const where =
    origin === null
      ? gt`Only on this machine, no remote`
      : origin.provider === "unknown"
        ? gt`On ${{ host: origin.host ?? origin.provider }}`
        : gt`On ${{ host: getSourceControlPresentationForKind(origin.provider).providerName }}`;
  return [where, ...marks.map((mark) => mark.label)].join(" · ");
}

/**
 * The thread's own repository by `owner/name`, with where it lives, who owns it and who can
 * see it. Waits for the answer, so the row does not change its name after it appears.
 */
export function ThreadRepositoryOriginRow(props: {
  environmentId: EnvironmentId;
  cwd: string;
  /** Shown for a repository without a remote. */
  fallbackName: string;
}) {
  const origin = useRepositoryOrigin(props.environmentId, props.cwd);
  if (origin === undefined) return null;
  return <RepositoryOriginRowView origin={origin} fallbackName={props.fallbackName} />;
}

/** The row itself, for an origin already read. */
export function RepositoryOriginRowView(props: {
  origin: SourceControlRepositoryOrigin | null;
  fallbackName: string;
}) {
  const { origin } = props;
  const description = useRepositoryOriginDescription(origin);
  const gt = useGT();
  const name = repositoryOriginName(origin) ?? props.fallbackName;
  const known = origin !== null && origin.provider !== "unknown";
  const HostIcon = known
    ? getSourceControlPresentationForKind(origin.provider).Icon
    : origin === null
      ? HardDriveIcon
      : FolderGitIcon;
  return (
    <SharedTooltipTrigger
      label={description}
      render={
        <ThreadDetailsControl
          size="sm"
          variant="ghost"
          part="row"
          render={<div />}
          role="group"
          aria-label={gt`Repository ${{ name }}: ${{ description }}`}
          data-thread-details-repository-origin=""
        />
      }
    >
      <HostIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
      <span
        dir={textDirection(name)}
        className={cn("min-w-0 truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}
      >
        {name}
      </span>
      {origin === null || !known ? (
        <span className="min-w-0 truncate font-normal text-muted-foreground">
          {origin === null ? gt`Local only` : (origin.host ?? "")}
        </span>
      ) : null}
      <RepositoryOriginMarks origin={origin} className="ms-auto" />
    </SharedTooltipTrigger>
  );
}
