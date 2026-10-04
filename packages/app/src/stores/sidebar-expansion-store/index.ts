import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
  SidebarExpansionSettingsSchema,
  reconcileSidebarExpansion,
  sidebarBranchId,
  type SidebarExpansionBranch,
  type SidebarExpansionBranchState,
  type SidebarExpansionSettings,
} from "./state";

/**
 * Automatic folding of sidebar sections by task activity. The folds the sidebar shows stay in
 * `useSidebarCollapsedSectionsStore`: this store writes the activity rule into it, and reads a
 * fold the user changes there as a manual fold that holds until the section's activity changes.
 */
interface SidebarExpansionState {
  settings: SidebarExpansionSettings;
  branches: SidebarExpansionBranch[];
  branchStates: Map<string, SidebarExpansionBranchState>;
  /** The viewed workspace and tab when the visible sidebar last synchronized. */
  focusKey: string | null;
  /** The view changed while the sidebar was hidden. */
  focusDeparted: boolean;
  synchronize: (branches: SidebarExpansionBranch[], focusKey?: string | null) => void;
  observeFocus: (focusKey: string | null) => void;
  setSettings: (settings: SidebarExpansionSettings) => void;
  resetSettings: () => void;
}

// Not strict: earlier builds saved section folds next to the settings.
const PersistedSidebarExpansionSchema = z.object({ settings: SidebarExpansionSettingsSchema });

function unfocused(branches: SidebarExpansionBranch[]): SidebarExpansionBranch[] {
  return branches.map((branch) => ({ ...branch, focused: false }));
}

export const useSidebarExpansionStore = create<SidebarExpansionState>()(
  persist(
    (set) => {
      const setSettings = (settings: SidebarExpansionSettings) =>
        set((state) => ({
          settings,
          branchStates: reconcileSidebarExpansion(new Map(), unfocused(state.branches), settings),
        }));
      return {
        settings: DEFAULT_SIDEBAR_EXPANSION_SETTINGS,
        branches: [],
        branchStates: new Map(),
        focusKey: null,
        focusDeparted: false,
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
            return { focusKey, focusDeparted: false, branches, branchStates: next };
          }),
        observeFocus: (focusKey) =>
          set((state) =>
            state.focusKey !== focusKey && !state.focusDeparted ? { focusDeparted: true } : state,
          ),
        setSettings,
        resetSettings: () => setSettings(DEFAULT_SIDEBAR_EXPANSION_SETTINGS),
      };
    },
    {
      name: "sidebar-expansion-settings",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedSidebarExpansionSchema),
      partialize: (state) => ({ settings: state.settings }),
      merge: (persisted, current) => {
        const result = PersistedSidebarExpansionSchema.safeParse(persisted);
        if (!result.success) return current;
        return {
          ...current,
          settings: result.data.settings,
          branchStates: reconcileSidebarExpansion(
            new Map(),
            unfocused(current.branches),
            result.data.settings,
          ),
        };
      },
    },
  ),
);

function isCollapsedInSidebar(
  sections: ReturnType<typeof useSidebarCollapsedSectionsStore.getState>,
  branch: SidebarExpansionBranch,
): boolean {
  switch (branch.kind) {
    case "project":
      return sections.collapsedProjectKeys.has(branch.key);
    case "workspaceGroup":
      return sections.collapsedWorkspaceGroupKeys.has(branch.key);
    case "pinned":
      return sections.collapsedPinned;
  }
}

let writingFolds = false;

function writeFolds({ branches, branchStates }: SidebarExpansionState): void {
  const sections = useSidebarCollapsedSectionsStore.getState();
  let collapsedProjectKeys = sections.collapsedProjectKeys;
  let collapsedWorkspaceGroupKeys = sections.collapsedWorkspaceGroupKeys;
  let collapsedPinned = sections.collapsedPinned;
  for (const branch of branches) {
    const collapsed = branchStates.get(sidebarBranchId(branch))?.collapsed === true;
    if (isCollapsedInSidebar(sections, branch) === collapsed) continue;
    if (branch.kind === "pinned") {
      collapsedPinned = collapsed;
      continue;
    }
    if (branch.kind === "project") {
      if (collapsedProjectKeys === sections.collapsedProjectKeys) {
        collapsedProjectKeys = new Set(collapsedProjectKeys);
      }
      if (collapsed) collapsedProjectKeys.add(branch.key);
      else collapsedProjectKeys.delete(branch.key);
      continue;
    }
    if (collapsedWorkspaceGroupKeys === sections.collapsedWorkspaceGroupKeys) {
      collapsedWorkspaceGroupKeys = new Set(collapsedWorkspaceGroupKeys);
    }
    if (collapsed) collapsedWorkspaceGroupKeys.add(branch.key);
    else collapsedWorkspaceGroupKeys.delete(branch.key);
  }
  if (
    collapsedProjectKeys === sections.collapsedProjectKeys &&
    collapsedWorkspaceGroupKeys === sections.collapsedWorkspaceGroupKeys &&
    collapsedPinned === sections.collapsedPinned
  )
    return;
  writingFolds = true;
  try {
    useSidebarCollapsedSectionsStore.setState({
      collapsedProjectKeys,
      collapsedWorkspaceGroupKeys,
      collapsedPinned,
    });
  } finally {
    writingFolds = false;
  }
}

useSidebarExpansionStore.subscribe((state, previous) => {
  if (state.branches !== previous.branches || state.branchStates !== previous.branchStates) {
    writeFolds(state);
  }
});

// Restored folds are from the last session; the activity rule decides them again.
useSidebarCollapsedSectionsStore.persist.onFinishHydration(() =>
  writeFolds(useSidebarExpansionStore.getState()),
);

useSidebarCollapsedSectionsStore.subscribe((sections) => {
  if (writingFolds || !useSidebarCollapsedSectionsStore.persist.hasHydrated()) return;
  const { branches, branchStates } = useSidebarExpansionStore.getState();
  let next: Map<string, SidebarExpansionBranchState> | null = null;
  for (const branch of branches) {
    const id = sidebarBranchId(branch);
    const current = branchStates.get(id);
    const collapsed = isCollapsedInSidebar(sections, branch);
    if (!current || current.collapsed === collapsed) continue;
    next ??= new Map(branchStates);
    next.set(id, { ...current, collapsed, manual: true });
  }
  if (next) useSidebarExpansionStore.setState({ branchStates: next });
});
