import { resolveUserMessagePresentation } from "./userMessage.ts";

/**
 * A message the reader typed in this thread. Agents, tools, scheduled tasks and guests also post
 * user messages; opening a thread at the reader's last message skips those.
 */
export function isOwnUserMessage(
  message: Parameters<typeof resolveUserMessagePresentation>[0],
): boolean {
  return message.role === "user" && resolveUserMessagePresentation(message).attribution === null;
}
