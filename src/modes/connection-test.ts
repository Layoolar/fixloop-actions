import { runAgent, type AgentRunOptions, type ModelAuth } from "../agent.js";
import type { ResultBody, TaskPayload } from "../contract.js";
import type { PathGuard } from "../guards/paths.js";
import { redact } from "../redact.js";
import type { RepoConfig } from "../repo-config.js";
import { openDatabase } from "../sql/connector-client.js";
import type { Database } from "../sql/database.js";

export interface ConnectionTestDeps {
  workspace: string;
  auth: ModelAuth;
  databaseUrl: string;
  config: RepoConfig;
  guard: PathGuard;
  queryImpl?: AgentRunOptions["queryImpl"];
  dbFactory?: (url: string) => Database;
}

const DESCRIBE_SCHEMA = {
  type: "object",
  properties: { description: { type: "string", maxLength: 300 } },
  required: ["description"],
  additionalProperties: false,
};

const DESCRIBE_PROMPT = [
  "Connection test. Also describe this repository for the support team.",
  "Look at the README, the package or build files and the top-level folders (read at most a few files).",
  "Answer with one plain sentence, at most 25 words, saying what this code does for the business and its users (for example: \"The shop's backend: orders, payments and customer accounts.\").",
  "No secrets, no people's names, no customer data, no technical jargon.",
].join("\n");

/**
 * Proves the setup works end to end (Plan §5.1 step 8): OIDC (we got this far), the agent runtime
 * and Anthropic key, and the database secret (SELECT 1). When asked (instructions.describe), the
 * same agent turn writes a one-line description of the repo, so nobody has to type one; the code
 * is read here in the runner and only that sentence goes back. The run itself succeeds even when
 * a check fails, so the setup page can show which one.
 */
export async function runConnectionTest(payload: TaskPayload, deps: ConnectionTestDeps): Promise<ResultBody> {
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [
    { name: "oidc", ok: true, detail: "GitHub OIDC exchange accepted" },
  ];

  const describe = payload.instructions?.describe === true;
  const run = await runAgent({
    workspace: deps.workspace,
    auth: deps.auth,
    systemPrompt: payload.policy,
    prompt: describe ? DESCRIBE_PROMPT : "Connection test.",
    builtinTools: describe ? ["Read", "Glob", "Grep"] : [],
    outputSchema: describe ? DESCRIBE_SCHEMA : null,
    maxTurns: describe ? 8 : 2,
    timeoutMs: describe ? 180_000 : 120_000,
    model: deps.config.model,
    guard: deps.guard,
    queryImpl: deps.queryImpl,
  });
  const described = run.kind === "success" ? (run.structured as { description?: unknown } | null)?.description : undefined;
  const repoDescription = typeof described === "string" && described.trim() ? redact(described.trim()).slice(0, 300) : undefined;
  checks.push(
    run.kind === "success"
      ? { name: "anthropic", ok: true, detail: "Agent runtime started and the Anthropic key works" }
      : { name: "anthropic", ok: false, detail: run.summary.slice(0, 500) },
  );

  if (!deps.databaseUrl) {
    checks.push({ name: "database", ok: false, detail: "Not configured. Add the FIXLOOP_DATABASE_URL secret to the investigation-home repo (other repos don't need it)." });
  } else {
    const c = deps.config.database;
    const db = deps.dbFactory
      ? deps.dbFactory(deps.databaseUrl)
      : openDatabase(deps.databaseUrl, { schemas: c.schemas, rowLimit: c.row_limit, statementTimeoutMs: c.statement_timeout_ms, redactColumns: c.redact_columns });
    try {
      await db.connect();
      await db.ping();
      const schema = await db.describeSchema();
      const tables = schema.startsWith("No tables") ? 0 : schema.split("\n").length;
      checks.push({ name: "database", ok: true, detail: `Connected read-only; ${tables} table(s) visible in ${c.schemas.join(", ")}` });
    } catch (err) {
      checks.push({ name: "database", ok: false, detail: `Could not connect: ${redact((err as Error).message).slice(0, 400)}` });
    } finally {
      await db.close();
    }
  }
  return { attempt: payload.task.attempt, outcome: "succeeded", result: { checks, ...(repoDescription ? { repo_description: repoDescription } : {}) } };
}
