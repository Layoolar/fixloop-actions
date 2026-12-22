// Postgres-only build: about 300 KB instead of every SQL dialect.
import sqlParser from "node-sql-parser/build/postgresql.js";

// Layer 1 of the SQL protection (Plan §8.5): only one plain SELECT (or WITH ... SELECT), only
// allowed tables, no side-effect functions. Layers 2-5 (read-only transaction, timeout, row
// limit, column redaction, read-only DB role) still apply when this one passes.

const { Parser } = sqlParser;
const parser = new Parser();
const OPT = { database: "Postgresql" } as const;

// Functions that write, sleep, read server files, change settings or run nested SQL.
const DENIED_FUNCTION = new RegExp(
  "^(" +
    [
      "pg_sleep.*",
      "set_config",
      "pg_(terminate|cancel)_backend",
      "pg_reload_conf",
      "pg_rotate_logfile",
      "pg_read_(binary_)?file",
      "pg_ls_.*",
      "pg_stat_file",
      "pg_file_.*",
      "lo_.*",
      "dblink.*",
      "pg_(try_)?advisory.*",
      "nextval",
      "setval",
      "pg_notify",
      "pg_logical_.*",
      "pg_replication_.*",
      "pg_create_.*",
      "pg_drop_.*",
      "pg_switch_wal",
      "pg_promote",
      "pg_import_system_collations",
      "(query|table|cursor|schema|database)_to_xml.*",
      "query_to_xml_and_xmlschema",
      "txid_current",
      "pg_current_xact_id",
      "pg_export_snapshot",
    ].join("|") +
    ")$",
  "i",
);

const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema", "pg_toast"]);

export interface SqlPolicy {
  schemas: string[];
  /** Empty = every table in `schemas`. Entries are "table" or "schema.table". */
  allowedTables: string[];
}

export type SqlCheck = { ok: true; sql: string } | { ok: false; reason: string };

function stripTrailingSemicolons(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "").trim();
}

function functionName(node: { name?: unknown }): string | null {
  const n = node.name as { name?: Array<{ value?: string }>; schema?: { value?: string } } | string | undefined;
  if (typeof n === "string") return n;
  const parts = n?.name?.map((p) => p.value ?? "").filter(Boolean) ?? [];
  return parts.length ? parts[parts.length - 1]! : null;
}

/** Walks the AST and yields every node with a `type`. */
function* nodes(value: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (depth > 200 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) yield* nodes(v, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.type === "string") yield obj;
  for (const v of Object.values(obj)) yield* nodes(v, depth + 1);
}

export function checkSql(input: string, policy: SqlPolicy): SqlCheck {
  if (typeof input !== "string") return { ok: false, reason: "query must be a string" };
  const sql = stripTrailingSemicolons(input);
  if (!sql) return { ok: false, reason: "empty query" };
  if (sql.length > 4000) return { ok: false, reason: "query is longer than 4000 characters" };

  let ast: unknown;
  try {
    ast = parser.astify(sql, OPT);
  } catch {
    return { ok: false, reason: "could not parse the query; only plain SELECT statements are allowed" };
  }
  const statements = Array.isArray(ast) ? ast : [ast];
  if (statements.length !== 1) return { ok: false, reason: "exactly one statement is allowed" };
  const stmt = statements[0] as Record<string, unknown>;
  if (stmt.type !== "select") return { ok: false, reason: `only SELECT is allowed, got ${String(stmt.type).toUpperCase()}` };
  if ((stmt.into as { expr?: unknown; position?: unknown } | undefined)?.expr) return { ok: false, reason: "SELECT INTO is not allowed" };

  // Every nested statement must also be a SELECT, and no denied functions anywhere.
  for (const node of nodes(stmt)) {
    if (["insert", "update", "delete", "replace", "create", "drop", "alter", "truncate", "grant", "call"].includes(String(node.type))) {
      return { ok: false, reason: `${String(node.type).toUpperCase()} is not allowed` };
    }
    if (node.type === "function" || node.type === "aggr_func") {
      const name = functionName(node);
      if (name && DENIED_FUNCTION.test(name)) return { ok: false, reason: `function ${name} is not allowed` };
    }
  }

  // Tables: CTE names are local, not real tables.
  const cteNames = new Set<string>();
  for (const w of (stmt.with as Array<{ name?: { value?: string } | string }> | null) ?? []) {
    const name = typeof w.name === "string" ? w.name : w.name?.value;
    if (name) cteNames.add(name.toLowerCase());
  }
  let tables: string[];
  try {
    tables = parser.tableList(sql, OPT);
  } catch {
    return { ok: false, reason: "could not read the tables in the query" };
  }
  const schemas = new Set(policy.schemas.map((s) => s.toLowerCase()));
  const allowed = new Set(policy.allowedTables.map((t) => t.toLowerCase()));
  for (const entry of tables) {
    const [op, schemaRaw, tableRaw] = entry.split("::");
    if (op !== "select") return { ok: false, reason: "only reading tables is allowed" };
    const table = (tableRaw ?? "").toLowerCase();
    const schema = schemaRaw && schemaRaw !== "null" ? schemaRaw.toLowerCase() : null;
    if (!schema && cteNames.has(table)) continue;
    if (schema && SYSTEM_SCHEMAS.has(schema)) return { ok: false, reason: `system schema ${schema} is not allowed; use describe_schema` };
    if (!schema && table.startsWith("pg_")) return { ok: false, reason: `system table ${table} is not allowed; use describe_schema` };
    if (schema && !schemas.has(schema)) return { ok: false, reason: `schema ${schema} is not in the allowed schemas` };
    if (allowed.size > 0) {
      const ok = schema ? allowed.has(`${schema}.${table}`) || allowed.has(table) : allowed.has(table) || [...schemas].some((s) => allowed.has(`${s}.${table}`));
      if (!ok) return { ok: false, reason: `table ${schema ? `${schema}.` : ""}${table} is not in allowed_tables` };
    }
  }
  return { ok: true, sql };
}
