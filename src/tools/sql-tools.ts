import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { QueryRecord } from "../contract.js";
import { redact } from "../redact.js";
import type { ReadOnlyDb } from "../sql/database.js";
import { checkSql, type SqlPolicy } from "../sql/guard.js";

export const SQL_SERVER_NAME = "fixloop";
export const SQL_TOOL_NAMES = [`mcp__${SQL_SERVER_NAME}__describe_schema`, `mcp__${SQL_SERVER_NAME}__sql_query`];
const MAX_QUERIES = 30;

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

/**
 * The only database access the agent has. Every call is logged here; this log (not anything the
 * model says) becomes the `queries` evidence in the result.
 */
export class SqlToolbox {
  readonly log: QueryRecord[] = [];

  constructor(
    private readonly db: ReadOnlyDb,
    private readonly policy: SqlPolicy,
    private readonly shareRows: boolean,
  ) {}

  async describeSchema(): Promise<ReturnType<typeof text>> {
    try {
      return text(await this.db.describeSchema());
    } catch (err) {
      return text(`describe_schema failed: ${redact((err as Error).message)}`, true);
    }
  }

  async sqlQuery(sql: string): Promise<ReturnType<typeof text>> {
    if (this.log.length >= MAX_QUERIES) return text(`Query limit reached (${MAX_QUERIES}). Conclude with the evidence you have.`, true);
    const id = `q${this.log.length + 1}`;
    const check = checkSql(sql, this.policy);
    if (!check.ok) {
      this.log.push({ id, sql: String(sql).slice(0, 4000), row_count: 0, duration_ms: 0, error: `rejected: ${check.reason}` });
      return text(`${id} rejected: ${check.reason}`, true);
    }
    try {
      const out = await this.db.query(check.sql);
      this.log.push({
        id,
        sql: check.sql,
        row_count: out.rowCount,
        duration_ms: out.durationMs,
        error: null,
        ...(this.shareRows ? { rows: out.rows.map((r) => JSON.parse(redact(JSON.stringify(r))) as Record<string, unknown>) } : {}),
      });
      const body = JSON.stringify(out.rows);
      return text(
        `${id}: ${out.rowCount} row(s)${out.truncated ? " (more rows exist; refine the query)" : ""}. Cite this as evidence ref "${id}".\n${body}`,
      );
    } catch (err) {
      const message = redact((err as Error).message).slice(0, 500);
      this.log.push({ id, sql: check.sql, row_count: 0, duration_ms: 0, error: message });
      return text(`${id} failed: ${message}`, true);
    }
  }

  server() {
    return createSdkMcpServer({
      name: SQL_SERVER_NAME,
      version: "1.0.0",
      alwaysLoad: true,
      tools: [
        tool("describe_schema", "List the tables and columns you may query (allowed schemas only).", {}, async () => this.describeSchema(), {
          annotations: { readOnlyHint: true },
        }),
        tool(
          "sql_query",
          "Run ONE read-only SELECT (or WITH ... SELECT) against the customer's database. Results are row-limited and sensitive columns are redacted. Select only the columns you need.",
          { sql: z.string().describe("A single SELECT statement") },
          async (args) => this.sqlQuery(args.sql),
          { annotations: { readOnlyHint: true } },
        ),
      ],
    });
  }
}
