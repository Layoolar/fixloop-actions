import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import { ReadOnlyDb, type Database, type DbSettings } from "../sql/database.js";
import { checkSql } from "../sql/guard.js";

// Fixloop database connector. Runs inside the customer's network, next to a private Postgres.
// The Fixloop Action calls it over HTTPS with a token; it checks every statement again, runs it
// inside a read-only transaction with a timeout and row limit, and masks sensitive columns.
// It never writes, and the database password stays inside the customer's network.

export interface ConnectorConfig {
  databaseUrl: string;
  token: string;
  /** The most the Action may ask for: schemas, tables, rows, time. Requests can only narrow these. */
  schemas: string[];
  allowedTables: string[];
  redactColumns: string[];
  rowLimit: number;
  statementTimeoutMs: number;
  requestsPerMinute: number;
  tls?: { cert: Buffer; key: Buffer };
}

export class ConfigError extends Error {}

const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
function int(v: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

export function configFromEnv(env: NodeJS.ProcessEnv): ConnectorConfig {
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  const token = env.CONNECTOR_TOKEN?.trim() ?? "";
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL must be a postgres:// URL (use a read-only database user)");
  if (token.length < 32) throw new ConfigError("CONNECTOR_TOKEN must be at least 32 characters (e.g. openssl rand -hex 32)");
  if (Boolean(env.TLS_CERT_FILE) !== Boolean(env.TLS_KEY_FILE)) throw new ConfigError("Set both TLS_CERT_FILE and TLS_KEY_FILE, or neither");
  return {
    databaseUrl,
    token,
    schemas: list(env.SCHEMAS).length ? list(env.SCHEMAS) : ["public"],
    allowedTables: list(env.ALLOWED_TABLES),
    redactColumns: list(env.REDACT_COLUMNS),
    rowLimit: int(env.ROW_LIMIT, 200, 1, 1000, "ROW_LIMIT"),
    statementTimeoutMs: int(env.STATEMENT_TIMEOUT_MS, 10_000, 100, 60_000, "STATEMENT_TIMEOUT_MS"),
    requestsPerMinute: int(env.REQUESTS_PER_MINUTE, 120, 1, 10_000, "REQUESTS_PER_MINUTE"),
    tls: env.TLS_CERT_FILE ? { cert: readFileSync(env.TLS_CERT_FILE), key: readFileSync(env.TLS_KEY_FILE!) } : undefined,
  };
}

interface Rules {
  schemas?: unknown;
  row_limit?: unknown;
  statement_timeout_ms?: unknown;
  redact_columns?: unknown;
}

/** The request's rules inside the connector's limits. Null when no requested schema is allowed. */
export function effectiveSettings(cfg: ConnectorConfig, req: Rules): DbSettings | null {
  const asked = Array.isArray(req.schemas) ? req.schemas.filter((s): s is string => typeof s === "string") : [];
  const schemas = asked.length ? asked.filter((s) => cfg.schemas.includes(s)) : cfg.schemas;
  if (!schemas.length) return null;
  const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.min(Math.floor(v), max) : max);
  const extra = Array.isArray(req.redact_columns) ? req.redact_columns.filter((s): s is string => typeof s === "string").slice(0, 200) : [];
  return {
    schemas,
    rowLimit: num(req.row_limit, cfg.rowLimit),
    statementTimeoutMs: num(req.statement_timeout_ms, cfg.statementTimeoutMs),
    redactColumns: [...new Set([...cfg.redactColumns, ...extra])],
  };
}

const MAX_BODY = 64 * 1024;
const MAX_CONCURRENT = 4;

export function createConnector(
  cfg: ConnectorConfig,
  opts: { dbFactory?: (url: string, s: DbSettings) => Database; log?: (line: Record<string, unknown>) => void } = {},
): http.Server {
  const dbFactory = opts.dbFactory ?? ((url, s) => new ReadOnlyDb(url, s));
  const log = opts.log ?? ((line) => console.log(JSON.stringify(line)));
  const tokenHash = createHash("sha256").update(cfg.token).digest();
  let windowStart = Date.now();
  let windowCount = 0;
  let running = 0;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const authorized = (req: IncomingMessage) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) return false;
    return timingSafeEqual(createHash("sha256").update(m[1]!).digest(), tokenHash);
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<unknown>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error("too_large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new Error("bad_json"));
        }
      });
      req.on("error", reject);
    });

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true });
    if (req.method !== "POST" || !["/v1/ping", "/v1/schema", "/v1/query"].includes(path!)) return send(res, 404, { error: "Not found" });
    if (!authorized(req)) {
      log({ time: new Date().toISOString(), op: path, status: 401, ip: req.socket.remoteAddress });
      return send(res, 401, { error: "Unauthorized" });
    }
    if (Date.now() - windowStart > 60_000) {
      windowStart = Date.now();
      windowCount = 0;
    }
    if (++windowCount > cfg.requestsPerMinute) return send(res, 429, { error: "Too many requests to the connector; try again in a minute" });
    if (running >= MAX_CONCURRENT) return send(res, 429, { error: "The connector is busy; try again" });

    let body: Rules & { sql?: unknown };
    try {
      body = (await readBody(req)) as typeof body;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
    } catch (err) {
      return send(res, (err as Error).message === "too_large" ? 413 : 400, { error: (err as Error).message === "too_large" ? "Request too large" : "Body must be JSON" });
    }
    const settings = effectiveSettings(cfg, body);
    if (!settings) return send(res, 400, { error: `None of the requested schemas are allowed by this connector (allowed: ${cfg.schemas.join(", ")})` });

    let sql: string | undefined;
    if (path === "/v1/query") {
      const check = checkSql(typeof body.sql === "string" ? body.sql : "", { schemas: settings.schemas, allowedTables: cfg.allowedTables });
      if (!check.ok) {
        log({ time: new Date().toISOString(), op: path, status: 400, refused: check.reason, sql: String(body.sql ?? "").slice(0, 4000) });
        return send(res, 400, { error: `Refused by the connector: ${check.reason}` });
      }
      sql = check.sql;
    }

    running++;
    const db = dbFactory(cfg.databaseUrl, settings);
    let connected = false;
    try {
      await db.connect();
      connected = true;
      if (path === "/v1/ping") {
        await db.ping();
        send(res, 200, { ok: true });
      } else if (path === "/v1/schema") {
        send(res, 200, { text: await db.describeSchema() });
      } else {
        const out = await db.query(sql!);
        log({ time: new Date().toISOString(), op: path, status: 200, sql, rows: out.rowCount, ms: Date.now() - started });
        send(res, 200, out);
      }
    } catch (err) {
      const e = err as Error & { code?: string };
      // Query errors (bad column, timeout) go back so the agent can correct the query; connection
      // errors stay generic so host names and users don't leave the network.
      const status = connected ? 422 : 502;
      const message = connected ? e.message.slice(0, 500) : `The connector could not reach the database${e.code ? ` (${e.code})` : ""}`;
      log({ time: new Date().toISOString(), op: path, status, error: e.message.slice(0, 500), ...(sql ? { sql } : {}) });
      send(res, status, { error: message });
    } finally {
      running--;
      await db.close();
    }
  };

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: "Connector error" });
    });
  };
  return cfg.tls ? https.createServer({ cert: cfg.tls.cert, key: cfg.tls.key }, listener) : http.createServer(listener);
}
