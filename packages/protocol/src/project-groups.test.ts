import { describe, expect, test } from "vitest";

import {
  parseServerInfoStatusPayload,
  SessionInboundMessageSchema,
  WorkspaceDescriptorPayloadSchema,
  WorkspaceProjectDescriptorPayloadSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

const project = {
  projectId: "remote:github.com/acme/app",
  projectDisplayName: "acme/app",
  projectRootPath: "/repo/app",
  projectKind: "git" as const,
};

const workspace = {
  id: "ws-1",
  projectId: project.projectId,
  projectDisplayName: project.projectDisplayName,
  projectRootPath: project.projectRootPath,
  workspaceDirectory: "/repo/app",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "app",
  status: "done",
  activityAt: null,
  diffStat: null,
  scripts: [],
};

describe("project group wire contract", () => {
  test("project and workspace descriptors carry the group name and still parse without it", () => {
    for (const groupName of ["Clients", null, undefined]) {
      expect(
        WorkspaceProjectDescriptorPayloadSchema.parse({ ...project, projectGroupName: groupName }),
      ).toEqual({ ...project, projectGroupName: groupName });
      expect(
        WorkspaceDescriptorPayloadSchema.parse({ ...workspace, projectGroupName: groupName })
          .projectGroupName,
      ).toBe(groupName);
    }
  });

  test("the daemon accepts a group change request", () => {
    const request = {
      type: "project.group.set.request",
      projectId: project.projectId,
      groupName: "Clients",
      requestId: "req-1",
    };
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);
    expect(SessionInboundMessageSchema.parse({ ...request, groupName: null })).toEqual({
      ...request,
      groupName: null,
    });
  });

  test("clients read the group change response and grouped project updates", () => {
    const response = {
      type: "project.group.set.response",
      payload: {
        requestId: "req-1",
        projectId: project.projectId,
        accepted: true,
        groupName: "Clients",
        error: null,
      },
    };
    const update = {
      type: "project.update",
      payload: { kind: "upsert", project: { ...project, projectGroupName: "Clients" } },
    };
    for (const message of [response, update]) {
      const parsed = validateWSOutboundMessage({ type: "session", message });
      expect(parsed.success && parsed.data).toEqual({ type: "session", message });
    }
  });

  test("server info advertises the projectGroups capability", () => {
    const info = parseServerInfoStatusPayload({
      status: "server_info",
      serverId: "srv_test",
      features: { projectGroups: true },
    });
    expect(info?.features?.projectGroups).toBe(true);
  });
});
