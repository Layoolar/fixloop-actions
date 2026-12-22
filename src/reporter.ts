import * as core from "@actions/core";
import type { FixloopApi } from "./api.js";

/** Progress events: best effort, in order, never fatal, capped per run. */
export class Reporter {
  private chain: Promise<void> = Promise.resolve();
  private sent = 0;

  constructor(
    private readonly api: FixloopApi,
    private readonly taskId: string,
    private readonly attempt: number,
    private readonly max = 250,
  ) {}

  event(type: "progress" | "tool" | "warning" | "error", message: string): void {
    if (this.sent >= this.max) return;
    this.sent += 1;
    core.info(`[${type}] ${message}`);
    this.chain = this.chain.then(() =>
      this.api.postEvent(this.taskId, this.attempt, type, message).catch((err: Error) => {
        core.warning(`Could not post event: ${err.message}`);
      }),
    );
  }

  /** Human-readable one-liner for a tool call. Never includes file contents. */
  toolUse(name: string, input: Record<string, unknown>): void {
    const short = name.replace(/^mcp__fixloop__/, "");
    const detail =
      typeof input.file_path === "string"
        ? input.file_path
        : typeof input.pattern === "string"
          ? input.pattern
          : typeof input.sql === "string"
            ? input.sql.replace(/\s+/g, " ").slice(0, 200)
            : "";
    this.event("tool", detail ? `${short}: ${detail}` : short);
  }

  flush(): Promise<void> {
    return this.chain;
  }
}
