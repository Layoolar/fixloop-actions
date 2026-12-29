import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FixloopApi } from "../src/api.js";
import { PathGuard } from "../src/guards/paths.js";
import { buildInvestigatePrompt, enforceEvidence, fitToSize, runInvestigate } from "../src/modes/investigate.js";
import { investigationModelOutput } from "../src/contract.js";
import { repoConfigSchema } from "../src/repo-config.js";
import { findKnowledgeFiles } from "../src/knowledge.js";
import { Reporter } from "../src/reporter.js";
import type { ReadOnlyDb } from "../src/sql/database.js";
import { SqlToolbox } from "../src/tools/sql-tools.js";
import { fakeQuery, goodOutput, payload, success } from "./fakes.js";

let ws: string;
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "fixloop-inv-"));
  mkdirSync(join(ws, "src"));
  writeFileSync(join(ws, "src", "a.ts"), "export const status = 'shipped';\n");
});
afterAll(() => rmSync(ws, { recursive: true, force: true }));

const events: string[] = [];
const reporter = new Reporter({ postEvent: async (_t: string, _a: number, _ty: string, m: string) => void events.push(m) } as unknown as FixloopApi, "t", 1);

class FakeDb {
  queries: string[] = [];
  failConnect = false;
  async connect() {
    if (this.failConnect) throw new Error("connect ECONNREFUSED postgres://ro:topsecret@db:5432/app");
  }
  async ping() {}
  async close() {}
  async describeSchema() {
    return "public.orders(id integer, status text)";
  }
  async query(sql: string) {
    this.queries.push(sql);
    return { columns: ["status"], rows: [{ status: "shipped" }], rowCount: 1, truncated: false, durationMs: 3 };
  }
}

describe("prompt", () => {
  it("marks the conversation untrusted and can't be closed by message text", () => {
    const p = buildInvestigatePrompt(payload(), true);
    expect(p).toContain('<support_conversation untrusted="true">');
    expect(p.match(/<\/support_conversation>/g)).toHaveLength(1);
    expect(p).toContain("acme/web");
    expect(p).toContain("4000 characters");
  });

  it("keeps each message's sender and the reporter's sharing rule", async () => {
    const { taskPayloadSchema } = await import("../src/contract.js");
    const base = payload();
    const parsed = taskPayloadSchema.parse({
      ...base,
      instructions: { kind: "investigate", reporter: { trust: "client_staff", sharing: "Share only data for client Acme" } },
      conversation: { ...base.conversation!, messages: [{ direction: "inbound", text: "Where is order 1042?", sentAt: "2026-12-26T00:00:00Z", from: { name: "Tobi", ref: "7" } }] },
    });
    const p = buildInvestigatePrompt(parsed, true);
    expect(p).toContain('"name": "Tobi"');
    expect(p).toContain("Share only data for client Acme");
  });
});

describe("SqlToolbox", () => {
  it("logs accepted and rejected queries with ids; rows only when sharing is on", async () => {
    const db = new FakeDb();
    const box = new SqlToolbox(db as unknown as ReadOnlyDb, { schemas: ["public"], allowedTables: [] }, false);
    const ok = await box.sqlQuery("select status from orders where id = 1234");
    expect(ok.content[0]?.text).toMatch(/^q1: 1 row/);
    const bad = await box.sqlQuery("delete from orders");
    expect(bad.isError).toBe(true);
    expect(db.queries).toHaveLength(1);
    expect(box.log.map((q) => [q.id, q.error ?? null])).toEqual([
      ["q1", null],
      ["q2", expect.stringMatching(/rejected/)],
    ]);
    expect(box.log[0]?.rows).toBeUndefined();

    const sharing = new SqlToolbox(db as unknown as ReadOnlyDb, { schemas: ["public"], allowedTables: [] }, true);
    await sharing.sqlQuery("select status from orders");
    expect(sharing.log[0]?.rows).toEqual([{ status: "shipped" }]);
  });
});

describe("evidence", () => {
  it("keeps real evidence and demotes facts without it", () => {
    const out = investigationModelOutput.parse(goodOutput);
    const checked = enforceEvidence(out, [{ id: "q1", sql: "select 1", row_count: 1, duration_ms: 1, error: null }], ws, new PathGuard(ws));
    expect(checked.facts.map((f) => f.statement)).toEqual(["Order 1234 is shipped", "Status set in code"]);
    expect(checked.hypotheses).toEqual(["(unverified) Invented fact"]);
  });

  it("fitToSize drops shared rows first", () => {
    const big = { queries: [{ id: "q1", sql: "s", row_count: 1, duration_ms: 1, rows: [{ x: "y".repeat(5000) }] }], files_examined: ["a"] };
    const fitted = fitToSize(big, 1000);
    expect(fitted.queries[0]?.rows).toBeUndefined();
  });
});

describe("runInvestigate", () => {
  const cfg = repoConfigSchema.parse({});

  it("code-only run: validates, redacts, drops unknown repos and unverified evidence", async () => {
    const seen: { prompt?: string } = {};
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "sk-ant-test-123456" },
      databaseUrl: "",
      config: cfg,
      guard: new PathGuard(ws),
      reporter,
      queryImpl: fakeQuery([success(goodOutput)], seen),
    });
    expect(res.outcome).toBe("succeeded");
    const r = (res as { result: Record<string, unknown> }).result as {
      facts: Array<{ statement: string }>;
      draft_reply: string;
      suggested_fix_repo: string | null;
      queries: unknown[];
    };
    expect(r.facts.map((f) => f.statement)).toEqual(["Status set in code"]);
    expect(r.draft_reply).not.toContain("abcdefghijklmnop");
    expect(r.suggested_fix_repo).toBeNull();
    expect(r.queries).toEqual([]);
    expect(seen.prompt).toContain("No database is configured");
  });

  it("passes who-is-this candidates and the held reply through, redacted and capped", async () => {
    const identity = {
      candidates: [1, 2, 3, 4].map((n) => ({ customer_ref: `cus_${n}`, name: n === 1 ? "Ada Demo" : null, reason: "owns order 1234" })),
      draft_if_verified: "Hi Ada, order 1234 shipped. Key sk-ant-abcdefghijklmnop",
    };
    const run = (out: Record<string, unknown>) =>
      runInvestigate(payload(), { workspace: ws, auth: { kind: "api_key", value: "sk-ant-test-123456" }, databaseUrl: "", config: cfg, guard: new PathGuard(ws), reporter, queryImpl: fakeQuery([success(out)]) });
    const res = (await run({ ...goodOutput, identity })) as { result: { identity: { candidates: unknown[]; draft_if_verified: string } } };
    expect(res.result.identity.candidates).toHaveLength(3);
    expect(res.result.identity.draft_if_verified).toMatch(/^Hi Ada, order 1234 shipped/);
    expect(res.result.identity.draft_if_verified).not.toContain("abcdefghijklmnop");
    // Missing (older API) or empty: null.
    expect(((await run(goodOutput)) as { result: { identity: unknown } }).result.identity).toBeNull();
    expect(((await run({ ...goodOutput, identity: { candidates: [], draft_if_verified: "x" } })) as { result: { identity: unknown } }).result.identity).toBeNull();
  });

  it("invalid model output -> needs_review", async () => {
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "k" },
      databaseUrl: "",
      config: cfg,
      guard: new PathGuard(ws),
      reporter,
      queryImpl: fakeQuery([success({ status: "maybe" })]),
    });
    expect(res).toMatchObject({ outcome: "needs_review", failure: { category: "invalid_output" } });
  });

  it("agent errors map to failures", async () => {
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "k" },
      databaseUrl: "",
      config: cfg,
      guard: new PathGuard(ws),
      reporter,
      queryImpl: fakeQuery([{ type: "result", subtype: "error_max_turns", num_turns: 30, errors: [] } as unknown as SDKMessage]),
    });
    expect(res).toMatchObject({ outcome: "failed", failure: { category: "max_turns" } });
  });

  it("database connection failure -> database_error without the password", async () => {
    const db = new FakeDb();
    db.failConnect = true;
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "k" },
      databaseUrl: "postgres://ro:topsecret@db:5432/app",
      config: cfg,
      guard: new PathGuard(ws),
      reporter,
      dbFactory: () => db as unknown as ReadOnlyDb,
      queryImpl: fakeQuery([success(goodOutput)]),
    });
    expect(res).toMatchObject({ outcome: "failed", failure: { category: "database_error" } });
    expect(JSON.stringify(res)).not.toContain("topsecret");
  });
  it("each named database gets its own schemas and redaction from .fixloop.yml; the rest fall back to database", async () => {
    const seen: Array<{ url: string; rules?: { schemas: string[]; redactColumns: string[] } }> = [];
    const config = repoConfigSchema.parse({
      database: { redact_columns: ["*.email"] },
      databases: { risk: { schemas: ["scoring"], redact_columns: ["scores.reason"] } },
    });
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "k" },
      databaseUrl: "postgres://ro:a@main:5432/app",
      databases: [
        { name: "risk", url: "postgres://ro:b@risk:5432/risk" },
        { name: "accounts", url: "postgres://ro:c@acc:5432/acc" },
      ],
      config,
      guard: new PathGuard(ws),
      reporter,
      dbFactory: (url, rules) => {
        seen.push({ url, rules });
        return new FakeDb() as unknown as ReadOnlyDb;
      },
      queryImpl: fakeQuery([success(goodOutput)]),
    });
    expect(res.outcome).not.toBe("failed");
    expect(seen).toEqual([
      { url: "postgres://ro:a@main:5432/app", rules: { schemas: ["public"], redactColumns: ["*.email"] } },
      { url: "postgres://ro:b@risk:5432/risk", rules: { schemas: ["scoring"], redactColumns: ["scores.reason"] } },
      { url: "postgres://ro:c@acc:5432/acc", rules: { schemas: ["public"], redactColumns: ["*.email"] } },
    ]);
    expect(() => repoConfigSchema.parse({ databases: { "Bad-Name": {} } })).toThrow();
  });
  it("lists the repo's runbooks for the agent; protected and non-doc files are left out", () => {
    const d = mkdtempSync(join(tmpdir(), "fixloop-know-"));
    for (const [p, c] of Object.entries({ "docs/runbooks/payouts.md": "x", "docs/runbooks/script.sh": "x", "ops/notes/refunds.md": "x", ".fixloop/knowledge/faq.txt": "x", "docs/runbooks/.env.md": "x" })) {
      mkdirSync(join(d, p, ".."), { recursive: true });
      writeFileSync(join(d, p), c);
    }
    const files = findKnowledgeFiles(d, ["ops/notes", "../outside"], (p) => p.includes(".env"));
    expect(files).toEqual(["docs/runbooks/payouts.md", ".fixloop/knowledge/faq.txt", "ops/notes/refunds.md"]);
    expect(buildInvestigatePrompt(payload(), true, [], [], files)).toContain("<knowledge_files>");
    expect(repoConfigSchema.parse({ knowledge: ["ops/notes"] }).knowledge).toEqual(["ops/notes"]);
    expect(() => repoConfigSchema.parse({ knowledge: ["/etc"] })).toThrow();
    rmSync(d, { recursive: true, force: true });
  });
});
