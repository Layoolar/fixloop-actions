import pg from "pg";
import sodium from "libsodium-wrappers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readInputs } from "../src/inputs.js";
import { readOnlyUrl, runDbSetup, type SqlClient } from "../src/modes/db-setup.js";
import { sealForGitHub } from "../src/seal.js";
import { payload } from "./fakes.js";

const url = process.env.FIXLOOP_TEST_PG_URL;
const d = url ? describe : describe.skip;

async function keyPair() {
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  return { pub: sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL), kp };
}
async function open(sealed: string, kp: { publicKey: Uint8Array; privateKey: Uint8Array }) {
  await sodium.ready;
  return sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(sealed, sodium.base64_variants.ORIGINAL), kp.publicKey, kp.privateKey));
}
const dbPayload = (instructions: Record<string, unknown>) =>
  payload({ task: { id: "cmtask000000009", type: "db_setup", mode: "investigate", attempt: 1, baseBranch: "main" }, issue: null, conversation: null, instructions });

describe("db_setup helpers", () => {
  it("keeps the host and options, swaps the login; Supabase pooler gets role.ref", () => {
    expect(readOnlyUrl("postgresql://postgres:s3cret@db.example.com:5432/app?sslmode=require", "ro_1", "p/w")).toBe("postgresql://ro_1:p%2Fw@db.example.com:5432/app?sslmode=require");
    expect(readOnlyUrl("postgresql://postgres.abcd:x@aws-0-eu-west-1.pooler.supabase.com:6543/postgres", "ro_1", "pw")).toBe(
      "postgresql://ro_1.abcd:pw@aws-0-eu-west-1.pooler.supabase.com:6543/postgres",
    );
  });

  it("seals so only the key holder can open it", async () => {
    const { pub, kp } = await keyPair();
    const sealed = await sealForGitHub("postgres://a:b@h/db", pub);
    expect(sealed).not.toContain("postgres");
    expect(await open(sealed, kp)).toBe("postgres://a:b@h/db");
  });

  it("the owner URL is masked and refused in fix mode", () => {
    const base = { FIXLOOP_TASK_ID: "cmtask000000009", FIXLOOP_ATTEMPT: "1", FIXLOOP_API_URL: "https://api.example.com", FIXLOOP_ANTHROPIC_API_KEY: "sk-ant-test-123456" };
    expect(readInputs({ ...base, FIXLOOP_MODE: "investigate", FIXLOOP_DB_OWNER_URL: " postgres://o:p@h/db " }).dbOwnerUrl).toBe("postgres://o:p@h/db");
    expect(() => readInputs({ ...base, FIXLOOP_MODE: "fix", FIXLOOP_DB_OWNER_URL: "postgres://o:p@h/db" })).toThrow(/db-owner-url/);
  });

  it("fails clearly without an owner URL or key", async () => {
    const noUrl = await runDbSetup(dbPayload({ public_key: "x", key_id: "1" }), { ownerUrl: "" });
    expect(noUrl).toMatchObject({ outcome: "failed", failure: { category: "invalid_input" } });
    const noKey = await runDbSetup(dbPayload({}), { ownerUrl: "postgres://o:p@h/db" });
    expect(noKey).toMatchObject({ outcome: "failed", failure: { category: "invalid_input" } });
  });

  it("removes a half-made login when it can't sign in, and never prints the owner password", async () => {
    const { pub } = await keyPair();
    const sql: string[] = [];
    const owner: SqlClient = {
      query: async (q) => {
        sql.push(q);
        if (q.startsWith("SELECT current_database")) return { rows: [{ db: "app" }] };
        if (q.startsWith("SELECT nspname")) return { rows: [{ nspname: "public" }] };
        return { rows: [] };
      },
      end: async () => undefined,
    };
    let calls = 0;
    const res = await runDbSetup(dbPayload({ public_key: pub, key_id: "k1" }), {
      ownerUrl: "postgres://owner:ownerpass123@db.example.com/app",
      retryDelayMs: 0,
      connect: async () => {
        if (calls++ === 0) return owner;
        throw new Error("password authentication failed for postgres://owner:ownerpass123@db.example.com/app");
      },
    });
    expect(res.outcome).toBe("failed");
    expect(JSON.stringify(res)).not.toContain("ownerpass123");
    expect(sql.some((q) => q.startsWith("DROP ROLE"))).toBe(true);
  });
});

d("db_setup against Postgres", () => {
  const admin = new pg.Client({ connectionString: url });
  const made: string[] = [];

  beforeAll(async () => {
    await admin.connect();
    await admin.query("CREATE SCHEMA IF NOT EXISTS dbsetup_test");
    await admin.query("CREATE TABLE IF NOT EXISTS dbsetup_test.orders (id int primary key, status text)");
    await admin.query("INSERT INTO dbsetup_test.orders VALUES (1, 'paid') ON CONFLICT DO NOTHING");
    // A table with row-level security and no rules: hidden from every other login unless it may bypass them.
    await admin.query("CREATE TABLE IF NOT EXISTS dbsetup_test.accounts (id int primary key)");
    await admin.query("INSERT INTO dbsetup_test.accounts VALUES (7) ON CONFLICT DO NOTHING");
    await admin.query("ALTER TABLE dbsetup_test.accounts ENABLE ROW LEVEL SECURITY");
  });
  afterAll(async () => {
    for (const r of made) {
      await admin.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    }
    await admin.query("DROP SCHEMA IF EXISTS dbsetup_test CASCADE");
    await admin.end();
  });

  it("creates a read-only login that can read but not write, sealed for GitHub", async () => {
    const { pub, kp } = await keyPair();
    const res = await runDbSetup(dbPayload({ public_key: pub, key_id: "k1", schemas: ["dbsetup_test", "nope"] }), { ownerUrl: url!, retryDelayMs: 0 });
    expect(res.outcome).toBe("succeeded");
    const r = (res as { result: { sealed_database_url: string; key_id: string; role: string; schemas: string[]; checks: Array<{ ok: boolean }> } }).result;
    made.push(r.role);
    expect(r.key_id).toBe("k1");
    expect(r.role).toMatch(/^chattaloop_readonly_[0-9a-f]{6}$/);
    expect(r.schemas).toEqual(["dbsetup_test"]);
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(r.checks).toContainEqual(expect.objectContaining({ name: "row_security", detail: expect.stringContaining("can read their rows") }));

    const roUrl = await open(r.sealed_database_url, kp);
    expect(roUrl).toContain(r.role);
    const ro = new pg.Client({ connectionString: roUrl });
    await ro.connect();
    try {
      expect((await ro.query("SELECT status FROM dbsetup_test.orders WHERE id = 1")).rows[0]?.status).toBe("paid");
      expect((await ro.query("SELECT id FROM dbsetup_test.accounts")).rows).toEqual([{ id: 7 }]);
      await expect(ro.query("DELETE FROM dbsetup_test.accounts")).rejects.toThrow();
      await expect(ro.query("UPDATE dbsetup_test.orders SET status = 'x'")).rejects.toThrow();
      await expect(ro.query("SET default_transaction_read_only = off; UPDATE dbsetup_test.orders SET status = 'x'")).rejects.toThrow();
      // Tables created later are readable too (default privileges).
      await admin.query("CREATE TABLE dbsetup_test.later (id int)");
      await expect(ro.query("SELECT count(*) FROM dbsetup_test.later")).resolves.toBeTruthy();
    } finally {
      await ro.end();
    }
  });

  it("explains when the saved user can't create logins", async () => {
    const { pub } = await keyPair();
    // A plain login without CREATEROLE.
    const weak = `weak_${Date.now().toString(36)}`;
    await admin.query(`CREATE ROLE "${weak}" LOGIN PASSWORD 'weakpass123'`);
    made.push(weak);
    const u = new URL(url!);
    u.username = weak;
    u.password = "weakpass123";
    const res = await runDbSetup(dbPayload({ public_key: pub, key_id: "k1" }), { ownerUrl: u.toString(), retryDelayMs: 0 });
    expect(res).toMatchObject({ outcome: "failed", failure: { category: "database_error" } });
    expect((res as { failure: { summary: string } }).failure.summary).toMatch(/can't create logins/);
    expect((res as { failure: { summary: string } }).failure.summary).not.toContain("weakpass123");
  });
});
