import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import {
  WorkspaceDesktopTabsRow,
  WorkspaceTabMeasurementScope,
} from "@/screens/workspace/workspace-desktop-tabs-row";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { workspaceRef } from "@/workspace/ref";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const NOOP = () => {};
const IDS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"];
const tabsWithActive = (activeId: string) =>
  IDS.map((id) => ({
    tab: { key: id, tabId: id, kind: "new_tab" as const, target: { kind: "new_tab" as const } },
    isActive: id === activeId,
    isCloseHovered: false,
    isClosingTab: false,
  }));
const INTENT: ShellIntent = {
  chromeEnabled: true,
  focusMode: false,
  leadingWantedDocked: true,
  leadingPreferredWidth: 320,
  trailingWantedOpen: false,
  trailingPreferredWidth: 320,
  trailingMinWidth: 240,
  centerMinWidth: 0,
  activeOverlay: "none",
  floatingHeaderEligible: true,
  hasTopLeftWindowControls: false,
};
const LAUNCHER: NewTabLauncher = {
  showChanges: false,
  showPullRequest: false,
  showBrowser: false,
  terminalDisabled: true,
  launch: NOOP,
};
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const container = document.createElement("div");
container.style.width = "400px";
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreActionsProvider>
          <ToastProvider>
            <PortalProvider>{children}</PortalProvider>
          </ToastProvider>
        </CoreActionsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

/** Tab "f" starts active; without `onNavigateTab`, a selection moves the active tab. */
function Rail({ onNavigateTab }: { onNavigateTab?: (tabId: string) => void }) {
  const [activeId, setActiveId] = useState("f");
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={INTENT} reconcileOverlayStore={false}>
        <NewTabLauncherProvider value={LAUNCHER}>
          <WorkspaceTabMeasurementScope>
            <WorkspaceDesktopTabsRow
              paneId="pane"
              isFocused
              ownsKeyboardShortcuts={false}
              tabs={tabsWithActive(activeId)}
              availableWidth={400}
              workspace={workspaceRef("srv", "ws")}
              setHoveredCloseTabKey={NOOP}
              onNavigateTab={onNavigateTab ?? setActiveId}
              onCloseTab={NOOP}
              onCopyResumeCommand={NOOP}
              onCopyAgentId={NOOP}
              onCopyTerminalId={NOOP}
              onReloadAgent={NOOP}
              onRenameTab={NOOP}
              onCloseTabsToLeft={NOOP}
              onCloseTabsToRight={NOOP}
              onCloseOtherTabs={NOOP}
              onCreateNewTab={NOOP}
              onReorderTabs={NOOP}
              focusModeEnabled={false}
              onExitFocusMode={NOOP}
            />
          </WorkspaceTabMeasurementScope>
        </NewTabLauncherProvider>
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

/** Renders an overflowing row and waits for its tabs. */
async function renderOverflowingRow(onNavigateTab?: (tabId: string) => void) {
  ensurePanelsRegistered();
  await act(async () => {
    root.render(
      <Providers>
        <Rail onNavigateTab={onNavigateTab} />
      </Providers>,
    );
  });
  const locator = page.getByTestId("workspace-tabs-scroll");
  await expect.element(page.getByTestId("workspace-tab-l")).toBeInTheDocument();
  // Chips appear after their labels are resolved and measured; let the row settle before reading.
  await new Promise((resolve) => setTimeout(resolve, 500));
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
  const onNavigateTab = vi.fn();
  const { locator, strip } = await renderOverflowingRow(onNavigateTab);
  strip.scrollLeft = Math.round((strip.scrollWidth - strip.clientWidth) / 3);
  const scrollLeftBefore = strip.scrollLeft;
  await sendWheel(locator, delta);
  return {
    scrollLeftBefore,
    scrollLeftAfter: strip.scrollLeft,
    selected: onNavigateTab.mock.calls.map(([tabId]) => tabId),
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
