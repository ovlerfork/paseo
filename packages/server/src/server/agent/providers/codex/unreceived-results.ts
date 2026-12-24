interface Turn {
  id: string;
  compacting: boolean;
}

interface UnreceivedResult {
  threadId: string;
  /** Set for a command's output. */
  commandId?: string;
  /**
   * Turns that were running when the result arrived and have not yet shown that they sent a
   * later model request, with the number of usage events still needed to show it.
   */
  missedBy: Map<Turn, number>;
}

// Codex sends a usage event after its model request ends, so the first one after a result
// can belong to a request that was already under way when the result arrived.
const USAGE_EVENTS_TO_PROVE_A_LATER_REQUEST = 2;

/**
 * Results that exist only in the Codex process until the agent receives them: the output of a
 * command that ended after its turn, and a sub-agent's reply. Codex adds a reply to its
 * parent's next model request, if the running turn still makes one. It does not report when a
 * result is received, so a later request of that turn or a later completed turn counts.
 */
export class CodexUnreceivedResults {
  private readonly turns = new Map<string, Turn>();
  private readonly results = new Set<UnreceivedResult>();
  private readonly stoppedCommands = new Set<string>();

  hasAny(): boolean {
    return this.results.size > 0;
  }

  clear(): void {
    this.turns.clear();
    this.results.clear();
    this.stoppedCommands.clear();
  }

  turnStarted(threadId: string, turnId: string): void {
    this.turns.set(threadId, { id: turnId, compacting: false });
  }

  /**
   * Only requests of the running turn count: on resume Codex replays a usage event of an earlier
   * turn, and a compaction sends usage events of its own.
   */
  usageReported(threadId: string, turnId: string | null): void {
    const turn = this.turns.get(threadId);
    if (!turn || turn.id !== turnId || turn.compacting) return;
    for (const result of this.results) {
      const needed = result.missedBy.get(turn);
      if (needed === undefined) continue;
      if (needed > 1) {
        result.missedBy.set(turn, needed - 1);
        continue;
      }
      result.missedBy.delete(turn);
      if (result.threadId === threadId) this.results.delete(result);
    }
  }

  compactionStarted(threadId: string): void {
    const turn = this.turns.get(threadId);
    if (turn) turn.compacting = true;
  }

  /** The first model request after a compaction can leave replies out, so the count restarts. */
  compactionCompleted(threadId: string): void {
    const turn = this.turns.get(threadId);
    if (!turn) return;
    turn.compacting = false;
    for (const { missedBy } of this.results) {
      if (missedBy.has(turn)) missedBy.set(turn, USAGE_EVENTS_TO_PROVE_A_LATER_REQUEST);
    }
  }

  /** A completed root turn receives every thread's results, a sub-agent's turn only its own. */
  turnEnded(params: { threadId: string; isRoot: boolean; completed: boolean }): void {
    const turn = this.turns.get(params.threadId);
    this.turns.delete(params.threadId);
    if (!params.completed) return;
    for (const result of this.results) {
      if (!params.isRoot && result.threadId !== params.threadId) continue;
      if (turn && result.missedBy.has(turn)) continue;
      this.results.delete(result);
    }
  }

  /**
   * Nobody waits for the output of a command that Paseo or the user stopped. Call it once Codex
   * confirms the stop; the command's end can be reported before or after that.
   */
  commandStopped(commandId: string): void {
    for (const result of this.results) {
      if (result.commandId !== commandId) continue;
      this.results.delete(result);
      return;
    }
    this.stoppedCommands.add(commandId);
  }

  commandEnded(threadId: string, commandId: string): void {
    if (this.stoppedCommands.delete(commandId) || this.turns.has(threadId)) return;
    this.add({ threadId, commandId });
  }

  replyArrived(parentThreadId: string): void {
    this.add({ threadId: parentThreadId });
  }

  private add(result: Omit<UnreceivedResult, "missedBy">): void {
    const missedBy = new Map<Turn, number>();
    for (const turn of this.turns.values()) {
      missedBy.set(turn, USAGE_EVENTS_TO_PROVE_A_LATER_REQUEST);
    }
    this.results.add({ ...result, missedBy });
  }
}
