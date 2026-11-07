import { useLayoutEffect, useMemo, useRef } from "react";
import type { ScrollView } from "react-native";
import { getRevealScrollDelta } from "@/components/ui/scroll-reveal";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";
import { resolveWorkspaceTabsScrollElement } from "./workspace-tabs-wheel-scroll-core";

/** Scroll the overflowing strip on tab selection. */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
  _itemKeys: readonly string[],
): WorkspaceTabsScrollHandle {
  const scrollRef = useRef<ScrollView>(null);

  useLayoutEffect(() => {
    if (!enabled || activeTabKey === null) {
      return;
    }
    const strip = resolveWorkspaceTabsScrollElement(scrollRef.current);
    if (!(strip instanceof HTMLElement)) {
      return;
    }
    const tab = strip.querySelector('[aria-selected="true"]');
    if (!tab) {
      return;
    }

    // Only move the strip, even when it sits inside another scroll container.
    const left = strip.getBoundingClientRect().left + strip.clientLeft;
    const right = left + strip.clientWidth;
    const tabBounds = tab.getBoundingClientRect();
    const delta = getRevealScrollDelta({
      itemStart: tabBounds.left,
      itemEnd: tabBounds.right,
      viewportStart: left,
      viewportEnd: right,
    });
    if (delta !== null) {
      strip.scrollLeft += delta;
    }
  }, [enabled, activeTabKey]);

  return useMemo(() => ({ ref: scrollRef }), []);
}
