import { useAtomValue } from "@effect/atom-react";
import { type HandoffTimelineRun, resolveHandoffEndpoints } from "@t3tools/client-runtime/handoff";
import { providerSwitchDetail, providerSwitchLabel } from "@t3tools/client-runtime/providerSwitch";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { T, useGT, Var } from "gt-react";
import { ArrowRightLeftIcon } from "lucide-react";
import { useState } from "react";

import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { TimelineSystemDivider } from "./TimelineSystemDivider";
import { HandoffRow } from "./V2LifecycleRow";

/**
 * duHell fork: one line per provider failover step, with display names. The failure, the
 * handoffs and the agent's continuation fold into it and open on click.
 */
export function ProviderSwitchRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: Extract<OrchestrationV2TurnItem, { type: "system_notice" }>;
  readonly runs: ReadonlyArray<HandoffTimelineRun>;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const derived = deriveProviderInstanceEntries(providers);
  const entries = settings ? applyProviderInstanceSettings(derived, settings, null) : derived;
  const detail = providerSwitchDetail(props.item);
  const label = providerSwitchLabel(
    props.item.message,
    (instanceId) =>
      entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId,
  );
  return (
    <div data-v2-item-type="provider_switch">
      <TimelineSystemDivider
        label={label}
        icon={ArrowRightLeftIcon}
        tone={detail?.signal === "provider-failover-stop" ? "danger" : "neutral"}
        actionLabel={expanded ? gt`Hide details` : gt`Show details`}
        onAction={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <div className="mx-auto mb-2 flex max-w-xl flex-col gap-2 rounded-lg border border-border/60 px-3 py-2 text-muted-foreground text-xs">
          {label !== props.item.message ? (
            <p className="whitespace-pre-wrap break-words">{props.item.message}</p>
          ) : null}
          {detail?.failure ? (
            <p className="whitespace-pre-wrap break-words">
              <T>
                <span className="font-medium text-foreground/80">Provider error: </span>
                <Var>{detail.failure.message}</Var>
              </T>
            </p>
          ) : null}
          {detail?.handoffs.map((handoff) => (
            <HandoffRow
              key={handoff.id}
              environmentId={props.environmentId}
              endpoints={resolveHandoffEndpoints(handoff, props.runs)}
              providers={providers}
              failed={handoff.status === "failed"}
            />
          ))}
          {detail?.continuation ? (
            <p className="whitespace-pre-wrap break-words">
              <T>
                <span className="font-medium text-foreground/80">Sent to the agent: </span>
                <Var>{detail.continuation}</Var>
              </T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
