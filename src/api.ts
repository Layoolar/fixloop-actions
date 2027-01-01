import { taskPayloadSchema, type ResultBody, type TaskPayload } from "./contract.js";
import { redactAndBound, redactDeep } from "./redact.js";

// Talks to the Fixloop API (Plan §6, §8.4). Bounded retries on network errors, 429 and 5xx only;
// a 4xx is an answer, not a glitch.

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

type FetchLike = typeof fetch;

export interface ApiOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  retries?: number;
  backoffMs?: number;
}

export class FixloopApi {
  private token: string | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly retries: number;
  private readonly backoffMs: number;

  constructor(private readonly opts: ApiOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.retries = opts.retries ?? 4;
    this.backoffMs = opts.backoffMs ?? 1000;
  }

  private async call<T>(method: string, path: string, auth: string, body?: unknown): Promise<T> {
    let lastErr: Error = new Error("not attempted");
    for (let i = 0; i <= this.retries; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, this.backoffMs * 2 ** (i - 1)));
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", "user-agent": "fixloop-action" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
      } catch (err) {
        lastErr = new ApiError(`Fixloop API ${method} ${path} failed (network): ${(err as Error).message}`, 0);
        continue;
      }
      const text = await res.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = undefined;
      }
      if (res.ok) return data as T;
      const errBody = (data as { error?: { code?: string; message?: string } } | undefined)?.error;
      const err = new ApiError(
        `Fixloop API ${method} ${path}: ${res.status} ${redactAndBound(errBody?.message ?? res.statusText, 300)}`,
        res.status,
        errBody?.code,
      );
      if (res.status === 429 || res.status >= 500) {
        lastErr = err;
        continue;
      }
      throw err;
    }
    throw lastErr;
  }

  private requireToken(): string {
    if (!this.token) throw new ApiError("Not exchanged yet", 0);
    return this.token;
  }

  /** With a trial pass, the answer also carries a one-job model key, or why there is none. */
  async exchange(oidcToken: string, body: { taskId: string; attempt: number; mode: string; proxyPass?: string }): Promise<{ modelToken?: string; modelError?: string }> {
    const out = await this.call<{ token: string; modelToken?: string; modelError?: string }>("POST", "/api/agent/exchange", oidcToken, body);
    this.token = out.token;
    return { modelToken: out.modelToken, modelError: out.modelError };
  }

  async getTask(taskId: string): Promise<TaskPayload> {
    const raw = await this.call<unknown>("GET", `/api/agent/tasks/${encodeURIComponent(taskId)}`, this.requireToken());
    const parsed = taskPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiError(`Task payload has an unexpected shape (Action and API versions may differ): ${parsed.error.issues[0]?.path.join(".")}`, 0);
    }
    return parsed.data;
  }

  /** Events are best-effort: a failure is logged by the caller, never fatal. */
  async postEvent(taskId: string, attempt: number, type: "progress" | "tool" | "warning" | "error", message: string): Promise<void> {
    await this.call("POST", `/api/agent/tasks/${encodeURIComponent(taskId)}/events`, this.requireToken(), {
      attempt,
      type,
      message: redactAndBound(message, 2000),
    });
  }

  async postResult(taskId: string, body: ResultBody): Promise<{ duplicate: boolean }> {
    // Last gate before anything leaves the runner: every string in the result is redacted,
    // including the customer's own registered secret values (addSecret).
    return this.call("POST", `/api/agent/tasks/${encodeURIComponent(taskId)}/result`, this.requireToken(), redactDeep(body));
  }
}
