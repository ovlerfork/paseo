import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { placementGroupName } from "@/projects/same-host-projects";
import { useSessionStore } from "@/stores/session-store";
import { placementKey, projectGroupNameForHosts } from "./project-groups";

/** The group each host saved on its project record, keyed by `placementKey`. */
export function usePlacementGroupNames(
  projects: readonly SidebarProjectEntry[],
): ReadonlyMap<string, string | null> {
  const placements = useMemo(() => projects.flatMap((project) => project.hosts), [projects]);
  const names = useSessionStore(
    useShallow((state) =>
      placements.map((host) =>
        placementGroupName(
          host,
          (projectId) => state.sessions[host.serverId]?.projects.get(projectId)?.projectGroupName,
        ),
      ),
    ),
  );
  return useMemo(
    () => new Map(placements.map((host, index) => [placementKey(host), names[index] ?? null])),
    [names, placements],
  );
}

/** The group of each grouped project, keyed by view key. */
export function useProjectGroupNames(
  projects: readonly SidebarProjectEntry[],
): ReadonlyMap<string, string> {
  const groupNameByPlacement = usePlacementGroupNames(projects);
  return useMemo(() => {
    const groupNames = new Map<string, string>();
    for (const project of projects) {
      const groupName = projectGroupNameForHosts(project.hosts, groupNameByPlacement);
      if (groupName) groupNames.set(project.viewKey, groupName);
    }
    return groupNames;
  }, [groupNameByPlacement, projects]);
}
