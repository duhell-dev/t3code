import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedString } from "./baseSchemas.ts";

/** Empty, or the full `http(s)` address of an OpenAI-compatible `audio/transcriptions` endpoint. */
export const SpeechEndpointUrl = TrimmedString.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => {
    if (value === "") return true;
    try {
      const url = new URL(value);
      return (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.hash
      );
    } catch {
      return false;
    }
  }),
);

/**
 * An OpenAI-compatible transcription endpoint. With an address set, this environment sends every
 * dictation there instead of to a local model, and fails rather than fall back to one.
 */
export const SpeechEndpointSettings = Schema.Struct({
  url: SpeechEndpointUrl.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Sent as `model` when set; many self-hosted servers serve one model and ignore it. */
  model: TrimmedString.check(Schema.isMaxLength(160)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
});
export type SpeechEndpointSettings = typeof SpeechEndpointSettings.Type;

export const SpeechEndpointPatch = Schema.Struct({
  url: Schema.optionalKey(SpeechEndpointUrl),
  model: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(160))),
});
