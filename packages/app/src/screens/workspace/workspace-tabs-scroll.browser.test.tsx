import { act, renderHook } from "@testing-library/react";
import type { ScrollView } from "react-native";
import { describe, expect, it } from "vitest";
import * as nativeWheelScroll from "@/screens/workspace/workspace-tabs-scroll.native";
import * as webWheelScroll from "@/screens/workspace/workspace-tabs-scroll.web";

const { useWorkspaceTabsScroll } = webWheelScroll;

interface WheelHookProps {
  enabled: boolean;
}

function createScrollableStrip(): HTMLDivElement {
  const strip = document.createElement("div");
  strip.style.width = "800px";
  strip.style.height = "20px";
  strip.style.overflow = "scroll";
  const content = document.createElement("div");
  content.style.width = "1600px";
  content.style.height = "1px";
  strip.append(content);
  Object.defineProperties(strip, {
    clientWidth: { configurable: true, value: 800 },
    scrollWidth: { configurable: true, value: 1600 },
  });
  document.body.append(strip);
  return strip;
}

async function attachStripToHook(
  strip: HTMLDivElement,
  enabled = true,
  refValue: unknown = strip,
): Promise<{ rerender: (props: WheelHookProps) => void; unmount: () => void }> {
  const hook = renderHook(({ enabled: isEnabled }) => useWorkspaceTabsScroll(isEnabled, null), {
    initialProps: { enabled: false },
  });
  (hook.result.current as { current: ScrollView | null }).current = refValue as ScrollView;
  await act(async () => {
    hook.rerender({ enabled });
  });
  expect(hook.result.current.current).toBe(refValue);
  return hook;
}

function wheel(deltaY: number, options: Partial<WheelEventInit> = {}): WheelEvent {
  return new WheelEvent("wheel", { cancelable: true, deltaY, ...options });
}

describe("useWorkspaceTabsScroll", () => {
  it("exposes the hook as the platform module interface", () => {
    expect(Object.keys(webWheelScroll)).toEqual(["useWorkspaceTabsScroll"]);
    expect(Object.keys(nativeWheelScroll)).toEqual(["useWorkspaceTabsScroll"]);
  });

  it("does not scroll the strip for a vertical wheel", async () => {
    const strip = createScrollableStrip();
    const hook = await attachStripToHook(strip);
    const event = wheel(120);

    strip.dispatchEvent(event);

    expect(strip.scrollLeft).toBe(0);
    expect(event.defaultPrevented).toBe(false);
    hook.unmount();
    strip.remove();
  });

  it("keeps horizontal and modifier gestures with the browser", async () => {
    const strip = createScrollableStrip();
    const hook = await attachStripToHook(strip);
    const horizontal = wheel(120, { deltaX: 20 });
    const shifted = wheel(120, { shiftKey: true });
    const zoom = wheel(120, { ctrlKey: true });

    strip.dispatchEvent(horizontal);
    strip.dispatchEvent(shifted);
    strip.dispatchEvent(zoom);

    expect(strip.scrollLeft).toBe(0);
    expect(horizontal.defaultPrevented).toBe(false);
    expect(shifted.defaultPrevented).toBe(false);
    expect(zoom.defaultPrevented).toBe(false);
    hook.unmount();
    strip.remove();
  });
});
