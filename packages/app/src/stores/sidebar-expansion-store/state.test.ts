import AsyncStorage from "@react-native-async-storage/async-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarExpansionStore } from ".";
import {
  DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
  sidebarActivity,
  type SidebarExpansionBranch,
} from "./state";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn().mockResolvedValue(null),
    setItem: vi.fn().mockResolvedValue(undefined),
    removeItem: vi.fn().mockResolvedValue(undefined),
  },
}));

const store = useSidebarExpansionStore;
const sections = useSidebarCollapsedSectionsStore;
const branches = (activity: number): SidebarExpansionBranch[] => [
  { kind: "project", key: "project-a", activity },
  { kind: "workspaceGroup", key: "running", activity },
  { kind: "pinned", key: "pinned", activity },
  { kind: "project", key: "project-idle", activity: 0 },
];

beforeEach(() => {
  store.getState().synchronize([]);
  store.getState().resetSettings();
});

describe("sidebar expansion", () => {
  it("collapses idle branches, opens running ancestors, and collapses them when tasks finish", () => {
    store.getState().synchronize(branches(0));
    expect(sections.getState().collapsedProjectKeys).toEqual(
      new Set(["project-a", "project-idle"]),
    );
    expect(sections.getState().collapsedWorkspaceGroupKeys.has("running")).toBe(true);
    expect(sections.getState().collapsedPinned).toBe(true);

    store.getState().synchronize(branches(sidebarActivity(["running", "needs_input"])));
    expect(sections.getState().collapsedProjectKeys).toEqual(new Set(["project-idle"]));
    expect(sections.getState().collapsedWorkspaceGroupKeys.size).toBe(0);
    expect(sections.getState().collapsedPinned).toBe(false);

    store.getState().synchronize(branches(0));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    expect(sections.getState().collapsedPinned).toBe(true);
  });

  it("respects manual toggles while activity is unchanged and resets them on transitions", () => {
    store.getState().synchronize(branches(1));
    sections.getState().toggleProjectCollapsed("project-a");
    sections.getState().toggleWorkspaceGroupCollapsed("running");
    sections.getState().togglePinnedCollapsed();
    store.getState().synchronize(branches(1));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    expect(sections.getState().collapsedWorkspaceGroupKeys.has("running")).toBe(true);
    expect(sections.getState().collapsedPinned).toBe(true);

    store.getState().synchronize(branches(0));
    sections.getState().setProjectCollapsed("project-a", false);
    store.getState().synchronize(branches(0));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(false);
    store.getState().synchronize(branches(1));
    expect(sections.getState().collapsedWorkspaceGroupKeys.has("running")).toBe(false);
    expect(sections.getState().collapsedPinned).toBe(false);
    store.getState().synchronize(branches(0));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
  });

  it("applies configured triggers and idle behavior immediately and restores defaults", () => {
    store.getState().synchronize(branches(sidebarActivity(["needs_input", "attention"])));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    store.getState().setSettings({ ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS, needsInput: true });
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(false);
    sections.getState().toggleProjectCollapsed("project-a");
    store.getState().setSettings({ ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS, attention: true });
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(false);
    store.getState().setSettings({ ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS, running: false });
    store.getState().synchronize(branches(1));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    store.getState().setSettings({ ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS, idle: "expanded" });
    expect(sections.getState().collapsedProjectKeys.size).toBe(0);
    store.getState().resetSettings();
    expect(store.getState().settings).toEqual(DEFAULT_SIDEBAR_EXPANSION_SETTINGS);
    expect(sections.getState().collapsedProjectKeys).toEqual(new Set(["project-idle"]));
  });

  it("restores validated local settings and recalculates current sections", async () => {
    store.getState().synchronize(branches(0));
    const settings = {
      ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
      idle: "expanded" as const,
      running: false,
    };
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(
      JSON.stringify({ state: { settings }, version: 0 }),
    );
    await store.persist.rehydrate();
    expect(store.getState().settings).toEqual(settings);
    expect(sections.getState().collapsedProjectKeys.size).toBe(0);
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(
      JSON.stringify({ state: { settings: { ...settings, idle: "invalid" } }, version: 0 }),
    );
    await store.persist.rehydrate();
    expect(store.getState().settings).toEqual(settings);
  });

  it("decides restored section folds again by activity", async () => {
    store.getState().synchronize(branches(1));
    vi.mocked(AsyncStorage.getItem).mockResolvedValueOnce(
      JSON.stringify({ state: { collapsedProjectKeys: ["project-a"] }, version: 0 }),
    );
    await sections.persist.rehydrate();
    expect(sections.getState().collapsedProjectKeys).toEqual(new Set(["project-idle"]));
    store.getState().synchronize(branches(0));
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
  });
});

describe("viewed sidebar content", () => {
  const focusedBranches = (activity: number) =>
    branches(activity).map(
      ({ kind, key, activity: branchActivity }): SidebarExpansionBranch => ({
        kind,
        key,
        activity: branchActivity,
        focused: key !== "project-idle",
      }),
    );

  it("keeps the viewed content open through completion and late updates until navigation", () => {
    store.getState().synchronize(focusedBranches(0), "workspace-a/task-a");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    store.getState().synchronize(focusedBranches(1), "workspace-a/task-a");
    store.getState().synchronize(focusedBranches(0), "workspace-a/task-a");
    expect(sections.getState().collapsedProjectKeys).toEqual(new Set(["project-idle"]));
    sections.getState().toggleProjectCollapsed("project-a");
    store.getState().synchronize(focusedBranches(4), "workspace-a/task-a");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    sections.getState().toggleProjectCollapsed("project-a");
    store.getState().synchronize(focusedBranches(0), "workspace-a/task-a");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(false);
    store.getState().synchronize(branches(0), "workspace-b/task-b");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
    expect(sections.getState().collapsedPinned).toBe(true);
  });

  it("releases manual state when switching tasks and follows the viewed status group", () => {
    store.getState().synchronize(focusedBranches(1), "workspace-a/task-a");
    sections.getState().setProjectCollapsed("project-a", false);
    store.getState().synchronize(focusedBranches(0), "workspace-a/task-b");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(false);
    const moved = focusedBranches(0).filter((branch) => branch.kind !== "workspaceGroup");
    moved.push({ kind: "workspaceGroup", key: "done", activity: 0, focused: true });
    store.getState().synchronize(moved, "workspace-a/task-b");
    expect(sections.getState().collapsedWorkspaceGroupKeys.has("done")).toBe(false);
    store.getState().setSettings({ ...DEFAULT_SIDEBAR_EXPANSION_SETTINGS, running: false });
    store.getState().synchronize(moved, "workspace-a/task-b");
    expect(sections.getState().collapsedProjectKeys.has("project-a")).toBe(true);
  });
});
