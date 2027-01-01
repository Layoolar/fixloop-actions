import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  query,
  type HookCallback,
  type McpServerConfig,
  type Options,
  type PreToolUseHookInput,
  type SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { FailureCategory } from "./contract.js";
import { patternIsSafe, toolPaths, type PathGuard } from "./guards/paths.js";
import { redact } from "./redact.js";
import { PRODUCT } from "./product.js";

// Runs the Claude Agent SDK with a locked-down configuration (Plan §8.4 step 4). Option names
// verified against @anthropic-ai/claude-agent-sdk 0.3.354 (see README "Agent SDK settings").

/** Never available to the agent, in any mode. */
export const DISALLOWED_TOOLS = ["Bash", "BashOutput", "KillShell", "WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit", "Skill", "SlashCommand"];

/** Claude Code's built-in tool for returning the JSON answer when an output schema is set. Touches no files. */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

/**
 * How the customer pays for the model: their own Anthropic API key, or their own Claude
 * subscription (Pro, Max, Team or Enterprise) through a token from `claude setup-token`.
 * Either way the value comes from the customer's GitHub secret and only reaches Claude Code.
 */
export type ModelAuth =
  | { kind: "api_key"; value: string }
  | { kind: "subscription_token"; value: string }
  /** Trial: the FIXLOOP_PROXY_TOKEN pass, swapped at the OIDC exchange for a one-job key. */
  | { kind: "trial"; pass: string }
  /** Trial, after the swap: a key that works for this job only, through the product's model proxy. */
  | { kind: "proxy_key"; value: string; baseUrl: string };

/** The environment variables Claude Code reads for this credential. */
export function modelAuthEnv(auth: ModelAuth): Record<string, string> {
  switch (auth.kind) {
    case "api_key":
      return { ANTHROPIC_API_KEY: auth.value };
    case "subscription_token":
      return { CLAUDE_CODE_OAUTH_TOKEN: auth.value };
    case "proxy_key":
      return { ANTHROPIC_API_KEY: auth.value, ANTHROPIC_BASE_URL: auth.baseUrl };
    case "trial":
      throw new Error("The trial pass was not swapped for a job key");
  }
}

/** Claude Code rejects schemas that name a draft it does not know (e.g. 2020-12), so the tag is dropped. */
export function claudeOutputSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _drop, ...rest } = schema;
  return rest;
}

export interface AgentRunOptions {
  workspace: string;
  auth: ModelAuth;
  systemPrompt: string;
  prompt: string;
  /** Exact built-in tool list, e.g. ["Read", "Glob", "Grep"]. */
  builtinTools: string[];
  mcpServers?: Record<string, McpServerConfig>;
  mcpToolNames?: string[];
  outputSchema: Record<string, unknown> | null;
  maxTurns: number;
  timeoutMs: number;
  model?: string;
  maxBudgetUsd?: number;
  guard: PathGuard;
  onToolUse?: (name: string, input: Record<string, unknown>) => void;
  /** Test seam: replaces the SDK's query(). */
  queryImpl?: typeof query;
}

export type AgentRunResult =
  | { kind: "success"; structured: unknown; text: string; turns: number; costUsd: number }
  | { kind: "error"; category: FailureCategory; summary: string };

/** The runtime binary installed by action.yml (step 0). Undefined locally: the SDK finds its own. */
export function runtimeExecutable(): string | undefined {
  const base = process.env.GITHUB_ACTION_PATH;
  if (!base) return undefined;
  const p = join(base, "runtime", "node_modules", "@anthropic-ai", `claude-agent-sdk-linux-${process.arch}`, "claude");
  return existsSync(p) ? p : undefined;
}

/** PreToolUse guard: unknown tools and unsafe paths are denied. A hook deny wins in every permission mode. */
export function makeGuardHook(guard: PathGuard, mcpToolNames: string[], filesRead: Set<string>): HookCallback {
  const deny = (reason: string) => ({
    hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason },
  });
  return async (input) => {
    const hook = input as PreToolUseHookInput;
    const name = hook.tool_name;
    if (mcpToolNames.includes(name)) return {};
    const args = (hook.tool_input ?? {}) as Record<string, unknown>;
    const extracted = toolPaths(name, args);
    if (!extracted) return deny(`${name} is not available in ${PRODUCT.name} jobs`);
    if (name === "Glob" && !patternIsSafe(args.pattern)) return deny("glob patterns must be relative to the repository");
    if (name === "Grep" && !patternIsSafe(args.glob)) return deny("glob patterns must be relative to the repository");
    if (extracted.kind === "write" && extracted.paths.length === 0) return deny("missing file path");
    for (const p of extracted.paths) {
      const decision = guard.check(p, extracted.kind);
      if (!decision.ok) return deny(`${p}: ${decision.reason}`);
      if (name === "Read") filesRead.add(decision.relativePath);
    }
    return {};
  };
}

function categorize(result: SDKResultMessage): AgentRunResult {
  if (result.subtype === "success") {
    return { kind: "success", structured: result.structured_output, text: result.result, turns: result.num_turns, costUsd: result.total_cost_usd };
  }
  const errors = redact((result.errors ?? []).join("; ")).slice(0, 1500);
  switch (result.subtype) {
    case "error_max_turns":
      return { kind: "error", category: "max_turns", summary: `Stopped after ${result.num_turns} turns without finishing.` };
    case "error_max_budget_usd":
      return { kind: "error", category: "budget_exceeded", summary: "Stopped at the cost limit." };
    case "error_max_structured_output_retries":
      return { kind: "error", category: "invalid_output", summary: "The model did not produce output in the required format." };
    default:
      return { kind: "error", ...modelErrorCategory(errors) };
  }
}

const AUTH_FAILED_SUMMARY =
  "Anthropic rejected the credential. Check the ANTHROPIC_API_KEY secret, or the CLAUDE_CODE_OAUTH_TOKEN secret if you use a Claude subscription (tokens from `claude setup-token` last one year).";

export function modelErrorCategory(message: string): { category: FailureCategory; summary: string } {
  if (/401|authentication|invalid x-api-key|invalid api key|api key|oauth token|token (has )?expired|please run \/login|not logged in/i.test(message)) {
    return { category: "model_auth_failed", summary: AUTH_FAILED_SUMMARY };
  }
  if (/usage limit|limit reached|out of extra usage/i.test(message)) {
    return { category: "model_error", summary: `Claude hit a usage limit (on a subscription, the limit of the person who made the token). Retry after it resets. (${message.slice(0, 300)})` };
  }
  return { category: "model_error", summary: `The agent run failed: ${message || "unknown error"}` };
}

export async function runAgent(opts: AgentRunOptions, filesRead: Set<string> = new Set()): Promise<AgentRunResult> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs);
  const mcpToolNames = opts.mcpToolNames ?? [];
  // Tools the guard lets through without path checks: our MCP tools, plus the answer tool when one is expected.
  const passTools = opts.outputSchema ? [...mcpToolNames, STRUCTURED_OUTPUT_TOOL] : mcpToolNames;
  const stderrTail: string[] = [];

  const options: Options = {
    cwd: opts.workspace,
    systemPrompt: opts.systemPrompt,
    tools: opts.builtinTools,
    allowedTools: [...opts.builtinTools, ...passTools],
    disallowedTools: DISALLOWED_TOOLS.filter((t) => !opts.builtinTools.includes(t)),
    permissionMode: "dontAsk",
    // Mandatory: never load .claude/settings*.json or CLAUDE.md from the (untrusted) repo or the runner.
    settingSources: [],
    hooks: { PreToolUse: [{ hooks: [makeGuardHook(opts.guard, passTools, filesRead)], onFailure: "block" }] },
    // Replaces the subprocess environment entirely: no GitHub token, no DB URL, no runner secrets.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.RUNNER_TEMP ?? tmpdir(),
      ...modelAuthEnv(opts.auth),
      CLAUDE_CONFIG_DIR: mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), "fixloop-claude-")),
      CLAUDE_AGENT_SDK_CLIENT_APP: `${PRODUCT.slug}-action/0.1.0`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    },
    mcpServers: opts.mcpServers,
    ...(opts.outputSchema ? { outputFormat: { type: "json_schema" as const, schema: claudeOutputSchema(opts.outputSchema) } } : {}),
    maxTurns: opts.maxTurns,
    ...(opts.maxBudgetUsd ? { maxBudgetUsd: opts.maxBudgetUsd } : {}),
    persistSession: false,
    ...(opts.model ? { model: opts.model } : {}),
    pathToClaudeCodeExecutable: runtimeExecutable(),
    abortController: abort,
    stderr: (d: string) => {
      stderrTail.push(d);
      if (stderrTail.length > 20) stderrTail.shift();
    },
  };

  try {
    const q = (opts.queryImpl ?? query)({ prompt: opts.prompt, options });
    let final: SDKResultMessage | null = null;
    for await (const msg of q) {
      if (msg.type === "assistant") {
        for (const block of msg.message.content) {
          if (block.type === "tool_use") opts.onToolUse?.(block.name, (block.input ?? {}) as Record<string, unknown>);
        }
      } else if (msg.type === "result") {
        final = msg;
      }
    }
    if (!final) return { kind: "error", category: "model_error", summary: "The agent ended without a result." };
    return categorize(final);
  } catch (err) {
    if (abort.signal.aborted) return { kind: "error", category: "timeout", summary: `Stopped at the ${Math.round(opts.timeoutMs / 60000)}-minute limit.` };
    const message = redact(`${(err as Error).message} ${stderrTail.join("").slice(-800)}`).slice(0, 1500);
    return { kind: "error", ...modelErrorCategory(message) };
  } finally {
    clearTimeout(timer);
  }
}
