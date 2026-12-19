import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSidebarExpansionStore } from "@/stores/sidebar-expansion-store";
import {
  sidebarActivity,
  type SidebarExpansionBranch,
} from "@/stores/sidebar-expansion-store/state";
import { findPaneById, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import type { SidebarModelStores } from "./model-provider";
import type { Fold, SectionRowVisibility, SidebarSection } from "./types";

function rowKeys(rows: SectionRowVisibility | null): string[] {
  switch (rows?.kind) {
    case "all":
      return rows.items.map((row) => row.key);
    case "collapsed":
      return rows.hiddenItems.map((row) => row.key);
    case "truncated":
      return rows.allItems.map((row) => row.key);
    default:
      return [];
  }
}

function foldBranch(fold: Fold): Pick<SidebarExpansionBranch, "kind" | "key"> | null {
  switch (fold.kind) {
    case "project":
      return { kind: "project", key: fold.viewKey };
    case "group":
      return { kind: "workspaceGroup", key: fold.key };
    case "pinned":
      return { kind: "pinned", key: "pinned" };
    case "workspaces":
      return null;
  }
}

function expansionBranches(
  sections: readonly SidebarSection[],
  entries: ReadonlyMap<string, SidebarWorkspaceEntry>,
  selectedWorkspaceKey: string | null,
): { branches: SidebarExpansionBranch[]; workspacesCollapsed: boolean } {
  const branches: SidebarExpansionBranch[] = [];
  let workspacesCollapsed = false;
  // A section's workspaces are its own rows plus those of the sections nested in its body: an open
  // project group folder has no rows of its own, only the projects inside it.
  const visit = (section: SidebarSection): string[] => {
    const header = section.header;
    if (header?.fold.kind === "workspaces") workspacesCollapsed = header.collapsed;
    const branch = header ? foldBranch(header.fold) : null;
    const index = branch ? branches.push({ ...branch, activity: 0 }) - 1 : -1;
    const keys = rowKeys(section.rows);
    for (const block of section.body) {
      if (block.kind === "sections") for (const item of block.items) keys.push(...visit(item));
    }
    if (branch) {
      branches[index] = {
        ...branch,
        focused: selectedWorkspaceKey !== null && keys.includes(selectedWorkspaceKey),
        activity: sidebarActivity(keys.map((key) => entries.get(key)?.statusBucket)),
      };
    }
    return keys;
  };
  sections.forEach(visit);
  return { branches, workspacesCollapsed };
}

/**
 * Feeds the folds the sidebar shows, their task activity and the workspace being viewed to the
 * automatic expand/collapse. A hidden sidebar only notes that the view changed.
 */
export function SidebarExpansionSync({
  active,
  stores,
}: {
  active: boolean;
  stores: SidebarModelStores;
}): null {
  const { projection } = useSyncExternalStore(
    stores.visualStore.subscribe,
    stores.visualStore.getSnapshot,
    stores.visualStore.getSnapshot,
  );
  const entries = useSyncExternalStore(
    stores.entriesStore.subscribeAll,
    stores.entriesStore.getSnapshot,
    stores.entriesStore.getSnapshot,
  );
  const selection = useActiveWorkspaceSelection();
  const selectedWorkspaceKey = selection ? `${selection.serverId}:${selection.workspaceId}` : null;
  const persistenceKey = selection ? buildWorkspaceTabPersistenceKey(selection) : null;
  const focusedTabId = useWorkspaceLayoutStore((state) => {
    const layout = persistenceKey ? state.layoutByWorkspace[persistenceKey] : null;
    return layout ? (findPaneById(layout.root, layout.focusedPaneId)?.focusedTabId ?? null) : null;
  });
  const focusKey = selectedWorkspaceKey
    ? JSON.stringify([selectedWorkspaceKey, focusedTabId])
    : null;
  const synchronize = useSidebarExpansionStore((state) => state.synchronize);
  const observeFocus = useSidebarExpansionStore((state) => state.observeFocus);
  const visible = useMemo(
    () => expansionBranches(projection.sections, entries, selectedWorkspaceKey),
    [projection.sections, entries, selectedWorkspaceKey],
  );
  useLayoutEffect(() => {
    if (!active) {
      observeFocus(focusKey);
      return;
    }
    // A folded Workspaces section lists none of its groups; they keep their last state.
    const branches = visible.workspacesCollapsed
      ? [
          ...visible.branches,
          ...useSidebarExpansionStore
            .getState()
            .branches.filter((branch) => branch.kind !== "pinned"),
        ]
      : visible.branches;
    synchronize(branches, focusKey);
  }, [active, focusKey, observeFocus, synchronize, visible]);
  return null;
}
