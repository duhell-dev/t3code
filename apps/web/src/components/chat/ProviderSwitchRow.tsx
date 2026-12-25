import { useAtomValue } from "@effect/atom-react";
import { type HandoffTimelineRun, resolveHandoffEndpoints } from "@t3tools/client-runtime/handoff";
import {
  parseProviderSwitchNotice,
  providerSwitchDetail,
  type ProviderSwitchCause,
  type ProviderSwitchNotice,
} from "@t3tools/client-runtime/providerSwitch";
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
  const reasonText = (reason: { readonly cause: ProviderSwitchCause; readonly from: string }) => {
    const { from } = reason;
    switch (reason.cause) {
      case "usage limit reached":
        return gt`usage limit reached on ${{ from }}`;
      case "signed out":
        return gt`signed out of ${{ from }}`;
      case "out of API credit":
        return gt`out of API credit on ${{ from }}`;
      case "subscription payment past due":
        return gt`subscription payment past due on ${{ from }}`;
      case "API spend limit reached":
        return gt`API spend limit reached on ${{ from }}`;
    }
  };
  const noticeText = (notice: ProviderSwitchNotice) => {
    switch (notice.type) {
      case "switch": {
        const { to } = notice;
        const reason =
          notice.reason === null ? gt`the agent asked for it` : reasonText(notice.reason);
        return notice.paid
          ? gt`Switched to ${{ to }} (paid API): ${{ reason }}`
          : gt`Switched to ${{ to }}: ${{ reason }}`;
      }
      case "wait": {
        const { backup } = notice;
        const reason = reasonText(notice.reason);
        return backup === null
          ? gt`Waiting: ${{ reason }}, no backup account`
          : gt`Waiting: ${{ reason }}, backup ${{ backup }} not usable either`;
      }
      case "back": {
        const { to } = notice;
        return notice.usableAgain ? gt`Back on ${{ to }}: usable again` : gt`Back on ${{ to }}`;
      }
      case "failed": {
        const { to, detail } = notice;
        return gt`Switch to ${{ to }} failed: ${{ detail }}`;
      }
    }
  };
  const notice =
    props.item.accountSwitch ??
    parseProviderSwitchNotice(
      props.item.message,
      (instanceId) =>
        entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId,
    );
  const label = notice === null ? props.item.message : noticeText(notice);
  const failed =
    detail?.signal === "provider-failover-stop" || detail?.signal === "provider-failover-failed";
  return (
    <div data-v2-item-type="provider_switch">
      <TimelineSystemDivider
        label={label}
        icon={ArrowRightLeftIcon}
        tone={failed ? "danger" : "neutral"}
        actionLabel={expanded ? gt`Hide details` : gt`Show details`}
        onAction={() => setExpanded(!expanded)}
      />
      {expanded ? (
        <div className="mx-auto mb-2 flex max-w-xl flex-col gap-2 rounded-lg border border-border/60 px-3 py-2 text-muted-foreground text-xs">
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
