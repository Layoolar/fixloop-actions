import { describe, expect, it } from "vitest";
import { FixloopApi } from "../src/api.js";
import { main } from "../src/main.js";
import { addSecret } from "../src/redact.js";
import { payload } from "./fakes.js";

const env = {
  FIXLOOP_TASK_ID: "cmtask000000001",
  FIXLOOP_ATTEMPT: "1",
  FIXLOOP_MODE: "investigate",
  FIXLOOP_API_URL: "https://api.example.test",
  FIXLOOP_ANTHROPIC_API_KEY: "sk-ant-test-123456",
  GITHUB_WORKSPACE: process.cwd(),
};

/** A tiny in-memory Fixloop API. */
function fakeApi(opts: { exchangeStatus?: number; failFirstResult?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; auth: string; body?: unknown }> = [];
  let resultFailures = opts.failFirstResult ? 1 : 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, auth: String((init.headers as Record<string, string>).authorization), body });
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });
    if (path === "/api/agent/exchange") {
      return opts.exchangeStatus ? json(opts.exchangeStatus, { error: { code: "attempt_superseded", message: "stale" } }) : json(200, { token: "fljt_abc", expiresAt: "x" });
    }
    if (path.endsWith("/events")) return json(200, { stored: true });
    if (path.endsWith("/result")) {
      if (resultFailures-- > 0) return json(503, { error: { code: "unavailable", message: "try later" } });
      return json(200, { duplicate: false });
    }
    if (path.startsWith("/api/agent/tasks/")) return json(200, payload());
    return json(404, {});
  }) as unknown as typeof fetch;
  return { api: new FixloopApi({ baseUrl: env.FIXLOOP_API_URL, fetchImpl, backoffMs: 1 }), calls };
}

describe("api client", () => {
  it("redacts every string in the result before it leaves the runner, including registered secrets", async () => {
    const { api, calls } = fakeApi();
    addSecret("customer-db-password-xyz");
    await api.exchange("oidc", { taskId: "t", attempt: 1, mode: "fix" });
    await api.postResult("t", {
      attempt: 1,
      outcome: "succeeded",
      result: { summary: "uses sk-ant-api03-SECRETSECRETSECRETSECRET", tests: { output_excerpt: "pw customer-db-password-xyz" }, pr: { url: "https://github.com/a/b/pull/1" } },
    });
    const sent = JSON.stringify(calls.find((c) => c.path.endsWith("/result"))!.body);
    expect(sent).not.toContain("SECRETSECRET");
    expect(sent).not.toContain("customer-db-password-xyz");
    expect(sent).toContain("https://github.com/a/b/pull/1");
  });
});

describe("main", () => {
  it("exchanges, fetches, runs and posts the result with the job token", async () => {
    const { api, calls } = fakeApi({ failFirstResult: true });
    const out = await main({
      env,
      api,
      getIdToken: async (aud) => {
        expect(aud).toBe("https://api.example.test");
        return "oidc.jwt.token";
      },
      runTask: async (p, ctx) => {
        ctx.reporter.event("progress", "working");
        return { attempt: p.task.attempt, outcome: "succeeded", result: { checks: [] } };
      },
    });
    expect(out.ok).toBe(true);
    expect(calls[0]).toMatchObject({ path: "/api/agent/exchange", auth: "Bearer oidc.jwt.token", body: { taskId: "cmtask000000001", attempt: 1, mode: "investigate" } });
    expect(calls.filter((c) => c.path !== "/api/agent/exchange").every((c) => c.auth === "Bearer fljt_abc")).toBe(true);
    // Retried after a 503.
    expect(calls.filter((c) => c.path.endsWith("/result"))).toHaveLength(2);
  });

  it("a crash inside the task is reported as a failed result", async () => {
    const { api, calls } = fakeApi();
    const out = await main({
      env,
      api,
      getIdToken: async () => "jwt",
      runTask: async () => {
        throw new Error("boom with sk-ant-abcdefghijklmnop");
      },
    });
    expect(out.ok).toBe(false);
    const result = calls.find((c) => c.path.endsWith("/result"))?.body as { outcome: string; failure: { category: string; summary: string } };
    expect(result.outcome).toBe("failed");
    expect(result.failure.category).toBe("internal");
    expect(result.failure.summary).not.toContain("abcdefghijklmnop");
  });

  it("a stale attempt stops before doing any work", async () => {
    const { api, calls } = fakeApi({ exchangeStatus: 409 });
    let ran = false;
    const out = await main({ env, api, getIdToken: async () => "jwt", runTask: async () => ((ran = true), { attempt: 1, outcome: "succeeded", result: {} }) });
    expect(out.ok).toBe(false);
    expect(out.summary).toMatch(/no longer current/);
    expect(ran).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("missing id-token permission is explained", async () => {
    const { api } = fakeApi();
    const out = await main({
      env,
      api,
      getIdToken: async () => {
        throw new Error("Unable to get ACTIONS_ID_TOKEN_REQUEST_URL");
      },
    });
    expect(out.summary).toMatch(/id-token: write/);
  });

  it("job mode must match the task", async () => {
    const { api, calls } = fakeApi();
    const out = await main({ env: { ...env, FIXLOOP_MODE: "fix" }, api, getIdToken: async () => "jwt", runTask: async () => ({ attempt: 1, outcome: "succeeded", result: {} }) });
    expect(out.ok).toBe(false);
    const result = calls.find((c) => c.path.endsWith("/result"))?.body as { failure: { category: string } };
    expect(result.failure.category).toBe("invalid_input");
  });
});
