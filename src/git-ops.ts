import { git, scrubbedEnv } from "./proc.js";
import { redact } from "./redact.js";

export interface ChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

/** Everything the agent changed in the working tree, including new files. */
export async function changedFiles(cwd: string): Promise<ChangedFile[]> {
  await git(cwd, ["add", "--all", "--intent-to-add"]);
  const out = await git(cwd, ["diff", "--numstat", "--no-renames", "HEAD"]);
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [a, d, ...p] = l.split("\t");
      return { path: p.join("\t"), additions: a === "-" ? 0 : Number(a), deletions: d === "-" ? 0 : Number(d) };
    })
    .filter((f) => f.path);
}

/** Added lines that look like secrets (same patterns as redaction, plus registered values). */
export async function scanDiffForSecrets(cwd: string): Promise<string[]> {
  // Raw (unredacted) and uncapped: the scan needs to see the secrets to find them. Never logged.
  const diff = await git(cwd, ["diff", "--unified=0", "--no-color", "HEAD"], undefined, { raw: true, maxOutput: 32 * 1024 * 1024 });
  const hits: string[] = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) file = line.slice(6);
    else if (line.startsWith("+") && !line.startsWith("+++") && redact(line) !== line) hits.push(file);
  }
  return [...new Set(hits)];
}

export function branchName(taskId: string, summary: string | null | undefined): string {
  const slug = (summary ?? "fix")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "") || "fix";
  return `fixloop/${taskId.slice(-8)}-${slug}`;
}

/** Auth header for one git command only; the token never lands in .git/config. */
function authArgs(token: string): string[] {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

export async function remoteBranchExists(cwd: string, token: string, repoFullName: string, branch: string): Promise<boolean> {
  const out = await git(cwd, [...authArgs(token), "ls-remote", "--heads", `https://github.com/${repoFullName}.git`, `refs/heads/${branch}`]);
  return out.trim().length > 0;
}

/** Picks a branch name that doesn't exist on the remote yet (suffix -2, -3, …). Never the default branch. */
export async function uniqueBranch(exists: (name: string) => Promise<boolean>, base: string, defaultBranch: string): Promise<string> {
  for (let i = 1; i <= 20; i++) {
    const name = i === 1 ? base : `${base}-${i}`;
    if (name === defaultBranch) continue;
    if (!(await exists(name))) return name;
  }
  throw new Error("Could not find a free branch name");
}

export async function commitAndPush(cwd: string, token: string, repo: string, branch: string, message: string): Promise<void> {
  const env = scrubbedEnv({
    GIT_AUTHOR_NAME: "fixloop[bot]",
    GIT_AUTHOR_EMAIL: "fixloop-bot@users.noreply.github.com",
    GIT_COMMITTER_NAME: "fixloop[bot]",
    GIT_COMMITTER_EMAIL: "fixloop-bot@users.noreply.github.com",
  });
  await git(cwd, ["checkout", "-b", branch], env);
  await git(cwd, ["add", "--all"], env);
  await git(cwd, ["commit", "--no-verify", "-m", message], env);
  await git(cwd, [...authArgs(token), "push", `https://github.com/${repo}.git`, `HEAD:refs/heads/${branch}`], env);
}

export async function createPullRequest(
  token: string,
  repo: string,
  pr: { title: string; body: string; head: string; base: string; draft: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<{ number: number; url: string }> {
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/pulls`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json", "user-agent": "fixloop-action" },
    body: JSON.stringify(pr),
    signal: AbortSignal.timeout(30000),
  });
  const data = (await res.json().catch(() => ({}))) as { number?: number; html_url?: string; message?: string };
  if (!res.ok || !data.number || !data.html_url) {
    const hint = res.status === 403 ? " Enable 'Allow GitHub Actions to create and approve pull requests' in the repo settings." : "";
    throw new Error(`Could not open the pull request (${res.status}): ${redact(data.message ?? "").slice(0, 300)}.${hint}`);
  }
  return { number: data.number, url: data.html_url };
}
