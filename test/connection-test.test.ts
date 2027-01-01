import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PathGuard } from "../src/guards/paths.js";
import { runConnectionTest } from "../src/modes/connection-test.js";
import { repoConfigSchema } from "../src/repo-config.js";
import { fakeQuery, payload, success } from "./fakes.js";

const ws = mkdtempSync(join(tmpdir(), "fl-ct-"));
const cfg = repoConfigSchema.parse({});
const base = { workspace: ws, auth: { kind: "api_key" as const, value: "sk-ant-test-123456" }, databaseUrl: "", config: cfg, guard: new PathGuard(ws) };
const ctPayload = (instructions: Record<string, unknown>) =>
  payload({ task: { id: "cmtask000000002", type: "connection_test", mode: "investigate", attempt: 1, baseBranch: "main" }, instructions });

describe("connection test", () => {
  it("describes the repo in one sentence when asked, with read-only tools", async () => {
    const seen: { options?: { tools?: unknown; maxTurns?: number }; prompt?: string } = {};
    const res = await runConnectionTest(ctPayload({ kind: "connection_test", describe: true }), {
      ...base,
      queryImpl: fakeQuery([success({ description: "  The shop's backend: orders and payments. Key sk-ant-abcdefghijklmnop  " })], seen as never),
    });
    expect(res.outcome).toBe("succeeded");
    const result = (res as { result: { checks: Array<{ name: string; ok: boolean }>; repo_description?: string } }).result;
    expect(result.checks.find((c) => c.name === "anthropic")?.ok).toBe(true);
    expect(result.repo_description).toMatch(/^The shop's backend: orders and payments\./);
    expect(result.repo_description).not.toContain("abcdefghijklmnop");
    expect(seen.options?.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(seen.prompt).toContain("one plain sentence");
  });

  it("without describe: one tiny turn, no tools, no description", async () => {
    const seen: { options?: { tools?: unknown }; prompt?: string } = {};
    const res = await runConnectionTest(ctPayload({ kind: "connection_test" }), { ...base, queryImpl: fakeQuery([success(null)], seen as never) });
    const result = (res as { result: { repo_description?: string; checks: Array<{ name: string; ok: boolean; detail: string }> } }).result;
    expect(result.repo_description).toBeUndefined();
    expect(seen.options?.tools).toEqual([]);
    expect(result.checks.find((c) => c.name === "database")).toMatchObject({ ok: false });
  });
});
