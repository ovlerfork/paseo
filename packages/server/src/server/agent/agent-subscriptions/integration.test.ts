import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveAgentStateBucket } from "@getpaseo/protocol/agent-state-bucket";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { openDaemonDatabase } from "../../database/index.js";
import { AgentManager } from "../agent-manager.js";
import { AgentProjector } from "../agent-projections.js";
import {
  agentMessageQueueSchema,
  createAgentMessageDelivery,
  createSqliteAgentMessageQueueStore,
  parseAgentMessages,
  prepareAgentMessage,
} from "../agent-messages/index.js";
import type {
  AgentClient,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  UnreadOutputNotice,
} from "../agent-sdk-types.js";
import { createUnreadOutputHandler } from "../unread-output.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { createAgentCommand } from "../create-agent/create.js";
import { sendPreparedPromptToAgent, waitForAgentRunStartWithTimeout } from "../agent-prompt.js";
import { createAgentSubscriptions } from "./index.js";
import { createSubscriptionObservation } from "./internal/observation.js";
import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
} from "./internal/sqlite-store.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition did not settle within ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface TurnRecord {
  turnId: string;
  prompt: string;
  steers: string[];
}

class ControllableSession implements AgentSession {
  readonly id = randomUUID();
  readonly capabilities = {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  };
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnSeq = 0;
  private activeTurnId: string | null = null;
  readonly turns: TurnRecord[] = [];
  readonly steers: string[] = [];
  pendingWakeup = false;
  /** What the next look for unread output resolves to. */
  unreadOutput: Promise<UnreadOutputNotice | null> | null = null;
  /** The notice to take back when a turn starts, then whether that worked. */
  sentNotice: string | null = null;
  tookBack: boolean | null = null;
  canSteer: boolean;
  readonly provider: string;
  readonly config: AgentSessionConfig;
  onTurnStart?: (turn: TurnRecord) => string | null;

  constructor(options: {
    provider: string;
    config: AgentSessionConfig;
    canSteer: boolean;
    onTurnStart?: (turn: TurnRecord) => string | null;
  }) {
    this.provider = options.provider;
    this.config = options.config;
    this.canSteer = options.canSteer;
    this.onTurnStart = options.onTurnStart;
    if (!this.canSteer) {
      this.steerActiveTurn = undefined;
    }
  }

  hasPendingWakeup(): boolean {
    return this.pendingWakeup;
  }

  checkUnreadOutput(): Promise<UnreadOutputNotice | null> | null {
    const check = this.unreadOutput;
    this.unreadOutput = null;
    return check;
  }

  takeBackUnreadOutput(withdraw: (messageId: string) => boolean): void {
    if (this.sentNotice) this.tookBack = withdraw(this.sentNotice);
    this.sentNotice = null;
  }

  /** A result of the agent's own work arrives while no turn runs. */
  announceLate(notice: UnreadOutputNotice): void {
    this.unreadOutput = Promise.resolve(notice);
    this.push({ type: "unread_output", provider: this.provider });
  }

  runsCommands(...ids: string[]): void {
    const items = ids.map((id) => ({
      id,
      kind: "shell" as const,
      canStop: true,
      description: null,
    }));
    this.push({ type: "background_work", provider: this.provider, items });
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  push(event: AgentStreamEvent): void {
    for (const listener of this.subscribers) listener(event);
  }

  tryHandleOutOfBand(prompt: AgentPromptInput) {
    if (prompt !== "/compact") return null;
    return { settlesOnReturn: true, run: async () => {} };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    const turnId = `turn-${++this.turnSeq}`;
    this.activeTurnId = turnId;
    const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    const record: TurnRecord = { turnId, prompt: text, steers: [] };
    this.turns.push(record);
    queueMicrotask(() => {
      this.push({ type: "turn_started", provider: this.provider, turnId });
      const autoReply = this.onTurnStart?.(record);
      if (autoReply !== undefined && autoReply !== null) {
        this.completeTurn(autoReply, turnId);
      }
    });
    return { turnId };
  }

  steerActiveTurn?: AgentSession["steerActiveTurn"] = async (prompt, options) => {
    if (!this.canSteer || options.expectedTurnId !== this.activeTurnId) {
      return { status: "unavailable" };
    }
    const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    this.steers.push(text);
    const current = this.turns.find((t) => t.turnId === this.activeTurnId);
    current?.steers.push(text);
    return { status: "accepted" };
  };

  completeTurn(reply: string, turnId = this.activeTurnId): void {
    if (!turnId || this.activeTurnId !== turnId) return;
    this.activeTurnId = null;
    this.push({
      type: "timeline",
      provider: this.provider,
      item: { type: "assistant_message", text: reply },
    });
    this.push({ type: "turn_completed", provider: this.provider, turnId });
  }

  startAutonomousTurn(reply?: string): string {
    const turnId = `auto-${++this.turnSeq}`;
    this.activeTurnId = turnId;
    this.push({ type: "turn_started", provider: this.provider, turnId });
    if (reply !== undefined) {
      queueMicrotask(() => this.completeTurn(reply, turnId));
    }
    return turnId;
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}
  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: null,
      modeId: null,
    };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode(): Promise<void> {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission(): Promise<void> {}
  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }
  async interrupt(): Promise<void> {
    const turnId = this.activeTurnId;
    this.activeTurnId = null;
    if (turnId) {
      this.push({ type: "turn_canceled", provider: this.provider, turnId });
    }
  }
  async close(): Promise<void> {}
}

describe("AgentSubscriptions integrated daemon regressions", () => {
  const homes: string[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await rm(home, { recursive: true, force: true });
    }
  });

  async function openIntegratedDaemon(
    home: string,
    options: {
      canSteer?: boolean;
      manualTimers?: boolean;
      onCommandProcessed?: () => void;
      waitForResume?: (agentId: string) => Promise<void>;
      onTurnStart?: (
        agentId: string,
        turn: TurnRecord,
        session: ControllableSession,
      ) => string | null;
    } = {},
  ) {
    const logger = createTestLogger();
    const database = openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [agentMessageQueueSchema, agentSubscriptionsSchema],
      logger,
    });
    const storage = new AgentStorage(join(home, "agents"), logger);
    await storage.initialize();

    const sessions = new Map<string, ControllableSession>();
    let lastCreatedSession: ControllableSession | null = null;
    const pendingTimers = new Set<() => void>();
    const schedule = options.manualTimers
      ? (_delayMs: number, callback: () => void) => {
          pendingTimers.add(callback);
          return () => pendingTimers.delete(callback);
        }
      : (_delayMs: number, callback: () => void) => {
          const timer = setTimeout(callback, 10);
          return () => clearTimeout(timer);
        };

    const client: AgentClient = {
      provider: "codex",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsSessionListing: false,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      async isAvailable() {
        return true;
      },
      async createSession(config) {
        const session = new ControllableSession({
          provider: "codex",
          config,
          canSteer: options.canSteer ?? true,
        });
        lastCreatedSession = session;
        return session;
      },
      async resumeSession(handle, config) {
        const session = new ControllableSession({
          provider: "codex",
          config: { provider: "codex", cwd: config?.cwd ?? home },
          canSteer: options.canSteer ?? true,
        });
        session.onTurnStart = (turn) =>
          options.onTurnStart?.(handle.sessionId, turn, session) ?? null;
        return session;
      },
    };

    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
    });

    const delivery = createAgentMessageDelivery({
      store: createSqliteAgentMessageQueueStore(database),
      paseoHome: home,
      schedule,
      isRunning: (agentId) => manager.hasInFlightRun(agentId),
      canSteer: (agentId) => manager.canSteer(agentId),
      hasPendingPermission: (agentId) => manager.hasPendingPermissions(agentId),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      onStop: (notify) => manager.onStop(notify),
      awaitStart: (id, started) => waitForAgentRunStartWithTimeout(manager, id, started),
      dispatch: async (request) => {
        const result = await sendPreparedPromptToAgent({
          agentManager: manager,
          agentStorage: storage,
          agentId: request.recipientId,
          prompt: request.prompt,
          activeTurnBehavior: request.activeTurnBehavior,
          idleOnly: request.idleOnly,
          admit: request.admit,
          replaceRunning: request.replaceRunning,
          clearPendingPermissions: request.clearPendingPermissions,
          unarchive: request.unarchive,
          runOptions: { clientMessageId: request.messageIds[0] },
          logger,
        });
        return result;
      },
      onError: (error) => {
        throw error;
      },
    });

    const store = createSqliteAgentSubscriptionStore(database);
    const observation = createSubscriptionObservation({
      agentManager: manager,
      agentStorage: storage,
      agentProjector: new AgentProjector({
        agentManager: manager,
        providerSnapshotManager: {
          listRegisteredProviderIds: () => manager.getRegisteredProviderIds(),
          peek: () => ({ modes: [] }),
        },
      }),
      waitForResume: options.waitForResume
        ? async (agentId) => options.waitForResume!(agentId)
        : async () => {},
      messages: () => delivery,
      hosts: () => {
        throw new Error("Remote hosts not configured");
      },
      serverId: "origin",
      logger,
    });
    const subscriptions = createAgentSubscriptions({
      store,
      messages: () => delivery,
      callerIsActive: async (agentId) => !(await storage.get(agentId))?.archivedAt,
      serverId: "origin",
      logger,
      retryDelayMs: 1,
      ...observation,
      async open(...args) {
        const session = await observation.open(...args);
        if (!options.onCommandProcessed) return session;
        let command = false;
        return {
          ...session,
          async next() {
            // The serial watch asks for another event only after handling the previous one.
            if (command) options.onCommandProcessed?.();
            const event = await session.next();
            command = event.kind === "out_of_band_completed";
            return event;
          },
        };
      },
    });
    manager.setAwaitedAgents(subscriptions);
    manager.setUnreadOutputHandler(
      createUnreadOutputHandler({ agentStorage: storage, messages: () => delivery }),
    );
    await delivery.start(
      options.waitForResume ? { waitForResume: options.waitForResume } : undefined,
    );
    await subscriptions.start();

    async function createAgent(title: string, workspaceId?: string) {
      lastCreatedSession = null;
      const created = await manager.createAgent(
        { provider: "codex", cwd: home, title },
        undefined,
        { workspaceId },
      );
      const session = lastCreatedSession!;
      session.onTurnStart = (turn) => options.onTurnStart?.(created.id, turn, session) ?? null;
      sessions.set(created.id, session);
      return { id: created.id, session };
    }

    async function startWorker(callerAgentId: string, title: string, subscribe: boolean) {
      lastCreatedSession = null;
      const { snapshot } = await createAgentCommand(
        {
          agentSubscriptions: subscriptions,
          agentManager: manager,
          agentStorage: storage,
          logger,
          providerSnapshotManager: {
            async resolveCreateConfig() {
              return {};
            },
          },
        },
        {
          kind: "mcp",
          provider: "codex",
          cwd: home,
          title,
          initialPrompt: "Work",
          subscribe,
          callerAgentId,
        },
      );
      const session = lastCreatedSession!;
      sessions.set(snapshot.id, session);
      return { id: snapshot.id, session };
    }

    function stateBucket(agentId: string) {
      return deriveAgentStateBucket({
        status: manager.getAgent(agentId)!.lifecycle,
        waitingOn: manager.getAgentWaitingOn(agentId),
      });
    }

    function sendHumanPrompt(
      recipientId: string,
      text: string,
      behavior: "queue" | "steer" | "interrupt" = "queue",
    ) {
      return delivery.enqueue({
        recipientId,
        text,
        activeTurnBehavior: behavior,
      });
    }

    async function subscribeAndPrompt(
      callerId: string,
      targetId: string,
      text: string,
      behavior: "steer" | "queue" = "steer",
    ) {
      await subscriptions.subscribe({
        subscriberAgentId: callerId,
        targetAgentId: targetId,
        initialState: { kind: "active" },
      });
      return delivery.enqueue({
        recipientId: targetId,
        messageId: randomUUID(),
        text,
        source: { kind: "agent-message", agentId: callerId },
        activeTurnBehavior: behavior,
      });
    }

    async function tickTimers() {
      const due = Array.from(pendingTimers);
      pendingTimers.clear();
      for (const callback of due) callback();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    function notificationsReceived(session: ControllableSession): number {
      let count = 0;
      for (const turn of session.turns) {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed) {
          count += parsed.filter((m) => m.source?.kind === "agent-notification").length;
        }
      }
      for (const steer of session.steers) {
        const parsed = parseAgentMessages(steer);
        if (parsed) {
          count += parsed.filter((m) => m.source?.kind === "agent-notification").length;
        }
      }
      return count;
    }

    async function close() {
      await subscriptions.close();
      await delivery.close();
      for (const agent of manager.listAgents()) {
        await manager.closeAgent(agent.id);
      }
      await storage.flush();
      database.close();
    }

    return {
      manager,
      storage,
      delivery,
      store,
      observation,
      subscriptions,
      sessions,
      createAgent,
      startWorker,
      stateBucket,
      sendHumanPrompt,
      subscribeAndPrompt,
      tickTimers,
      notificationsReceived,
      close,
    };
  }

  test("suppresses human finish alert while awaiting a child (#13128) but NOT for provider background work or PR watches", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-alert-suppression-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, { canSteer: false, manualTimers: true });
    try {
      const awaitingLead = await daemon.createAgent("Lead awaiting worker", "ws-1");
      const bgRoot = await daemon.createAgent("Root with bg shell", "ws-2");
      const prRoot = await daemon.createAgent("Root with PR watch", "ws-3");

      for (const agent of [awaitingLead, bgRoot, prRoot]) {
        await daemon.sendHumanPrompt(agent.id, "Start work", "queue");
      }
      await until(
        () =>
          awaitingLead.session.turns.length === 1 &&
          bgRoot.session.turns.length === 1 &&
          prRoot.session.turns.length === 1,
      );

      const worker = await daemon.startWorker(awaitingLead.id, "Subscribed worker", true);
      await until(() => worker.session.turns.length === 1);

      // Give bgRoot a counted provider background task and prRoot a counted PR watch.
      bgRoot.session.push({
        type: "background_work",
        provider: "codex",
        items: [{ id: "dev-server", kind: "shell", description: "npm run dev" }],
      });
      daemon.manager.setDaemonBackgroundWork({
        agentId: prRoot.id,
        namespace: "change-request-watch",
        id: "pr-13335",
        kind: "change-request-watch",
        countsAsRunning: true,
        description: "PR #13335",
        startedAt: "2026-12-14T10:00:00.000Z",
        stop: async () => undefined,
      });
      await until(
        () =>
          daemon.manager.getAgentWaitingOn(bgRoot.id) === 1 &&
          daemon.manager.getAgentWaitingOn(prRoot.id) === 1,
      );

      const finishes: string[] = [];
      daemon.manager.setAgentAttentionCallback(({ agentId, reason }) => {
        if (reason === "finished") finishes.push(agentId);
      });

      awaitingLead.session.completeTurn("Delegated");
      bgRoot.session.completeTurn("Dev server started");
      prRoot.session.completeTurn("Watching PR");
      await until(
        () =>
          daemon.manager.getAgent(awaitingLead.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(bgRoot.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(prRoot.id)?.lifecycle === "idle",
      );

      // #13128: awaitingLead is suppressed while worker runs, while bgRoot & prRoot still alert!
      expect(daemon.manager.getAgentWaitingOn(awaitingLead.id)).toBe(1);
      expect(daemon.stateBucket(awaitingLead.id)).toBe("waiting");
      expect(finishes).toContain(bgRoot.id);
      expect(finishes).toContain(prRoot.id);
      expect(finishes).not.toContain(awaitingLead.id);

      // Once worker settles and awaitingLead finishes its final reply, awaitingLead alerts.
      worker.session.completeTurn("Worker done");
      await until(() => daemon.delivery.hasPending(awaitingLead.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(awaitingLead.session) === 1);
      await until(() => daemon.manager.getAgentWaitingOn(awaitingLead.id) === 0);
      awaitingLead.session.completeTurn("Final summary");
      await until(() => daemon.manager.getAgent(awaitingLead.id)?.lifecycle === "idle");
      expect(finishes).toContain(awaitingLead.id);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal durable subscriptions settle cleanly on non-steering providers without looping", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-reciprocal-queue-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Acknowledged";
        }
        return null;
      },
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");

      await daemon.sendHumanPrompt(a.id, "Start A work", "queue");
      await daemon.sendHumanPrompt(b.id, "Start B work", "queue");
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      await daemon.subscribeAndPrompt(a.id, b.id, "Check B status", "queue");
      await daemon.subscribeAndPrompt(b.id, a.id, "Check A status", "queue");
      b.session.completeTurn("B turn 1 done");
      a.session.completeTurn("A turn 1 done");
      await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);

      b.session.completeTurn("B turn 2 done");
      await until(() => daemon.delivery.hasPending(a.id));
      a.session.completeTurn("A turn 2 done");

      await until(
        () =>
          daemon.manager.getAgent(a.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(b.id)?.lifecycle === "idle" &&
          daemon.manager.getAgentWaitingOn(a.id) === 0 &&
          daemon.manager.getAgentWaitingOn(b.id) === 0,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(daemon.notificationsReceived(a.session)).toBeLessThanOrEqual(2);
      expect(daemon.notificationsReceived(b.session)).toBeLessThanOrEqual(2);
      expect(await daemon.store.list()).toHaveLength(2);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal durable subscriptions settle cleanly with #11915 default-steer finish notices", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-reciprocal-steer-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      manualTimers: true,
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");

      await daemon.sendHumanPrompt(a.id, "Task A");
      await daemon.sendHumanPrompt(b.id, "Task B");
      await daemon.tickTimers();
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      await daemon.subscribeAndPrompt(a.id, b.id, "Ask B");
      await daemon.subscribeAndPrompt(b.id, a.id, "Ask A");
      await daemon.tickTimers();
      await until(() => a.session.steers.length === 1 && b.session.steers.length === 1);

      a.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "a-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });
      b.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "b-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      b.session.completeTurn("B done");
      await until(() => daemon.delivery.hasPending(a.id));
      a.session.completeTurn("A done");
      await until(() => daemon.delivery.hasPending(b.id));
      await daemon.tickTimers();

      await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);
      a.session.completeTurn("A ack");
      b.session.completeTurn("B ack");
      await daemon.tickTimers();

      await until(
        () =>
          daemon.manager.getAgent(a.id)?.lifecycle === "idle" &&
          daemon.manager.getAgent(b.id)?.lifecycle === "idle" &&
          daemon.manager.getAgentWaitingOn(a.id) === 0 &&
          daemon.manager.getAgentWaitingOn(b.id) === 0,
      );
      expect(a.session.turns).toHaveLength(2);
      expect(b.session.turns).toHaveLength(2);
      expect(daemon.notificationsReceived(a.session)).toBe(1);
      expect(daemon.notificationsReceived(b.session)).toBe(1);
    } finally {
      await daemon.close();
    }
  });

  test("reciprocal subscriptions with active background work (#11853) do not wake each other in a loop", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-reciprocal-bg-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return ".";
        }
        return null;
      },
    });

    try {
      const a = await daemon.createAgent("Agent A");
      const b = await daemon.createAgent("Agent B");
      a.session.pendingWakeup = true;
      b.session.pendingWakeup = true;

      await daemon.sendHumanPrompt(a.id, "Start A bg");
      await daemon.sendHumanPrompt(b.id, "Start B bg");
      await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

      await daemon.subscribeAndPrompt(a.id, b.id, "Watch B");
      await daemon.subscribeAndPrompt(b.id, a.id, "Watch A");
      await until(() => a.session.steers.length === 1 && b.session.steers.length === 1);
      a.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "a-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });
      b.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "b-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      b.session.completeTurn("B waiting on bg");
      a.session.completeTurn("A waiting on bg");

      // While background work is still pending, neither side fires settled idle or loops.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(daemon.notificationsReceived(a.session)).toBe(0);
      expect(daemon.notificationsReceived(b.session)).toBe(0);

      // Once background work settles on both sides, each receives 1 settled notice and zero loop.
      a.session.pendingWakeup = false;
      a.session.startAutonomousTurn("A bg done");
      await until(() => daemon.notificationsReceived(b.session) === 1);

      b.session.pendingWakeup = false;
      b.session.startAutonomousTurn("B bg done");
      await until(() => daemon.notificationsReceived(a.session) === 1);

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(daemon.notificationsReceived(a.session)).toBe(1);
      expect(daemon.notificationsReceived(b.session)).toBe(1);
      expect(daemon.manager.getAgentWaitingOn(a.id)).toBe(0);
      expect(daemon.manager.getAgentWaitingOn(b.id)).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  test("parent and child with reciprocal subscriptions while parent waits on another child (#11589) do not loop", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-parent-child-sibling-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Noted";
        }
        return null;
      },
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const c1 = await daemon.createAgent("Child 1");
      const c2 = await daemon.createAgent("Child 2");

      await daemon.sendHumanPrompt(parent.id, "Parent work");
      await until(() => parent.session.turns.length === 1);

      await daemon.subscribeAndPrompt(parent.id, c1.id, "C1 task");
      await daemon.subscribeAndPrompt(parent.id, c2.id, "C2 long task");
      await until(() => c1.session.turns.length === 1 && c2.session.turns.length === 1);

      await daemon.subscribeAndPrompt(c1.id, parent.id, "C1 interim report");
      await until(() => parent.session.steers.length === 1);
      c1.session.push({
        type: "timeline",
        provider: "codex",
        item: {
          type: "tool_call",
          callId: "c1-tool",
          name: "Bash",
          status: "completed",
          error: null,
        },
      });

      c1.session.completeTurn("C1 finished turn 1");
      await until(() => daemon.notificationsReceived(parent.session) >= 1);
      parent.session.completeTurn("Parent waiting on C2");

      // Parent is still waiting on C2, so C1 does not get a premature settled notice or loop.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(daemon.notificationsReceived(parent.session)).toBe(1);
      expect(daemon.notificationsReceived(c1.session)).toBe(0);

      // Once C2 finishes, Parent gets C2's notice, handles it, and everyone settles without looping.
      c2.session.completeTurn("C2 done");
      await until(
        () =>
          daemon.notificationsReceived(parent.session) === 2 &&
          daemon.manager.getAgentWaitingOn(parent.id) === 0 &&
          daemon.manager.getAgentWaitingOn(c1.id) === 0,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(daemon.notificationsReceived(parent.session)).toBe(2);
      expect(daemon.notificationsReceived(c1.session)).toBeLessThanOrEqual(1);
    } finally {
      await daemon.close();
    }
  });

  test("agent compaction waits for background work without replaying the previous reply", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-compact-"));
    homes.push(home);
    let processed = false;
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
      onCommandProcessed: () => {
        processed = true;
      },
    });
    try {
      const parent = await daemon.createAgent("Parent");
      const child = await daemon.createAgent("Child");
      await daemon.subscribeAndPrompt(parent.id, child.id, "First task", "queue");
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 1);
      child.session.completeTurn("Earlier reply");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => parent.session.turns.length === 1);
      parent.session.completeTurn("Done");
      const source = { kind: "agent-message" as const, agentId: parent.id };
      const compact = prepareAgentMessage("/compact", source).prompt;
      child.session.push({
        type: "background_work",
        provider: "codex",
        items: [{ id: "task", kind: "shell", description: "build" }],
      });
      await until(() => daemon.manager.getAgentWaitingOn(child.id) === 1);
      expect(await daemon.manager.tryRunOutOfBand(child.id, compact)).toBe(true);
      await until(() => processed || daemon.delivery.hasPending(parent.id));
      expect(daemon.delivery.hasPending(parent.id)).toBe(false);
      expect(daemon.notificationsReceived(parent.session)).toBe(1);
      child.session.push({ type: "background_work", provider: "codex", items: [] });
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => parent.session.turns.length === 2);
      expect(parent.session.turns[1]!.prompt).not.toContain("Earlier reply");
      parent.session.completeTurn("Done again");
      expect(await daemon.manager.tryRunOutOfBand(child.id, compact)).toBe(true);
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => parent.session.turns.length === 3);
      expect(parent.session.turns[2]!.prompt).not.toContain("Earlier reply");
    } finally {
      await daemon.close();
    }
  });

  test("real queued prompts and #6346 background wakeups hold settled idle until final completion", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-real-work-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const child = await daemon.createAgent("Child");

      // Case 1: Child ends Turn 1 while a real human prompt is queued on it.
      await daemon.subscribeAndPrompt(parent.id, child.id, "First task", "queue");
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 1);

      await daemon.delivery.enqueue({
        recipientId: child.id,
        text: "Real human follow-up",
        activeTurnBehavior: "queue",
      });
      child.session.completeTurn("Interim reply");
      await daemon.tickTimers();

      // Parent does NOT receive a premature settled notice for Turn 1 while Turn 2 runs.
      await until(() => child.session.turns.length === 2);
      expect(daemon.notificationsReceived(parent.session)).toBe(0);

      child.session.completeTurn("Final after human prompt");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("Final after human prompt");
      parent.session.completeTurn("Parent done");

      // Case 2: Child ends Turn 3 with background work (#6346) that wakes it autonomously.
      child.session.pendingWakeup = true;
      await daemon.delivery.enqueue({
        recipientId: child.id,
        source: { kind: "agent-message", agentId: parent.id },
        text: "Start bg work",
        activeTurnBehavior: "queue",
      });
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 3);
      child.session.completeTurn("Spawned bg");
      await daemon.tickTimers();

      // Held while pendingWakeup is true.
      expect(daemon.notificationsReceived(parent.session)).toBe(1);

      child.session.pendingWakeup = false;
      child.session.startAutonomousTurn("BG complete");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(parent.session) === 2);
      expect(parent.session.turns[1]!.prompt).toContain("BG complete");
    } finally {
      await daemon.close();
    }
  });

  test("mixed batch (finish notice + real prompt in same turn) counts as real work", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-mixed-batch-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const middle = await daemon.createAgent("Middle");
      const sub = await daemon.createAgent("Sub");

      await daemon.subscribeAndPrompt(parent.id, middle.id, "Coordinate", "queue");
      await daemon.subscribeAndPrompt(middle.id, sub.id, "Subtask", "queue");
      await daemon.tickTimers();
      await until(() => middle.session.turns.length === 1 && sub.session.turns.length === 1);

      sub.session.completeTurn("Sub done");
      await until(() => daemon.delivery.hasPending(middle.id));
      await daemon.delivery.enqueue({
        recipientId: middle.id,
        text: "Real prompt batched with notice",
        activeTurnBehavior: "queue",
      });

      middle.session.completeTurn("Middle waiting on batch");
      await daemon.tickTimers();
      await until(() => middle.session.turns.length === 2);

      // Mixed batch Turn 2 MUST count as real local root work even if excluding parent/sub notifications.
      expect(daemon.observation.hasLocalRootWork(middle.id, new Set([parent.id, sub.id]))).toBe(
        true,
      );
      expect(daemon.notificationsReceived(parent.session)).toBe(0);

      middle.session.completeTurn("Middle final after mixed batch");
      await until(() => daemon.delivery.hasPending(parent.id));
      await daemon.tickTimers();
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("Middle final after mixed batch");
    } finally {
      await daemon.close();
    }
  });

  test("steering a real prompt into a running notification-only turn promotes it to real work", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-steer-upgrade-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: true,
      manualTimers: true,
    });

    try {
      const parent = await daemon.createAgent("Parent");
      const child = await daemon.createAgent("Child");

      await daemon.delivery.enqueue({
        recipientId: child.id,
        source: { kind: "agent-notification", agentId: "other", event: "finished" },
        text: "Other finished",
        activeTurnBehavior: "steer",
      });
      await daemon.tickTimers();
      await until(() => child.session.turns.length === 1);

      // Pure notification turn from "other" is excluded when checking for "other".
      expect(daemon.observation.hasLocalRootWork(child.id, new Set(["other"]))).toBe(false);

      // Steer a real prompt into the running notification-only turn.
      await daemon.delivery.enqueue({
        recipientId: child.id,
        source: { kind: "agent-message", agentId: parent.id },
        text: "Now also do real work",
        activeTurnBehavior: "steer",
      });
      await until(() => child.session.steers.length === 1);

      expect(daemon.observation.hasLocalRootWork(child.id, new Set(["other", parent.id]))).toBe(
        true,
      );

      child.session.completeTurn("Real work done");
    } finally {
      await daemon.close();
    }
  });

  const unreadNotice = { messageId: "unread-1", text: "- session 4201, exit code 0: make check" };
  const isUnreadNotice = (prompt: string) =>
    parseAgentMessages(prompt)?.[0]?.source?.kind === "unread-command-output";

  async function openWatchedWorker(onNotice: string | null, options = { manualTimers: false }) {
    const home = await mkdtemp(join(tmpdir(), "subs-unread-output-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      ...options,
      onTurnStart: (_agentId, turn) => (isUnreadNotice(turn.prompt) ? onNotice : null),
    });
    const parent = await daemon.createAgent("Parent");
    const worker = await daemon.createAgent("Worker");
    await daemon.subscribeAndPrompt(parent.id, worker.id, "Do the work", "queue");
    if (options.manualTimers) await daemon.tickTimers();
    await until(() => worker.session.turns.length === 1);
    return { daemon, parent, worker };
  }

  test("unread output: the waiting parent gets the report and the reply to the message in one notice", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      const found = deferred<UnreadOutputNotice | null>();
      worker.session.unreadOutput = found.promise;
      worker.session.completeTurn("The full report.");
      await until(() => daemon.manager.getAgent(worker.id)?.lifecycle === "idle");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(daemon.notificationsReceived(parent.session)).toBe(0);

      found.resolve(unreadNotice);
      await until(() => worker.session.turns.length === 2);
      worker.session.completeTurn("The check passed.");
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(worker.session.turns).toHaveLength(2);
      expect(parent.session.turns[0]!.prompt).toContain("The full report.\n\nThe check passed.");
      expect(await daemon.manager.getLastAssistantMessage(worker.id)).toBe(
        "The full report.\n\nThe check passed.",
      );

      const { rows } = await daemon.manager.fetchTimeline(worker.id, { limit: 0 });
      const text = unreadNotice.text;
      expect(rows.map(({ item }) => item).filter((item) => "name" in item)).toMatchObject([
        { name: "agent_message" },
        { name: "unread_command_output", detail: { type: "plain_text", text } },
      ]);

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(daemon.notificationsReceived(parent.session)).toBe(1);
    } finally {
      await daemon.close();
    }
  });

  test("unread output: the parent gets the report when the reply to the message is stopped", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      worker.session.unreadOutput = Promise.resolve(unreadNotice);
      worker.session.completeTurn("The full report.");
      await until(() => worker.session.turns.length === 2);
      await daemon.manager.cancelAgentRun(worker.id);
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("The full report.");
    } finally {
      await daemon.close();
    }
  });

  test("unread output: the parent gets the report when nothing was left unread", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      worker.session.unreadOutput = Promise.resolve(null);
      worker.session.completeTurn("The full report.");
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain("The full report.");
      expect(worker.session.turns).toHaveLength(1);
    } finally {
      await daemon.close();
    }
  });

  test("unread output: a parent waiting for commands gets one notice with every reply", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      const { session } = worker;
      session.runsCommands("first", "second");
      session.completeTurn("The full report.");
      session.announceLate({ messageId: "late-1", text: "first ended" });
      session.runsCommands("second");
      await until(() => session.turns.length === 2);
      session.completeTurn("The first passed.");
      session.announceLate({ messageId: "late-2", text: "second ended" });
      session.runsCommands();
      await until(() => session.turns.length === 3);
      expect(daemon.notificationsReceived(parent.session)).toBe(0);
      session.completeTurn("The second passed.");
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      expect(parent.session.turns[0]!.prompt).toContain(
        "The full report.\n\nThe first passed.\n\nThe second passed.",
      );
    } finally {
      await daemon.close();
    }
  });

  test.each(["prompt", "autonomous turn"])(
    "unread output: the parent gets the report when a %s takes the message back",
    async (kind) => {
      const { daemon, parent, worker } = await openWatchedWorker(null);
      try {
        const { session } = worker;
        session.unreadOutput = Promise.resolve(unreadNotice);
        session.sentNotice = unreadNotice.messageId;
        session.completeTurn("The full report.");
        await until(() => daemon.delivery.pendingMessageIds(worker.id).length === 1);
        if (kind === "prompt") void daemon.manager.runAgent(worker.id, "And then the docs");
        else session.startAutonomousTurn();
        await until(() => session.tookBack !== null);
        expect(session.tookBack).toBe(true);
        expect(daemon.notificationsReceived(parent.session)).toBe(0);
        await until(() => daemon.manager.getAgent(worker.id)?.lifecycle === "running");
        session.completeTurn("Docs done.");
        await until(() => daemon.notificationsReceived(parent.session) === 1);
        expect(parent.session.turns[0]!.prompt).toContain("The full report.\n\nDocs done.");
      } finally {
        await daemon.close();
      }
    },
  );

  test("unread output: a parent that has the report does not get it again after a late reply", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      worker.session.completeTurn("The full report.");
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      parent.session.completeTurn("Noted.");
      worker.session.announceLate({ messageId: "late-1", text: "Sub-agent finished" });
      await until(() => worker.session.turns.length === 2);
      worker.session.completeTurn("The sub-agent agrees.");
      await until(() => daemon.notificationsReceived(parent.session) === 2);
      expect(parent.session.turns[1]!.prompt).toContain("The sub-agent agrees.");
      expect(parent.session.turns[1]!.prompt).not.toContain("The full report.");
    } finally {
      await daemon.close();
    }
  });

  test("unread output: a parent told before a command was listed does not get the report again", async () => {
    const { daemon, parent, worker } = await openWatchedWorker(null);
    try {
      const { session } = worker;
      session.completeTurn("The full report.");
      await until(() => daemon.notificationsReceived(parent.session) === 1);
      parent.session.completeTurn("Noted.");
      session.runsCommands("late");
      const other = await daemon.createAgent("Other");
      await daemon.subscriptions.subscribe({
        subscriberAgentId: other.id,
        targetAgentId: worker.id,
        initialState: { kind: "active" },
      });
      session.announceLate({ messageId: "late-1", text: "late ended" });
      session.runsCommands();
      await until(() => session.turns.length === 2);
      session.completeTurn("The check passed.");
      await until(() => daemon.notificationsReceived(parent.session) === 2);
      await until(() => daemon.notificationsReceived(other.session) === 1);
      expect(parent.session.turns[1]!.prompt).toContain("The check passed.");
      expect(parent.session.turns[1]!.prompt).not.toContain("The full report.");
      expect(other.session.turns[0]!.prompt).toContain("The full report.\n\nThe check passed.");
    } finally {
      await daemon.close();
    }
  });

  test("unread output: results that arrive before the message is sent share its turn", async () => {
    const { daemon, worker } = await openWatchedWorker("Noted.", { manualTimers: true });
    try {
      worker.session.completeTurn("The full report.");
      worker.session.announceLate({ messageId: "late-1", text: "first ended" });
      await until(() => daemon.delivery.pendingMessageIds(worker.id).length === 1);
      worker.session.announceLate({ messageId: "late-2", text: "second ended" });
      await until(() => daemon.delivery.pendingMessageIds(worker.id).length === 2);
      await daemon.tickTimers();
      await until(() => worker.session.turns.length === 2);
      expect(worker.session.turns[1]!.prompt).toContain("first ended");
      expect(worker.session.turns[1]!.prompt).toContain("second ended");
    } finally {
      await daemon.close();
    }
  });

  test.each(["prompt", "autonomous turn"])(
    "unread output: a %s that starts first takes the message back",
    async (kind) => {
      const { daemon, worker } = await openWatchedWorker("Noted.", { manualTimers: true });
      try {
        const { session } = worker;
        session.completeTurn("The full report.");
        session.announceLate({ messageId: "late-1", text: "first ended" });
        session.sentNotice = "late-1";
        await until(() => daemon.delivery.pendingMessageIds(worker.id).length === 1);
        expect(daemon.delivery.hasPending(worker.id)).toBe(true);

        if (kind === "prompt") void daemon.manager.runAgent(worker.id, "And then the docs");
        else session.startAutonomousTurn();
        await until(() => session.tookBack !== null);
        expect(session.tookBack).toBe(true);
        expect(daemon.delivery.hasPending(worker.id)).toBe(false);
        session.completeTurn("Docs done.");
        await until(() => daemon.manager.getAgent(worker.id)?.lifecycle === "idle");
        await daemon.tickTimers();
        expect(session.turns.some(({ prompt }) => isUnreadNotice(prompt))).toBe(false);
      } finally {
        await daemon.close();
      }
    },
  );

  test("unread output: the message is not taken back by the turn it starts", async () => {
    const { daemon, worker } = await openWatchedWorker(null);
    try {
      worker.session.completeTurn("The full report.");
      worker.session.sentNotice = "late-1";
      worker.session.announceLate({ messageId: "late-1", text: "first ended" });
      await until(() => worker.session.tookBack !== null);
      expect(worker.session.tookBack).toBe(false);
      expect(isUnreadNotice(worker.session.turns[1]!.prompt)).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  test("unread output: the user's queued message stays as written and is sent", async () => {
    const { daemon, worker } = await openWatchedWorker("Noted.");
    try {
      await daemon.sendHumanPrompt(worker.id, "And then the docs");
      worker.session.unreadOutput = Promise.resolve(unreadNotice);
      worker.session.completeTurn("The full report.");
      await until(() => worker.session.turns.length >= 2);
      if (!isUnreadNotice(worker.session.turns[1]!.prompt))
        worker.session.completeTurn("Docs done.");
      await until(() => worker.session.turns.length === 3);
      const prompts = worker.session.turns.slice(1).map(({ prompt }) => prompt);
      expect(prompts.filter(isUnreadNotice)).toHaveLength(1);
      expect(prompts).toContain("And then the docs");
    } finally {
      await daemon.close();
    }
  });

  test.each(["archiveAgent", "closeAgent"] as const)(
    "unread output: %s during the check sends nothing",
    async (end) => {
      const { daemon, worker } = await openWatchedWorker("Noted.");
      try {
        const found = deferred<UnreadOutputNotice | null>();
        worker.session.unreadOutput = found.promise;
        worker.session.completeTurn("The full report.");
        await until(() => daemon.manager.hasPendingWakeup(worker.id));
        await daemon.manager[end](worker.id);
        found.resolve(unreadNotice);
        await until(() => !daemon.manager.hasPendingWakeup(worker.id));
        expect(daemon.delivery.hasPending(worker.id)).toBe(false);
        expect(worker.session.turns).toHaveLength(1);
      } finally {
        await daemon.close();
      }
    },
  );

  test("an agent still waiting for its restart resume has local root work", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-pending-resume-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {});

    try {
      const child = await daemon.createAgent("Child");
      daemon.manager.setPendingResumes({
        hasPending: (agentId) => agentId === child.id,
        supersedePending: () => false,
        cancelPending: () => null,
      });

      expect(daemon.observation.hasLocalRootWork(child.id)).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  test("queued finish notice does not count as local root work for its sender across SQLite daemon restart", async () => {
    const home = await mkdtemp(join(tmpdir(), "subs-sqlite-restart-"));
    homes.push(home);
    const first = await openIntegratedDaemon(home, {
      canSteer: false,
      manualTimers: true,
    });

    const a = await first.createAgent("Agent A");
    const b = await first.createAgent("Agent B");

    await first.sendHumanPrompt(a.id, "A task", "queue");
    await first.sendHumanPrompt(b.id, "B task", "queue");
    await first.tickTimers();
    await until(() => a.session.turns.length === 1 && b.session.turns.length === 1);

    await first.subscribeAndPrompt(a.id, b.id, "Ask B", "queue");
    await first.subscribeAndPrompt(b.id, a.id, "Ask A", "queue");
    a.session.completeTurn("A turn 1 done");
    b.session.completeTurn("B turn 1 done");
    await first.tickTimers();
    await until(() => a.session.turns.length === 2 && b.session.turns.length === 2);

    // B finishes Turn 2 while A runs Turn 2 -> finish notice from B queued on A in SQLite before restart.
    b.session.completeTurn("B done before restart");
    await expect
      .poll(async () => (await first.delivery.list(a.id)).items.length, { timeout: 3000 })
      .toBe(1);
    expect((await first.delivery.list(a.id)).items[0]?.source?.kind).toBe("agent-notification");
    await first.close();

    const resumed = deferred<void>();
    const second = await openIntegratedDaemon(home, {
      canSteer: false,
      waitForResume: () => resumed.promise,
      onTurnStart: (_agentId, turn) => {
        const parsed = parseAgentMessages(turn.prompt);
        if (parsed?.every((m) => m.source?.kind === "agent-notification")) {
          return "Ack after restart";
        }
        return null;
      },
    });

    try {
      // Restored queue on A holds only B's finish notice: excluded when checking root work for B.
      expect(second.delivery.hasPending(a.id)).toBe(true);
      expect(second.observation.hasLocalRootWork(a.id, new Set([b.id]))).toBe(false);

      resumed.resolve();
      await until(
        () =>
          second.manager.getAgentWaitingOn(a.id) === 0 &&
          second.manager.getAgentWaitingOn(b.id) === 0,
      );
    } finally {
      resumed.resolve();
      await second.close();
    }
  });

  test("stored_agent_updated with lastStatus error emits zero spurious turn_failed events", async () => {
    const home = await mkdtemp(join(tmpdir(), "agent-sub-stored-error-"));
    homes.push(home);
    const daemon = await openIntegratedDaemon(home, {
      canSteer: false,
      onTurnStart: () => "Recovered cleanly",
    });
    try {
      const target = await daemon.createAgent("target");
      const controller = new AbortController();
      const observation = await daemon.observation.open(
        {
          id: "sub-stored-error",
          subscriberAgentId: "observer",
          targetAgentId: target.id,
          targetServerId: null,
          boundToParent: false,
          lastNotifiedTurnId: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        controller.signal,
      );
      try {
        const initial = await observation.next();
        expect(initial.kind).toBe("outcome");

        // Close and mark the stored record errored, then mutate it via stored_agent_updated.
        await daemon.manager.closeAgent(target.id);
        const stored = await daemon.storage.get(target.id);
        if (!stored) throw new Error("expected stored record");
        await daemon.storage.upsert({
          ...stored,
          lastStatus: "error",
          lastError: "previous turn failed",
          requiresAttention: true,
          attentionReason: "error",
          attentionTimestamp: new Date().toISOString(),
        });
        await daemon.manager.clearAgentAttention(target.id);
        expect((await daemon.storage.get(target.id))?.requiresAttention).toBe(false);

        // Drive a real subsequent turn on the same observation stream; the very next
        // terminal outcome must be this turn's completion, not a spurious turn_failed
        // from the stored_agent_updated with lastStatus: "error".
        await daemon.sendHumanPrompt(target.id, "Follow-up", "queue");

        let finalOutcome;
        while (!finalOutcome) {
          const ev = await observation.next();
          if (ev.kind === "outcome") finalOutcome = ev;
        }
        expect(finalOutcome).toMatchObject({ kind: "outcome", status: "idle" });
        expect(await observation.readTurnReply(finalOutcome.turnId)).toBe("Recovered cleanly");
      } finally {
        controller.abort();
        await observation.close();
      }
    } finally {
      await daemon.close();
    }
  });
});
