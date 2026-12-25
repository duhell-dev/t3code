import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SpeechEndpointUrl } from "@t3tools/contracts/speechEndpoint";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";

const isEndpointUrl = Schema.is(SpeechEndpointUrl);

/**
 * An OpenAI-compatible transcription endpoint for one environment. With an address saved, that
 * environment sends every dictation there instead of to its local model, and reports a failure
 * rather than fall back to the model.
 */
export function SpeechEndpointRow(props: {
  readonly environmentId: EnvironmentId;
  /** Called after a save, so the model summary shows what transcribes now. */
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const endpoint = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.speechEndpoint,
  );
  const keySaved = useEnvironmentSettings(
    props.environmentId,
    (settings) => settings.cloudSpeechCredentials.endpoint !== "",
  );
  const updateSettings = useUpdateEnvironmentSettings(props.environmentId);
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(endpoint.url);
  const [model, setModel] = useState(endpoint.model);
  const [key, setKey] = useState("");
  const draftUrl = url.trim();
  const urlValid = draftUrl !== "" && isEndpointUrl(draftUrl);

  const save = (patch: Parameters<typeof updateSettings>[0]) =>
    updateSettings(patch, {
      onSaved: () => {
        setEditing(false);
        setKey("");
        props.onSaved();
      },
    });
  const open = () => {
    setUrl(endpoint.url);
    setModel(endpoint.model);
    setKey("");
    setEditing(true);
  };

  return (
    <>
      <SettingsRow
        title={gt`Transcription endpoint`}
        description={
          endpoint.url
            ? gt`Dictation on this environment goes to ${{ url: endpoint.url }} instead of a local model.`
            : gt`Send this environment’s dictation to an OpenAI-compatible endpoint instead of a local model.`
        }
        control={
          canManage && !editing ? (
            <div className="flex items-center gap-1.5">
              {endpoint.url ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    save({ speechEndpoint: { url: "" }, cloudSpeechCredentials: { endpoint: "" } })
                  }
                >
                  <T>Remove</T>
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={open}>
                {endpoint.url ? <T>Change</T> : <T>Set up</T>}
              </Button>
            </div>
          ) : null
        }
      />
      {editing ? (
        <form
          className="flex flex-col gap-2 px-4 pb-4 sm:px-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!urlValid) return;
            save({
              speechEndpoint: { url: draftUrl, model: model.trim() },
              ...(key.trim() ? { cloudSpeechCredentials: { endpoint: key.trim() } } : {}),
            });
          }}
        >
          <label className="flex flex-col gap-1 text-sm" htmlFor={`${formId}-url`}>
            <T>Address</T>
            <Input
              id={`${formId}-url`}
              size="sm"
              font="mono"
              value={url}
              placeholder="http://127.0.0.1:8000/v1/audio/transcriptions"
              aria-invalid={draftUrl !== "" && !urlValid}
              onChange={(event) => setUrl(event.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor={`${formId}-model`}>
            <T>Model (optional)</T>
            <Input
              id={`${formId}-model`}
              size="sm"
              font="mono"
              value={model}
              onChange={(event) => setModel(event.currentTarget.value)}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor={`${formId}-key`}>
            <T>API key (optional)</T>
            <Input
              id={`${formId}-key`}
              size="sm"
              type="password"
              autoComplete="off"
              value={key}
              // A new address drops the saved key on the server, so it is only kept in place.
              placeholder={
                keySaved && draftUrl === endpoint.url ? gt`Saved; leave empty to keep it` : ""
              }
              onChange={(event) => setKey(event.currentTarget.value)}
            />
          </label>
          <div className="flex justify-end gap-1.5">
            <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(false)}>
              <T>Cancel</T>
            </Button>
            <Button size="sm" type="submit" disabled={!urlValid}>
              <T>Save</T>
            </Button>
          </div>
        </form>
      ) : null}
    </>
  );
}
