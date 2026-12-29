import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

// .fixloop.yml (Plan §8.3): optional and owned by the customer, committed to their own repo.
// It is the only place a command (install / test) can come from.

export const BUILTIN_PROTECTED_PATHS = [
  ".github/**",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/Dockerfile*",
  "**/docker-compose*",
  "**/*.tf",
  "**/terraform/**",
  "**/k8s/**",
  "**/helm/**",
  ".fixloop.yml",
];

const ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_$]*$/, "must be a plain SQL identifier");
const tableName = z.string().regex(/^([A-Za-z_][A-Za-z0-9_$]*\.)?[A-Za-z_][A-Za-z0-9_$]*$/);
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/i, "must be a slug");
const columnRule = z.string().regex(/^(\*|[A-Za-z_][A-Za-z0-9_$]*)\.(\*|[A-Za-z_][A-Za-z0-9_$]*)$/);
// Rules for one of a system's extra databases (by its name). Anything left out comes from `database`.
const namedDatabase = z
  .object({
    schemas: z.array(ident).min(1).max(20).optional(),
    allowed_tables: z.array(tableName).max(500).optional(),
    redact_columns: z.array(columnRule).max(500).optional(),
  })
  .strict();

export const repoConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    model: z.string().min(1).max(100).optional(),
    install: z.string().min(1).max(1000).optional(),
    test: z.string().min(1).max(1000).optional(),
    test_timeout_minutes: z.number().int().min(1).max(25).default(10),
    protected_paths: z.array(z.string().min(1).max(300)).max(200).default([]),
    database: z
      .object({
        schemas: z.array(ident).min(1).max(20).default(["public"]),
        allowed_tables: z.array(tableName).max(500).default([]),
        redact_columns: z.array(columnRule).max(500).default([]),
        row_limit: z.number().int().min(1).max(200).default(50),
        statement_timeout_ms: z.number().int().min(100).max(30000).default(5000),
      })
      .strict()
      .prefault({}),
    /** More folders or files with runbooks and support docs (docs/runbooks, runbooks, docs/support and .fixloop/knowledge are always looked at). */
    knowledge: z.array(z.string().min(1).max(300).regex(/^[^/][^]*$/, "must be a path inside the repository")).max(20).default([]),
    /** Per-database rules for a system's extra databases, e.g. databases.risk.redact_columns. */
    databases: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,30}$/), namedDatabase).default({}),
    share_query_results: z.boolean().default(false),
    /** Read-only log and error sources for investigations (keys come from the log-secrets input). */
    logs: z
      .object({
        lookback_hours: z.number().int().min(1).max(168).default(24),
        sentry: z
          .object({
            org: slug,
            projects: z.array(slug).max(20).default([]),
            url: z.string().url().startsWith("https://").default("https://sentry.io"),
          })
          .strict()
          .optional(),
        datadog: z
          .object({
            site: z.enum(["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ddog-gov.com"]).default("datadoghq.com"),
            query: z.string().max(300).default(""),
          })
          .strict()
          .optional(),
        cloudwatch: z
          .object({
            region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "must be an AWS region like eu-west-1"),
            log_groups: z.array(z.string().min(1).max(512)).min(1).max(10),
          })
          .strict()
          .optional(),
        loki: z
          .object({
            url: z.string().url().startsWith("https://"),
            selector: z.string().min(2).max(300).regex(/^\{.*\}$/, "must be a LogQL stream selector like {app=\"api\"}"),
          })
          .strict()
          .optional(),
      })
      .strict()
      .prefault({}),
  })
  .strict();

export type RepoConfig = z.infer<typeof repoConfigSchema>;

export class RepoConfigError extends Error {}

export async function loadRepoConfig(workspace: string): Promise<RepoConfig> {
  let text: string;
  try {
    text = await readFile(join(workspace, ".fixloop.yml"), "utf8");
  } catch {
    return repoConfigSchema.parse({});
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (err) {
    throw new RepoConfigError(`.fixloop.yml is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
  }
  const parsed = repoConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RepoConfigError(`.fixloop.yml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}
