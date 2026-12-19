import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";

/** How busy a thread is for someone sending it a message. Linked environments that predate it omit it. */
export const OrchestratorMcpThreadTurnState = Schema.Struct({
  state: Schema.Literals(["idle", "working"]),
  /** Minutes since the running turn started; absent while idle. */
  turnMinutes: Schema.optional(NonNegativeInt),
  /** Messages its agent has not read yet. After `t3_thread_send`, only those sent before yours. */
  waitingMessages: NonNegativeInt,
  /** Minutes since the running turn's newest tool call started; absent before its first. */
  lastToolCallMinutes: Schema.optional(NonNegativeInt),
  /** That tool call is still running: steers are read once it ends. */
  toolCallRunning: Schema.optional(Schema.Boolean),
  summary: Schema.String,
});
export type OrchestratorMcpThreadTurnState = typeof OrchestratorMcpThreadTurnState.Type;
