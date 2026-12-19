import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { compareText } from "@/utils/collation";

/**
 * A host can hold several projects that share one project key: another checkout or worktree of
 * a repository the sidebar already shows. They display as one project; one of them is the
 * primary and the rest travel as `extraProjectIds` on its host placement.
 */
export interface SameHostProjectMerge {
  /** One descriptor per merged group (and every project without a shared key), primary first. */
  projects: ProjectDescriptor[];
  /** Primary project id -> ids of the other projects merged into it. */
  extraProjectIdsByPrimary: Map<string, string[]>;
}

function pickPrimary(
  candidates: ProjectDescriptor[],
  activeWorkspaceCounts: Map<string, number>,
): ProjectDescriptor {
  const ranked = [...candidates].sort(
    (left, right) =>
      Number((activeWorkspaceCounts.get(right.projectId) ?? 0) > 0) -
        Number((activeWorkspaceCounts.get(left.projectId) ?? 0) > 0) ||
      Number(Boolean(right.projectGroupName)) - Number(Boolean(left.projectGroupName)) ||
      Number(Boolean(right.projectCustomName)) - Number(Boolean(left.projectCustomName)) ||
      compareText(left.projectId, right.projectId),
  );
  return ranked[0] as ProjectDescriptor;
}

export function mergeSameHostProjects(input: {
  projects: readonly ProjectDescriptor[];
  workspaces: ReadonlyArray<
    Pick<WorkspaceDescriptor, "archivingAt"> & { projectId: string | null }
  >;
}): SameHostProjectMerge {
  const activeWorkspaceCounts = new Map<string, number>();
  for (const workspace of input.workspaces) {
    if (workspace.archivingAt != null || workspace.projectId === null) continue;
    activeWorkspaceCounts.set(
      workspace.projectId,
      (activeWorkspaceCounts.get(workspace.projectId) ?? 0) + 1,
    );
  }

  const byKey = new Map<string, ProjectDescriptor[]>();
  for (const project of input.projects) {
    if (!project.projectKey) continue;
    const group = byKey.get(project.projectKey);
    if (group) group.push(project);
    else byKey.set(project.projectKey, [project]);
  }

  const projects: ProjectDescriptor[] = [];
  const extraProjectIdsByPrimary = new Map<string, string[]>();
  const emitted = new Set<string>();
  for (const project of input.projects) {
    const group = project.projectKey ? byKey.get(project.projectKey) : undefined;
    if (!group || group.length < 2) {
      projects.push(project);
      continue;
    }
    if (emitted.has(project.projectKey as string)) continue;
    emitted.add(project.projectKey as string);
    const primary = pickPrimary(group, activeWorkspaceCounts);
    const others = group.filter((entry) => entry !== primary);
    const customName =
      primary.projectCustomName ??
      others
        .filter((entry) => entry.projectCustomName)
        .sort((left, right) => compareText(left.projectId, right.projectId))[0]
        ?.projectCustomName ??
      null;
    projects.push({ ...primary, projectCustomName: customName });
    extraProjectIdsByPrimary.set(
      primary.projectId,
      others.map((entry) => entry.projectId).sort(compareText),
    );
  }
  return { projects, extraProjectIdsByPrimary };
}

/** Every project id behind a host placement: the primary first, then the merged ones. */
export function allProjectIdsOfPlacement(placement: {
  projectId: string;
  extraProjectIds?: readonly string[];
}): string[] {
  return [placement.projectId, ...(placement.extraProjectIds ?? [])];
}

/**
 * The group a host placement is in: the primary project's group, else the first group among the
 * merged projects. Agents create their own clones without a group, so the group a user set on
 * one clone must keep the whole entry in it.
 */
export function placementGroupName(
  placement: { projectId: string; extraProjectIds?: readonly string[] },
  groupNameOfProject: (projectId: string) => string | null | undefined,
): string | null {
  for (const projectId of allProjectIdsOfPlacement(placement)) {
    const groupName = groupNameOfProject(projectId);
    if (groupName) return groupName;
  }
  return null;
}

/** Expands placements into one target per project id, for actions that must reach all of them. */
export function expandSameHostTargets<
  T extends {
    serverId: string;
    projectId: string;
    extraProjectIds?: readonly string[];
  },
>(hosts: readonly T[]): Array<{ serverId: string; projectId: string }> {
  const seen = new Set<string>();
  const targets: Array<{ serverId: string; projectId: string }> = [];
  for (const host of hosts) {
    for (const projectId of allProjectIdsOfPlacement(host)) {
      const key = JSON.stringify([host.serverId, projectId]);
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ serverId: host.serverId, projectId });
    }
  }
  return targets;
}
