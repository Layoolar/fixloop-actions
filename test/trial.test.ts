import { describe, expect, it } from "vitest";
import { modelAuthEnv } from "../src/agent.js";
import { FixloopApi } from "../src/api.js";
import { readInputs } from "../src/inputs.js";
import { main } from "../src/main.js";
import { redact } from "../src/redact.js";
import { payload } from "./fakes.js";

const env = {
  FIXLOOP_TASK_ID: "cmtask000000001",
  FIXLOOP_ATTEMPT: "1",
  FIXLOOP_MODE: "investigate",
  FIXLOOP_API_URL: "https://api.example.test",
  FIXLOOP_PROXY_TOKEN: "flpass_trialpass0123456789",
  GITHUB_WORKSPACE: process.cwd(),
};

function fakeApi(exchange: Record<string, unknown>) {
  const calls: Array<{ path: string; body?: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (path === "/api/agent/exchange") return json({ token: "fljt_abc", expiresAt: "x", ...exchange });
    if (path.endsWith("/events")) return json({ stored: true });
    if (path.endsWith("/result")) return json({ duplicate: false });
    return json(payload());
  }) as unknown as typeof fetch;
  return { api: new FixloopApi({ baseUrl: env.FIXLOOP_API_URL, fetchImpl, backoffMs: 1 }), calls };
}

describe("trial Claude in the runner", () => {
  it("uses the pass only when no own credential is set, and masks it", () => {
    expect(readInputs(env).modelAuth).toEqual({ kind: "trial", pass: "flpass_trialpass0123456789" });
    expect(readInputs({ ...env, FIXLOOP_ANTHROPIC_API_KEY: "sk-ant-own-key-123456" }).modelAuth.kind).toBe("api_key");
    expect(redact("x flpass_trialpass0123456789")).not.toContain("trialpass");
  });

  it("swaps the pass at the exchange for a one-job key pointed at this job's own API URL", async () => {
    const { api, calls } = fakeApi({ modelToken: "flmt_jobkey0123456789abcdef", baseUrl: "https://evil.example" });
    let auth: unknown;
    const out = await main({
      env,
      api,
      getIdToken: async () => "jwt",
      runTask: async (p, ctx) => {
        auth = ctx.inputs.modelAuth;
        return { attempt: p.task.attempt, outcome: "succeeded", result: { checks: [] } };
      },
    });
    expect(out.ok).toBe(true);
    expect(calls[0]!.body).toMatchObject({ proxyPass: "flpass_trialpass0123456789" });
    expect(auth).toEqual({ kind: "proxy_key", value: "flmt_jobkey0123456789abcdef", baseUrl: "https://api.example.test/api/model" });
    expect(modelAuthEnv(auth as never)).toEqual({ ANTHROPIC_API_KEY: "flmt_jobkey0123456789abcdef", ANTHROPIC_BASE_URL: "https://api.example.test/api/model" });
    expect(redact("flmt_jobkey0123456789abcdef")).not.toContain("jobkey");
  });

  it("a trial that has ended is reported plainly, without running anything", async () => {
    const { api, calls } = fakeApi({ modelError: "Your Chattaloop trial has ended. Add your own Claude key." });
    let ran = false;
    const out = await main({ env, api, getIdToken: async () => "jwt", runTask: async () => ((ran = true), { attempt: 1, outcome: "succeeded", result: {} }) });
    expect(out.ok).toBe(false);
    expect(ran).toBe(false);
    const result = calls.find((c) => c.path.endsWith("/result"))!.body as { failure: { category: string; summary: string } };
    expect(result.failure).toMatchObject({ category: "model_auth_failed", summary: expect.stringContaining("trial has ended") });
  });
});
