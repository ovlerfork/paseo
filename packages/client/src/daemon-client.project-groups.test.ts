import { afterEach, describe, expect, test } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client.js";

interface SessionFrame {
  type: string;
  message?: { type: string; requestId?: string; projectId?: string; groupName?: string | null };
}

// Answers project.group.set.request like a daemon whose only project is "prj_1".
function createGroupingDaemonTransport(): { transport: DaemonTransport; sent: SessionFrame[] } {
  const sent: SessionFrame[] = [];
  const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
  const reply = (message: unknown) =>
    queueMicrotask(() => {
      for (const handler of messageHandlers)
        void handler(JSON.stringify({ type: "session", message }), false);
    });

  const transport: DaemonTransport = {
    onOpen(handler) {
      queueMicrotask(() => handler());
      return () => {};
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onClose: () => () => {},
    onError: () => () => {},
    send(data) {
      if (typeof data !== "string") return;
      const frame = JSON.parse(data) as SessionFrame;
      sent.push(frame);
      if (frame.type === "hello") {
        reply({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_test",
            features: { projectGroups: true },
          },
        });
        return;
      }
      const message = frame.message;
      if (message?.type !== "project.group.set.request") return;
      const accepted = message.projectId === "prj_1";
      reply({
        type: "project.group.set.response",
        payload: {
          requestId: message.requestId,
          projectId: message.projectId,
          accepted,
          groupName: accepted ? (message.groupName?.trim() ?? null) : null,
          error: accepted ? null : "Project not found",
        },
      });
    },
    close() {},
  };
  return { transport, sent };
}

const clients: DaemonClient[] = [];

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients.length = 0;
});

async function connectClient() {
  const { transport, sent } = createGroupingDaemonTransport();
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "project-groups-test",
    transportFactory: () => transport,
    reconnect: { enabled: false },
  });
  clients.push(client);
  await client.connect();
  return { client, sent };
}

describe("DaemonClient.setProjectGroup", () => {
  test("sends project.group.set.request and resolves with the stored group", async () => {
    const { client, sent } = await connectClient();

    await expect(client.setProjectGroup("prj_1", " Clients ")).resolves.toEqual({
      groupName: "Clients",
    });
    await expect(client.setProjectGroup("prj_1", null)).resolves.toEqual({ groupName: null });

    expect(
      sent.map((frame) => frame.message).filter((m) => m?.type === "project.group.set.request"),
    ).toEqual([
      {
        type: "project.group.set.request",
        projectId: "prj_1",
        groupName: " Clients ",
        requestId: expect.any(String),
      },
      {
        type: "project.group.set.request",
        projectId: "prj_1",
        groupName: null,
        requestId: expect.any(String),
      },
    ]);
  });

  test("rejects with the daemon's error when the change is not accepted", async () => {
    const { client } = await connectClient();

    await expect(client.setProjectGroup("prj_missing", "Clients")).rejects.toThrow(
      "Project not found",
    );
  });
});
