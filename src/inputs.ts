import * as core from "@actions/core";
import { z } from "zod";
import type { ModelAuth } from "./agent.js";
import { addSecret } from "./redact.js";

// Inputs arrive as FIXLOOP_* env vars set by action.yml. No input accepts shell commands.

const MISSING_AUTH =
  "no Claude credential: add the ANTHROPIC_API_KEY secret (API key) or the CLAUDE_CODE_OAUTH_TOKEN secret (Claude subscription, from `claude setup-token`), or turn on the trial on the Setup page (FIXLOOP_PROXY_TOKEN)";

const schema = z
  .object({
    FIXLOOP_TASK_ID: z.string().regex(/^[a-z0-9]{10,40}$/, "must be a Fixloop task id"),
    FIXLOOP_ATTEMPT: z.coerce.number().int().positive(),
    FIXLOOP_MODE: z.enum(["investigate", "fix"]),
    FIXLOOP_API_URL: z
      .string()
      .url()
      .refine((u) => u.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(u), "must be https")
      .transform((u) => u.replace(/\/+$/, "")),
    FIXLOOP_ANTHROPIC_API_KEY: z.string().default("").transform((s) => s.trim()),
    FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN: z.string().default("").transform((s) => s.trim()),
    FIXLOOP_DATABASE_URL: z.string().default(""),
    FIXLOOP_GITHUB_TOKEN: z.string().default(""),
    FIXLOOP_HUB_TOKEN: z.string().default("").transform((s) => s.trim()),
    FIXLOOP_DATABASES: z.string().default(""),
    FIXLOOP_LOG_SECRETS: z.string().default(""),
    FIXLOOP_DB_OWNER_URL: z.string().default("").transform((s) => s.trim()),
    FIXLOOP_PROXY_TOKEN: z.string().default("").transform((s) => s.trim()),
  })
  .superRefine((v, ctx) => {
    if (v.FIXLOOP_MODE === "fix" && (v.FIXLOOP_DATABASE_URL || parseDatabases(v.FIXLOOP_DATABASES).length)) {
      ctx.addIssue({ code: "custom", path: ["database-url"], message: "must not be set in fix mode (fix jobs never get database access)" });
    }
    if (v.FIXLOOP_MODE === "fix" && v.FIXLOOP_DB_OWNER_URL) {
      ctx.addIssue({ code: "custom", path: ["db-owner-url"], message: "must not be set in fix mode (fix jobs never get database access)" });
    }
    if (v.FIXLOOP_MODE === "fix" && Object.keys(parseLogSecrets(v.FIXLOOP_LOG_SECRETS)).length) {
      ctx.addIssue({ code: "custom", path: ["log-secrets"], message: "must not be set in fix mode (fix jobs never get log access)" });
    }
    if (!v.FIXLOOP_ANTHROPIC_API_KEY && !v.FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN && !v.FIXLOOP_PROXY_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["claude credential"], message: MISSING_AUTH });
    }
  });

export interface Inputs {
  taskId: string;
  attempt: number;
  mode: "investigate" | "fix";
  apiUrl: string;
  modelAuth: ModelAuth;
  databaseUrl: string;
  githubToken: string;
  /** Hub mode: reads (investigate) or changes (fix) the system's other repos. */
  hubToken: string;
  /** A system's named read-only databases. */
  databases: Array<{ name: string; url: string }>;
  /** Keys for log and error sources (investigate only). */
  logSecrets: LogSecrets;
  /** Database owner URL, used once by db_setup to create a read-only login. */
  dbOwnerUrl: string;
}

export const LOG_SECRET_NAMES = ["SENTRY_AUTH_TOKEN", "DATADOG_API_KEY", "DATADOG_APP_KEY", "LOKI_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"] as const;
export type LogSecrets = Partial<Record<(typeof LOG_SECRET_NAMES)[number], string>>;

/** "NAME=value" lines from the log-secrets input. Unknown names and empty values (unset secrets) are skipped. */
export function parseLogSecrets(text: string): LogSecrets {
  const out: LogSecrets = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z_]+)\s*=\s*(\S.*?)\s*$/.exec(line);
    if (m && (LOG_SECRET_NAMES as readonly string[]).includes(m[1]!)) out[m[1] as keyof LogSecrets] = m[2]!;
  }
  return out;
}

/** "name=url" lines (from the workflow's databases input). Empty values (unset secrets) are skipped. */
export function parseDatabases(text: string): Array<{ name: string; url: string }> {
  const out: Array<{ name: string; url: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([a-z][a-z0-9_]{0,30})\s*=\s*(\S.*?)\s*$/.exec(line);
    if (m && !out.some((d) => d.name === m[1])) out.push({ name: m[1]!, url: m[2]! });
  }
  return out;
}

export class InputError extends Error {}

const SECRET_INPUTS = ["FIXLOOP_ANTHROPIC_API_KEY", "FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN", "FIXLOOP_DATABASE_URL", "FIXLOOP_GITHUB_TOKEN", "FIXLOOP_HUB_TOKEN", "FIXLOOP_DB_OWNER_URL", "FIXLOOP_PROXY_TOKEN"] as const;

export function readInputs(env: NodeJS.ProcessEnv = process.env): Inputs {
  // Mask before validating, so even an error path can't print them.
  for (const k of SECRET_INPUTS) {
    const v = env[k]?.trim();
    if (v) {
      core.setSecret(v);
      addSecret(v);
    }
  }
  for (const d of parseDatabases(env.FIXLOOP_DATABASES ?? "")) {
    core.setSecret(d.url);
    addSecret(d.url);
  }
  for (const [name, value] of Object.entries(parseLogSecrets(env.FIXLOOP_LOG_SECRETS ?? ""))) {
    // Key ids aren't secret, but masking them costs nothing.
    if (value && name !== "AWS_ACCESS_KEY_ID") {
      core.setSecret(value);
      addSecret(value);
    }
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".").replace(/^FIXLOOP_/, "").toLowerCase()}: ${i.message}`);
    throw new InputError(`Invalid inputs: ${problems.join("; ")}`);
  }
  const v = parsed.data;
  // The customer's own API key is the default (they own the spend). A Claude subscription token is
  // used only when no API key is set: using it in a paid product needs Anthropic's approval.
  // The trial pass is used only when neither of the customer's own credentials is set.
  const modelAuth: ModelAuth = v.FIXLOOP_ANTHROPIC_API_KEY
    ? { kind: "api_key", value: v.FIXLOOP_ANTHROPIC_API_KEY }
    : v.FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN
      ? { kind: "subscription_token", value: v.FIXLOOP_CLAUDE_CODE_OAUTH_TOKEN }
      : { kind: "trial", pass: v.FIXLOOP_PROXY_TOKEN };
  return {
    taskId: v.FIXLOOP_TASK_ID,
    attempt: v.FIXLOOP_ATTEMPT,
    mode: v.FIXLOOP_MODE,
    apiUrl: v.FIXLOOP_API_URL,
    modelAuth,
    databaseUrl: v.FIXLOOP_DATABASE_URL,
    githubToken: v.FIXLOOP_GITHUB_TOKEN,
    hubToken: v.FIXLOOP_HUB_TOKEN,
    databases: parseDatabases(v.FIXLOOP_DATABASES),
    logSecrets: parseLogSecrets(v.FIXLOOP_LOG_SECRETS),
    dbOwnerUrl: v.FIXLOOP_DB_OWNER_URL,
  };
}
