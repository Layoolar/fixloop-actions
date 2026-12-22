import { describe, expect, it } from "vitest";
import { checkSql } from "../src/sql/guard.js";

const open = { schemas: ["public"], allowedTables: [] };

describe("SQL guard", () => {
  it.each([
    "select id, email from users where id = 1",
    "SELECT count(*) FROM public.orders;",
    "with recent as (select * from orders where created_at > now() - interval '1 day') select count(*) from recent",
    "select (select max(id) from orders) as m from users",
    "select u.id, o.status from users u join orders o on o.user_id = u.id limit 5",
    "select lower(email), coalesce(name, '') from users",
  ])("accepts %s", (sql) => {
    expect(checkSql(sql, open)).toMatchObject({ ok: true });
  });

  it.each([
    ["insert into users (id) values (1)", /SELECT/],
    ["update users set email = 'x'", /SELECT/],
    ["delete from users", /SELECT/],
    ["drop table users", /./],
    ["create table x (id int)", /./],
    ["alter table users add column x int", /./],
    ["truncate users", /./],
    ["grant all on users to public", /./],
    ["select 1; select 2", /one statement/],
    ["select 1; delete from users", /./],
    ["select pg_sleep(10)", /pg_sleep/],
    ["select set_config('search_path', 'x', false)", /set_config/],
    ["select pg_catalog.set_config('a', 'b', false)", /set_config/],
    ["select pg_read_file('/etc/passwd')", /pg_read_file/],
    ["select nextval('users_id_seq')", /nextval/],
    ["select lo_import('/etc/passwd')", /lo_import/],
    ["select dblink_exec('dbname=x', 'drop table users')", /dblink/],
    ["select query_to_xml('delete from users', true, true, '')", /query_to_xml/],
    ["select pg_terminate_backend(123)", /pg_terminate_backend/],
    ["select * from users for update", /./],
    ["select * into new_users from users", /INTO/],
    ["select * from pg_catalog.pg_authid", /system schema/],
    ["select * from information_schema.tables", /system schema/],
    ["select * from pg_shadow", /system table/],
    ["select * from secret.keys", /not in the allowed schemas/],
    ["with x as (delete from users returning *) select * from x", /./],
    ["", /empty/],
  ])("rejects %s", (sql, reason) => {
    const res = checkSql(sql, open);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(reason);
  });

  it("enforces allowed_tables but ignores CTE names", () => {
    const policy = { schemas: ["public"], allowedTables: ["orders", "public.users"] };
    expect(checkSql("select * from orders", policy).ok).toBe(true);
    expect(checkSql("select * from public.users", policy).ok).toBe(true);
    expect(checkSql("with o as (select * from orders) select * from o", policy).ok).toBe(true);
    const denied = checkSql("select * from payments", policy);
    expect(denied).toMatchObject({ ok: false });
    if (!denied.ok) expect(denied.reason).toMatch(/allowed_tables/);
  });

  it("rejects very long queries", () => {
    expect(checkSql(`select ${"1,".repeat(2500)}1`, open).ok).toBe(false);
  });
});
