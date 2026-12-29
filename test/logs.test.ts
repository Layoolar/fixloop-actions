import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FixloopApi } from "../src/api.js";
import { PathGuard } from "../src/guards/paths.js";
import { InputError, parseLogSecrets, readInputs } from "../src/inputs.js";
import { buildLogSources } from "../src/logs/build.js";
import { cloudwatchSource, datadogSource, lokiSource, sentrySource, sigV4Headers, type LogSource } from "../src/logs/sources.js";
import { enforceEvidence, runInvestigate } from "../src/modes/investigate.js";
import { addSecret } from "../src/redact.js";
import { repoConfigSchema } from "../src/repo-config.js";
import { Reporter } from "../src/reporter.js";
import { LogToolbox } from "../src/tools/log-tools.js";
import { fakeQuery, goodOutput, payload, success } from "./fakes.js";

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: (url: string, init: RequestInit) => unknown, calls: Call[] = []) {
  return (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(respond(String(url), init)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const base = {
  FIXLOOP_TASK_ID: "abcdefghij1234",
  FIXLOOP_ATTEMPT: "1",
  FIXLOOP_API_URL: "https://api.example.com",
  FIXLOOP_ANTHROPIC_API_KEY: "sk-ant-test-key-123456",
};

describe("log-secrets input", () => {
  it("keeps known names with values, and is refused in fix mode", () => {
    expect(parseLogSecrets("SENTRY_AUTH_TOKEN=sntrys_abc\nDATADOG_API_KEY=\nOTHER=x\n LOKI_TOKEN = 1:abc ")).toEqual({ SENTRY_AUTH_TOKEN: "sntrys_abc", LOKI_TOKEN: "1:abc" });
    expect(readInputs({ ...base, FIXLOOP_MODE: "investigate", FIXLOOP_LOG_SECRETS: "SENTRY_AUTH_TOKEN=sntrys_abc" }).logSecrets).toEqual({ SENTRY_AUTH_TOKEN: "sntrys_abc" });
    expect(() => readInputs({ ...base, FIXLOOP_MODE: "fix", FIXLOOP_LOG_SECRETS: "SENTRY_AUTH_TOKEN=sntrys_abc" })).toThrow(InputError);
    // Unset secrets in the workflow give empty values: allowed in fix mode.
    expect(readInputs({ ...base, FIXLOOP_MODE: "fix", FIXLOOP_LOG_SECRETS: "SENTRY_AUTH_TOKEN=\n" }).mode).toBe("fix");
  });

  it("validates logs in .fixloop.yml", () => {
    expect(repoConfigSchema.parse({}).logs).toEqual({ lookback_hours: 24 });
    expect(repoConfigSchema.parse({ logs: { sentry: { org: "acme" } } }).logs.sentry).toEqual({ org: "acme", projects: [], url: "https://sentry.io" });
    expect(repoConfigSchema.safeParse({ logs: { loki: { url: "http://loki", selector: '{app="api"}' } } }).success).toBe(false);
    expect(repoConfigSchema.safeParse({ logs: { loki: { url: "https://loki", selector: "app=api" } } }).success).toBe(false);
    expect(repoConfigSchema.safeParse({ logs: { cloudwatch: { region: "mars-1", log_groups: ["/x"] } } }).success).toBe(false);
  });

  it("builds only sources that have keys, and says which are missing", () => {
    const cfg = repoConfigSchema.parse({ logs: { sentry: { org: "acme" }, datadog: {}, cloudwatch: { region: "eu-west-1", log_groups: ["/aws/lambda/api"] } } }).logs;
    const warnings: string[] = [];
    const sources = buildLogSources(cfg, { SENTRY_AUTH_TOKEN: "t", DATADOG_API_KEY: "k" }, { AWS_ACCESS_KEY_ID: "AKIA1", AWS_SECRET_ACCESS_KEY: "s" }, (m) => warnings.push(m));
    expect(sources.map((s) => s.name)).toEqual(["sentry", "cloudwatch"]);
    expect(warnings).toEqual([expect.stringContaining("DATADOG_APP_KEY")]);
  });
});

describe("log sources", () => {
  it("Sentry: per-project search and the latest event's stack", async () => {
    const calls: Call[] = [];
    const f = fakeFetch((url) =>
      url.includes("/events/latest/")
        ? { dateCreated: "2026-12-29T10:00:00Z", entries: [{ type: "exception", data: { values: [{ type: "TypeError", value: "x is undefined", stacktrace: { frames: [{ filename: "src/payouts.ts", function: "settle", lineNo: 42, inApp: true }] } }] } }], tags: [{ key: "release", value: "1.2.3" }] }
        : [{ id: "101", shortId: "API-1", title: "TypeError: x is undefined", culprit: "settle", level: "error", count: "12", userCount: 3, lastSeen: "2026-12-29T10:00:00Z", firstSeen: "2026-12-28T10:00:00Z" }],
    calls);
    const s = sentrySource({ token: "sntrys_x", org: "acme", projects: ["api"], url: "https://sentry.io" }, f);
    const r = await s.search({ query: "is:unresolved payout", minutes: 60, limit: 10 });
    expect(calls[0]!.url).toMatch(/^https:\/\/sentry\.io\/api\/0\/projects\/acme\/api\/issues\/\?query=is%3Aunresolved\+payout/);
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer sntrys_x");
    expect(r[0]).toMatchObject({ message: "TypeError: x is undefined", meta: { id: "101", events: 12, users: 3 } });
    const d = await s.details!("101");
    expect(d).toContain("at settle (src/payouts.ts:42)");
    expect(d).toContain("release=1.2.3");
    await expect(s.details!("../x")).rejects.toThrow("numeric");
  });

  it("Datadog: one search call with the base filter", async () => {
    const calls: Call[] = [];
    const s = datadogSource({ apiKey: "dd-api", appKey: "dd-app", site: "datadoghq.eu", baseQuery: "service:api" }, fakeFetch(() => ({ data: [{ attributes: { timestamp: "t", message: "payout failed", service: "api", status: "error" } }] }), calls));
    const r = await s.search({ query: "@order_id:1042", minutes: 30, limit: 5 });
    expect(calls[0]!.url).toBe("https://api.datadoghq.eu/api/v2/logs/events/search");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ filter: { query: "service:api @order_id:1042", from: "now-30m" }, page: { limit: 5 } });
    expect(r).toEqual([{ time: "t", message: "payout failed", meta: { service: "api", status: "error" } }]);
  });

  it("CloudWatch: signed FilterLogEvents per log group, newest first", async () => {
    const calls: Call[] = [];
    const f = fakeFetch((_u, init) => {
      const group = JSON.parse(String(init.body)).logGroupName as string;
      return { events: [{ timestamp: group === "/a" ? 1000 : 2000, message: `err in ${group}`, logStreamName: "s" }] };
    }, calls);
    const s = cloudwatchSource({ region: "eu-west-1", logGroups: ["/a", "/b"], accessKeyId: "AKIA1", secretAccessKey: "secret" }, f);
    const r = await s.search({ query: "ERROR", minutes: 60, limit: 10 });
    expect(r.map((e) => e.message)).toEqual(["err in /b", "err in /a"]);
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe("https://logs.eu-west-1.amazonaws.com/");
    expect(h["x-amz-target"]).toBe("Logs_20140328.FilterLogEvents");
    expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA1\/\d{8}\/eu-west-1\/logs\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/);
  });

  it("SigV4 signatures depend on the body and the time", () => {
    const now = new Date("2026-12-29T10:00:00Z");
    const sign = (body: string, at = now) => sigV4Headers({ region: "us-east-1", service: "logs", host: "logs.us-east-1.amazonaws.com", target: "T", body, accessKeyId: "A", secretAccessKey: "S", now: at }).authorization;
    expect(sign("{}")).toBe(sign("{}"));
    expect(sign("{}")).not.toBe(sign('{"a":1}'));
    expect(sign("{}")).not.toBe(sign("{}", new Date("2026-12-29T10:00:01Z")));
  });

  it("Loki: plain text is matched within the selector; LogQL passes through; user:key is basic auth", async () => {
    const calls: Call[] = [];
    const s = lokiSource({ url: "https://logs.example.com", token: "123:glc_key", selector: '{app="api"}' }, fakeFetch(() => ({ data: { result: [{ stream: { app: "api" }, values: [["1735466400000000000", "payout 12 failed"]] }] } }), calls));
    const r = await s.search({ query: "payout 12", minutes: 60, limit: 10 });
    expect(new URL(calls[0]!.url).searchParams.get("query")).toBe('{app="api"} |= "payout 12"');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from("123:glc_key").toString("base64")}`);
    expect(r[0]).toMatchObject({ message: "payout 12 failed", meta: { labels: "app=api" } });
    await s.search({ query: '{app="web"} |= "x"', minutes: 5, limit: 1 });
    expect(new URL(calls[1]!.url).searchParams.get("query")).toBe('{app="web"} |= "x"');
  });
});

const fakeSource = (entries: Array<{ time: string; message: string }>, fail = false): LogSource => ({
  name: "datadog",
  describe: () => "datadog: test logs",
  async search() {
    if (fail) throw new Error("Datadog answered 500");
    return entries;
  },
});

describe("LogToolbox", () => {
  it("logs every search with an id, caps the time window, and redacts secrets in results", async () => {
    addSecret("sk-live-0123456789abcdef");
    const box = new LogToolbox([fakeSource([{ time: "t", message: "charge failed key=sk-live-0123456789abcdef" }])], 120);
    const ok = await box.search("datadog", "status:error", 10_000, 500);
    expect(ok.content[0]!.text).toMatch(/^l1: 1 result\(s\) from datadog, last 120 min/);
    expect(ok.content[0]!.text).not.toContain("sk-live-0123456789abcdef");
    const bad = await box.search("sentry", "x");
    expect(bad.isError).toBe(true);
    expect(box.log).toEqual([{ id: "l1", source: "datadog", query: "status:error", count: 1, duration_ms: expect.any(Number), error: null }]);
    const failing = new LogToolbox([fakeSource([], true)], 60);
    await failing.search("datadog", "x");
    expect(failing.log[0]).toMatchObject({ id: "l1", error: "Datadog answered 500" });
  });
});

describe("investigate with logs", () => {
  let ws: string;
  beforeAll(() => {
    ws = mkdtempSync(join(tmpdir(), "fixloop-logs-"));
  });
  afterAll(() => rmSync(ws, { recursive: true, force: true }));

  it("keeps log evidence only for searches that ran, and reports them", async () => {
    const box = new LogToolbox([fakeSource([{ time: "t", message: "x" }])], 60);
    await box.search("datadog", "ok");
    const out = enforceEvidence(
      { ...goodOutput, facts: [{ statement: "Errors at 10:00", evidence: [{ type: "log", ref: "l1" }] }, { statement: "Made up", evidence: [{ type: "log", ref: "l7" }] }] } as never,
      [],
      ws,
      new PathGuard(ws),
      box.log,
    );
    expect(out.facts.map((f) => f.statement)).toEqual(["Errors at 10:00"]);
    expect(out.hypotheses).toContain("(unverified) Made up");

    const events: string[] = [];
    const reporter = new Reporter({ postEvent: async (_t: string, _a: number, _ty: string, m: string) => void events.push(m) } as unknown as FixloopApi, "t", 1);
    const seen: { options?: { allowedTools?: string[] }; prompt?: string } = {};
    const res = await runInvestigate(payload(), {
      workspace: ws,
      auth: { kind: "api_key", value: "sk-ant-test-123456" },
      databaseUrl: "",
      config: repoConfigSchema.parse({}),
      guard: new PathGuard(ws),
      reporter,
      logSources: [fakeSource([])],
      queryImpl: fakeQuery([success(goodOutput)], seen as never),
    });
    expect(res.outcome).toBe("succeeded");
    expect(seen.prompt).toContain("<log_sources>");
    expect(seen.options?.allowedTools).toContain("mcp__fixloop_logs__search_logs");
    expect(events).toContain("Log sources (read-only): datadog");
  });
});
