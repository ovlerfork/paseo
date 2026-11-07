import { useLayoutEffect, useRef, type RefObject } from "react";
import type { ScrollView } from "react-native";
import { resolveWorkspaceTabsScrollElement } from "./workspace-tabs-wheel-scroll-core";

/** Scroll the overflowing strip on tab selection. */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
): RefObject<ScrollView | null> {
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
    if (tabBounds.left < left) {
      strip.scrollLeft += tabBounds.left - left;
    } else if (tabBounds.right > right) {
      strip.scrollLeft += tabBounds.right - right;
    }
  }, [enabled, activeTabKey]);

  return scrollRef;
}
