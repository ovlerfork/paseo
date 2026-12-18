import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ProjectGroupSetResponse } from "@getpaseo/protocol/project-groups";
import { afterEach, beforeEach, expect, test } from "vitest";

import { createTestLogger } from "../test-utils/test-logger.js";
import { SessionAuthorization } from "./authorization/index.js";
import { setProjectGroup } from "./project-groups.js";
import { checkInboundScope, createSessionScopeResolver } from "./session/session-scope-guard.js";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import { FileBackedProjectRegistry } from "./workspace-registry.js";

// Anonymised sample of a projects.json kept by a daemon that stores project groups.
const STORED_PROJECTS = [
  {
    projectId: "/home/user/src/project-1",
    rootPath: "/home/user/src/project-1",
    kind: "non_git",
    displayName: "project-1",
    projectKey: "host:srv_example:/home/user/src/project-1",
    customName: null,
    customIconRevision: null,
    groupName: "General",
    createdAt: "2026-07-06T19:13:52.392Z",
    updatedAt: "2026-12-07T03:14:44.631Z",
    archivedAt: null,
  },
  {
    projectId: "remote:github.com/example/project-2",
    rootPath: "/home/user/src/project-2",
    kind: "git",
    displayName: "example/project-2",
    projectKey: "remote:github.com/example/project-2",
    customName: null,
    customIconRevision: null,
    groupName: "Clients",
    createdAt: "2026-07-07T16:46:20.376Z",
    updatedAt: "2026-10-28T09:13:27.252Z",
    archivedAt: null,
  },
  {
    projectId: "remote:github.com/example/project-3",
    rootPath: "/home/user/src/project-3",
    kind: "git",
    displayName: "example/project-3",
    projectKey: "remote:github.com/example/project-3",
    customName: null,
    customIconRevision: null,
    groupName: "Tools",
    createdAt: "2026-07-09T16:09:16.987Z",
    updatedAt: "2026-11-22T12:03:02.863Z",
    archivedAt: null,
  },
  {
    projectId: "prj_00000004",
    rootPath: "/home/user/src/project-4",
    kind: "git",
    displayName: "example/project-4",
    projectKey: "remote:github.com/example/project-4",
    customName: null,
    customIconRevision: null,
    groupName: "练习",
    createdAt: "2026-11-17T01:42:23.374Z",
    updatedAt: "2026-11-22T03:48:51.884Z",
    archivedAt: null,
  },
  {
    projectId: "prj_00000005",
    rootPath: "/home/user/src/project-5",
    kind: "git",
    displayName: "project-5",
    projectKey: "host:srv_example:/home/user/src/project-5",
    customName: null,
    customIconRevision: null,
    groupName: "General",
    createdAt: "2026-11-23T10:30:46.224Z",
    updatedAt: "2026-12-07T03:14:44.631Z",
    archivedAt: null,
  },
  {
    projectId: "prj_00000006",
    rootPath: "/home/user/src/project-6",
    kind: "git",
    displayName: "project-6",
    projectKey: "host:srv_example:/home/user/src/project-6",
    customName: null,
    customIconRevision: null,
    groupName: null,
    createdAt: "2026-12-07T03:55:57.796Z",
    updatedAt: "2026-12-07T03:55:57.796Z",
    archivedAt: null,
  },
  {
    projectId: "prj_00000007",
    rootPath: "/home/user/src/project-7",
    kind: "non_git",
    displayName: "project-7",
    projectKey: "host:srv_example:/home/user/src/project-7",
    customName: null,
    customIconRevision: null,
    groupName: null,
    createdAt: "2026-12-08T04:09:45.284Z",
    updatedAt: "2026-12-08T04:09:45.284Z",
    archivedAt: null,
  },
];

// A record written by a daemon that does not know about groups has no groupName key.
const RECORD_WITHOUT_GROUP = {
  projectId: "prj_00000008",
  rootPath: "/home/user/src/project-8",
  kind: "git",
  displayName: "project-8",
  projectKey: "host:srv_example:/home/user/src/project-8",
  customName: null,
  customIconRevision: null,
  createdAt: "2026-12-09T08:00:00.000Z",
  updatedAt: "2026-12-09T08:00:00.000Z",
  archivedAt: null,
};

const STORED_FILE = [...STORED_PROJECTS, RECORD_WITHOUT_GROUP];

let dir: string;
let filePath: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "project-groups-"));
  filePath = path.join(dir, "projects.json");
  writeFileSync(filePath, JSON.stringify(STORED_FILE, null, 2));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function setGroup(projectId: string, groupName: string | null) {
  const registry = new FileBackedProjectRegistry(filePath, createTestLogger());
  await registry.initialize();
  const replies: ProjectGroupSetResponse[] = [];
  const updates: ProjectUpdate[] = [];
  await setProjectGroup(
    { type: "project.group.set.request", projectId, groupName, requestId: "req-1" },
    registry,
    {
      emitProjectUpdate: async (update) => {
        updates.push(update);
      },
    },
    (reply) => replies.push(reply),
  );
  return { replies, updates, stored: JSON.parse(readFileSync(filePath, "utf8")) as unknown[] };
}

test("changing one project's group rewrites projects.json with every other record unchanged", async () => {
  const { replies, stored } = await setGroup("prj_00000006", "  Clients  ");

  expect(replies).toEqual([
    {
      type: "project.group.set.response",
      payload: {
        requestId: "req-1",
        projectId: "prj_00000006",
        accepted: true,
        groupName: "Clients",
        error: null,
      },
    },
  ]);
  const otherRecords = (records: readonly unknown[]) => records.filter((_, index) => index !== 5);
  expect(otherRecords(stored)).toStrictEqual(otherRecords(STORED_FILE));
  expect(stored[5]).toStrictEqual({
    ...STORED_PROJECTS[5],
    groupName: "Clients",
    updatedAt: expect.any(String),
  });
});

test("a blank group name clears the group and publishes the project", async () => {
  const { replies, updates, stored } = await setGroup("prj_00000004", " ");

  expect(replies[0]?.payload).toMatchObject({ accepted: true, groupName: null });
  expect(stored[3]).toMatchObject({ projectId: "prj_00000004", groupName: null });
  expect(updates).toEqual([
    {
      kind: "upsert",
      project: expect.objectContaining({ projectId: "prj_00000004", groupName: null }),
    },
  ]);
});

test("an unknown project is rejected and projects.json is not rewritten", async () => {
  const before = readFileSync(filePath, "utf8");
  const { replies, updates } = await setGroup("prj_missing", "Clients");

  expect(replies[0]?.payload).toEqual({
    requestId: "req-1",
    projectId: "prj_missing",
    accepted: false,
    groupName: null,
    error: "Project not found",
  });
  expect(updates).toEqual([]);
  expect(readFileSync(filePath, "utf8")).toBe(before);
});

test("a scoped session can change the group of a project only inside its scope", async () => {
  const resolver = createSessionScopeResolver({
    authorization: new SessionAuthorization(["workspace.manage"], { projectIds: ["prj_00000004"] }),
    listProjects: async () => [{ id: "prj_00000004" }, { id: "prj_00000005" }],
    listWorkspaces: async () => [],
    getAgent: async () => undefined,
    getAgentSync: () => undefined,
    getAgentsByHandle: async () => [],
    listActiveWorkspaceIdsForProject: async () => [],
    getTerminal: () => undefined,
    getScheduleTarget: async () => undefined,
  });
  await resolver.refresh();
  const check = (projectId: string) =>
    checkInboundScope(
      { type: "project.group.set.request", projectId, groupName: "Clients", requestId: "req-1" },
      resolver,
    );

  expect(await check("prj_00000004")).toEqual({ allowed: true });
  expect(await check("prj_00000005")).toMatchObject({ allowed: false });
});
