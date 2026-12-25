import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { fakeQuery, success } from "./fakes.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeGuardHook, runAgent, type AgentRunOptions } from "../src/agent.js";
import { PathGuard } from "../src/guards/paths.js";
import { BUILTIN_PROTECTED_PATHS } from "../src/repo-config.js";

let ws: string;
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "fixloop-agent-"));
  mkdirSync(join(ws, "src"));
  writeFileSync(join(ws, "src", "a.ts"), "x");
});
afterAll(() => rmSync(ws, { recursive: true, force: true }));

const base = (over: Partial<AgentRunOptions> = {}): AgentRunOptions => ({
  workspace: ws,
  auth: { kind: "api_key", value: "sk-ant-test-123456" },
  systemPrompt: "policy",
  prompt: "do it",
  builtinTools: ["Read", "Glob", "Grep"],
  outputSchema: { type: "object" },
  maxTurns: 30,
  timeoutMs: 60_000,
  guard: new PathGuard(ws),
  ...over,
});

describe("runAgent options", () => {
  it("locks down settings, tools, permissions and environment", async () => {
    process.env.GITHUB_TOKEN = "ghs_should_not_leak";
    process.env.FIXLOOP_DATABASE_URL = "postgres://should-not-leak";
    const seen: { options?: Options } = {};
    const res = await runAgent(base({ queryImpl: fakeQuery([success({ ok: true })], seen) }));
    expect(res).toMatchObject({ kind: "success", structured: { ok: true }, turns: 4 });
    const o = seen.options!;
    expect(o.settingSources).toEqual([]);
    expect(o.permissionMode).toBe("dontAsk");
    expect(o.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(o.allowedTools).toEqual(["Read", "Glob", "Grep", "StructuredOutput"]);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(["Bash", "WebFetch", "WebSearch", "Task"]));
    expect(o.persistSession).toBe(false);
    expect(o.outputFormat).toEqual({ type: "json_schema", schema: { type: "object" } });
    expect(o.hooks?.PreToolUse?.[0]?.onFailure).toBe("block");
    const env = o.env as Record<string, string | undefined>;
    expect(Object.keys(env).sort()).toEqual(
      ["ANTHROPIC_API_KEY", "CLAUDE_AGENT_SDK_CLIENT_APP", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER", "HOME", "PATH", "TMPDIR"].sort(),
    );
    expect(JSON.stringify(env)).not.toMatch(/ghs_should_not_leak|should-not-leak/);
    delete process.env.GITHUB_TOKEN;
    delete process.env.FIXLOOP_DATABASE_URL;
  });

  it.each([
    ["error_max_turns", "max_turns"],
    ["error_max_budget_usd", "budget_exceeded"],
    ["error_max_structured_output_retries", "invalid_output"],
  ])("maps %s to %s", async (subtype, category) => {
    const res = await runAgent(base({ queryImpl: fakeQuery([{ type: "result", subtype, num_turns: 30, errors: [] } as unknown as SDKMessage]) }));
    expect(res).toMatchObject({ kind: "error", category });
  });

  it("recognizes a bad API key and redacts error text", async () => {
    const res = await runAgent(
      base({ queryImpl: fakeQuery([{ type: "result", subtype: "error_during_execution", errors: ["401 invalid x-api-key sk-ant-abcdefghijklmnop"] } as unknown as SDKMessage]) }),
    );
    expect(res).toMatchObject({ kind: "error", category: "model_auth_failed" });
    expect(JSON.stringify(res)).not.toContain("abcdefghijklmnop");
  });

  it("a Claude subscription token reaches Claude Code as CLAUDE_CODE_OAUTH_TOKEN, and no API key is set", async () => {
    const seen: { options?: Options } = {};
    await runAgent(base({ auth: { kind: "subscription_token", value: "sk-ant-oat01-test-token-123456" }, queryImpl: fakeQuery([success({ ok: true })], seen) }));
    const env = seen.options!.env as Record<string, string | undefined>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-test-token-123456");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("recognizes a rejected or expired subscription token and a usage limit", async () => {
    const run = (msg: string) =>
      runAgent(base({ queryImpl: fakeQuery([{ type: "result", subtype: "error_during_execution", errors: [msg] } as unknown as SDKMessage]) }));
    const expired = await run("OAuth token has expired. Please run /login sk-ant-oat01-abcdefghijklmnop");
    expect(expired).toMatchObject({ kind: "error", category: "model_auth_failed" });
    expect(JSON.stringify(expired)).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(JSON.stringify(expired)).not.toContain("abcdefghijklmnop");
    expect(await run("Claude usage limit reached. Your limit will reset at 5pm")).toMatchObject({
      kind: "error",
      category: "model_error",
      summary: expect.stringMatching(/usage limit/),
    });
  });

  it("lets the StructuredOutput answer tool through only when an output schema is set", async () => {
    const decide = async (outputSchema: Record<string, unknown> | null) => {
      const seen: { options?: Options } = {};
      await runAgent(base({ outputSchema, queryImpl: fakeQuery([success({})], seen) }));
      const hook = seen.options!.hooks!.PreToolUse![0]!.hooks[0]!;
      const out = (await hook(
        { hook_event_name: "PreToolUse", tool_name: "StructuredOutput", tool_input: { status: "answered" }, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: ws } as PreToolUseHookInput,
        "t",
        { signal: new AbortController().signal },
      )) as { hookSpecificOutput?: { permissionDecision?: string } };
      return { decision: out.hookSpecificOutput?.permissionDecision ?? "pass", allowed: seen.options!.allowedTools };
    };
    const withSchema = await decide({ type: "object" });
    expect(withSchema.decision).toBe("pass");
    expect(withSchema.allowed).toContain("StructuredOutput");
    const without = await decide(null);
    expect(without.decision).toBe("deny");
    expect(without.allowed).not.toContain("StructuredOutput");
  });

  it("reports tool uses from assistant messages", async () => {
    const uses: string[] = [];
    await runAgent(
      base({
        onToolUse: (n) => uses.push(n),
        queryImpl: fakeQuery([
          { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/a.ts" } }] } } as unknown as SDKMessage,
          success({}),
        ]),
      }),
    );
    expect(uses).toEqual(["Read"]);
  });
});

describe("guard hook", () => {
  const call = async (tool_name: string, tool_input: unknown, mcp: string[] = []) => {
    const files = new Set<string>();
    const hook = makeGuardHook(new PathGuard(ws, { writeProtected: BUILTIN_PROTECTED_PATHS }), mcp, files);
    const out = (await hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: ws } as PreToolUseHookInput, "t", {
      signal: new AbortController().signal,
    })) as { hookSpecificOutput?: { permissionDecision?: string } };
    return { decision: out.hookSpecificOutput?.permissionDecision ?? "pass", files };
  };

  it("passes safe reads and records them", async () => {
    const r = await call("Read", { file_path: "src/a.ts" });
    expect(r.decision).toBe("pass");
    expect([...r.files]).toEqual(["src/a.ts"]);
  });

  it.each([
    ["Bash", { command: "cat .env" }],
    ["WebFetch", { url: "https://evil.example" }],
    ["Read", { file_path: "../../etc/passwd" }],
    ["Read", { file_path: ".env" }],
    ["Glob", { pattern: "../**/*" }],
    ["Grep", { pattern: "password", path: "/" }],
    ["Grep", { pattern: "x", glob: "/etc/**" }],
    ["Write", { file_path: ".github/workflows/x.yml", content: "" }],
    ["Edit", { file_path: ".env", old_string: "a", new_string: "b" }],
    ["mcp__other__tool", {}],
  ])("denies %s %j", async (tool, input) => {
    expect((await call(tool, input)).decision).toBe("deny");
  });

  it("allows the registered MCP tools", async () => {
    expect((await call("mcp__fixloop__sql_query", { sql: "select 1" }, ["mcp__fixloop__sql_query"])).decision).toBe("pass");
  });
});

describe("output schema", () => {
  it("drops a $schema tag Claude Code cannot load", async () => {
    const { claudeOutputSchema } = await import("../src/agent.js");
    expect(claudeOutputSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" })).toEqual({ type: "object" });
  });
});
