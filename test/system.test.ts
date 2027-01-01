import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FixloopApi } from "../src/api.js";
import { changedFiles, scanDiffForSecrets, uniqueBranch } from "../src/git-ops.js";
import { PathGuard } from "../src/guards/paths.js";
import { parseDatabases } from "../src/inputs.js";
import { runFix, type FixDeps } from "../src/modes/fix.js";
import { buildInvestigatePrompt } from "../src/modes/investigate.js";
import { BUILTIN_PROTECTED_PATHS, repoConfigSchema } from "../src/repo-config.js";
import { Reporter } from "../src/reporter.js";
import type { ReadOnlyDb } from "../src/sql/database.js";
import { checkoutPaths, checkoutSystem, contractFiles, systemProtectedPaths } from "../src/system.js";
import type { TestRunner } from "../src/tools/test-tool.js";
import { SqlToolbox } from "../src/tools/sql-tools.js";
import { fakeQuery, payload, success } from "./fakes.js";

const SYSTEM = {
  name: "Shop",
  description: null,
  hub: true,
  repositories: [
    { full_name: "acme/web", description: "widget", default_branch: "main" },
    { full_name: "other/web", description: null, default_branch: "develop" },
    { full_name: "acme/risk", description: null, default_branch: "main" },
  ],
  service_map: { edges: [{ from: "web", to: "api", via: "API_URL" }] },
  databases: [{ name: "accounts", description: "users" }, { name: "risk", description: null }],
};

describe("inputs", () => {
  it("reads name=url lines and skips empty ones (unset secrets)", () => {
    expect(parseDatabases("accounts=postgres://a\nrisk=\n  bad name=x\nrisk=postgres://r\naccounts=postgres://dupe")).toEqual([
      { name: "accounts", url: "postgres://a" },
      { name: "risk", url: "postgres://r" },
    ]);
  });
});

describe("hub checkout", () => {
  let ws: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "fixloop-hub-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws });
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it("clones each repo with the token in a one-command header only, and keeps .fixloop/ out of the main repo", async () => {
    expect([...checkoutPaths(SYSTEM.repositories).values()]).toEqual([".fixloop/system/acme-web", ".fixloop/system/other-web", ".fixloop/system/risk"]);
    const calls: string[][] = [];
    const fakeGit = async (_cwd: string, args: string[]) => {
      calls.push(args);
      if (args.includes("https://github.com/acme/risk.git")) throw new Error("git clone failed: Repository not found");
      return "";
    };
    const out = await checkoutSystem(ws, "ghs_hubtoken123", SYSTEM, fakeGit);
    expect(out.cloned.map((c) => c.fullName)).toEqual(["acme/web", "other/web"]);
    expect(out.failed).toEqual([{ fullName: "acme/risk", error: expect.stringContaining("not found") }]);
    for (const args of calls) {
      expect(args.join(" ")).not.toContain("ghs_hubtoken123");
      expect(args.find((a) => a.startsWith("https://"))).not.toContain("@");
    }
    expect(calls[1]).toEqual(expect.arrayContaining(["--branch", "develop", "--depth", "1"]));
    expect(readFileSync(join(ws, ".git", "info", "exclude"), "utf8")).toContain(".fixloop/");
    // No token or no hub: nothing cloned.
    expect((await checkoutSystem(ws, "", SYSTEM, fakeGit)).cloned).toEqual([]);
    expect((await checkoutSystem(ws, "t", { ...SYSTEM, hub: false }, fakeGit)).cloned).toEqual([]);
  });

  it("flags shared contract files (API shapes) for extra review", () => {
    expect(
      contractFiles(["src/api.js", "openapi.yaml", "acme/web:proto/orders.proto", "schema/user.schema.json", "packages/contracts/order.ts", "docs/api.md", "src/graph/schema.graphql"]),
    ).toEqual(["openapi.yaml", "acme/web:proto/orders.proto", "schema/user.schema.json", "packages/contracts/order.ts", "src/graph/schema.graphql"]);
  });

  it("protects CI and secrets inside the system repos too", () => {
    const guard = new PathGuard(ws, { writeProtected: [...BUILTIN_PROTECTED_PATHS, ...systemProtectedPaths()] });
    expect(guard.check(".fixloop/system/web/.github/workflows/ci.yml", "write")).toMatchObject({ ok: false });
    expect(guard.check(".fixloop/system/web/.fixloop.yml", "write")).toMatchObject({ ok: false });
    expect(guard.check(".fixloop/system/web/.git/config", "read")).toMatchObject({ ok: false });
    expect(guard.check(".fixloop/system/web/src/app.ts", "write")).toMatchObject({ ok: true });
  });
});

describe("prompt and databases", () => {
  it("tells the agent where the system's repos are and which databases it can use", () => {
    const p = buildInvestigatePrompt(payload({ system: SYSTEM }), true, [{ fullName: "acme/web", defaultBranch: "main", path: ".fixloop/system/acme-web" }], ["accounts", "risk"]);
    expect(p).toContain('"checked_out_at": ".fixloop/system/acme-web"');
    expect(p).toContain('"checked_out_at": null');
    expect(p).toContain('pass "database"');
    expect(p).toContain('"via": "API_URL"');
  });

  it("several databases: the agent must say which; every query is logged with its database", async () => {
    const fakeDb = (rows: object[]) =>
      ({ query: async () => ({ rows, rowCount: rows.length, durationMs: 1, truncated: false }), describeSchema: async () => "t(id)" }) as unknown as ReadOnlyDb;
    const policy = { schemas: ["public"], allowedTables: [] };
    const box = new SqlToolbox(
      [
        { name: "accounts", db: fakeDb([{ id: 1 }]), policy },
        { name: "risk", db: fakeDb([{ score: 9 }]), policy },
      ],
      null,
      false,
    );
    expect((await box.sqlQuery("select 1")).isError).toBe(true);
    expect((await box.sqlQuery("select 1", "nope")).content[0]!.text).toContain("Available: accounts, risk");
    const ok = await box.sqlQuery("select score from scores", "risk");
    expect(ok.content[0]!.text).toContain('"score":9');
    expect(box.log).toEqual([expect.objectContaining({ id: "q1", database: "risk", row_count: 1 })]);
    // One database: no name needed, nothing extra in the log.
    const single = new SqlToolbox(fakeDb([{ id: 1 }]), policy, false);
    await single.sqlQuery("select id from t");
    expect(single.log[0]).not.toHaveProperty("database");
  });
});

describe("cross-repo fix", () => {
  let ws: string;
  const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "ignore" });
  function repo(dir: string, file: string, content: string) {
    mkdirSync(dir, { recursive: true });
    g(dir, "init", "-q", "-b", "main");
    g(dir, "config", "user.email", "t@example.test");
    g(dir, "config", "user.name", "t");
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), content);
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "init");
  }
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "fixloop-xfix-"));
    repo(ws, "src/api.js", "export const total = (a) => a;\n");
    writeFileSync(join(ws, ".git", "info", "exclude"), ".fixloop/\n");
    repo(join(ws, ".fixloop/system/web"), "src/cart.js", "export const show = (t) => t;\n");
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  const reporter = new Reporter({ postEvent: async () => undefined } as unknown as FixloopApi, "t", 1);
  const fixPayload = () =>
    payload({
      task: { id: "cmtaskfix0000002", type: "fix", mode: "fix", attempt: 1, baseBranch: "main" },
      system: { ...SYSTEM, repositories: [SYSTEM.repositories[0]!] },
      limits: { maxTurns: 60, timeoutMs: 30 * 60_000, draftReplyChars: 4000, resultBytes: 65536, eventChars: 2000 },
    });
  const agent = (files: Record<string, string>, mergeOrder: string[] | null) =>
    fakeQuery([
      { type: "assistant", message: { content: [] } } as unknown as SDKMessage,
      (() => {
        for (const [p, c] of Object.entries(files)) {
          mkdirSync(join(ws, p, ".."), { recursive: true });
          writeFileSync(join(ws, p), c);
        }
        return success({ summary: "Round totals", changed_because: "Off by a cent", risks: [], confident: true, merge_order: mergeOrder });
      })(),
    ]);

  function deps(over: Partial<FixDeps> = {}) {
    const pushes: Array<{ repo: string; token: string; cwd: string }> = [];
    const prs: Array<{ repo: string; token: string; base: string; body: string }> = [];
    let n = 40;
    const d: FixDeps = {
      workspace: ws,
      auth: { kind: "api_key", value: "k" },
      githubToken: "ghs_repo_token",
      hubToken: "ghs_hub_token",
      checkouts: [{ fullName: "acme/web", defaultBranch: "main", path: ".fixloop/system/web" }],
      config: repoConfigSchema.parse({ test: "npm test" }),
      guard: new PathGuard(ws, { writeProtected: [...BUILTIN_PROTECTED_PATHS, ...systemProtectedPaths()] }),
      reporter,
      restoreHidden: async () => undefined,
      testRunner: { run: async () => ({ status: "passed", command: "npm test", output_excerpt: "ok" }), server: () => ({ type: "sdk", name: "x", instance: {} }) } as unknown as TestRunner,
      branchExists: async () => false,
      git: {
        changedFiles,
        scanDiffForSecrets,
        uniqueBranch,
        commitAndPush: async (cwd, token, r) => void pushes.push({ repo: r, token, cwd }),
        createPullRequest: async (token, r, pr) => {
          prs.push({ repo: r, token, base: pr.base, body: pr.body });
          n += 1;
          return { number: n, url: `https://github.com/${r}/pull/${n}` };
        },
      },
      ...over,
    };
    return { d, pushes, prs };
  }

  it("opens one PR per changed repo, in the agent's merge order, the other repo with the hub token", async () => {
    const { d, pushes, prs } = deps({
      queryImpl: agent({ "src/api.js": "export const total = (a) => Math.round(a);\n", ".fixloop/system/web/src/cart.js": "export const show = (t) => t.toFixed(2);\n" }, ["acme/api", "acme/web"]),
    });
    const res = (await runFix(fixPayload(), d)) as { outcome: string; result: Record<string, unknown> };
    expect(res.outcome).toBe("succeeded");
    expect(res.result.status).toBe("pr_opened");
    expect(res.result.pr).toMatchObject({ number: 41, url: "https://github.com/acme/api/pull/41" });
    expect(res.result.pull_requests).toEqual([
      { repository: "acme/api", number: 41, url: "https://github.com/acme/api/pull/41", branch: expect.stringMatching(/^fixloop\//), merge_order: 1 },
      { repository: "acme/web", number: 42, url: "https://github.com/acme/web/pull/42", branch: expect.stringMatching(/^fixloop\//), merge_order: 2 },
    ]);
    expect(pushes.map((p) => [p.repo, p.token])).toEqual([
      ["acme/api", "ghs_repo_token"],
      ["acme/web", "ghs_hub_token"],
    ]);
    expect(prs[1]!.body).toContain("Merge and deploy in this order:\n1. acme/api\n2. acme/web");
    expect(res.result.files_changed).toEqual([
      { path: "src/api.js", additions: 1, deletions: 1 },
      { path: "acme/web:src/cart.js", additions: 1, deletions: 1 },
    ]);
  });

  it("a change only in the other repo still opens its PR; protected files there stop the fix", async () => {
    const one = deps({ queryImpl: agent({ ".fixloop/system/web/src/cart.js": "export const show = (t) => String(t);\n" }, null) });
    const res = (await runFix(fixPayload(), one.d)) as { result: Record<string, unknown> };
    expect(res.result.pr).toBeNull();
    expect(res.result.pull_requests).toEqual([expect.objectContaining({ repository: "acme/web", merge_order: 1 })]);

    rmSync(ws, { recursive: true, force: true });
    ws = mkdtempSync(join(tmpdir(), "fixloop-xfix-"));
    repo(ws, "src/api.js", "x\n");
    writeFileSync(join(ws, ".git", "info", "exclude"), ".fixloop/\n");
    repo(join(ws, ".fixloop/system/web"), "src/cart.js", "y\n");
    const bad = deps({ queryImpl: agent({ ".fixloop/system/web/.github/workflows/ci.yml": "on: push\n" }, null) });
    const out = (await runFix(fixPayload(), bad.d)) as { result: Record<string, unknown> };
    expect(out.result.status).toBe("scope_violation");
    expect(out.result.violations).toEqual(["acme/web:.github/workflows/ci.yml"]);
    expect(bad.prs).toEqual([]);
  });
});
