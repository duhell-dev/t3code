/** A timeline item the highlights are picked from, in timeline order. */
export interface HighlightCandidate {
  readonly id: string;
  /** `own` is a message the reader typed, `reply` agent text that ends or interrupts work. */
  readonly kind: "own" | "other" | "reply" | "sent" | "page";
  readonly runId: string | null;
  /** The reply shows an image or a video. */
  readonly media?: boolean;
}

/** `stopped` runs ended without a final answer: interrupted, failed or cancelled. */
export type HighlightRunState = "active" | "ended" | "stopped";

/** `media` replies answer nobody here, so clients shorten them. */
export type HighlightReason = "own" | "answer" | "shown" | "media" | "latest";

const ACTIVE_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

export function highlightRunState(status: string | null | undefined): HighlightRunState {
  if (status === null || status === undefined || status === "completed") return "ended";
  return ACTIVE_RUN_STATUSES.has(status) ? "active" : "stopped";
}

interface HighlightRun {
  readonly state: HighlightRunState;
  readonly own: Array<{ readonly id: string; readonly at: number }>;
  readonly shown: string[];
  readonly pages: string[];
  reply: { readonly id: string; readonly at: number; readonly media: boolean } | null;
}

function groupHighlightRuns(
  candidates: ReadonlyArray<HighlightCandidate>,
  stateOf: (runId: string) => HighlightRunState,
): HighlightRun[] {
  const byKey = new Map<string, HighlightRun>();
  // Imported history has no runs; there each user message opens a turn.
  let turn = 0;
  candidates.forEach((candidate, at) => {
    const { kind, runId } = candidate;
    if (runId === null && (kind === "own" || kind === "other")) turn += 1;
    const key = runId === null ? `turn:${turn}` : `run:${runId}`;
    let run = byKey.get(key);
    if (run === undefined) {
      run = {
        state: runId === null ? "ended" : stateOf(runId),
        own: [],
        shown: [],
        pages: [],
        reply: null,
      };
      byKey.set(key, run);
    }
    if (kind === "own") run.own.push({ id: candidate.id, at });
    else if (kind === "reply") {
      run.reply = { id: candidate.id, at, media: candidate.media === true };
    } else if (kind === "sent") run.shown.push(candidate.id);
    else if (kind === "page") run.pages.push(candidate.id);
  });
  return [...byKey.values()];
}

function answeringRun(runs: ReadonlyArray<HighlightRun>, index: number, at: number) {
  const run = runs[index]!;
  const replied = run.reply !== null && run.reply.at > at;
  if (run.state === "active") return replied ? run : null;
  if (run.state === "ended" && replied) return run;
  // Nothing after the stop: what the run last said is all there is.
  let fallback = replied ? run : null;
  for (const next of runs.slice(index + 1)) {
    if (next.state === "active") return next.reply === null ? fallback : next;
    if (next.reply === null) continue;
    if (next.state === "ended") return next;
    fallback ??= next;
  }
  return fallback;
}

/**
 * The part of a conversation that concerns its reader: what they typed, the reply to it, what the
 * agent showed them on the way, final replies with media, and the newest final reply.
 *
 * Picking again from any list that still holds everything picked gives the same result, so a
 * client can carry a server's pick forward with only the rows it has loaded.
 */
export function selectConversationHighlights(
  candidates: ReadonlyArray<HighlightCandidate>,
  stateOf: (runId: string) => HighlightRunState,
): Map<string, HighlightReason> {
  const runs = groupHighlightRuns(candidates, stateOf);
  const picked = new Map<string, HighlightReason>();
  runs.forEach((run, index) => {
    for (const own of run.own) {
      picked.set(own.id, "own");
      const answering = answeringRun(runs, index, own.at);
      if (answering?.reply) picked.set(answering.reply.id, "answer");
      for (const id of answering?.shown ?? []) picked.set(id, "shown");
    }
    if (run.own.length > 0) for (const id of [...run.shown, ...run.pages]) picked.set(id, "shown");
  });
  for (const run of runs) {
    if (run.state !== "ended" || (run.pages.length === 0 && run.reply?.media !== true)) continue;
    for (const id of run.pages) picked.set(id, "shown");
    if (run.reply && !picked.has(run.reply.id)) picked.set(run.reply.id, "media");
  }
  const latest = runs.findLast((run) => run.state === "ended" && run.reply !== null)?.reply;
  if (latest && picked.get(latest.id) !== "answer") picked.set(latest.id, "latest");
  return picked;
}

/** What a server returns beside the pick, so a client can go on once a running turn has ended. */
export function pendingConversationHighlights(
  candidates: ReadonlyArray<HighlightCandidate>,
  stateOf: (runId: string) => HighlightRunState,
): string[] {
  return groupHighlightRuns(candidates, stateOf).flatMap((run) =>
    run.state === "active"
      ? [...run.shown, ...run.pages, ...(run.reply === null ? [] : [run.reply.id])]
      : [],
  );
}

const CODE = /(^|\n)[ \t]*(`{3,}|~{3,})[\s\S]*?(?:\n[ \t]*\2|$)|(`+)[^`](?:(?!\n\s*\n)[\s\S])*?\3/g;
const EMBED =
  /!\[(?:\\.|[^\\[\]]|\[[^\]\n]*\])*\]\((?:<[^>\n]*>|(?:\\.|[^\\\s()]|\([^\s()]*\))+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|!\[[^\]\n]*\]\[[^\]\n]*\]|<(?:img|video)\b[^>]*>/gi;

/** The images and videos a reply embeds, as Markdown, outside its code. */
export function embeddedMedia(markdown: string): string[] {
  if (!markdown.includes("![") && !/<(?:img|video)\b/i.test(markdown)) return [];
  return markdown.replace(CODE, "$1").match(EMBED) ?? [];
}
