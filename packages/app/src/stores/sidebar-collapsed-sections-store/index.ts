import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
  SidebarExpansionSettingsSchema,
  reconcileSidebarExpansion,
  sidebarBranchId,
  type SidebarExpansionBranch,
  type SidebarExpansionBranchState,
  type SidebarExpansionSettings,
} from "./state";

interface SidebarCollapsedSectionsState {
  settings: SidebarExpansionSettings;
  branches: SidebarExpansionBranch[];
  focusKey: string | null;
  focusDeparted: boolean;
  branchStates: Map<string, SidebarExpansionBranchState>;
  collapsedProjectKeys: Set<string>;
  collapsedProjectGroupNames: Set<string>;
  collapsedWorkspaceGroupKeys: Set<string>;
  collapsedPinned: boolean;
  collapsedWorkspaces: boolean;
  collapsedPlugins: boolean;
  /** The Archived group starts closed, so what is remembered is that it was opened. */
  expandedArchived: boolean;
  synchronize: (branches: SidebarExpansionBranch[], focusKey?: string | null) => void;
  observeFocus: (focusKey: string | null) => void;
  setSettings: (settings: SidebarExpansionSettings) => void;
  resetSettings: () => void;
  toggleProjectCollapsed: (projectKey: string) => void;
  setProjectCollapsed: (projectKey: string, collapsed: boolean) => void;
  toggleProjectGroupCollapsed: (groupName: string) => void;
  toggleWorkspaceGroupCollapsed: (workspaceGroupKey: string) => void;
  togglePinnedCollapsed: () => void;
  toggleWorkspacesCollapsed: () => void;
  togglePluginsCollapsed: () => void;
  toggleArchivedExpanded: () => void;
}

// Workspaces, Plugins and Archived remember their last state separately from activity.
const PersistedSidebarSectionsSchema = z.strictObject({
  settings: SidebarExpansionSettingsSchema,
  collapsedWorkspaces: z.boolean().optional(),
  collapsedPlugins: z.boolean().optional(),
  expandedArchived: z.boolean().optional(),
});

function collapseState(
  branches: SidebarExpansionBranch[],
  branchStates: Map<string, SidebarExpansionBranchState>,
) {
  const collapsedProjectKeys = new Set<string>();
  const collapsedProjectGroupNames = new Set<string>();
  const collapsedWorkspaceGroupKeys = new Set<string>();
  let collapsedPinned = true;
  for (const branch of branches) {
    if (!branchStates.get(sidebarBranchId(branch))?.collapsed) {
      if (branch.kind === "pinned") collapsedPinned = false;
      continue;
    }
    switch (branch.kind) {
      case "project":
        collapsedProjectKeys.add(branch.key);
        break;
      case "projectGroup":
        collapsedProjectGroupNames.add(branch.key);
        break;
      case "workspaceGroup":
        collapsedWorkspaceGroupKeys.add(branch.key);
        break;
      case "pinned":
        collapsedPinned = true;
        break;
    }
  }
  return {
    branches,
    branchStates,
    collapsedProjectKeys,
    collapsedProjectGroupNames,
    collapsedWorkspaceGroupKeys,
    collapsedPinned,
  };
}

export const useSidebarCollapsedSectionsStore = create<SidebarCollapsedSectionsState>()(
  persist(
    (set) => {
      const setManual = (kind: SidebarExpansionBranch["kind"], key: string, collapsed?: boolean) =>
        set((state) => {
          const id = sidebarBranchId({ kind, key });
          const current = state.branchStates.get(id);
          if (!current) return state;
          const next = new Map(state.branchStates);
          next.set(id, { ...current, collapsed: collapsed ?? !current.collapsed, manual: true });
          return collapseState(state.branches, next);
        });
      const setSettings = (settings: SidebarExpansionSettings) =>
        set((state) => ({
          settings,
          ...collapseState(
            state.branches,
            reconcileSidebarExpansion(
              new Map(),
              state.branches.map((branch) => ({ ...branch, focused: false })),
              settings,
            ),
          ),
        }));
      return {
        focusKey: null,
        focusDeparted: false,
        settings: DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
        collapsedWorkspaces: false,
        collapsedPlugins: false,
        expandedArchived: false,
        ...collapseState([], new Map()),
        synchronize: (branches, focusKey = null) =>
          set((state) => {
            const returnedAfterDeparture = state.focusDeparted && state.focusKey === focusKey;
            const focusChanged = state.focusKey !== focusKey || state.focusDeparted;
            const previous = new Map(state.branchStates);
            const previousFocused = new Set(
              state.branches.filter((branch) => branch.focused).map(sidebarBranchId),
            );
            const nextFocused = new Set(
              branches.filter((branch) => branch.focused).map(sidebarBranchId),
            );
            for (const id of previousFocused) {
              if (focusChanged || !nextFocused.has(id)) previous.delete(id);
            }
            const wasVisible = [...previousFocused].some(
              (id) => !state.branchStates.get(id)?.collapsed,
            );
            for (const branch of branches) {
              const id = sidebarBranchId(branch);
              if (!branch.focused) continue;
              const current = state.branchStates.get(id);
              if (
                (!focusChanged && !previousFocused.has(id) && wasVisible) ||
                (focusChanged &&
                  !returnedAfterDeparture &&
                  previousFocused.has(id) &&
                  current &&
                  !current.collapsed)
              ) {
                previous.set(id, { activity: branch.activity, collapsed: false, manual: false });
              }
            }
            const next = reconcileSidebarExpansion(previous, branches, state.settings);
            if (
              !focusChanged &&
              branches.every(
                (branch, index) => branch.focused === state.branches[index]?.focused,
              ) &&
              next.size === state.branchStates.size &&
              [...next].every(([id, value]) => {
                const current = state.branchStates.get(id);
                return (
                  current?.activity === value.activity &&
                  current.collapsed === value.collapsed &&
                  current.manual === value.manual
                );
              })
            )
              return state;
            return { focusKey, focusDeparted: false, ...collapseState(branches, next) };
          }),
        observeFocus: (focusKey) =>
          set((state) =>
            state.focusKey !== focusKey && !state.focusDeparted ? { focusDeparted: true } : state,
          ),
        setSettings,
        resetSettings: () => setSettings(DEFAULT_SIDEBAR_EXPANSION_SETTINGS),
        toggleProjectCollapsed: (key) => setManual("project", key),
        setProjectCollapsed: (key, collapsed) => setManual("project", key, collapsed),
        toggleProjectGroupCollapsed: (key) => setManual("projectGroup", key),
        toggleWorkspaceGroupCollapsed: (key) => setManual("workspaceGroup", key),
        togglePinnedCollapsed: () => setManual("pinned", "pinned"),
        toggleWorkspacesCollapsed: () =>
          set((state) => ({ collapsedWorkspaces: !state.collapsedWorkspaces })),
        togglePluginsCollapsed: () =>
          set((state) => ({ collapsedPlugins: !state.collapsedPlugins })),
        toggleArchivedExpanded: () =>
          set((state) => ({ expandedArchived: !state.expandedArchived })),
      };
    },
    {
      name: "sidebar-expansion-settings",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedSidebarSectionsSchema),
      partialize: (state) => ({
        settings: state.settings,
        collapsedWorkspaces: state.collapsedWorkspaces,
        collapsedPlugins: state.collapsedPlugins,
        expandedArchived: state.expandedArchived,
      }),
      merge: (persisted, current) => {
        const result = PersistedSidebarSectionsSchema.safeParse(persisted);
        if (!result.success) return current;
        return {
          ...current,
          settings: result.data.settings,
          collapsedWorkspaces: result.data.collapsedWorkspaces ?? current.collapsedWorkspaces,
          collapsedPlugins: result.data.collapsedPlugins ?? current.collapsedPlugins,
          expandedArchived: result.data.expandedArchived ?? current.expandedArchived,
          ...collapseState(
            current.branches,
            reconcileSidebarExpansion(
              new Map(),
              current.branches.map((branch) => ({ ...branch, focused: false })),
              result.data.settings,
            ),
          ),
        };
      },
    },
  ),
);
