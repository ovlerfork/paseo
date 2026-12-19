/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSidebarExpansionStore } from "@/stores/sidebar-expansion-store";
import { NewProjectGroupButton } from "./project-groups-view";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn(),
  },
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("@/actions", () => ({
  useActionScope: () => null,
  ActionScope: ({ children }: { children: React.ReactNode }) => children,
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  useSidebarExpansionStore
    .getState()
    .synchronize([{ kind: "project", key: "project", activity: 0 }]);
  useSidebarExpansionStore.getState().resetSettings();
});
afterEach(cleanup);

it("opens the expansion settings from the New project group button without creating a group", () => {
  const onCreate = vi.fn();
  render(<NewProjectGroupButton onPress={onCreate} />);
  const button = screen.getByTestId("sidebar-create-project-group");
  fireEvent.click(button);
  expect(onCreate).toHaveBeenCalledTimes(1);
  fireEvent.contextMenu(button, { clientX: 100, clientY: 100 });
  fireEvent.click(screen.getByTestId("sidebar-expansion-idle-expanded"));
  expect(useSidebarExpansionStore.getState().settings.idle).toBe("expanded");
  expect(onCreate).toHaveBeenCalledTimes(1);
});
