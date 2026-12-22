import * as core from "@actions/core";
import { z } from "zod";
import { addSecret } from "./redact.js";

// Inputs arrive as FIXLOOP_* env vars set by action.yml. No input accepts shell commands.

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
    FIXLOOP_ANTHROPIC_API_KEY: z.string().min(1, "anthropic-api-key is empty: add the ANTHROPIC_API_KEY secret"),
    FIXLOOP_DATABASE_URL: z.string().default(""),
    FIXLOOP_GITHUB_TOKEN: z.string().default(""),
  })
  .superRefine((v, ctx) => {
    if (v.FIXLOOP_MODE === "fix" && v.FIXLOOP_DATABASE_URL) {
      ctx.addIssue({ code: "custom", path: ["database-url"], message: "must not be set in fix mode (fix jobs never get database access)" });
    }
  });

export interface Inputs {
  taskId: string;
  attempt: number;
  mode: "investigate" | "fix";
  apiUrl: string;
  anthropicApiKey: string;
  databaseUrl: string;
  githubToken: string;
}

export class InputError extends Error {}

export function readInputs(env: NodeJS.ProcessEnv = process.env): Inputs {
  // Mask before validating, so even an error path can't print them.
  for (const k of ["FIXLOOP_ANTHROPIC_API_KEY", "FIXLOOP_DATABASE_URL", "FIXLOOP_GITHUB_TOKEN"] as const) {
    const v = env[k];
    if (v) {
      core.setSecret(v);
      addSecret(v);
    }
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".").replace(/^FIXLOOP_/, "").toLowerCase()}: ${i.message}`);
    throw new InputError(`Invalid inputs: ${problems.join("; ")}`);
  }
  const v = parsed.data;
  return {
    taskId: v.FIXLOOP_TASK_ID,
    attempt: v.FIXLOOP_ATTEMPT,
    mode: v.FIXLOOP_MODE,
    apiUrl: v.FIXLOOP_API_URL,
    anthropicApiKey: v.FIXLOOP_ANTHROPIC_API_KEY,
    databaseUrl: v.FIXLOOP_DATABASE_URL,
    githubToken: v.FIXLOOP_GITHUB_TOKEN,
  };
}
