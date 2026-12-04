/**
 * Links to a file on a named environment: `<environment>:/absolute/path` or `<environment>:~/path`.
 *
 * A thread shows answers from other environments (a delegated child's reply, a linked sender's
 * message), whose absolute paths name files on that other host. Prefixing the environment keeps
 * such a link pointing at the right machine wherever it is read. Fork feature; see DUHELL.md.
 */
import { markdownLinkDestinationRanges, safeDecodeURIComponent } from "./markdownLinks.ts";

export interface EnvironmentNameCandidate {
  readonly environmentId: string;
  /** Every name this client knows the environment by, such as its saved label and its own. */
  readonly labels: ReadonlyArray<string>;
}

export interface EnvironmentQualifiedFileLink {
  /** The environment name as written. */
  readonly environmentName: string;
  /** The matched environment, or null when no known environment has that name or id. */
  readonly environmentId: string | null;
  /** The host path on that environment, any `:line` or `#L` suffix included. */
  readonly path: string;
}

// URL schemes and pseudo-schemes that may precede `:/` in a link. They never name an environment
// unless one is really called that.
const RESERVED_SCHEME_NAMES: ReadonlySet<string> = new Set([
  "about",
  "blob",
  "chrome",
  "cursor",
  "data",
  "file",
  "ftp",
  "ftps",
  "http",
  "https",
  "javascript",
  "mailto",
  "sandbox",
  "sftp",
  "smb",
  "ssh",
  "t3",
  "t3-thread",
  "tel",
  "urn",
  "vbscript",
  "vscode",
  "vscode-insiders",
  "windsurf",
  "ws",
  "wss",
  "zed",
]);

// A name may hold letters, digits, spaces, dots, `_` and `-`; the path starts with one `/` or `~/`.
const QUALIFIED_HREF_PATTERN = /^([\p{L}\p{N}][\p{L}\p{N} ._-]*?):((?:\/(?!\/)|~\/)[\s\S]*)$/u;

/** Case, spaces, `_` and `-` do not matter, since a bare markdown destination cannot hold a space. */
export function normalizeEnvironmentName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-");
}

/** How a label is written into a bare markdown destination. */
function environmentNameForLink(label: string): string {
  return label.trim().replace(/\s+/g, "-");
}

function stripAngleBrackets(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

function findEnvironment(
  name: string,
  environments: ReadonlyArray<EnvironmentNameCandidate>,
): string | null {
  const wanted = normalizeEnvironmentName(name);
  for (const environment of environments) {
    if (environment.environmentId === name) return environment.environmentId;
  }
  for (const environment of environments) {
    if (environment.labels.some((label) => normalizeEnvironmentName(label) === wanted)) {
      return environment.environmentId;
    }
  }
  return null;
}

/**
 * The environment and path an `<environment>:/path` destination names, or null when the
 * destination is something else: a URL scheme, a Windows drive, a plain path.
 *
 * An unknown name still parses when it cannot be a scheme, so the client can say which machine the
 * file is on instead of showing a dead link.
 */
export function parseEnvironmentQualifiedHref(
  href: string | null | undefined,
  environments: ReadonlyArray<EnvironmentNameCandidate>,
): EnvironmentQualifiedFileLink | null {
  if (!href) return null;
  const decoded = safeDecodeURIComponent(stripAngleBrackets(href));
  const match = QUALIFIED_HREF_PATTERN.exec(decoded);
  if (!match) return null;
  const environmentName = (match[1] ?? "").trim();
  const path = match[2] ?? "";
  if (environmentName.length === 0 || path.length < 2) return null;
  const environmentId = findEnvironment(environmentName, environments);
  if (environmentId !== null) return { environmentName, environmentId, path };
  const normalized = normalizeEnvironmentName(environmentName);
  // `C:/x` is a drive and `http:/x` a URL unless an environment is really called that.
  if (environmentName.length < 2 || RESERVED_SCHEME_NAMES.has(normalized)) return null;
  return { environmentName, environmentId: null, path };
}

/**
 * Whether a destination may name a file on an environment, before the environments are known.
 * Markdown sanitizing keeps such a destination aside for the renderer to resolve.
 */
export function isEnvironmentQualifiedHrefShape(href: string): boolean {
  return parseEnvironmentQualifiedHref(href, []) !== null;
}

/** A folder on that host to stand in for a workspace when reading an absolute path. */
export function hostDirectoryOf(path: string): string {
  if (path.startsWith("~/")) return "/";
  const withoutSuffix = path.replace(/[?#].*$/, "");
  const index = withoutSuffix.lastIndexOf("/");
  return index > 0 ? withoutSuffix.slice(0, index) : "/";
}

const BARE_HOST_PATH_PATTERN = /^(?:\/(?!\/)|~\/)/;

/**
 * Prefixes `label:` to every link and image destination that is a bare absolute host path, so a
 * reply from another environment keeps naming files there. Text, code spans, code blocks and links
 * that already name an environment or a URL stay as they are.
 */
export function qualifyMarkdownHostPaths(markdown: string, label: string): string {
  const name = environmentNameForLink(label);
  if (name.length === 0 || !markdown.includes("](")) return markdown;
  const ranges = markdownLinkDestinationRanges(markdown);
  let result = "";
  let copied = 0;
  for (const range of ranges) {
    if (!BARE_HOST_PATH_PATTERN.test(range.href)) continue;
    result += `${markdown.slice(copied, range.start)}${name}:`;
    copied = range.start;
  }
  return copied === 0 ? markdown : result + markdown.slice(copied);
}
