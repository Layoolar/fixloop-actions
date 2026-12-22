import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";

// Path guard for the agent's file tools (Plan §8.5, §8.6). Paths resolve through symlinks, so a
// link inside the checkout can't point the agent at files outside it.

const ALWAYS_DENIED = [
  ".git",
  ".git/**",
  "**/.git/**",
  "**/.env",
  "**/.env.*",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/id_rsa*",
  "**/id_ed25519*",
  "**/id_ecdsa*",
  "**/.npmrc",
  "**/.pypirc",
  "**/.netrc",
  "**/.aws/**",
  "**/.ssh/**",
  "**/.docker/config.json",
  "**/*credentials*.json",
  "**/secrets.*",
];

const matchOpts = { dot: true, nocase: true } as const;

export type PathDecision = { ok: true; relativePath: string } | { ok: false; reason: string };

function realpathLoose(p: string): string {
  // Resolve the deepest existing ancestor, so a new file in a linked directory is still caught.
  let current = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return p;
      tail.push(current.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      current = parent;
    }
  }
}

export class PathGuard {
  private readonly root: string;
  private readonly denied: (p: string) => boolean;
  private readonly writeDenied: (p: string) => boolean;

  constructor(workspace: string, opts: { writeProtected?: string[] } = {}) {
    this.root = realpathLoose(resolve(workspace));
    this.denied = picomatch(ALWAYS_DENIED, matchOpts);
    this.writeDenied = picomatch(opts.writeProtected?.length ? opts.writeProtected : ["\u0000never"], matchOpts);
  }

  check(inputPath: string, kind: "read" | "write"): PathDecision {
    if (typeof inputPath !== "string" || inputPath.length === 0) return { ok: false, reason: "empty path" };
    if (inputPath.includes("\u0000")) return { ok: false, reason: "invalid path" };
    const abs = realpathLoose(isAbsolute(inputPath) ? inputPath : resolve(this.root, inputPath));
    const rel = relative(this.root, abs);
    if (rel === "" ) return kind === "read" ? { ok: true, relativePath: "." } : { ok: false, reason: "cannot write the repository root" };
    if (rel.startsWith("..") || isAbsolute(rel)) return { ok: false, reason: "outside the repository checkout" };
    const posix = rel.split(sep).join("/");
    if (this.denied(posix)) return { ok: false, reason: "secret or git-internal file" };
    if (kind === "write" && this.writeDenied(posix)) return { ok: false, reason: "protected path" };
    return { ok: true, relativePath: posix };
  }

  /** For checking a diff after the run: is this repo-relative path protected? */
  isProtected(relPath: string): boolean {
    return this.denied(relPath) || this.writeDenied(relPath);
  }
}

/** Glob patterns must stay relative and must not climb out of the checkout. */
export function patternIsSafe(pattern: unknown): boolean {
  if (pattern === undefined || pattern === null) return true;
  if (typeof pattern !== "string") return false;
  return !isAbsolute(pattern) && !/^[A-Za-z]:/.test(pattern) && !pattern.split(/[\\/]/).includes("..") && !pattern.startsWith("~");
}

const HIDE_SKIP_DIRS = new Set([".git", "node_modules"]);

/**
 * Moves secret-looking files (.env*, keys, credentials) out of the checkout for the duration of the
 * agent run, so not even Grep's content search can surface them. Returns a function that puts them back.
 */
export async function hideSecretFiles(workspace: string, stash: string): Promise<{ hidden: string[]; restore: () => Promise<void> }> {
  const { readdir, rename, mkdir, lstat } = await import("node:fs/promises");
  const isDenied = picomatch(ALWAYS_DENIED.filter((p) => !p.includes(".git")), matchOpts);
  const root = resolve(workspace);
  const hidden: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 25) return;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = resolve(dir, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (entry.isDirectory()) {
        if (HIDE_SKIP_DIRS.has(entry.name)) continue;
        if (isDenied(rel) || isDenied(`${rel}/x`)) {
          hidden.push(rel);
          continue;
        }
        await walk(abs, depth + 1);
      } else if (isDenied(rel)) {
        hidden.push(rel);
      }
    }
  }
  await walk(root, 0);
  await mkdir(stash, { recursive: true });
  const moved: Array<[string, string]> = [];
  for (const [i, rel] of hidden.entries()) {
    const from = resolve(root, rel);
    const to = resolve(stash, String(i));
    await lstat(from);
    await rename(from, to);
    moved.push([from, to]);
  }
  return {
    hidden,
    // Idempotent: fix mode restores before computing the diff, main restores again in finally.
    restore: async () => {
      while (moved.length) {
        const [from, to] = moved.pop()!;
        await mkdir(dirname(from), { recursive: true });
        await rename(to, from);
      }
    },
  };
}

/** Pulls the path-like inputs out of a built-in tool call. Unknown tools return null (deny). */
export function toolPaths(toolName: string, input: Record<string, unknown>): { paths: string[]; kind: "read" | "write" } | null {
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? [v] : []);
  switch (toolName) {
    case "Read":
      return { paths: str(input.file_path), kind: "read" };
    case "Glob":
    case "Grep":
      // No path means the working directory (the checkout).
      return { paths: str(input.path), kind: "read" };
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return { paths: [...str(input.file_path), ...str(input.notebook_path)], kind: "write" };
    default:
      return null;
  }
}
