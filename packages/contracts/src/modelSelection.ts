import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderInstanceId, ProviderInstanceRef } from "./providerInstance.ts";

const ModelSelectionSource = Schema.Struct({
  provider: Schema.optional(Schema.Unknown),
  instanceId: Schema.optional(Schema.Unknown),
  model: Schema.Unknown,
  // Keep decoding array or object forms; advertised MCP JSON Schema uses the object map.
  options: Schema.optional(Schema.NullOr(ProviderOptionSelections)),
});

const modelSelectionOf = <InstanceId extends Schema.Top>(instanceId: InstanceId) => {
  const ModelSelectionWire = Schema.Struct({
    instanceId,
    model: TrimmedNonEmptyString,
    options: Schema.optionalKey(ProviderOptionSelections),
  });
  return ModelSelectionSource.pipe(
    Schema.decodeTo(
      ModelSelectionWire,
      SchemaTransformation.transformEffect({
        decode: (raw) => {
          const instanceIdSource =
            raw.instanceId !== undefined
              ? raw.instanceId
              : typeof raw.provider === "string"
                ? raw.provider
                : undefined;
          const base: Record<string, unknown> = {
            instanceId: instanceIdSource,
            model: raw.model,
          };
          if (raw.options !== undefined && raw.options !== null) base.options = raw.options;
          return Effect.succeed(base as typeof ModelSelectionWire.Encoded);
        },
        encode: (decoded) => {
          // Generic over the instance schema, so read the fields as the wire shape every one has.
          const value = decoded as unknown as {
            readonly instanceId: unknown;
            readonly model: string;
            readonly options?: unknown;
          };
          const base: Record<string, unknown> = {
            instanceId: value.instanceId,
            model: value.model,
          };
          if (value.options !== undefined) base.options = value.options;
          return Effect.succeed(base as typeof ModelSelectionSource.Type);
        },
      }),
    ),
  );
};

export const ModelSelection = modelSelectionOf(ProviderInstanceId);
export type ModelSelection = typeof ModelSelection.Type;

/** A selection whose instance an agent may name by display name; resolve it before use. */
export const ModelSelectionByInstanceRef = modelSelectionOf(ProviderInstanceRef);
export type ModelSelectionByInstanceRef = typeof ModelSelectionByInstanceRef.Type;
