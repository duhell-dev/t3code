import { resolveTimelineMinimapPreview, type TimelineMinimapItem } from "./timelineMinimapItems";
import { modelMentionKey, modelMentionKeysAtom } from "./ModelMentionChip";
import {
  use,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type MouseEvent,
  type Ref,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapNavigationInteractive,
  resolveTimelineMinimapTopPercent,
  TIMELINE_MINIMAP_MIN_ITEMS,
} from "./MessagesTimeline.logic";
import { neighbouringMinimapItem } from "./timelineMinimapSteps";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { cn } from "~/lib/utils";
import { observeResize } from "~/lib/observeResize";
import { useStableCallback } from "~/hooks/useStableCallback";

// A release outside the window can skip `mouseup`, so the next button-free
// `mousemove` also counts.
function onMouseButtonsReleased(target: HTMLElement, onRelease: () => void): () => void {
  const view = target.ownerDocument.defaultView ?? window;
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    view.removeEventListener("mouseup", check);
    view.removeEventListener("mousemove", check);
  };
  view.addEventListener("mouseup", check);
  view.addEventListener("mousemove", check);
  return stop;
}

type MinimapControl = "rail" | "previous" | "next";

/** How long a jump that never reaches the top, such as to the last message, counts as under way. */
const JUMP_UNDER_WAY_MS = 2_500;

export function TimelineMinimap({
  ref,
  environmentId,
  scrollNode,
  hasPersistentGutter,
  hitStrip: { left: hitStripLeft, width: hitStripWidth },
  items,
  stripMap,
  onMarksRegroup,
  onSelect,
  onSeekEarlier = null,
}: {
  environmentId: EnvironmentId;
  scrollNode: HTMLElement;
  hasPersistentGutter: boolean;
  hitStrip: { left: number; width: number };
  ref: Ref<{
    /** `above` when that message has scrolled off the top and only its reply shows. */
    setCurrent(index: number | null, above: boolean): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "previous" | "next"): boolean;
  }>;
  items: ReadonlyArray<TimelineMinimapItem>;
  stripMap: Map<string, HTMLSpanElement>;
  /** A rail resize moved items to other strips, so their in-view state is stale. */
  onMarksRegroup: () => void;
  onSelect: (item: TimelineMinimapItem) => void;
  /** Looks for the reader's message before `item` in history that is not loaded; null when all is. */
  onSeekEarlier?: ((item: TimelineMinimapItem) => void) | null;
}) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  // Owned here, not by the timeline, so scroll and streaming re-render only the minimap.
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const [currentAbove, setCurrentAbove] = useState(false);
  const [atEnd, setAtEnd] = useState(false);

  const [railHeight, setRailHeight] = useState(0);
  const itemCount = items.length;
  const railNodeRef = useRef<HTMLDivElement>(null);
  // A rail too short for every item groups neighbours onto one strip; the pointer and
  // keyboard still resolve single items.
  const markCount = resolveTimelineMinimapMarkCount(itemCount, railHeight);
  const handleRailResize = useStableCallback((height: number) => {
    setRailHeight(height);
    if (resolveTimelineMinimapMarkCount(itemCount, height) !== markCount) onMarksRegroup();
  });
  const railRef = (node: HTMLDivElement | null) => {
    if (!node) return;
    railNodeRef.current = node;
    setRailHeight(node.getBoundingClientRect().height);
    return observeResize(node, ([entry]) => {
      if (entry) handleRailResize(entry.contentRect.height);
    });
  };
  // The observer reports a frame late, so another thread's rail would show with this one's strips.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rail before paint when its number of messages changes its height
  useLayoutEffect(() => {
    const rail = railNodeRef.current;
    if (itemCount > 0 && rail) setRailHeight(rail.getBoundingClientRect().height);
  }, [itemCount]);

  const pressedOnStripRef = useRef(false);
  const [passThrough, setPassThrough] = useState(false);
  // The painted layer is not a descendant of the hit targets, so CSS :hover and :focus can't reach it.
  const [hoveredControl, setHoveredControl] = useState<MinimapControl | null>(null);
  const [focus, setFocus] = useState<{ control: MinimapControl; visible: boolean } | null>(null);
  const trackControl = (control: MinimapControl) => {
    const updateFocus = (event: SyntheticEvent<HTMLElement>) =>
      setFocus({
        control,
        visible: event.currentTarget.matches(":focus-visible, :has(:focus-visible)"),
      });
    return {
      onMouseEnter: () => setHoveredControl(control),
      onMouseLeave: () => setHoveredControl(null),
      onFocus: updateFocus,
      // A key press makes a mouse-focused control :focus-visible without another focus event.
      onKeyDown: updateFocus,
      onBlur: () => setFocus(null),
    };
  };

  const resolvedActiveIndex =
    activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolveTimelineMinimapPreview(
    resolvedActiveIndex === null ? null : (items[resolvedActiveIndex] ?? null),
    // Read, not subscribed: only a preview of a turn that names a model needs the catalog.
    () => {
      const keys = registry.get(modelMentionKeysAtom(environmentId));
      return (instanceId, model) => keys.has(modelMentionKey(instanceId, model));
    },
  );
  const navigationInteractive =
    resolveTimelineMinimapNavigationInteractive(hitStripWidth) && !passThrough;
  const activeTopPercent =
    resolvedActiveIndex === null
      ? 0
      : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);
  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const own = items.map((item) => item.own);
  // Quick clicks step on from where the last one is still scrolling to.
  const [jumpTargetId, setJumpTargetId] = useState<string | null>(null);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const jumpTargetIndex =
    jumpTargetId === null ? -1 : items.findIndex((item) => item.id === jumpTargetId);
  const jumping = jumpTargetIndex !== -1;
  const stepIndex = jumping ? jumpTargetIndex : resolvedCurrentIndex;
  const stepAbove = !jumping && currentAbove;
  const select = (item: TimelineMinimapItem) => {
    clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = setTimeout(() => setJumpTargetId(null), JUMP_UNDER_WAY_MS);
    setJumpTargetId(item.id);
    onSelect(item);
  };
  const stepItem = stepIndex === null ? null : (items[stepIndex] ?? null);
  // Without one of the reader's in what is loaded, one may still be further up.
  const previousIndex =
    stepIndex === null || (onSeekEarlier !== null && !own.includes(true))
      ? null
      : neighbouringMinimapItem(own, stepIndex, stepAbove, "previous");
  const nextIndex =
    stepIndex === null || (atEnd && !jumping)
      ? null
      : neighbouringMinimapItem(own, stepIndex, stepAbove, "next");
  const nextItem = nextIndex === null ? null : (items[nextIndex] ?? null);
  const previousItem = previousIndex === null ? null : (items[previousIndex] ?? null);
  const seeksEarlier = previousItem === null && stepItem !== null && onSeekEarlier !== null;
  const previousDisabled = previousItem === null && !seeksEarlier;
  const nextDisabled = nextItem === null;
  const go = (direction: "previous" | "next") => {
    const item = direction === "previous" ? previousItem : nextItem;
    if (item !== null) select(item);
    else if (direction === "previous" && seeksEarlier) onSeekEarlier(stepItem);
    else return false;
    return true;
  };
  // A focused button that becomes disabled loses focus without a blur event.
  if (
    (focus?.control === "previous" && previousDisabled) ||
    (focus?.control === "next" && nextDisabled)
  ) {
    setFocus(null);
  }
  useImperativeHandle(ref, () => ({
    setCurrent: (index, above) => {
      setCurrentIndex(index);
      setCurrentAbove(above);
      const reachedId = index === null || above ? undefined : items[index]?.id;
      setJumpTargetId((target) => (target === reachedId ? null : target));
    },
    setAtEnd,
    step: go,
  }));

  const marks: TimelineMinimapItem[][] = Array.from({ length: markCount }, () => []);
  for (const [index, item] of items.entries()) {
    marks[resolveTimelineMinimapMarkIndex(index, items.length, markCount)]?.push(item);
  }
  const activeMarkIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedActiveIndex, items.length, markCount);

  const resolveActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const updateActiveIndexFromPointer = (event: MouseEvent<HTMLElement>) => {
    const nextIndex = resolveActiveIndexFromPointer(event);
    setActiveIndex(nextIndex);
  };

  // Arrow keys go through the reader's own messages, with Shift through everyone's.
  const moveActiveIndex = (direction: "previous" | "next", everyone: boolean) => {
    setActiveIndex((current) => {
      const base = current ?? resolvedCurrentIndex ?? 0;
      return (
        neighbouringMinimapItem(everyone ? own.map(() => true) : own, base, false, direction) ??
        base
      );
    });
  };

  if (items.length < TIMELINE_MINIMAP_MIN_ITEMS) {
    return null;
  }

  const railControl = trackControl("rail");
  const hitArea = (
    <div
      className={cn(
        "pointer-events-none absolute bottom-0 h-[calc(100cqh+var(--chat-header-height,0px))] w-18",
        // Align to the viewport edge even when the scroller's lane insets differ.
        "left-[calc(50%-50cqw+(var(--chat-lane-inset-end,0px)-var(--chat-lane-inset-start,0px))/2)]",
        !hasPersistentGutter && "hidden [@media(pointer:fine)]:block",
      )}
      data-testid="timeline-minimap"
      data-persistent-gutter={hasPersistentGutter ? "true" : "false"}
    >
      <div className="relative h-full w-full select-none">
        <div
          className={cn(
            "absolute top-1/2 -translate-y-1/2",
            hitStripWidth > 0 && !passThrough ? "pointer-events-auto" : "pointer-events-none",
          )}
          ref={railRef}
          onMouseDown={(event) => {
            if (pressedOnStripRef.current) return;
            pressedOnStripRef.current = true;
            onMouseButtonsReleased(event.currentTarget, () => {
              pressedOnStripRef.current = false;
            });
          }}
          onMouseMove={(event) => {
            if (event.buttons === 0 || pressedOnStripRef.current || passThrough) return;
            setPassThrough(true);
            onMouseButtonsReleased(event.currentTarget, () => setPassThrough(false));
          }}
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
            width: hitStripWidth,
          }}
        >
          <TimelineMinimapNavigationButton
            direction="previous"
            disabled={previousDisabled}
            controlProps={trackControl("previous")}
            interactive={navigationInteractive}
            onClick={() => go("previous")}
          />
          <button
            aria-label={gt`Jump to message: ${{ text: activeItem?.userText ?? gt`User message` }}`}
            className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1 before:content-[''] focus-visible:outline-none"
            onBlur={() => {
              railControl.onBlur();
              setActiveIndex(null);
            }}
            onClick={(event) => {
              const withoutPointer = event.detail === 0;
              const nextIndex = withoutPointer
                ? (resolvedActiveIndex ?? resolvedCurrentIndex ?? 0)
                : resolveActiveIndexFromPointer(event);
              const selectedItem = nextIndex === null ? null : (items[nextIndex] ?? null);
              if (selectedItem) {
                select(selectedItem);
              }
              if (!withoutPointer) event.currentTarget.blur();
            }}
            onFocus={(event) => {
              railControl.onFocus(event);
              setActiveIndex((current) => current ?? resolvedCurrentIndex ?? 0);
            }}
            // Capture so Escape dismisses the preview before embedded side-chat bubble listeners.
            onKeyDownCapture={(event) => {
              if (event.key !== "Escape" || activeItem === null || event.defaultPrevented) return;
              if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              setActiveIndex(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveActiveIndex("next", event.shiftKey);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveActiveIndex("previous", event.shiftKey);
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(items.length - 1);
              }
            }}
            onMouseEnter={railControl.onMouseEnter}
            onMouseLeave={() => {
              railControl.onMouseLeave();
              setActiveIndex(null);
            }}
            onMouseMove={(event) => {
              if (event.buttons !== 0 && !pressedOnStripRef.current) return;
              updateActiveIndexFromPointer(event);
            }}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          />
          <TimelineMinimapNavigationButton
            direction="next"
            disabled={nextDisabled}
            controlProps={trackControl("next")}
            interactive={navigationInteractive}
            onClick={() => go("next")}
          />
        </div>
      </div>
    </div>
  );
  return (
    <>
      {createPortal(
        <div
          data-timeline-minimap-portal
          className="pointer-events-none visible sticky bottom-0 z-40 h-0"
        >
          {hitArea}
        </div>,
        scrollNode,
      )}
      {/* Everything visible is painted outside the scroller, or macOS scroll bounce drags it with the messages. */}
      <div
        className={cn(
          "pointer-events-none absolute bottom-0 left-0 top-[calc(-1*var(--chat-header-height,0px))] z-40 select-none",
          !hasPersistentGutter &&
            "hidden transition-opacity duration-150 [@media(pointer:fine)]:block",
          !hasPersistentGutter && hoveredControl === null && focus === null && "opacity-0",
        )}
      >
        <div
          className="absolute top-1/2 -translate-y-1/2"
          style={{
            height: resolveTimelineMinimapHeightStyle(items.length),
            left: hitStripLeft,
          }}
        >
          {focus?.control === "rail" && focus.visible ? (
            <span
              className="absolute inset-y-0 left-0 ring-2 ring-inset ring-ring/70"
              style={{ width: hitStripWidth }}
            />
          ) : null}
          {(["previous", "next"] as const).map((direction) => (
            <TimelineMinimapNavigationIcon
              key={direction}
              direction={direction}
              disabled={direction === "previous" ? previousDisabled : nextDisabled}
              hovered={hoveredControl === direction}
              focused={focus?.control === direction}
              focusVisible={focus?.control === direction && focus.visible}
            />
          ))}
          {marks.map((markItems, index) => {
            const top = `${resolveTimelineMinimapTopPercent(index, markCount)}%`;
            const isOwn = markItems.some((item) => item.own);
            const activeDistance =
              activeMarkIndex === null ? null : Math.abs(index - activeMarkIndex);
            return (
              // Compositor-friendly on purpose: in-view state and the hover
              // fisheye animate constantly (every scroll tick and streaming
              // update flips a band of strips), so the strip animates only
              // transform and opacity.
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                  isOwn
                    ? "bg-foreground/85 after:bg-foreground"
                    : cn(
                        "after:bg-foreground/55",
                        activeDistance === 0 ? "bg-muted-foreground/60" : "bg-muted-foreground/25",
                      ),
                  activeDistance === 0
                    ? "scale-x-100"
                    : activeDistance === 1
                      ? "scale-x-[0.667]"
                      : activeDistance === 2
                        ? "scale-x-[0.417]"
                        : "scale-x-[0.333]",
                )}
                data-in-view="false"
                data-minimap-strip={isOwn ? "own" : "other"}
                key={markItems[0]?.id ?? index}
                ref={(node) => {
                  if (!node) return;
                  for (const item of markItems) stripMap.set(item.id, node);
                  return () => {
                    for (const item of markItems) {
                      if (stripMap.get(item.id) === node) stripMap.delete(item.id);
                    }
                  };
                }}
                style={{ top }}
              />
            );
          })}
          {activeItem ? (
            // Display-only: it overlaps the message column, and the strip keeps tracking beneath it.
            <span
              className="absolute left-8 w-80 -translate-y-1/2"
              style={{ top: `${activeTopPercent}%` }}
            >
              <span className="dropdown-glass block rounded-xl p-3 text-left text-popover-foreground shadow-xl shadow-black/25">
                <span
                  dir="auto"
                  className="block max-w-full truncate text-sm font-medium leading-5"
                >
                  {activeItem.userText ?? <T>User message</T>}
                </span>
                {activeItem.assistantText ? (
                  <span
                    dir="auto"
                    className="mt-1 line-clamp-3 max-h-[3.75rem] text-muted-foreground text-sm leading-5"
                  >
                    {activeItem.assistantText}
                  </span>
                ) : null}
              </span>
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}

const NAVIGATION_PLACEMENT = {
  previous: "absolute left-1 z-10 inline-flex -translate-x-1/2 bottom-[calc(100%+6px)]",
  next: "absolute left-1 z-10 inline-flex -translate-x-1/2 top-[calc(100%+6px)]",
};

/** The invisible hit target; `TimelineMinimapNavigationIcon` paints it. */
function TimelineMinimapNavigationButton({
  direction,
  disabled,
  interactive,
  controlProps,
  onClick,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  interactive: boolean;
  controlProps: ComponentProps<"span">;
  onClick: () => void;
}) {
  const gt = useGT();
  const previous = direction === "previous";
  const label = previous ? gt`Previous turn` : gt`Next turn`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            {...controlProps}
            className={cn(
              NAVIGATION_PLACEMENT[direction],
              "opacity-0",
              interactive ? "pointer-events-auto" : "pointer-events-none",
            )}
          />
        }
      >
        <Button
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          size="icon-micro"
          type="button"
          variant="ghost-muted"
        />
      </TooltipTrigger>
      <TooltipPopup side={previous ? "top" : "bottom"}>{label}</TooltipPopup>
    </Tooltip>
  );
}

function TimelineMinimapNavigationIcon({
  direction,
  disabled,
  hovered,
  focused,
  focusVisible,
}: {
  direction: "previous" | "next";
  disabled: boolean;
  hovered: boolean;
  focused: boolean;
  focusVisible: boolean;
}) {
  const Icon = direction === "previous" ? ChevronUpIcon : ChevronDownIcon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        NAVIGATION_PLACEMENT[direction],
        "rounded-sm transition-opacity duration-150",
        focusVisible && "ring-2 ring-inset ring-ring",
        hovered || focused ? "opacity-100" : "opacity-0",
      )}
      data-minimap-navigation-icon={direction}
    >
      <Button
        aria-disabled={disabled}
        data-pressed={hovered && !disabled ? "" : undefined}
        render={<span />}
        size="icon-micro"
        variant="ghost-muted"
      >
        <Icon className="size-4 text-foreground/90" />
      </Button>
    </span>
  );
}
