/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultHostAppearance } from "@/hosts/appearance";
import { createMemoryRouteLocationStore, RouteLocationProvider } from "@/navigation/route-location";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarExpansionStore } from "@/stores/sidebar-expansion-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { SidebarModelProvider } from "./model-provider";

const SERVER_ID = "srv-expansion-test";
const store = useSidebarCollapsedSectionsStore;
const expansion = useSidebarExpansionStore;
let routeStore = createMemoryRouteLocationStore();

function setHostProfiles(hosts: HostProfile[]): void {
  (
    getHostRuntimeStore() as unknown as { setHostsAndSync: (hosts: HostProfile[]) => void }
  ).setHostsAndSync(hosts);
}

function makeWorkspace(
  id: string,
  status: WorkspaceDescriptor["status"],
  overrides: Partial<WorkspaceDescriptor> = {},
): WorkspaceDescriptor {
  return {
    id,
    projectId: "prj-1",
    projectDisplayName: "Project 1",
    projectRootPath: "/repo/prj-1",
    workspaceDirectory: `/repo/prj-1/${id}`,
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    status,
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    ...overrides,
  };
}

function seed(selected: WorkspaceDescriptor): void {
  act(() => {
    seedSessionWorkspaces(
      SERVER_ID,
      new Map([
        ["selected", selected],
        ["other", makeWorkspace("other", "done", { projectId: "prj-2" })],
      ]),
    );
  });
}

function viewTab(tabId: string): void {
  const key = buildWorkspaceTabPersistenceKey({ serverId: SERVER_ID, workspaceId: "selected" });
  act(() => {
    useWorkspaceLayoutStore.setState({
      layoutByWorkspace: {
        [key!]: {
          root: { kind: "pane", pane: { id: "main", tabIds: [tabId], focusedTabId: tabId } },
          focusedPaneId: "main",
        },
      },
    });
  });
}

function focused(kind: string) {
  return expansion.getState().branches.find((branch) => branch.kind === kind && branch.focused);
}

const sidebar = (active: boolean) => (
  <RouteLocationProvider store={routeStore}>
    <SidebarModelProvider active={active}>
      <span />
    </SidebarModelProvider>
  </RouteLocationProvider>
);

beforeEach(() => {
  expansion.getState().synchronize([]);
  expansion.getState().resetSettings();
  useSidebarViewStore.getState().setGroupMode("project");
  routeStore = createMemoryRouteLocationStore(`/h/${SERVER_ID}/workspace/selected`);
  const now = "2026-12-10T00:00:00.000Z";
  act(() => {
    setHostProfiles([
      {
        serverId: SERVER_ID,
        label: "Expansion Test Host",
        appearance: defaultHostAppearance(),
        lifecycle: {},
        connections: [],
        preferredConnectionId: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  });
  seed(makeWorkspace("selected", "running"));
  act(() => {
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSessionStore.getState().setHasWorkspaceDirectorySnapshot(SERVER_ID, true);
  });
  viewTab("task-a");
});

afterEach(() => {
  cleanup();
  act(() => {
    useSidebarViewStore.getState().setGroupMode("project");
    setHostProfiles([]);
    useSessionStore.getState().clearSession(SERVER_ID);
  });
});

it("maps the viewed workspace to its project, moved status groups and pinned content", () => {
  const view = render(sidebar(true));
  const project = focused("project")!.key;
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(false);
  seed(makeWorkspace("selected", "done"));
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(false);
  act(() => {
    store.getState().toggleProjectCollapsed(project);
  });
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(true);
  viewTab("task-b");
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(true);
  act(() => {
    store.getState().toggleProjectCollapsed(project);
  });
  act(() => {
    useSidebarViewStore.getState().setGroupMode("status");
  });
  const status = focused("workspaceGroup");
  expect(status).toBeDefined();
  expect(store.getState().collapsedWorkspaceGroupKeys.has(status!.key)).toBe(false);
  seed(makeWorkspace("selected", "running"));
  seed(makeWorkspace("selected", "done"));
  const moved = focused("workspaceGroup")!.key;
  expect(store.getState().collapsedWorkspaceGroupKeys.has(moved)).toBe(false);
  seed(makeWorkspace("selected", "done", { pinnedAt: "2026-12-10T10:00:00.000Z" }));
  expect(store.getState().collapsedPinned).toBe(false);
  act(() => {
    routeStore.setPathname(`/h/${SERVER_ID}/workspace/other`);
  });
  view.rerender(sidebar(true));
  expect(store.getState().collapsedPinned).toBe(true);
});

it("releases a viewed idle branch after navigating away and back while hidden", () => {
  const view = render(sidebar(true));
  const project = focused("project")!.key;
  seed(makeWorkspace("selected", "done"));
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(false);
  view.rerender(sidebar(false));
  viewTab("task-b");
  viewTab("task-a");
  view.rerender(sidebar(true));
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(true);

  seed(makeWorkspace("selected", "running"));
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(false);
  // A retained hidden sidebar must not replace the visible sidebar's sections.
  render(sidebar(false));
  expect(expansion.getState().branches.some((branch) => branch.key === project)).toBe(true);
  expect(store.getState().collapsedProjectKeys.has(project)).toBe(false);
});

it("folds an unviewed project by its workspaces' activity and keeps a manual fold until it changes", () => {
  const seedOther = (status: WorkspaceDescriptor["status"]) =>
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["selected", makeWorkspace("selected", "done")],
          ["other", makeWorkspace("other", status, { projectId: "prj-2" })],
        ]),
      );
    });
  render(sidebar(true));
  const other = () =>
    expansion.getState().branches.find((branch) => branch.kind === "project" && !branch.focused)!
      .key;
  expect(store.getState().collapsedProjectKeys.has(other())).toBe(true);

  seedOther("running");
  expect(store.getState().collapsedProjectKeys.has(other())).toBe(false);

  act(() => {
    store.getState().toggleProjectCollapsed(other());
  });
  seedOther("running");
  expect(store.getState().collapsedProjectKeys.has(other())).toBe(true);

  seedOther("done");
  seedOther("running");
  expect(store.getState().collapsedProjectKeys.has(other())).toBe(false);

  seedOther("done");
  expect(store.getState().collapsedProjectKeys.has(other())).toBe(true);
});

it("folds a project group folder by the activity of the projects inside it and keeps a manual fold until it changes", () => {
  const groupKey = "project-group:Clients";
  const seedGroup = (status: WorkspaceDescriptor["status"]) =>
    act(() => {
      seedSessionWorkspaces(
        SERVER_ID,
        new Map([
          ["selected", makeWorkspace("selected", "done")],
          ["other", makeWorkspace("other", status, { projectId: "prj-2" })],
        ]),
        [
          {
            projectId: "prj-2",
            projectKey: "prj-2",
            projectDisplayName: "Project 2",
            projectCustomName: null,
            projectRootPath: "/repo/prj-2",
            projectKind: "git",
            projectGroupName: "Clients",
          },
        ],
      );
    });
  render(sidebar(true));
  seedGroup("done");
  expect(store.getState().collapsedWorkspaceGroupKeys.has(groupKey)).toBe(true);

  seedGroup("running");
  expect(store.getState().collapsedWorkspaceGroupKeys.has(groupKey)).toBe(false);

  act(() => {
    store.getState().toggleWorkspaceGroupCollapsed(groupKey);
  });
  seedGroup("running");
  expect(store.getState().collapsedWorkspaceGroupKeys.has(groupKey)).toBe(true);

  seedGroup("done");
  seedGroup("running");
  expect(store.getState().collapsedWorkspaceGroupKeys.has(groupKey)).toBe(false);
});
