import { spawn } from "node:child_process";
import { redact } from "./redact.js";

// Child processes (install, tests, git) get a scrubbed environment: no Anthropic key, no GitHub
// token, no DB URL, no Actions runtime tokens (Plan §8.4).

export function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "RUNNER_TEMP", "RUNNER_OS", "RUNNER_ARCH", "JAVA_HOME", "GOPATH", "GOROOT", "PYTHONPATH", "NVM_DIR", "CARGO_HOME", "RUSTUP_HOME"];
  const env: NodeJS.ProcessEnv = { CI: "true", GIT_TERMINAL_PROMPT: "0" };
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return { ...env, ...extra };
}

export interface RunResult {
  code: number | null;
  timedOut: boolean;
  output: string;
}

/** Runs a command; output is capped (tail kept) and redacted. `shell` only for customer-configured commands. */
export function runCommand(
  command: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; shell?: boolean; env?: NodeJS.ProcessEnv; maxOutput?: number; raw?: boolean },
): Promise<RunResult> {
  const max = opts.maxOutput ?? 64 * 1024;
  const clean = opts.raw ? (s: string) => s : redact;
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: opts.cwd, env: opts.env ?? scrubbedEnv(), shell: opts.shell ?? false, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let out = "";
    const onData = (d: Buffer) => {
      out += d.toString("utf8");
      if (out.length > max * 2) out = out.slice(-max);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        // Kill the whole process tree so test runners' children die too.
        if (!child.pid) child.kill("SIGKILL");
        else if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, opts.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut, output: clean(`${out}\n${err.message}`).slice(-max) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, timedOut, output: clean(out).slice(-max) });
    });
  });
}

export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, opts: { raw?: boolean; maxOutput?: number } = {}): Promise<string> {
  const r = await runCommand("git", args, { cwd, timeoutMs: 120_000, env: env ?? scrubbedEnv(), ...opts });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${redact(r.output).slice(-500)}`);
  return r.output;
}
