import { fingerprintRequest } from "../message-receipts/index.js";
import type { AgentMessageDelivery } from "./agent-messages/index.js";
import type { UnreadOutputNotice } from "./agent-sdk-types.js";
import type { AgentStorage } from "./agent-storage.js";

export interface UnreadOutputHandler {
  /** Queues the notice for the agent; it is sent when no turn runs. */
  announce(agentId: string, notice: UnreadOutputNotice): Promise<void>;
  /** False when the notice is on its way to the agent or has reached it. */
  withdraw(agentId: string, messageId: string): boolean;
}

export function createUnreadOutputHandler(deps: {
  agentStorage: Pick<AgentStorage, "get">;
  messages: () => Pick<AgentMessageDelivery, "enqueue" | "withdrawPending">;
}): UnreadOutputHandler {
  /** Notices that `withdraw` cannot find in the queue yet. */
  const beforeQueue = new Set<string>();
  return {
    async announce(agentId, { messageId, text }) {
      beforeQueue.add(messageId);
      let isWanted = false;
      try {
        isWanted = !(await deps.agentStorage.get(agentId))?.archivedAt;
      } finally {
        isWanted = beforeQueue.delete(messageId) && isWanted;
      }
      if (!isWanted) return;
      await deps.messages().enqueue({
        recipientId: agentId,
        messageId,
        fingerprint: fingerprintRequest({ kind: "unread-command-output", text }),
        source: { kind: "unread-command-output" },
        text,
        unarchive: false,
      });
    },
    withdraw(agentId, messageId) {
      return (
        beforeQueue.delete(messageId) ||
        deps.messages().withdrawPending(agentId, (_source, id) => id === messageId) > 0
      );
    },
  };
}
