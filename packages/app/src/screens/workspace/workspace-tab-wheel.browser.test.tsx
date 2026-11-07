import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreActionsProvider } from "@/core-actions";
import { DragProvider } from "@/dnd";
import { i18n } from "@/i18n/i18next";
import { TabStrip } from "@/screens/workspace/tabs/tab-strip";
import {
  createTestTabPresentationResolver,
  createTestTabStripItem,
  DEFAULT_TEST_TAB_STRIP_PROPS,
} from "@/screens/workspace/tabs/tab-strip-test-fixture";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const IDS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
const queryClient = new QueryClient();
const resolveTestPresentation = createTestTabPresentationResolver();

const container = document.createElement("div");
container.style.width = "400px";
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
});

/** Tab "f" starts active; without `onSelect`, a selection moves the active tab. */
function Strip({ onSelect }: { onSelect?: (tabId: string) => void }) {
  const [activeId, setActiveId] = useState("f");
  return (
    <TabStrip
      {...DEFAULT_TEST_TAB_STRIP_PROPS}
      tabs={IDS.map((id) => createTestTabStripItem(id, id === activeId))}
      resolvePresentation={resolveTestPresentation}
      availableWidth={400}
      onSelect={onSelect ?? setActiveId}
    />
  );
}

/** Renders an overflowing row and waits for its tabs. */
async function renderOverflowingRow(onSelect?: (tabId: string) => void) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <PortalProvider>
              <DragProvider>
                <Strip onSelect={onSelect} />
              </DragProvider>
            </PortalProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  const locator = page.getByTestId("workspace-tabs-scroll");
  await expect.element(page.getByTestId("workspace-tab-l")).toBeInTheDocument();
  const strip = locator.element() as HTMLElement;
  expect(strip.scrollWidth - strip.clientWidth).toBeGreaterThan(300);
  return { locator, strip };
}

/** Sends one real wheel movement and waits for the browser's own scrolling to land. */
async function sendWheel(
  locator: ReturnType<typeof page.getByTestId>,
  delta: { x: number } | { y: number },
) {
  const received = vi.fn();
  document.addEventListener("wheel", received);
  try {
    await userEvent.wheel(locator, { delta });
    await expect.poll(() => received.mock.calls.length).toBeGreaterThan(0);
    // The browser's own scrolling lands after the event has been dispatched.
    await new Promise((resolve) => setTimeout(resolve, 500));
  } finally {
    document.removeEventListener("wheel", received);
  }
}

/**
 * Sends one wheel movement over a row whose active tab and scroll position are both away from the
 * ends. The selection is only recorded and the active tab stays, so any scrolling comes from the
 * wheel itself and not from revealing a newly selected tab.
 */
async function wheelOverOverflowingRow(delta: { x: number } | { y: number }) {
  const onSelect = vi.fn();
  const { locator, strip } = await renderOverflowingRow(onSelect);
  strip.scrollLeft = Math.round((strip.scrollWidth - strip.clientWidth) / 3);
  const scrollLeftBefore = strip.scrollLeft;
  await sendWheel(locator, delta);
  return {
    scrollLeftBefore,
    scrollLeftAfter: strip.scrollLeft,
    selected: onSelect.mock.calls.map(([tabId]) => tabId),
  };
}

describe("wheel over an overflowing workspace tab row", () => {
  it("vertical wheel selects the next tab without scrolling the row", async () => {
    const result = await wheelOverOverflowingRow({ y: 100 });

    expect(result.selected).toEqual(["g"]);
    expect(result.scrollLeftAfter).toBe(result.scrollLeftBefore);
  });

  it("shift+wheel scrolls the row without switching tabs", async () => {
    await userEvent.keyboard("{Shift>}");
    try {
      const result = await wheelOverOverflowingRow({ y: 100 });

      expect(result.selected).toEqual([]);
      expect(result.scrollLeftAfter).toBeGreaterThan(result.scrollLeftBefore);
    } finally {
      await userEvent.keyboard("{/Shift}");
    }
  });

  it("ctrl+wheel neither switches tabs nor scrolls the row, and keeps the default", async () => {
    const received: WheelEvent[] = [];
    const record = (event: WheelEvent) => received.push(event);
    document.addEventListener("wheel", record);
    await userEvent.keyboard("{Control>}");
    try {
      const result = await wheelOverOverflowingRow({ y: 100 });
      const events = received.map((event) => ({
        ctrlKey: event.ctrlKey,
        defaultPrevented: event.defaultPrevented,
      }));

      expect(events).toEqual([{ ctrlKey: true, defaultPrevented: false }]);
      expect(result.selected).toEqual([]);
      expect(result.scrollLeftAfter).toBe(result.scrollLeftBefore);
    } finally {
      document.removeEventListener("wheel", record);
      await userEvent.keyboard("{/Control}");
    }
  });

  it("horizontal wheel scrolls the row without switching tabs", async () => {
    const result = await wheelOverOverflowingRow({ x: 100 });

    expect(result.selected).toEqual([]);
    expect(result.scrollLeftAfter).toBeGreaterThan(result.scrollLeftBefore);
  });

  it("brings a newly selected off-view tab into the row", async () => {
    const { locator, strip } = await renderOverflowingRow();
    const next = page.getByTestId("workspace-tab-g").element();
    strip.scrollLeft = 0;
    expect(next.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      strip.getBoundingClientRect().right,
    );

    await sendWheel(locator, { y: 100 });

    const row = strip.getBoundingClientRect();
    const tab = page.getByTestId("workspace-tab-g").element().getBoundingClientRect();
    expect(tab.left).toBeGreaterThanOrEqual(row.left - 1);
    expect(tab.right).toBeLessThanOrEqual(row.right + 1);
  });
});
