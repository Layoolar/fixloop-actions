import { z } from "zod";

// Copy of the API contract (fixloop-api/src/tasks/contract.ts). Change both together and bump
// CONTRACT_VERSION. The API validates everything again; these shapes are for the Action's own checks.
export const CONTRACT_VERSION = 1;

export const taskPayloadSchema = z.object({
  contractVersion: z.number(),
  task: z.object({
    id: z.string(),
    type: z.enum(["investigate", "fix", "connection_test", "db_setup"]),
    mode: z.enum(["investigate", "fix"]),
    attempt: z.number(),
    baseBranch: z.string(),
  }),
  repository: z.object({ fullName: z.string(), defaultBranch: z.string() }),
  otherRepositories: z.array(z.object({ fullName: z.string(), description: z.string().nullable() })).default([]),
  // The product this repo is part of. Optional: older APIs leave it out.
  system: z
    .object({
      name: z.string(),
      description: z.string().nullable(),
      hub: z.boolean(),
      repositories: z.array(z.object({ full_name: z.string(), description: z.string().nullable(), default_branch: z.string() })).max(50),
      service_map: z.object({ edges: z.array(z.object({ from: z.string(), to: z.string(), via: z.string().nullable().optional() })).max(200) }),
      databases: z.array(z.object({ name: z.string(), description: z.string().nullable() })).max(10),
    })
    .nullable()
    .default(null),
  issue: z
    .object({
      id: z.string(),
      url: z.string(),
      summary: z.string().nullable(),
      category: z.string().nullable(),
      severity: z.string().nullable(),
    })
    .nullable(),
  conversation: z
    .object({
      untrusted: z.literal(true),
      source: z.string(),
      endUser: z.object({ name: z.string().nullable(), ref: z.string().nullable() }),
      // "from" names the sender of each message (several people write in a group chat).
      messages: z.array(
        z.object({
          direction: z.string(),
          text: z.string(),
          sentAt: z.string(),
          from: z.object({ name: z.string().nullable(), ref: z.string().nullable() }).nullable().optional(),
        }),
      ),
    })
    .nullable(),
  instructions: z.record(z.string(), z.unknown()),
  policy: z.string(),
  outputSchema: z.record(z.string(), z.unknown()).nullable(),
  // Hard ceilings set here, in the customer's runner: even a compromised Fixloop server
  // can't make a job run longer or spend more turns than this.
  limits: z.object({
    maxTurns: z.number().int().positive().transform((n) => Math.min(n, 80)),
    timeoutMs: z.number().int().positive().transform((n) => Math.min(n, 40 * 60_000)),
    draftReplyChars: z.number().int().positive(),
    resultBytes: z.number().int().positive(),
    eventChars: z.number().int().positive(),
  }),
});
export type TaskPayload = z.infer<typeof taskPayloadSchema>;

/** What the model must return in investigate mode (the API sends the same shape as JSON schema). */
export const investigationModelOutput = z.object({
  status: z.enum(["answered", "needs_more_info", "insufficient_evidence", "needs_code_change"]),
  diagnosis: z.string().max(6000),
  facts: z
    .array(
      z.object({
        statement: z.string().max(1500),
        evidence: z.array(z.object({ type: z.enum(["sql", "code", "log"]), ref: z.string().max(500) })).max(10),
      }),
    )
    .max(25),
  hypotheses: z.array(z.string().max(1500)).max(15),
  draft_reply: z.string(),
  confidence: z.number().min(0).max(1),
  suggested_next_step: z.string().max(800),
  suggested_fix_repo: z.string().max(200).nullable(),
  identity_verified: z.boolean(),
  // Who the reporter probably is, and the reply to send once a support agent confirms it.
  // Optional, so an older API's schema (without it) still validates.
  identity: z
    .object({
      candidates: z.array(z.object({ customer_ref: z.string().max(200), name: z.string().max(200).nullable(), reason: z.string().max(500) })).max(10),
      draft_if_verified: z.string().nullable(),
    })
    .nullable()
    .optional(),
  continue_in_repo: z.string().max(200).nullable().optional(),
  handoff_notes: z.string().nullable().optional(),
});
export type InvestigationModelOutput = z.infer<typeof investigationModelOutput>;

export const fixModelOutput = z.object({
  summary: z.string(),
  changed_because: z.string(),
  risks: z.array(z.string()),
  confident: z.boolean(),
  merge_order: z.array(z.string()).nullable().optional(),
});

export type FailureCategory =
  | "invalid_input"
  | "auth_failed"
  | "model_auth_failed"
  | "model_error"
  | "database_error"
  | "timeout"
  | "max_turns"
  | "budget_exceeded"
  | "invalid_output"
  | "scope_violation"
  | "git_error"
  | "pr_failed"
  | "internal";

export interface QueryRecord {
  id: string;
  sql: string;
  row_count: number;
  duration_ms: number;
  error?: string | null;
  rows?: Array<Record<string, unknown>>;
  /** Which named database (systems with several). */
  database?: string | null;
}

/** A log or error search run in this job (step 8). */
export interface LogQueryRecord {
  id: string;
  source: "sentry" | "datadog" | "cloudwatch" | "loki";
  query: string;
  count: number;
  duration_ms: number;
  error: string | null;
}

export type ResultBody =
  | { attempt: number; outcome: "succeeded"; result: unknown }
  | { attempt: number; outcome: "failed" | "needs_review"; failure: { category: FailureCategory; summary: string } };
