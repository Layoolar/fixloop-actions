import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";
import type { TaskPayload } from "./contract.js";
import { git } from "./proc.js";
import { redact } from "./redact.js";
import { BUILTIN_PROTECTED_PATHS } from "./repo-config.js";

// Hub mode (Brainstorm §3B): the system's other repos are cloned read-only (investigations) or
// writable (fixes) under .fixloop/system/<name>, with a short-lived token from the customer's own
// GitHub App or their fine-grained token. The token is only ever sent as a per-command header.

export const SYSTEM_DIR = ".fixloop/system";

export interface SystemCheckout {
  fullName: string;
  defaultBranch: string;
  /** Path relative to the workspace, e.g. ".fixloop/system/risk-service". */
  path: string;
}

type System = NonNullable<TaskPayload["system"]>;
type Git = typeof git;

/** Auth header for one git command only; the token never lands in .git/config. */
export function authArgs(token: string): string[] {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

/** Folder names: the repo name, or owner-name when two repos share a name. */
export function checkoutPaths(repos: Array<{ full_name: string }>): Map<string, string> {
  const counts = new Map<string, number>();
  for (const r of repos) {
    const name = r.full_name.split("/")[1] ?? r.full_name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const out = new Map<string, string>();
  for (const r of repos) {
    const [owner, name = owner] = r.full_name.split("/");
    const folder = (counts.get(name!)! > 1 ? `${owner}-${name}` : name!).replace(/[^A-Za-z0-9._-]/g, "_");
    out.set(r.full_name, `${SYSTEM_DIR}/${folder}`);
  }
  return out;
}

/** Keeps .fixloop/ out of the main repo's diff and commits. */
async function excludeFromMainRepo(workspace: string): Promise<void> {
  const file = join(workspace, ".git", "info", "exclude");
  const current = await readFile(file, "utf8").catch(() => "");
  if (current.split("\n").some((l) => l.trim() === ".fixloop/")) return;
  await mkdir(join(workspace, ".git", "info"), { recursive: true }).catch(() => undefined);
  await appendFile(file, `${current.endsWith("\n") || !current ? "" : "\n"}.fixloop/\n`).catch(() => undefined);
}

/**
 * Clones the system's other repos (shallow). A repo that fails (no access) is skipped and
 * reported, so one missing permission doesn't fail the whole job.
 */
export async function checkoutSystem(
  workspace: string,
  token: string,
  system: System,
  gitImpl: Git = git,
): Promise<{ cloned: SystemCheckout[]; failed: Array<{ fullName: string; error: string }> }> {
  const cloned: SystemCheckout[] = [];
  const failed: Array<{ fullName: string; error: string }> = [];
  if (!token || !system.hub || !system.repositories.length) return { cloned, failed };
  await excludeFromMainRepo(workspace);
  await mkdir(join(workspace, SYSTEM_DIR), { recursive: true });
  const paths = checkoutPaths(system.repositories);
  for (const repo of system.repositories.slice(0, 20)) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.full_name)) {
      failed.push({ fullName: repo.full_name, error: "invalid repository name" });
      continue;
    }
    const path = paths.get(repo.full_name)!;
    try {
      await gitImpl(workspace, [
        ...authArgs(token),
        "clone",
        "--depth",
        "1",
        "--no-tags",
        "--single-branch",
        "--branch",
        repo.default_branch,
        `https://github.com/${repo.full_name}.git`,
        path,
      ]);
      cloned.push({ fullName: repo.full_name, defaultBranch: repo.default_branch, path });
    } catch (err) {
      failed.push({ fullName: repo.full_name, error: redact((err as Error).message).slice(0, 300) });
    }
  }
  return { cloned, failed };
}

/** Write protection for the system repos: the same built-in paths, inside each checkout. */
export function systemProtectedPaths(): string[] {
  return BUILTIN_PROTECTED_PATHS.map((p) => (p.startsWith("**/") ? p : `${SYSTEM_DIR}/*/${p}`));
}

const isProtected = picomatch(BUILTIN_PROTECTED_PATHS, { dot: true, nocase: true });
/** For a path relative to one system repo: is it protected? */
export const protectedInRepo = (relPath: string) => isProtected(relPath) || relPath === ".git" || relPath.startsWith(".git/");

// Files that define an API shape other services rely on: OpenAPI/Swagger, protobuf, GraphQL,
// JSON Schema, Avro, AsyncAPI, and anything in a contracts/ or shared types folder.
const CONTRACT_FILE =
  /(^|[/:])(openapi|swagger|asyncapi)[^/]*\.(ya?ml|json)$|\.(proto|graphql|gql|avsc)$|\.schema\.json$|(^|[/:])(contracts?|api-types|shared-types)\//i;

/** Changed files that look like shared contracts, so the PRs ask for review with the callers. */
export function contractFiles(paths: string[]): string[] {
  return paths.filter((p) => CONTRACT_FILE.test(p)).slice(0, 50);
}
