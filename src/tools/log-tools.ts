import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { LogQueryRecord } from "../contract.js";
import { redact } from "../redact.js";
import type { LogSource, LogSourceName } from "../logs/sources.js";

export const LOG_SERVER_NAME = "fixloop_logs";
const MAX_CALLS = 20;
const MAX_LIMIT = 50;

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

/**
 * Read-only log and error search. Every call is logged here; the log (not what the model says)
 * is what "log" evidence refs are checked against.
 */
export class LogToolbox {
  readonly log: LogQueryRecord[] = [];

  constructor(
    private readonly sources: LogSource[],
    private readonly maxMinutes: number,
  ) {}

  get names(): LogSourceName[] {
    return this.sources.map((s) => s.name);
  }

  get toolNames(): string[] {
    return [`mcp__${LOG_SERVER_NAME}__search_logs`, ...(this.sources.some((s) => s.details) ? [`mcp__${LOG_SERVER_NAME}__get_error_details`] : [])];
  }

  /** For the prompt. */
  describe(): string {
    return this.sources.map((s) => `- ${s.describe()}`).join("\n");
  }

  private next(): string | null {
    return this.log.length >= MAX_CALLS ? null : `l${this.log.length + 1}`;
  }

  async search(source: string, query: string, minutes = 60, limit = 20): Promise<ReturnType<typeof text>> {
    const id = this.next();
    if (!id) return text(`Log search limit reached (${MAX_CALLS}). Conclude with the evidence you have.`, true);
    const src = this.sources.find((s) => s.name === source);
    if (!src) return text(`Unknown source "${String(source).slice(0, 30)}". Available: ${this.names.join(", ")}`, true);
    const q = { query: String(query ?? "").slice(0, 1000), minutes: Math.max(1, Math.min(Math.floor(minutes), this.maxMinutes)), limit: Math.max(1, Math.min(Math.floor(limit), MAX_LIMIT)) };
    const started = Date.now();
    try {
      const entries = await src.search(q);
      this.log.push({ id, source: src.name, query: q.query, count: entries.length, duration_ms: Date.now() - started, error: null });
      const body = redact(JSON.stringify(entries));
      return text(`${id}: ${entries.length} result(s) from ${src.name}, last ${q.minutes} min. Cite this as evidence {"type":"log","ref":"${id}"}.\n${body}`);
    } catch (err) {
      const message = redact((err as Error).message).slice(0, 500);
      this.log.push({ id, source: src.name, query: q.query, count: 0, duration_ms: Date.now() - started, error: message });
      return text(`${id} failed: ${message}`, true);
    }
  }

  async details(id: string): Promise<ReturnType<typeof text>> {
    const ref = this.next();
    if (!ref) return text(`Log search limit reached (${MAX_CALLS}).`, true);
    const src = this.sources.find((s) => s.details);
    if (!src?.details) return text("No error tracker is configured", true);
    const started = Date.now();
    try {
      const out = await src.details(String(id).slice(0, 30));
      this.log.push({ id: ref, source: src.name, query: `details ${String(id).slice(0, 30)}`, count: 1, duration_ms: Date.now() - started, error: null });
      return text(`${ref}: ${redact(out).slice(0, 6000)}\nCite this as evidence {"type":"log","ref":"${ref}"}.`);
    } catch (err) {
      const message = redact((err as Error).message).slice(0, 500);
      this.log.push({ id: ref, source: src.name, query: `details ${String(id).slice(0, 30)}`, count: 0, duration_ms: Date.now() - started, error: message });
      return text(`${ref} failed: ${message}`, true);
    }
  }

  server() {
    const names = this.names as [LogSourceName, ...LogSourceName[]];
    const tools = [
      tool(
        "search_logs",
        `Search the team's logs and error tracker (read-only). Sources:\n${this.describe()}`,
        {
          source: z.enum(names).describe("Which source"),
          query: z.string().describe("The search, in that source's own syntax"),
          minutes: z.number().int().min(1).max(this.maxMinutes).optional().describe(`How far back (default 60, max ${this.maxMinutes})`),
          limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe("Most results to return (default 20)"),
        },
        async (args) => this.search(args.source, args.query, args.minutes, args.limit),
        { annotations: { readOnlyHint: true } },
      ),
    ];
    if (this.sources.some((s) => s.details)) {
      tools.push(
        tool("get_error_details", "The latest event of an error tracker issue, with its stack trace (pass the numeric id from search_logs).", { issue_id: z.string() }, async (args) => this.details(args.issue_id), {
          annotations: { readOnlyHint: true },
        }) as unknown as (typeof tools)[number],
      );
    }
    return createSdkMcpServer({ name: LOG_SERVER_NAME, version: "1.0.0", alwaysLoad: true, tools });
  }
}
