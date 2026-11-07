import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreActionsProvider } from "@/core-actions";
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

/**
 * Sends one real wheel movement over an overflowing row whose active tab and scroll position are
 * both away from the ends. `onSelect` leaves the active tab alone, so any scrolling comes from the
 * wheel itself and not from revealing a newly selected tab.
 */
async function wheelOverOverflowingRow(gesture: "wheel" | "shift+wheel") {
  const onSelect = vi.fn();
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <PortalProvider>
              <TabStrip
                {...DEFAULT_TEST_TAB_STRIP_PROPS}
                tabs={IDS.map((id) => createTestTabStripItem(id, id === "f"))}
                resolvePresentation={resolveTestPresentation}
                availableWidth={400}
                onSelect={onSelect}
              />
            </PortalProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  const locator = page.getByTestId("workspace-tabs-scroll");
  await expect.element(page.getByTestId("workspace-tab-l")).toBeInTheDocument();
  const strip = locator.element() as HTMLElement;
  const maxScrollLeft = strip.scrollWidth - strip.clientWidth;
  expect(maxScrollLeft).toBeGreaterThan(300);
  strip.scrollLeft = Math.round(maxScrollLeft / 3);
  const scrollLeftBefore = strip.scrollLeft;

  const events: Pick<WheelEvent, "deltaX" | "deltaY" | "shiftKey" | "defaultPrevented">[] = [];
  const record = ({ deltaX, deltaY, shiftKey, defaultPrevented }: WheelEvent) => {
    events.push({ deltaX, deltaY, shiftKey, defaultPrevented });
  };
  document.addEventListener("wheel", record);
  try {
    if (gesture === "shift+wheel") await userEvent.keyboard("{Shift>}");
    await userEvent.wheel(locator, { delta: { y: 100 } });
    await expect.poll(() => events.length).toBeGreaterThan(0);
    // The browser's own scrolling lands after the event has been dispatched.
    await new Promise((resolve) => setTimeout(resolve, 500));
  } finally {
    if (gesture === "shift+wheel") await userEvent.keyboard("{/Shift}");
    document.removeEventListener("wheel", record);
  }

  const measured = {
    scrollLeftBefore,
    scrollLeftAfter: strip.scrollLeft,
    maxScrollLeft,
    activeTab: "f",
    selected: onSelect.mock.calls.map(([tabId]) => tabId),
    events,
  };
  console.log(`[tab-wheel] TabStrip ${gesture} ${JSON.stringify(measured)}`);
  return measured;
}

describe("wheel over an overflowing workspace tab row", () => {
  it.each(["wheel", "shift+wheel"] as const)(
    "%s scrolls the row and switches the tab",
    async (gesture) => {
      const measured = await wheelOverOverflowingRow(gesture);

      expect(measured.scrollLeftAfter).toBeGreaterThan(measured.scrollLeftBefore);
      expect(measured.selected).toEqual(["g"]);
    },
  );
});
