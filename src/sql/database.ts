import pg from "pg";
import picomatch from "picomatch";

// Layers 2-4 of the SQL protection (Plan §8.5): every query runs inside BEGIN READ ONLY with a
// statement timeout and the allowed schemas as search_path, is row-limited, and sensitive
// columns are redacted before anything leaves this process.

const SENSITIVE_COLUMN = /(pass(word|wd)?|secret|token|api_?key|private_?key|access_?key|ssn|social_security|card_?(number|no)|cvv|cvc|iban|pin_?code|otp)/i;
const MAX_CELL_CHARS = 300;

export interface DbSettings {
  schemas: string[];
  rowLimit: number;
  statementTimeoutMs: number;
  /** "table.column", "*.column" or "table.*" */
  redactColumns: string[];
}

export interface QueryOutput {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  durationMs: number;
}

/** What the SQL tools need from a database: a direct Postgres connection or a Fixloop connector. */
export interface Database {
  connect(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<void>;
  describeSchema(): Promise<string>;
  /** Runs an already-guarded SELECT. */
  query(sql: string): Promise<QueryOutput>;
}

const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;

function cell(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `[binary ${value.length} bytes]`;
  if (typeof value === "string") return value.length > MAX_CELL_CHARS ? `${value.slice(0, MAX_CELL_CHARS)}…` : value;
  if (typeof value === "object") {
    const s = JSON.stringify(value);
    return s.length > MAX_CELL_CHARS ? `${s.slice(0, MAX_CELL_CHARS)}…` : value;
  }
  return value;
}

export class ReadOnlyDb implements Database {
  private client: pg.Client | null = null;
  private readonly redactMatchers: Array<(qualified: string) => boolean>;

  constructor(
    private readonly url: string,
    private readonly settings: DbSettings,
  ) {
    this.redactMatchers = settings.redactColumns.map((p) => picomatch(p.toLowerCase(), { dot: true }));
  }

  async connect(): Promise<void> {
    this.client = new pg.Client({ connectionString: this.url, application_name: "fixloop-agent", connectionTimeoutMillis: 10000 });
    // Don't crash the process on a dropped connection; the next query reports it.
    this.client.on("error", () => undefined);
    await this.client.connect();
  }

  async close(): Promise<void> {
    await this.client?.end().catch(() => undefined);
    this.client = null;
  }

  private async readOnly<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = this.client;
    if (!c) throw new Error("database not connected");
    await c.query("BEGIN READ ONLY");
    try {
      await c.query(`SET LOCAL statement_timeout = ${Math.floor(this.settings.statementTimeoutMs)}`);
      await c.query(`SET LOCAL search_path = ${this.settings.schemas.map(quoteIdent).join(", ")}`);
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
    }
  }

  async ping(): Promise<void> {
    await this.readOnly((c) => c.query("SELECT 1"));
  }

  /** Tables and columns in the allowed schemas, as compact text for the model. */
  async describeSchema(): Promise<string> {
    const res = await this.readOnly((c) =>
      c.query<{ table_schema: string; table_name: string; column_name: string; data_type: string; is_nullable: string }>(
        `SELECT table_schema, table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
          WHERE table_schema = ANY($1)
          ORDER BY table_schema, table_name, ordinal_position
          LIMIT 4000`,
        [this.settings.schemas],
      ),
    );
    const tables = new Map<string, string[]>();
    for (const r of res.rows) {
      const key = `${r.table_schema}.${r.table_name}`;
      const cols = tables.get(key) ?? [];
      cols.push(`${r.column_name} ${r.data_type}${r.is_nullable === "NO" ? " not null" : ""}`);
      tables.set(key, cols);
    }
    if (tables.size === 0) return "No tables are visible in the allowed schemas.";
    return [...tables.entries()].map(([t, cols]) => `${t}(${cols.join(", ")})`).join("\n");
  }

  private shouldRedact(table: string | null, column: string): boolean {
    if (SENSITIVE_COLUMN.test(column)) return true;
    const col = column.toLowerCase();
    const candidates = [`*.${col}`, table ? `${table.toLowerCase()}.${col}` : null].filter(Boolean) as string[];
    return this.redactMatchers.some((m) => candidates.some((c) => m(c)));
  }

  /** Runs an already-guarded SELECT. */
  async query(sql: string): Promise<QueryOutput> {
    const limit = this.settings.rowLimit;
    const started = Date.now();
    return this.readOnly(async (c) => {
      // Extended protocol: Postgres itself refuses more than one statement per query.
      const res = await c.query({
        text: `SELECT * FROM (${sql}\n) AS fixloop_q LIMIT ${limit + 1}`,
        rowMode: "array",
        queryMode: "extended",
      } as pg.QueryArrayConfig);
      const durationMs = Date.now() - started;
      const tableIds = [...new Set(res.fields.map((f) => f.tableID).filter((id) => id > 0))];
      const tableNames = new Map<number, string>();
      if (tableIds.length) {
        const names = await c.query<{ oid: number; relname: string }>("SELECT oid::int AS oid, relname FROM pg_class WHERE oid = ANY($1::oid[])", [tableIds]);
        for (const n of names.rows) tableNames.set(n.oid, n.relname);
      }
      const columns = res.fields.map((f) => f.name);
      const redactIdx = new Set(
        res.fields.map((f, i) => (this.shouldRedact(tableNames.get(f.tableID) ?? null, f.name) ? i : -1)).filter((i) => i >= 0),
      );
      const raw = res.rows as unknown[][];
      const truncated = raw.length > limit;
      const rows = raw.slice(0, limit).map((r) => {
        const obj: Record<string, unknown> = {};
        r.forEach((v, i) => {
          const name = columns[i] ?? `col${i}`;
          const key = name in obj ? `${name}_${i}` : name;
          obj[key] = redactIdx.has(i) && v !== null ? "[REDACTED]" : cell(v);
        });
        return obj;
      });
      return { columns, rows, rowCount: rows.length, truncated, durationMs };
    });
  }
}
