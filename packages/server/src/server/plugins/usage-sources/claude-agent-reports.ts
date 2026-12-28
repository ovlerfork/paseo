import { promises as fs } from "node:fs";
import path from "node:path";
import type { UsageWindow } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { CLAUDE_USAGE_SOURCE_ID } from "../../agent/providers/claude/rate-limit-usage.js";
import { writeJsonFileAtomic } from "../../atomic-file.js";

const ReportsSchema = z.record(
  z.string(),
  z.object({ observedAt: z.string(), windows: z.array(z.custom<UsageWindow>()) }),
);

const LoginInputSchema = z.object({
  route: z.object({ store: z.literal("claude"), path: z.string() }),
});

/**
 * Keeps the usage Claude agents last reported, by the credential file of the login they run under,
 * in a file that `plugins/claude-usage-source` reads when that login cannot be asked itself.
 */
export class ClaudeAgentReports {
  readonly sourceId = CLAUDE_USAGE_SOURCE_ID;
  private reports: z.infer<typeof ReportsSchema> | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** Replaces the report of each login that is a credential file, unless a later one is stored. */
  record(logins: readonly unknown[], observedAt: string, windows: UsageWindow[]): Promise<void> {
    const files = credentialFiles(logins);
    const write = this.queue.then(async () => {
      this.reports ??= await this.load();
      for (const file of files) {
        const stored = this.reports[file];
        if (!stored || stored.observedAt <= observedAt)
          this.reports[file] = { observedAt, windows };
      }
      if (files.length > 0) await writeJsonFileAtomic(this.file, this.reports);
      return undefined;
    });
    this.queue = write.catch(() => undefined);
    return write;
  }

  /**
   * Whether Claude Code signs in with a long-lived token instead of one of these stored logins. As
   * in the usage source, the token file is never opened.
   */
  async replaceLogin(logins: readonly unknown[]): Promise<boolean> {
    for (const file of credentialFiles(logins)) {
      const token = await fs
        .stat(path.join(path.dirname(file), ".long-lived-token"))
        .catch(() => null);
      if (token?.isFile() && token.size > 0) return true;
    }
    return false;
  }

  private async load(): Promise<z.infer<typeof ReportsSchema>> {
    try {
      return ReportsSchema.parse(JSON.parse(await fs.readFile(this.file, "utf8")));
    } catch {
      return {};
    }
  }
}

function credentialFiles(logins: readonly unknown[]): string[] {
  return logins.flatMap((login) => {
    const parsed = LoginInputSchema.safeParse(login);
    return parsed.success ? [parsed.data.route.path] : [];
  });
}
