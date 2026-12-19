import { describe, expect, test } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import {
  expandSameHostTargets,
  mergeSameHostProjects,
  placementGroupName,
} from "./same-host-projects";
import { buildWorkspaceStructure } from "./workspace-structure";
import { resolveExactHostProjectCandidate, type HostProjectListItem } from "./host-project-model";
import { getProjectRemoveReadiness } from "./project-remove";
import { buildProjects } from "@/utils/projects";

const buildWorkspaceStructureProjects = (input: Parameters<typeof buildWorkspaceStructure>[0]) =>
  buildWorkspaceStructure(input).projects;

const KEY = "remote:github.com/acme/app";

function project(id: string, root: string, custom: string | null = null, key: string | null = KEY) {
  return {
    projectId: id,
    projectKey: key,
    projectDisplayName: "acme/app",
    projectCustomName: custom,
    projectRootPath: root,
    projectKind: "git",
  } as ProjectDescriptor;
}

function groupedProject(id: string, root: string, groupName: string | null) {
  return { ...project(id, root), projectGroupName: groupName };
}

function workspace(id: string, projectId: string, root: string, archivingAt: string | null = null) {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId,
    projectDisplayName: "acme/app",
    projectCustomName: null,
    projectRootPath: root,
    workspaceDirectory: root,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt,
    diffStat: null,
    scripts: [],
  } as WorkspaceDescriptor;
}

describe("same-host project merge", () => {
  const projects = [project("p-a", "/a"), project("p-b", "/b"), project("p-c", "/c", "Mine")];

  test("prefers a project with live workspaces, then a custom name, then the lowest id", () => {
    const withWorkspaces = mergeSameHostProjects({
      projects,
      workspaces: [workspace("w", "p-b", "/b")],
    });
    expect(withWorkspaces.projects.map((p) => p.projectId)).toEqual(["p-b"]);
    expect(withWorkspaces.extraProjectIdsByPrimary.get("p-b")).toEqual(["p-a", "p-c"]);

    const archivedOnly = mergeSameHostProjects({
      projects,
      workspaces: [workspace("w", "p-b", "/b", "2026-01-01")],
    });
    expect(archivedOnly.projects[0]?.projectId).toBe("p-c");

    const none = mergeSameHostProjects({
      projects: projects.slice(0, 2),
      workspaces: [],
    });
    expect(none.projects[0]?.projectId).toBe("p-a");
  });

  test("keeps projects without a shared key separate", () => {
    const merged = mergeSameHostProjects({
      projects: [project("p-a", "/a", null, null), project("p-b", "/b", null, null)],
      workspaces: [],
    });
    expect(merged.projects).toHaveLength(2);
  });

  test("a custom name on a non-primary project still names the merged project", () => {
    const merged = mergeSameHostProjects({
      projects,
      workspaces: [workspace("w", "p-a", "/a")],
    });
    expect(merged.projects[0]).toMatchObject({
      projectId: "p-a",
      projectCustomName: "Mine",
    });
  });

  test("prefers the project that has a group after live workspaces and before a custom name", () => {
    const candidates = [
      project("p-a", "/a", "Mine"),
      groupedProject("p-b", "/b", "Clients"),
      project("p-c", "/c"),
    ];
    expect(
      mergeSameHostProjects({ projects: candidates, workspaces: [] }).projects[0],
    ).toMatchObject({ projectId: "p-b" });
    expect(
      mergeSameHostProjects({
        projects: candidates,
        workspaces: [workspace("w", "p-c", "/c")],
      }).projects[0],
    ).toMatchObject({ projectId: "p-c" });
  });

  test("keeps the entry in the group set on the first clone while agent clones have none", () => {
    // The user added p-a and grouped it; agents made p-b and p-c, which hold the live workspaces.
    const merged = mergeSameHostProjects({
      projects: [
        groupedProject("p-a", "/a", "Clients"),
        groupedProject("p-b", "/b", null),
        groupedProject("p-c", "/c", null),
      ],
      workspaces: [workspace("w-b", "p-b", "/b"), workspace("w-c", "p-c", "/c")],
    });
    const primary = merged.projects[0];
    expect(primary?.projectId).toBe("p-b");
    const groupNames = new Map([
      ["p-a", "Clients"],
      ["p-b", null],
      ["p-c", null],
    ]);
    expect(
      placementGroupName(
        { projectId: "p-b", extraProjectIds: merged.extraProjectIdsByPrimary.get("p-b") },
        (id) => groupNames.get(id),
      ),
    ).toBe("Clients");
  });

  test("reads the primary's group first, else the first group among the merged projects", () => {
    const groupNames = new Map<string, string | null>([
      ["p-a", null],
      ["p-b", "Second"],
      ["p-c", "Third"],
      ["p-d", "Primary"],
    ]);
    const read = (placement: { projectId: string; extraProjectIds?: string[] }) =>
      placementGroupName(placement, (id) => groupNames.get(id));
    expect(read({ projectId: "p-d", extraProjectIds: ["p-a", "p-b", "p-c"] })).toBe("Primary");
    expect(read({ projectId: "p-a", extraProjectIds: ["p-b", "p-c"] })).toBe("Second");
    expect(read({ projectId: "p-a" })).toBeNull();
  });

  test("expands placements into one target per project id without repeats", () => {
    expect(
      expandSameHostTargets([
        { serverId: "h", projectId: "p-a", extraProjectIds: ["p-b", "p-a"] },
        { serverId: "g", projectId: "p-a" },
      ]),
    ).toEqual([
      { serverId: "h", projectId: "p-a" },
      { serverId: "h", projectId: "p-b" },
      { serverId: "g", projectId: "p-a" },
    ]);
  });
});

describe("same-host projects in the structure", () => {
  const session = {
    serverId: "host-a",
    projects: [project("p-a", "/a"), project("p-b", "/b")],
    workspaces: [workspace("w-a", "p-a", "/a"), workspace("w-b", "p-b", "/b")],
  };

  test("shows one entry under the shared key holding every workspace", () => {
    const [entry, ...rest] = buildWorkspaceStructureProjects({
      sessions: [session],
    });
    expect(rest).toEqual([]);
    expect(entry?.viewKey).toBe(KEY);
    expect(entry?.workspaceKeys.sort()).toEqual(["host-a:w-a", "host-a:w-b"]);
    expect(entry?.hosts).toHaveLength(1);
    expect(entry?.hosts[0]).toMatchObject({
      projectId: "p-a",
      extraProjectIds: ["p-b"],
    });
  });

  test("merges across hosts too and leaves a single-project host without extras", () => {
    const [entry] = buildWorkspaceStructureProjects({
      sessions: [
        session,
        {
          serverId: "host-b",
          projects: [project("p-z", "/z")],
          workspaces: [workspace("w-z", "p-z", "/z")],
        },
      ],
    });
    expect(entry?.hosts.map((host) => host.extraProjectIds)).toEqual([["p-b"], undefined]);
  });

  test("removal reaches every merged project id", () => {
    const [entry] = buildWorkspaceStructureProjects({ sessions: [session] });
    const readiness = getProjectRemoveReadiness({
      project: { hosts: expandSameHostTargets(entry!.hosts) },
      supportsProjectRemove: () => true,
    });
    expect(readiness).toEqual({
      kind: "ready",
      targets: [
        { serverId: "host-a", projectId: "p-a" },
        { serverId: "host-a", projectId: "p-b" },
      ],
    });
  });

  test("a route to a merged project id resolves to the merged entry", () => {
    const [entry] = buildWorkspaceStructureProjects({ sessions: [session] });
    const candidate = {
      viewKey: "route",
      projectKey: null,
      projectName: "x",
      projectKind: "git",
      iconWorkingDir: "/b",
      hosts: [
        {
          serverId: "host-a",
          projectId: "p-b",
          iconWorkingDir: "/b",
          worktreeSupport: "unknown",
        },
      ],
      workspaceKeys: [],
    } as HostProjectListItem;
    expect(
      resolveExactHostProjectCandidate({
        candidate,
        projects: [entry!],
        serverId: "host-a",
      }),
    ).toBe(entry);
  });

  test("buildProjects lists the workspaces of merged projects under one entry", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "A",
          isOnline: true,
          projects: session.projects,
          workspaces: session.workspaces,
        },
      ],
    } as never);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]?.totalWorkspaceCount).toBe(2);
  });

  test("buildProjects picks the same primary as the sidebar when only it has live workspaces", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "A",
          isOnline: true,
          projects: session.projects,
          workspaces: [session.workspaces[1]],
        },
      ],
    } as never);
    expect(result.projects[0]?.hosts[0]).toMatchObject({
      projectId: "p-b",
      extraProjectIds: ["p-a"],
      repoRoot: "/b",
    });
  });

  test("the host entry carries the merged ids and keeps the primary's checkout as repo root", () => {
    const result = buildProjects({
      hosts: [
        {
          serverId: "host-a",
          serverName: "A",
          isOnline: true,
          projects: session.projects,
          workspaces: [session.workspaces[1], session.workspaces[0]],
        },
      ],
    } as never);
    expect(result.projects[0]?.hosts[0]).toMatchObject({
      projectId: "p-a",
      extraProjectIds: ["p-b"],
      repoRoot: "/a",
    });
  });
});
