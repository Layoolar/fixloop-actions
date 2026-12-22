import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReadOnlyDb } from "../src/sql/database.js";

// Runs against a real Postgres when FIXLOOP_TEST_PG_URL is set (a throwaway database: the test
// drops and recreates the "fixloop_t" schema). Skipped otherwise.
const url = process.env.FIXLOOP_TEST_PG_URL;
const d = url ? describe : describe.skip;

d("ReadOnlyDb (real Postgres)", () => {
  let db: ReadOnlyDb;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`
      DROP SCHEMA IF EXISTS fixloop_t CASCADE;
      CREATE SCHEMA fixloop_t;
      CREATE TABLE fixloop_t.users (id serial primary key, email text, password_hash text, api_token text, name text);
      CREATE TABLE fixloop_t.orders (id serial primary key, user_id int, status text);
      INSERT INTO fixloop_t.users (email, password_hash, api_token, name) VALUES
        ('ada@example.test', 'hash1', 'tok1', 'Ada'), ('bob@example.test', 'hash2', 'tok2', 'Bob'), ('cy@example.test', 'hash3', null, 'Cy');
      INSERT INTO fixloop_t.orders (user_id, status) VALUES (1, 'shipped'), (2, 'pending');
    `);
    await admin.end();
    db = new ReadOnlyDb(url!, { schemas: ["fixloop_t"], rowLimit: 2, statementTimeoutMs: 300, redactColumns: ["users.email"] });
    await db.connect();
  });
  afterAll(async () => {
    await db?.close();
  });

  it("reads through the allowed schema with redaction and a row limit", async () => {
    const out = await db.query("select id, email, password_hash, api_token, name from users order by id");
    expect(out.rowCount).toBe(2);
    expect(out.truncated).toBe(true);
    expect(out.rows[0]).toEqual({ id: 1, email: "[REDACTED]", password_hash: "[REDACTED]", api_token: "[REDACTED]", name: "Ada" });
  });

  it("describes the schema", async () => {
    const s = await db.describeSchema();
    expect(s).toContain("fixloop_t.users(id integer not null");
    expect(s).toContain("fixloop_t.orders(");
  });

  it("the transaction is read-only even if the SQL guard were bypassed", async () => {
    await expect(db.query("select nextval('fixloop_t.orders_id_seq')")).rejects.toThrow(/read-only/);
    await expect(db.query("select set_config('search_path', 'public', true)")).resolves.toBeDefined(); // only local, rolled back
  });

  it("a second statement can't be smuggled past the wrapper", async () => {
    await expect(db.query("select 1) x; delete from fixloop_t.users; select * from (select 1")).rejects.toThrow();
    const count = await db.query("select count(*)::int as n from users");
    expect(count.rows[0]).toEqual({ n: 3 });
  });

  it("enforces the statement timeout", async () => {
    await expect(db.query("select pg_sleep(2)")).rejects.toThrow(/statement timeout/);
    await expect(db.ping()).resolves.toBeUndefined();
  });
});
