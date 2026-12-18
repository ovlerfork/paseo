import {
  partitionSidebarGroupRows,
  type SidebarGroupVisibilityPolicy,
} from "@/components/sidebar/sidebar-group-visibility";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  countProjectGroupWorkspaces,
  type ProjectGroupCounts,
} from "@/utils/sidebar-project-group-counts";
import type { SidebarShortcutSection } from "@/utils/sidebar-shortcuts";
import type {
  Block,
  ProjectionInput,
  SidebarProjectionInput,
  SidebarRowPlacement,
  SidebarSection,
} from "./types";

interface HostPlacement {
  serverId: string;
  projectId: string;
}

/** What a project group folder's header shows beside its title. */
export interface ProjectGroupHeader {
  name: string;
  counts: ProjectGroupCounts;
}

export interface ProjectGroupFolder {
  groupName: string;
  /** The folder's projects, pinned workspaces removed. */
  projects: SidebarProjectEntry[];
  /** The same projects with every listed workspace, for the header counts. */
  countedProjects: SidebarProjectEntry[];
}

export function placementKey(host: HostPlacement): string {
  return `${host.serverId}\u0000${host.projectId}`;
}

/** A project that lives on several hosts is in a group only when every placement names it. */
export function projectGroupNameForHosts(
  hosts: readonly HostPlacement[],
  groupNameByPlacement: ReadonlyMap<string, string | null>,
): string | null {
  const names = new Set(hosts.map((host) => groupNameByPlacement.get(placementKey(host)) ?? null));
  return names.size === 1 ? (names.values().next().value ?? null) : null;
}

/** Fold key of a group folder, namespaced away from the status and No project group keys. */
export function projectGroupFoldKey(groupName: string): string {
  return `project-group:${groupName}`;
}

/** Splits the unpinned projects into group folders, in list order, and the ungrouped rest. */
export function groupSidebarProjects(
  input: Pick<SidebarProjectionInput, "projects" | "projectGroupNames">,
  unpinnedProjects: SidebarProjectEntry[],
): { folders: ProjectGroupFolder[]; ungrouped: SidebarProjectEntry[] } {
  const groupNames = input.projectGroupNames;
  if (!groupNames || groupNames.size === 0) {
    return { folders: [], ungrouped: unpinnedProjects };
  }
  const countedByGroup = new Map<string, SidebarProjectEntry[]>();
  for (const project of input.projects) {
    const groupName = groupNames.get(project.viewKey);
    if (groupName) appendTo(countedByGroup, groupName, project);
  }
  const shownByGroup = new Map<string, SidebarProjectEntry[]>();
  const ungrouped: SidebarProjectEntry[] = [];
  for (const project of unpinnedProjects) {
    const groupName = groupNames.get(project.viewKey);
    if (groupName) appendTo(shownByGroup, groupName, project);
    else ungrouped.push(project);
  }
  return {
    folders: Array.from(shownByGroup, ([groupName, shown]) => ({
      groupName,
      projects: shown,
      countedProjects: countedByGroup.get(groupName) ?? shown,
    })),
    ungrouped,
  };
}

/** Shortcut sections for the project list in display order: group folders first. */
export function projectShortcutSections(
  input: SidebarProjectionInput,
  unpinnedProjects: SidebarProjectEntry[],
): SidebarShortcutSection[] {
  const { folders, ungrouped } = groupSidebarProjects(input, unpinnedProjects);
  const sections: SidebarShortcutSection[] = [];
  for (const folder of folders) {
    const folderCollapsed = input.collapsedWorkspaceGroupKeys.has(
      projectGroupFoldKey(folder.groupName),
    );
    for (const project of folder.projects) {
      sections.push({
        workspaces: project.workspaces,
        collapsed: folderCollapsed || input.collapsedProjectKeys.has(project.viewKey),
      });
    }
  }
  for (const project of ungrouped) {
    sections.push({
      workspaces: project.workspaces,
      collapsed: input.collapsedProjectKeys.has(project.viewKey),
    });
  }
  return sections;
}

type RowBuilder = (
  sectionKey: string,
  placement: SidebarWorkspacePlacement,
  projectSource: "placement",
) => SidebarRowPlacement | null;

/** The group folders, as one block above the ungrouped project list; none without groups. */
export function buildProjectGroupBlocks(args: {
  folders: readonly ProjectGroupFolder[];
  input: ProjectionInput;
  policy: SidebarGroupVisibilityPolicy<SidebarWorkspacePlacement>;
  toRow: RowBuilder;
  buildProjectSection: (project: SidebarProjectEntry) => SidebarSection;
  reuseSection: (section: SidebarSection) => SidebarSection;
}): Block[] {
  if (args.folders.length === 0) return [];
  const items = args.folders.map((folder) =>
    args.reuseSection(buildProjectGroupSection({ ...args, folder })),
  );
  return [{ kind: "sections", items, order: null, testID: "sidebar-project-group-list" }];
}

/** A group folder: its header, and either its project sections or, folded, a peek row. */
function buildProjectGroupSection(args: {
  folder: ProjectGroupFolder;
  input: ProjectionInput;
  policy: SidebarGroupVisibilityPolicy<SidebarWorkspacePlacement>;
  toRow: RowBuilder;
  buildProjectSection: (project: SidebarProjectEntry) => SidebarSection;
}): SidebarSection {
  const { folder, input, policy, toRow, buildProjectSection } = args;
  const foldKey = projectGroupFoldKey(folder.groupName);
  const collapsed = input.collapsedWorkspaceGroupKeys.has(foldKey);
  const testID = `sidebar-project-group-${folder.groupName}`;
  return {
    key: foldKey,
    orderKey: null,
    expandKey: null,
    layout: "group",
    accessibilityLabel: folder.groupName,
    testID,
    header: {
      level: "group",
      title: folder.groupName,
      label: folder.groupName,
      mark: null,
      fold: { kind: "group", key: foldKey },
      collapsed,
      chevron: "adaptive",
      displayMenu: false,
      create: null,
      menu: null,
      testID: `${testID}-header`,
      projectGroup: {
        name: folder.groupName,
        counts: countProjectGroupWorkspaces(folder.countedProjects, input.workspaceEntriesByKey),
      },
    },
    rows: collapsed
      ? partitionSidebarGroupRows({
          items: folder.projects.flatMap((project) => project.workspaces),
          collapsed: true,
          expanded: false,
          policy,
          toRow: (item) => toRow(foldKey, item, "placement"),
          order: null,
          listTestID: `${testID}-rows`,
          moreTestID: `${testID}-show-more`,
          leadingListTestID: `${testID}-rows`,
        })
      : null,
    body: collapsed
      ? []
      : [{ kind: "sections", items: folder.projects.map(buildProjectSection), order: null }],
  };
}

export function areProjectGroupHeadersEqual(
  a: ProjectGroupHeader | undefined,
  b: ProjectGroupHeader | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.name === b.name &&
    a.counts.attention === b.counts.attention &&
    a.counts.needsInput === b.counts.needsInput &&
    a.counts.running === b.counts.running &&
    a.counts.projects === b.counts.projects
  );
}

function appendTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}
