import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/**
 * Messages the user did not write since the later of their last visit and their own last message,
 * as `unreadMessageCountColumn` counts them: writing in a thread reads everything before it.
 */
export function unreadMessageCount(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  lastVisitedAt: DateTime.Utc | null,
  latestUserAuthoredMessageAt: DateTime.Utc | null,
): number {
  if (lastVisitedAt === null) return 0;
  const readUntil =
    latestUserAuthoredMessageAt !== null &&
    DateTime.isGreaterThan(latestUserAuthoredMessageAt, lastVisitedAt)
      ? latestUserAuthoredMessageAt
      : lastVisitedAt;
  return messages.filter(
    (message) =>
      DateTime.isGreaterThan(message.createdAt, readUntil) &&
      (message.role === "assistant" ||
        (message.role === "user" &&
          message.createdBy !== "user" &&
          idleCompactionOf(message) === undefined)),
  ).length;
}

/** `unreadMessageCount` of the thread row `t`, for the shell query. */
export const unreadMessageCountColumn = (
  sql: SqlClient.SqlClient,
  isIdleCompactionMessage: (alias: string) => Statement.Fragment,
) => sql`(
                SELECT COUNT(*)
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id
                  AND message.created_at > json_extract(t.payload_json, '$.lastVisitedAt')
                  AND NOT EXISTS (
                    SELECT 1
                    FROM orchestration_v2_projection_messages authored
                    WHERE authored.thread_id = t.thread_id
                      AND authored.role = 'user'
                      AND json_extract(authored.payload_json, '$.createdBy') = 'user'
                      AND NOT ${isIdleCompactionMessage("authored")}
                      AND authored.updated_at >= message.created_at
                  )
                  AND (
                    message.role = 'assistant'
                    OR (
                      message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') IS NOT 'user'
                      AND NOT ${isIdleCompactionMessage("message")}
                    )
                  )
              ) AS unread_message_count`;
