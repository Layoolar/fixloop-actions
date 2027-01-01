import { randomBytes } from "node:crypto";
import pg from "pg";
import type { ResultBody, TaskPayload } from "../contract.js";
import { PRODUCT } from "../product.js";
import { addSecret, redact } from "../redact.js";
import { sealForGitHub } from "../seal.js";

// db_setup (Easy setup phase 25): the customer saved an owner database URL once, as the
// FIXLOOP_DB_OWNER_URL secret. Here, in their own runner, we create a read-only login from it,
// check it, and seal the read-only URL with the repo's public key. Only the sealed text leaves the
// runner; the product's server stores it as FIXLOOP_DATABASE_URL and deletes the owner secret.
// The owner URL and the new password are never printed.

export interface DbSetupDeps {
  ownerUrl: string;
  /** Tests: a client factory; real runs use pg. */
  connect?: (url: string) => Promise<SqlClient>;
  /** Tests: no waiting between verify tries. */
  retryDelayMs?: number;
}

export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

async function pgConnect(url: string): Promise<SqlClient> {
  const client = new pg.Client({ connectionString: url, application_name: `${PRODUCT.slug}-db-setup`, connectionTimeoutMillis: 15_000 });
  await client.connect();
  return client;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const literal = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Supabase's pooler wants "role.projectref" as the user name; other hosts take the role as is. */
export function readOnlyUrl(ownerUrl: string, role: string, password: string): string {
  const u = new URL(ownerUrl);
  const owner = decodeURIComponent(u.username);
  const dot = owner.indexOf(".");
  const pooled = /\.pooler\.supabase\.com$/i.test(u.hostname) && dot > 0;
  u.username = encodeURIComponent(pooled ? `${role}.${owner.slice(dot + 1)}` : role);
  u.password = encodeURIComponent(password);
  return u.toString();
}

export function newRoleName(): string {
  return `${PRODUCT.dbRole}_${randomBytes(3).toString("hex")}`;
}

function failed(attempt: number, summary: string, checks: Check[]): ResultBody {
  return { attempt, outcome: "failed", failure: { category: "database_error", summary: redact(`${summary} ${checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.detail}`).join(" ")}`).slice(0, 1500) } };
}

export async function runDbSetup(payload: TaskPayload, deps: DbSetupDeps): Promise<ResultBody> {
  const attempt = payload.task.attempt;
  const checks: Check[] = [];
  const ins = payload.instructions as { public_key?: unknown; key_id?: unknown; schemas?: unknown };
  if (typeof ins.public_key !== "string" || typeof ins.key_id !== "string") {
    return { attempt, outcome: "failed", failure: { category: "invalid_input", summary: "The task has no repository key to seal the new database URL with." } };
  }
  const schemas = (Array.isArray(ins.schemas) ? ins.schemas : ["public"]).filter((s): s is string => typeof s === "string" && SCHEMA_NAME.test(s)).slice(0, 20);
  if (!schemas.length) schemas.push("public");
  if (!deps.ownerUrl) {
    return { attempt, outcome: "failed", failure: { category: "invalid_input", summary: "The FIXLOOP_DB_OWNER_URL secret is empty, or the helper file doesn't pass it yet (db-owner-url). Save the owner URL again, or update the helper file." } };
  }
  try {
    new URL(deps.ownerUrl);
  } catch {
    return { attempt, outcome: "failed", failure: { category: "invalid_input", summary: "The saved database URL is not a valid postgres:// URL." } };
  }

  const connect = deps.connect ?? pgConnect;
  const role = newRoleName();
  const password = randomBytes(24).toString("base64url");
  addSecret(password);

  let owner: SqlClient;
  try {
    owner = await connect(deps.ownerUrl);
  } catch (err) {
    checks.push({ name: "owner_connect", ok: false, detail: `Could not connect with the saved URL: ${redact((err as Error).message).slice(0, 300)}` });
    return failed(attempt, "Could not reach the database.", checks);
  }
  checks.push({ name: "owner_connect", ok: true, detail: "Connected with the saved URL" });

  let created = false;
  try {
    const db = String((await owner.query("SELECT current_database() AS db")).rows[0]?.db ?? "");
    const present = (await owner.query("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)", [schemas])).rows.map((r) => String(r.nspname));
    if (!present.length) throw new Error(`None of the schemas (${schemas.join(", ")}) exist in ${db}`);

    await owner.query(`CREATE ROLE ${ident(role)} LOGIN PASSWORD ${literal(password)} CONNECTION LIMIT 5`);
    created = true;
    await owner.query(`GRANT CONNECT ON DATABASE ${ident(db)} TO ${ident(role)}`);
    for (const s of present) {
      await owner.query(`GRANT USAGE ON SCHEMA ${ident(s)} TO ${ident(role)}`);
      await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${ident(s)} TO ${ident(role)}`);
      await owner.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${ident(s)} GRANT SELECT ON TABLES TO ${ident(role)}`);
    }
    await owner.query(`ALTER ROLE ${ident(role)} SET default_transaction_read_only = on`);
    await owner.query(`ALTER ROLE ${ident(role)} SET statement_timeout = '30s'`);
    checks.push({ name: "role", ok: true, detail: `Created the read-only login ${role} (SELECT only, on ${present.join(", ")})` });

    // Row-level security (Supabase uses it a lot) hides rows from any login without a matching
    // rule. The login stays read-only either way; BYPASSRLS only lets it see the rows the owner
    // can see. Owners that may not grant it (most hosted databases except Supabase) get a note.
    const rls = Number((await owner.query("SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity AND n.nspname = ANY($1)", [present])).rows[0]?.n ?? 0);
    if (rls > 0) {
      let bypass = true;
      try {
        await owner.query(`ALTER ROLE ${ident(role)} BYPASSRLS`);
      } catch {
        bypass = false;
      }
      checks.push(
        bypass
          ? { name: "row_security", ok: true, detail: `${rls} table(s) use row-level security; the new login can read their rows (still read-only)` }
          : { name: "row_security", ok: true, detail: `${rls} table(s) use row-level security and may look empty to the new login. Add a read rule for ${role} on those tables (see the docs).` },
      );
    }

    // Poolers (Supabase) can take a moment to see a new login.
    const url = readOnlyUrl(deps.ownerUrl, role, password);
    addSecret(url);
    let verifyError = "";
    for (let i = 0; i < 4; i++) {
      if (i) await new Promise((r) => setTimeout(r, deps.retryDelayMs ?? 3000));
      let ro: SqlClient | null = null;
      try {
        ro = await connect(url);
        const mode = String((await ro.query("SHOW default_transaction_read_only")).rows[0]?.default_transaction_read_only ?? "");
        if (mode !== "on") throw new Error("the new login is not read-only");
        const n = Number((await ro.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = ANY($1)", [present])).rows[0]?.n ?? 0);
        checks.push({ name: "verify", ok: true, detail: `Signed in with the new login: read-only, ${n} table(s) visible` });
        verifyError = "";
        break;
      } catch (err) {
        verifyError = redact((err as Error).message).slice(0, 300);
      } finally {
        await ro?.end().catch(() => undefined);
      }
    }
    if (verifyError) throw new Error(`The new login could not sign in: ${verifyError}`);

    const sealed = await sealForGitHub(url, ins.public_key);
    checks.push({ name: "sealed", ok: true, detail: "Sealed the read-only URL for GitHub" });
    return { attempt, outcome: "succeeded", result: { sealed_database_url: sealed, key_id: ins.key_id, role, schemas: present, checks } };
  } catch (err) {
    checks.push({ name: "setup", ok: false, detail: redact((err as Error).message).slice(0, 400) });
    if (created) {
      // Leave nothing behind: a half-made login is removed.
      try {
        await owner.query(`DROP OWNED BY ${ident(role)}`);
        await owner.query(`DROP ROLE ${ident(role)}`);
        checks.push({ name: "cleanup", ok: true, detail: "Removed the half-made login" });
      } catch {
        checks.push({ name: "cleanup", ok: false, detail: `Could not remove ${role}; drop it by hand` });
      }
    }
    const msg = (err as Error).message;
    const hint = /permission denied to create role|must have createrole/i.test(msg)
      ? "The saved URL's user can't create logins. Use the database owner URL (on Supabase: the postgres user)."
      : "Could not create the read-only login.";
    return failed(attempt, hint, checks);
  } finally {
    await owner.end().catch(() => undefined);
  }
}
