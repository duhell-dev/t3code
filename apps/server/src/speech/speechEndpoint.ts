// duhell: an OpenAI-compatible endpoint that transcribes instead of a local model (DUHELL.md,
// "Transcription endpoint"). CloudSpeech carries it, so routes and tests reach both in one place.
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import type { SpeechEndpointSettings } from "@t3tools/contracts/speechEndpoint";
import {
  CloudSpeechApiKey,
  EnvironmentSpeechTranscriptionResult,
  type EnvironmentSpeechStatus,
  type SpeechAudioEncoding,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts/speech";
import type * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import {
  cloudSpeechLanguages,
  effectiveSpeechLanguage,
  encodeSpeechWav,
} from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

const isApiKey = Schema.is(CloudSpeechApiKey);

export interface SpeechEndpoint {
  /** The OpenAI-compatible endpoint that replaces the local model, or null when none is set. */
  readonly endpoint: Effect.Effect<SpeechEndpointSettings | null, ServerSettingsError>;
  /** Transcribes with `endpoint`; never falls back to a local model. */
  readonly transcribeEndpoint: (
    pcm: Uint8Array,
    options: SpeechTranscriptionOptions,
    encoding?: SpeechAudioEncoding | "m4a",
  ) => Effect.Effect<string, SpeechEndpointError | SpeechInvalidAudioError | ServerSettingsError>;
}

/** Why the configured transcription endpoint gave no text. */
export class SpeechEndpointError extends Schema.TaggedError<SpeechEndpointError>()(
  "SpeechEndpointError",
  {
    reason: Schema.Literals([
      "missing",
      "unreadable-key",
      "rejected-key",
      "rate-limit",
      "unavailable",
    ]),
    status: Schema.optionalKey(Schema.Number),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "missing":
        return "No transcription endpoint is set in Settings → Voice.";
      case "unreadable-key":
        return "Couldn’t read the transcription endpoint’s key. Update it in Settings → Voice.";
      case "rejected-key":
        return `The transcription endpoint refused the request (${this.status ?? "denied"}). Check its key and who may use it.`;
      case "rate-limit":
        return "The transcription endpoint is rate limiting requests. Try again shortly.";
      case "unavailable":
        return this.status
          ? `The transcription endpoint answered ${this.status}.`
          : "Couldn’t reach the transcription endpoint.";
    }
  }
}

/** `file` plus the optional fields OpenAI's `audio/transcriptions` accepts and most servers share. */
function endpointAudioBody(
  audio: Uint8Array,
  format: "wav" | "m4a",
  model: string,
  language: string,
  options: SpeechTranscriptionOptions,
) {
  const form = new FormData();
  if (model) form.set("model", model);
  if (language !== "auto") form.set("language", language);
  const words = speechRecognitionWords(
    options.speechHints,
    options.speechCustomWords.map(({ term }) => term),
  );
  // Whisper-style servers read vocabulary from the prompt; others ignore it.
  if (words.length > 0) form.set("prompt", words.join(", ").slice(0, 1000));
  form.set("response_format", "json");
  form.set(
    "file",
    new Blob([Uint8Array.from(audio)], { type: format === "m4a" ? "audio/mp4" : "audio/wav" }),
    `dictation.${format}`,
  );
  return HttpClientRequest.bodyFormData(form);
}

export function makeSpeechEndpoint({
  settings,
  resolver,
  execute,
}: {
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly resolver: SecretResolver.SecretResolver["Service"];
  readonly execute: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;
}): SpeechEndpoint {
  const endpoint = settings.getSettings.pipe(
    Effect.map(({ speechEndpoint }) => (speechEndpoint.url ? speechEndpoint : null)),
  );
  const transcribeEndpoint = Effect.fn("speechEndpoint.transcribeEndpoint")(
    function* (
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      encoding: SpeechAudioEncoding | "m4a" = "float32",
    ) {
      const target = yield* endpoint;
      if (!target) return yield* new SpeechEndpointError({ reason: "missing" });
      // Compressed recordings go to the endpoint as they are, like the cloud providers.
      const samples = yield* Effect.try({
        try: () => (encoding === "m4a" ? null : decodeSpeechPcm(pcm, encoding)),
        catch: () =>
          new SpeechInvalidAudioError({
            byteLength: pcm.byteLength,
            message: "Invalid PCM audio.",
          }),
      });
      if (samples?.length === 0) return "";
      const source = (yield* settings.getSettings).cloudSpeechCredentials.endpoint;
      let key: string | null = null;
      if (source) {
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(
            (cause) => new SpeechEndpointError({ reason: "unreadable-key", cause }),
          ),
        );
        if (!isApiKey(key)) return yield* new SpeechEndpointError({ reason: "unreadable-key" });
      }
      const language = effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
      const request = HttpClientRequest.post(target.url).pipe(
        key ? HttpClientRequest.bearerToken(Redacted.make(key)) : (request) => request,
        endpointAudioBody(
          samples ? encodeSpeechWav(samples) : pcm,
          samples ? "wav" : "m4a",
          target.model,
          language,
          options,
        ),
      );
      const response = yield* execute(request).pipe(
        Effect.mapError((cause) => new SpeechEndpointError({ reason: "unavailable", cause })),
      );
      const { status } = response;
      if (status < 200 || status >= 300)
        return yield* new SpeechEndpointError({
          reason:
            status === 429
              ? "rate-limit"
              : [401, 402, 403].includes(status)
                ? "rejected-key"
                : "unavailable",
          status,
        });
      const { text } = yield* HttpClientResponse.schemaBodyJson(
        EnvironmentSpeechTranscriptionResult,
      )(response).pipe(
        Effect.mapError((cause) => new SpeechEndpointError({ reason: "unavailable", cause })),
      );
      const corrected = applySpeechAliases(text, options.speechCustomWords);
      return (
        options.speechRemoveFillerWords
          ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
          : corrected
      ).trim();
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () => Effect.fail(new SpeechEndpointError({ reason: "unavailable" })),
        }),
      ),
  );
  return { endpoint, transcribeEndpoint };
}

/** What clients see while an OpenAI-compatible endpoint transcribes instead of a local model. */
export function endpointSpeechStatus(endpoint: SpeechEndpointSettings): EnvironmentSpeechStatus {
  let host = endpoint.url;
  try {
    host = new URL(endpoint.url).host;
  } catch {}
  const name = endpoint.model ? `${endpoint.model} · ${host}` : host;
  return {
    supported: true,
    state: "ready",
    modelId: "endpoint",
    model: name,
    size: 0,
    // Whole recordings only: the endpoint has no live stream, and the local model must not stand in.
    supportsStreaming: false,
    supportsBufferedStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: true,
    acceleration: "auto",
    benchmarkTier: "accelerated",
    modelUnloadTimeout: "never",
    gpuDevices: [],
    endpoint: host,
  };
}
