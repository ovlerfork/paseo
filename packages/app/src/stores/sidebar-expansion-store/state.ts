import { z } from "zod";

export const SidebarExpansionSettingsSchema = z.strictObject({
  idle: z.enum(["collapsed", "expanded"]),
  running: z.boolean(),
  needsInput: z.boolean(),
  attention: z.boolean(),
});
export type SidebarExpansionSettings = z.infer<typeof SidebarExpansionSettingsSchema>;
export const DEFAULT_SIDEBAR_EXPANSION_SETTINGS: SidebarExpansionSettings = {
  idle: "collapsed",
  running: true,
  needsInput: false,
  attention: false,
};

/** A foldable sidebar section and what its workspaces are doing. */
export interface SidebarExpansionBranch {
  kind: "project" | "workspaceGroup" | "pinned";
  key: string;
  activity: number;
  /** The section holds the workspace being viewed. */
  focused?: boolean;
}

export interface SidebarExpansionBranchState {
  activity: number;
  collapsed: boolean;
  manual: boolean;
}

export function sidebarActivity(buckets: Iterable<string | undefined>): number {
  let activity = 0;
  for (const bucket of buckets) {
    if (bucket === "running") activity |= 1;
    if (bucket === "needs_input") activity |= 2;
    if (bucket === "attention") activity |= 4;
  }
  return activity;
}

export function sidebarBranchId(branch: Pick<SidebarExpansionBranch, "kind" | "key">): string {
  return JSON.stringify([branch.kind, branch.key]);
}

/**
 * A manual fold holds until the section's activity changes; then the settings decide again. The
 * section being viewed keeps an open or manual state through activity changes.
 */
export function reconcileSidebarExpansion(
  previous: ReadonlyMap<string, SidebarExpansionBranchState>,
  branches: readonly SidebarExpansionBranch[],
  settings: SidebarExpansionSettings,
): Map<string, SidebarExpansionBranchState> {
  const enabledActivity =
    (settings.running ? 1 : 0) | (settings.needsInput ? 2 : 0) | (settings.attention ? 4 : 0);
  const next = new Map<string, SidebarExpansionBranchState>();
  for (const branch of branches) {
    const id = sidebarBranchId(branch);
    const current = previous.get(id);
    if (branch.focused && current && (!current.collapsed || current.manual)) {
      next.set(id, { ...current, activity: branch.activity });
    } else if (current?.activity === branch.activity && current.manual) {
      next.set(id, current);
    } else {
      next.set(id, {
        activity: branch.activity,
        collapsed: settings.idle === "collapsed" && !(branch.activity & enabledActivity),
        manual: false,
      });
    }
  }
  return next;
}
