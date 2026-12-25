import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS } from "@t3tools/contracts/speech";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";

it.effect("transcribes with the configured endpoint and never without one", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => Response.json({ text: " hallo welt " }));
    const settings = yield* ServerSettings.ServerSettingsService;
    const service = yield* CloudSpeech.CloudSpeech.pipe(
      Effect.provide(
        CloudSpeech.layer.pipe(
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings)),
          Layer.provide(
            Layer.succeed(
              SecretResolver.SecretResolver,
              SecretResolver.SecretResolver.of({
                read: () => Effect.succeed([undefined]),
                label: () => Effect.succeed("Work"),
                invalidate: () => Effect.void,
              }),
            ),
          ),
        ),
      ),
    );
    const transcribe = () =>
      service
        .transcribeEndpoint(new Uint8Array(new Float32Array([0, 0.5]).buffer), {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: "de",
          speechCustomWords: [{ term: "T3 Code", aliases: [] }],
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));

    expect(yield* service.endpoint).toBeNull();
    expect(yield* Effect.flip(transcribe())).toMatchObject({ reason: "missing" });
    expect(upstream).not.toHaveBeenCalled();

    yield* settings.updateSettings({
      speechEndpoint: { url: "http://127.0.0.1:9/v1/audio/transcriptions", model: "" },
    });
    expect(yield* service.endpoint).toEqual({
      url: "http://127.0.0.1:9/v1/audio/transcriptions",
      model: "",
    });
    expect(yield* transcribe()).toBe("hallo welt");
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:9/v1/audio/transcriptions");
    expect(init?.redirect).toBe("error");
    // Without a key no credential leaves the server.
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const form = init?.body as FormData;
    expect(form.has("model")).toBe(false);
    expect(form.get("language")).toBe("de");
    expect(form.get("prompt")).toBe("T3 Code");
    expect(form.get("response_format")).toBe("json");
    expect([...form.keys()].at(-1)).toBe("file");

    yield* settings.updateSettings({
      speechEndpoint: { model: "parakeet" },
      cloudSpeechCredentials: { endpoint: "endpoint-key" },
    });
    expect(yield* transcribe()).toBe("hallo welt");
    const [, keyed] = upstream.mock.calls[1]!;
    expect(new Headers(keyed?.headers).get("authorization")).toBe("Bearer endpoint-key");
    const keyedForm = keyed?.body as FormData;
    expect(keyedForm.get("model")).toBe("parakeet");

    // A compressed recording reaches the endpoint unchanged.
    const m4a = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 77, 52, 65, 32]);
    expect(
      yield* service
        .transcribeEndpoint(m4a, DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, "m4a")
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    ).toBe("hallo welt");
    const [, m4aCall] = upstream.mock.calls[2]!;
    const m4aForm = m4aCall?.body as FormData;
    const file = m4aForm.get("file") as File;
    expect(file.name).toBe("dictation.m4a");
    expect(file.type).toBe("audio/mp4");
    expect(new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()))).toEqual(m4a);

    upstream.mockResolvedValueOnce(new Response("denied", { status: 403 }));
    expect(yield* Effect.flip(transcribe())).toMatchObject({
      _tag: "SpeechEndpointError",
      reason: "rejected-key",
      status: 403,
    });
    upstream.mockResolvedValueOnce(new Response("down", { status: 502 }));
    const failure = yield* Effect.flip(transcribe());
    expect(failure).toMatchObject({ reason: "unavailable", status: 502 });
    expect(failure.message).toBe("The transcription endpoint answered 502.");

    yield* settings.updateSettings({ speechEndpoint: { url: "" } });
    expect(yield* service.endpoint).toBeNull();
    expect(upstream).toHaveBeenCalledTimes(5);
  }).pipe(Effect.provide(ServerSettings.ServerSettingsService.layerTest())),
);
