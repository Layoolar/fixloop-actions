import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readInputs } from "../src/inputs.js";
import { addSecret, redact, redactAndBound } from "../src/redact.js";
import { loadRepoConfig } from "../src/repo-config.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "fixloop-cfg-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const baseEnv = {
  FIXLOOP_TASK_ID: "cmabc123def456",
  FIXLOOP_ATTEMPT: "1",
  FIXLOOP_MODE: "investigate",
  FIXLOOP_API_URL: "https://api.example.test/",
  FIXLOOP_ANTHROPIC_API_KEY: "sk-ant-test-key-123456",
};

describe(".fixloop.yml", () => {
  it("defaults when the file is missing", async () => {
    const cfg = await loadRepoConfig(tmp());
    expect(cfg.database).toMatchObject({ schemas: ["public"], row_limit: 50, statement_timeout_ms: 5000, allowed_tables: [] });
    expect(cfg.share_query_results).toBe(false);
    expect(cfg.test).toBeUndefined();
  });

  it("reads values and rejects unknown keys and bad identifiers", async () => {
    const d = tmp();
    writeFileSync(join(d, ".fixloop.yml"), "version: 1\ntest: npm test\ndatabase:\n  schemas: [app]\n  row_limit: 20\n");
    const cfg = await loadRepoConfig(d);
    expect(cfg.test).toBe("npm test");
    expect(cfg.database.schemas).toEqual(["app"]);
    expect(cfg.database.row_limit).toBe(20);

    writeFileSync(join(d, ".fixloop.yml"), "run_anything: rm -rf /\n");
    await expect(loadRepoConfig(d)).rejects.toThrow(/fixloop\.yml/);
    writeFileSync(join(d, ".fixloop.yml"), "database:\n  schemas: ['public; drop table x']\n");
    await expect(loadRepoConfig(d)).rejects.toThrow(/identifier/);
    writeFileSync(join(d, ".fixloop.yml"), "database: [unclosed\n");
    await expect(loadRepoConfig(d)).rejects.toThrow(/YAML/);
  });
});

describe("inputs", () => {
  it("parses valid inputs and strips the trailing slash", () => {
    const i = readInputs({ ...baseEnv });
    expect(i).toMatchObject({ attempt: 1, mode: "investigate", apiUrl: "https://api.example.test" });
  });

  it("takes an API key, a Claude subscription token, or both (the token wins), and masks the token", () => {
    expect(readInputs({ ...baseEnv }).modelAuth).toEqual({ kind: "api_key", value: "sk-ant-test-key-123456" });
    const token = "sk-ant-oat01-subscription-token-abc";
    const onlyToken = readInputs({ ...baseEnv, FIXLOOP_ANTHROPIC_API_KEY: "", FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN: token });
    expect(onlyToken.modelAuth).toEqual({ kind: "subscription_token", value: token });
    expect(readInputs({ ...baseEnv, FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN: token }).modelAuth.kind).toBe("subscription_token");
    expect(redact(`leak ${token}`)).not.toContain("subscription-token-abc");
    expect(() => readInputs({ ...baseEnv, FIXLOOP_ANTHROPIC_API_KEY: "  " })).toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it("fix mode refuses a database url", () => {
    expect(() => readInputs({ ...baseEnv, FIXLOOP_MODE: "fix", FIXLOOP_DATABASE_URL: "postgres://ro:pw@db/app" })).toThrow(/database-url/);
  });

  it("rejects plain http, bad task ids and an empty key without echoing secrets", () => {
    expect(() => readInputs({ ...baseEnv, FIXLOOP_API_URL: "http://evil.example" })).toThrow(/https/);
    expect(() => readInputs({ ...baseEnv, FIXLOOP_TASK_ID: "../../etc" })).toThrow(/task_id/);
    expect(() => readInputs({ ...baseEnv, FIXLOOP_ANTHROPIC_API_KEY: "" })).toThrow(/ANTHROPIC_API_KEY/);
    try {
      readInputs({ ...baseEnv, FIXLOOP_MODE: "fix", FIXLOOP_DATABASE_URL: "postgres://ro:pw-secret@db/app" });
    } catch (e) {
      expect((e as Error).message).not.toContain("pw-secret");
    }
  });
});

describe("redaction", () => {
  it("removes known secret shapes and registered values", () => {
    addSecret("my-db-password-value");
    const out = redact(
      "key sk-ant-abcdefghijklmnop url postgres://ro:hunter2@db/app gh ghp_abcdefghijklmnopqrstuvwxyz123 and my-db-password-value",
    );
    expect(out).not.toMatch(/abcdefghijklmnop|hunter2|ghp_|my-db-password-value/);
    expect(redactAndBound("x".repeat(50), 10)).toBe(`${"x".repeat(10)}…[truncated]`);
  });
});
