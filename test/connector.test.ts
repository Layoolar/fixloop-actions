import type { AddressInfo } from "node:net";
import type http from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigError, configFromEnv, createConnector, effectiveSettings, type ConnectorConfig } from "../src/connector/server.js";
import { ConnectorDb, ConnectorError, isConnectorUrl, openDatabase, parseConnectorUrl } from "../src/sql/connector-client.js";
import { ReadOnlyDb, type Database, type DbSettings } from "../src/sql/database.js";

const TOKEN = "t".repeat(40);
const cfg = (over: Partial<ConnectorConfig> = {}): ConnectorConfig => ({
  databaseUrl: "postgres://ro@db.internal/app",
  token: TOKEN,
  schemas: ["public", "billing"],
  allowedTables: [],
  redactColumns: ["users.email"],
  rowLimit: 100,
  statementTimeoutMs: 5000,
  requestsPerMinute: 120,
  ...over,
});
const settings: DbSettings = { schemas: ["public"], rowLimit: 50, statementTimeoutMs: 3000, redactColumns: ["*.phone"] };

class FakeDb implements Database {
  static last: { url: string; settings: DbSettings; sql?: string; closed: boolean } | null = null;
  constructor(url: string, s: DbSettings, private readonly failConnect = false) {
    FakeDb.last = { url, settings: s, closed: false };
  }
  async connect() {
    if (this.failConnect) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432 user=ro"), { code: "ECONNREFUSED" });
  }
  async close() {
    FakeDb.last!.closed = true;
  }
  async ping() {}
  async describeSchema() {
    return "public.orders(id integer not null)";
  }
  async query(sql: string) {
    FakeDb.last!.sql = sql;
    if (sql.includes("nope")) throw new Error('column "nope" does not exist');
    return { columns: ["id"], rows: [{ id: 1 }], rowCount: 1, truncated: false, durationMs: 2 };
  }
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const urlFor = (base: string, token = TOKEN) => base.replace("http://", `http://fixloop:${token}@`);

describe("connector config", () => {
  it("needs a postgres URL and a long token; reads limits", () => {
    expect(() => configFromEnv({ CONNECTOR_TOKEN: TOKEN })).toThrow(ConfigError);
    expect(() => configFromEnv({ DATABASE_URL: "postgres://x/y", CONNECTOR_TOKEN: "short" })).toThrow("at least 32");
    expect(() => configFromEnv({ DATABASE_URL: "postgres://x/y", CONNECTOR_TOKEN: TOKEN, ROW_LIMIT: "5000" })).toThrow("ROW_LIMIT");
    expect(() => configFromEnv({ DATABASE_URL: "postgres://x/y", CONNECTOR_TOKEN: TOKEN, TLS_CERT_FILE: "/c" })).toThrow("both");
    const c = configFromEnv({ DATABASE_URL: "postgres://x/y", CONNECTOR_TOKEN: TOKEN, SCHEMAS: "public, app", ALLOWED_TABLES: "orders", ROW_LIMIT: "20" });
    expect(c).toMatchObject({ schemas: ["public", "app"], allowedTables: ["orders"], rowLimit: 20, statementTimeoutMs: 10000 });
  });

  it("requests can only narrow the connector's limits", () => {
    const c = cfg();
    expect(effectiveSettings(c, { schemas: ["public", "secret"], row_limit: 1000, statement_timeout_ms: 100, redact_columns: ["*.phone"] })).toEqual({
      schemas: ["public"],
      rowLimit: 100,
      statementTimeoutMs: 100,
      redactColumns: ["users.email", "*.phone"],
    });
    expect(effectiveSettings(c, {})).toMatchObject({ schemas: ["public", "billing"], rowLimit: 100 });
    expect(effectiveSettings(c, { schemas: ["secret"] })).toBeNull();
  });
});

describe("connector URL in the Action", () => {
  it("takes the token from the URL and wants https", () => {
    expect(parseConnectorUrl(`https://fixloop:${TOKEN}@db.example.com/fx/`)).toEqual({ base: "https://db.example.com/fx", token: TOKEN });
    expect(() => parseConnectorUrl(`http://fixloop:${TOKEN}@db.example.com`)).toThrow("https");
    expect(() => parseConnectorUrl("https://db.example.com")).toThrow("no token");
    expect(isConnectorUrl("postgres://u@h/d")).toBe(false);
    expect(openDatabase("postgres://u@h/d", settings)).toBeInstanceOf(ReadOnlyDb);
    expect(openDatabase(`https://fixloop:${TOKEN}@db.example.com`, settings)).toBeInstanceOf(ConnectorDb);
  });
});

describe("connector server and client together", () => {
  let server: http.Server;
  let base: string;
  const logs: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    server = createConnector(cfg({ allowedTables: ["orders"], requestsPerMinute: 30 }), {
      dbFactory: (url, s) => new FakeDb(url, s, url.includes("down")),
      log: (l) => logs.push(l),
    });
    base = await listen(server);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("runs a checked query with the narrowed rules and logs it", async () => {
    const db = new ConnectorDb(urlFor(base), settings);
    await db.connect();
    expect(await db.describeSchema()).toContain("public.orders");
    const out = await db.query("SELECT id FROM orders");
    expect(out).toEqual({ columns: ["id"], rows: [{ id: 1 }], rowCount: 1, truncated: false, durationMs: 2 });
    expect(FakeDb.last).toMatchObject({ sql: "SELECT id FROM orders", closed: true, settings: { schemas: ["public"], rowLimit: 50, statementTimeoutMs: 3000, redactColumns: ["users.email", "*.phone"] } });
    expect(logs.at(-1)).toMatchObject({ op: "/v1/query", status: 200, sql: "SELECT id FROM orders", rows: 1 });
  });

  it("refuses writes, other tables and a wrong token; passes query errors back", async () => {
    const db = new ConnectorDb(urlFor(base), settings);
    await expect(db.query("DELETE FROM orders")).rejects.toThrow(/Refused by the connector: only SELECT/);
    await expect(db.query("SELECT * FROM users")).rejects.toThrow(/Refused by the connector/);
    await expect(db.query("SELECT nope FROM orders")).rejects.toThrow('column "nope" does not exist');
    await expect(new ConnectorDb(urlFor(base, "x".repeat(40)), settings).ping()).rejects.toThrow("refused the token");
    await expect(new ConnectorDb(urlFor(base), { ...settings, schemas: ["secret"] }).describeSchema()).rejects.toThrow("allowed: public, billing");
    const raw = await fetch(`${base}/v1/query`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{" });
    expect(raw.status).toBe(400);
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("keeps connection errors generic", async () => {
    const down = createConnector(cfg({ databaseUrl: "postgres://ro@down.internal/app" }), { dbFactory: (url, s) => new FakeDb(url, s, true), log: () => undefined });
    const b = await listen(down);
    const err = await new ConnectorDb(urlFor(b), settings).ping().catch((e: Error) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as Error).message).toBe("The connector could not reach the database (ECONNREFUSED)");
    await new Promise<void>((r) => down.close(() => r()));
  });

  it("limits requests per minute", async () => {
    const limited = createConnector(cfg({ requestsPerMinute: 2 }), { dbFactory: (u, s) => new FakeDb(u, s), log: () => undefined });
    const b = await listen(limited);
    const db = new ConnectorDb(urlFor(b), settings);
    await db.ping();
    await db.ping();
    await expect(db.ping()).rejects.toThrow("Too many requests");
    await new Promise<void>((r) => limited.close(() => r()));
  });
});

// End to end against a real Postgres when FIXLOOP_TEST_PG_URL is set.
const pgUrl = process.env.FIXLOOP_TEST_PG_URL;
(pgUrl ? describe : describe.skip)("connector with real Postgres", () => {
  let server: http.Server;
  let base: string;
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: pgUrl });
    await admin.connect();
    await admin.query(`DROP SCHEMA IF EXISTS fixloop_c CASCADE; CREATE SCHEMA fixloop_c;
      CREATE TABLE fixloop_c.users (id int, email text, api_token text); INSERT INTO fixloop_c.users VALUES (1, 'a@example.test', 'tok'), (2, 'b@example.test', null);`);
    await admin.end();
    server = createConnector(cfg({ databaseUrl: pgUrl!, schemas: ["fixloop_c"] }), { log: () => undefined });
    base = await listen(server);
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("reads with redaction and cannot write", async () => {
    const db = new ConnectorDb(urlFor(base), { schemas: ["fixloop_c"], rowLimit: 1, statementTimeoutMs: 2000, redactColumns: [] });
    const out = await db.query("SELECT * FROM users ORDER BY id");
    expect(out.rows).toEqual([{ id: 1, email: "[REDACTED]", api_token: "[REDACTED]" }]);
    expect(out.truncated).toBe(true);
    await expect(db.query("SELECT pg_sleep(5)")).rejects.toThrow();
  });
});
