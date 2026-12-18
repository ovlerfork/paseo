import { describe, expect, it } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import { i18n } from "@/i18n/i18next";
import { placementKey, projectGroupFoldKey, projectGroupNameForHosts } from "./project-groups";
import { buildSidebarProjection } from "./projection";
import type { ProjectionInput, SidebarSection } from "./types";

function workspace(
  id: string,
  projectViewKey: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"],
) {
  const placement: SidebarWorkspacePlacement = {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey,
    projectName: projectViewKey,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
  };
  const entry: SidebarWorkspaceEntry = {
    ...placement,
    workspaceDirectory: `/repo/${projectViewKey}/${id}`,
    workspaceDirectoryLabel: id,
    title: null,
    currentBranch: null,
    statusBucket,
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels: [],
  };
  return { placement, entry };
}

function project(viewKey: string, workspaces: ReturnType<typeof workspace>[]): SidebarProjectEntry {
  return {
    viewKey,
    projectName: viewKey,
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [
      {
        serverId: "srv",
        projectId: viewKey,
        iconWorkingDir: `/repo/${viewKey}`,
        worktreeSupport: "supported",
      },
    ],
    workspaces: workspaces.map((ws) => ws.placement),
  };
}

// Two grouped projects listed after an ungrouped one; "api-pinned" is pinned.
function groupedInput(overrides: Partial<ProjectionInput> = {}): ProjectionInput {
  const loose = workspace("loose", "loose", "running");
  const apiPinned = workspace("api-pinned", "api", "running");
  const apiReview = workspace("api-review", "api", "attention");
  const webInput = workspace("web-input", "web", "needs_input");
  const all = [loose, apiPinned, apiReview, webInput];
  return {
    projects: [
      project("loose", [loose]),
      project("api", [apiPinned, apiReview]),
      project("web", [webInput]),
    ],
    unownedWorkspaces: [],
    pinnedKeys: {
      pinnedWorkspaceKeys: [apiPinned.placement.workspaceKey],
      pinnedAtByKey: { [apiPinned.placement.workspaceKey]: "2026-12-01T00:00:00.000Z" },
    },
    pinnedWorkspaceOrder: [],
    workspaceEntriesByKey: new Map(all.map((ws) => [ws.entry.workspaceKey, ws.entry])),
    projectNamesByViewKey: new Map(),
    groupMode: "project",
    workspaceSort: "created",
    workspaceSortSupported: true,
    pinnedCollapsed: false,
    workspacesCollapsed: false,
    collapsedProjectKeys: new Set(),
    collapsedWorkspaceGroupKeys: new Set(),
    projectGroupNames: new Map([
      ["api", "Clients"],
      ["web", "Clients"],
    ]),
    t: i18n.t,
    expanded: new Set(),
    badges: new Map(),
    icons: new Map(),
    pinning: new Set(["srv"]),
    allServerIds: ["srv"],
    connected: new Set(["srv"]),
    capabilities: new Map([["srv", { workspaceMultiplicity: true, projectlessWorkspaces: true }]]),
    hasActiveFilter: false,
    sidebarFilterEmpty: false,
    isInitialLoad: false,
    ...overrides,
  };
}

function workspacesBody(sections: readonly SidebarSection[]) {
  const workspaces = sections.find((section) => section.key === "section:workspaces");
  return (workspaces?.body ?? []).flatMap((block) =>
    block.kind === "sections"
      ? [{ testID: block.testID, keys: block.items.map((s) => s.key) }]
      : [],
  );
}

function folder(sections: readonly SidebarSection[]): SidebarSection | undefined {
  const workspaces = sections.find((section) => section.key === "section:workspaces");
  for (const block of workspaces?.body ?? []) {
    if (block.kind !== "sections") continue;
    const match = block.items.find((s) => s.key === projectGroupFoldKey("Clients"));
    if (match) return match;
  }
  return undefined;
}

function childKeys(section: SidebarSection | undefined): string[] {
  const keys: string[] = [];
  for (const block of section?.body ?? []) {
    if (block.kind === "sections") keys.push(...block.items.map((child) => child.key));
  }
  return keys;
}

describe("projectGroupNameForHosts", () => {
  it("keeps a named group only when every host placement agrees", () => {
    const names = new Map([
      [placementKey({ serverId: "host-a", projectId: "prj_a" }), "Clients"],
      [placementKey({ serverId: "host-b", projectId: "prj_b" }), "Clients"],
      [placementKey({ serverId: "host-a", projectId: "prj_c" }), "Clients"],
      [placementKey({ serverId: "host-b", projectId: "prj_d" }), null],
    ]);
    const agreed = [
      { serverId: "host-a", projectId: "prj_a" },
      { serverId: "host-b", projectId: "prj_b" },
    ];
    const split = [
      { serverId: "host-a", projectId: "prj_c" },
      { serverId: "host-b", projectId: "prj_d" },
    ];
    expect(projectGroupNameForHosts(agreed, names)).toBe("Clients");
    expect(projectGroupNameForHosts(split, names)).toBeNull();
  });
});

describe("project group folders in the sidebar projection", () => {
  it("puts grouped projects in a folder above the ungrouped list, counting pinned workspaces", () => {
    const { sections } = buildSidebarProjection(groupedInput());

    expect(workspacesBody(sections)).toEqual([
      { testID: "sidebar-project-group-list", keys: [projectGroupFoldKey("Clients")] },
      { testID: "sidebar-project-list", keys: ["project:loose"] },
    ]);
    const clients = folder(sections);
    expect(clients?.header?.projectGroup).toEqual({
      name: "Clients",
      counts: { attention: 1, needsInput: 1, running: 1, projects: 2 },
    });
    expect(childKeys(clients)).toEqual(["project:api", "project:web"]);
  });

  it("numbers folder workspaces first and drops them from shortcuts when the folder is folded", () => {
    const open = buildSidebarProjection(groupedInput());
    expect(open.shortcuts.shortcutTargets.map((target) => target.workspaceId)).toEqual([
      "api-pinned",
      "api-review",
      "web-input",
      "loose",
    ]);

    const folded = buildSidebarProjection(
      groupedInput({ collapsedWorkspaceGroupKeys: new Set([projectGroupFoldKey("Clients")]) }),
    );
    expect(folded.shortcuts.shortcutTargets.map((target) => target.workspaceId)).toEqual([
      "api-pinned",
      "loose",
    ]);
    const clients = folder(folded.sections);
    expect(clients?.header?.collapsed).toBe(true);
    expect(clients?.body).toEqual([]);
    expect(clients?.rows?.kind).toBe("collapsed");
  });

  it("leaves the project list as it is without groups", () => {
    const { sections } = buildSidebarProjection(groupedInput({ projectGroupNames: new Map() }));
    expect(workspacesBody(sections)).toEqual([
      { testID: "sidebar-project-list", keys: ["project:loose", "project:api", "project:web"] },
    ]);
  });
});
