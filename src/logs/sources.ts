import { createHash, createHmac } from "node:crypto";

// Read-only log and error sources (step 8). Every call runs here, in the customer's own runner,
// with their own keys; Fixloop never sees the keys or the raw log lines (only what the agent
// cites, redacted, like SQL rows).

export type LogSourceName = "sentry" | "datadog" | "cloudwatch" | "loki";

export interface LogEntry {
  time: string;
  message: string;
  /** Short context: level, service, logger, culprit, counts. */
  meta?: Record<string, string | number>;
}

export interface LogSearch {
  query: string;
  /** How far back, in minutes. */
  minutes: number;
  limit: number;
}

export interface LogSource {
  name: LogSourceName;
  /** One line for the prompt: what this source holds and how to query it. */
  describe(): string;
  search(q: LogSearch): Promise<LogEntry[]>;
  /** Sentry only: the latest event of an issue, with its stack trace. */
  details?(id: string): Promise<string>;
}

export class LogSourceError extends Error {}

type Fetch = typeof fetch;

async function getJson<T>(f: Fetch, label: string, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await f(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new LogSourceError(`Could not reach ${label}`);
  }
  if (res.status === 401 || res.status === 403) throw new LogSourceError(`${label} refused the credentials (${res.status})`);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new LogSourceError(`${label} answered ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

const cut = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---- Sentry ----

export function sentrySource(opts: { token: string; org: string; projects: string[]; url: string }, f: Fetch = fetch): LogSource {
  const base = opts.url.replace(/\/$/, "");
  const headers = { authorization: `Bearer ${opts.token}` };
  return {
    name: "sentry",
    describe: () =>
      `sentry: errors for org "${opts.org}"${opts.projects.length ? ` (projects ${opts.projects.join(", ")})` : ""}. Query is Sentry search syntax, e.g. "is:unresolved payout" or "user.id:42". Results are issues; use get_error_details with an issue id for the stack trace.`,
    async search(q) {
      type Issue = { id: string; shortId: string; title: string; culprit?: string; level?: string; count?: string; userCount?: number; lastSeen: string; firstSeen: string };
      const params = new URLSearchParams({ query: q.query, statsPeriod: q.minutes <= 24 * 60 ? "24h" : "14d", limit: String(q.limit), sort: "date" });
      const org = encodeURIComponent(opts.org);
      // Project slugs use the per-project endpoint; without projects, the whole organization.
      const urls = opts.projects.length ? opts.projects.map((p) => `${base}/api/0/projects/${org}/${encodeURIComponent(p)}/issues/?${params}`) : [`${base}/api/0/organizations/${org}/issues/?${params}`];
      const issues: Issue[] = [];
      for (const url of urls) issues.push(...(await getJson<Issue[]>(f, "Sentry", url, { headers })));
      return issues
        .sort((x, y) => y.lastSeen.localeCompare(x.lastSeen))
        .slice(0, q.limit)
        .map((i) => ({
          time: i.lastSeen,
          message: cut(i.title),
          meta: { id: i.id, short_id: i.shortId, culprit: cut(i.culprit ?? "", 200), level: i.level ?? "", events: Number(i.count ?? 0), users: i.userCount ?? 0, first_seen: i.firstSeen },
        }));
    },
    async details(id) {
      if (!/^\d{1,20}$/.test(id)) throw new LogSourceError("Pass the numeric issue id from search_logs");
      const ev = await getJson<{
        message?: string;
        dateCreated?: string;
        tags?: Array<{ key: string; value: string }>;
        entries?: Array<{ type: string; data?: { values?: Array<{ type?: string; value?: string; stacktrace?: { frames?: Array<{ filename?: string; function?: string; lineNo?: number; inApp?: boolean }> } }> } }>;
      }>(f, "Sentry", `${base}/api/0/organizations/${encodeURIComponent(opts.org)}/issues/${id}/events/latest/`, { headers });
      const lines = [`Latest event ${ev.dateCreated ?? ""}${ev.message ? `: ${cut(ev.message, 400)}` : ""}`];
      for (const e of ev.entries ?? []) {
        if (e.type !== "exception") continue;
        for (const v of e.data?.values ?? []) {
          lines.push(`${v.type ?? "Error"}: ${cut(v.value ?? "", 400)}`);
          const frames = (v.stacktrace?.frames ?? []).filter((fr) => fr.inApp !== false).slice(-12);
          for (const fr of frames) lines.push(`  at ${fr.function ?? "?"} (${fr.filename ?? "?"}:${fr.lineNo ?? "?"})`);
        }
      }
      const tags = (ev.tags ?? []).filter((t) => ["environment", "release", "transaction", "url", "browser", "os"].includes(t.key));
      if (tags.length) lines.push(`Tags: ${tags.map((t) => `${t.key}=${cut(t.value, 120)}`).join(", ")}`);
      return lines.join("\n");
    },
  };
}

// ---- Datadog ----

export function datadogSource(opts: { apiKey: string; appKey: string; site: string; baseQuery: string }, f: Fetch = fetch): LogSource {
  return {
    name: "datadog",
    describe: () => `datadog: logs (Datadog log search syntax, e.g. "status:error @order_id:1042")${opts.baseQuery ? `, always filtered by ${opts.baseQuery}` : ""}.`,
    async search(q) {
      const query = [opts.baseQuery, q.query].filter(Boolean).join(" ");
      const r = await getJson<{ data?: Array<{ attributes: { timestamp: string; message?: string; service?: string; status?: string; host?: string } }> }>(
        f,
        "Datadog",
        `https://api.${opts.site}/api/v2/logs/events/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "DD-API-KEY": opts.apiKey, "DD-APPLICATION-KEY": opts.appKey },
          body: JSON.stringify({ filter: { query, from: `now-${q.minutes}m`, to: "now" }, page: { limit: q.limit }, sort: "-timestamp" }),
        },
      );
      return (r.data ?? []).map((d) => ({ time: d.attributes.timestamp, message: cut(d.attributes.message ?? ""), meta: { service: d.attributes.service ?? "", status: d.attributes.status ?? "" } }));
    },
  };
}

// ---- CloudWatch Logs (AWS Signature Version 4, no SDK) ----

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const hmac = (key: Buffer | string, s: string) => createHmac("sha256", key).update(s, "utf8").digest();

export function sigV4Headers(opts: {
  region: string;
  service: string;
  host: string;
  target: string;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}): Record<string, string> {
  const now = opts.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    host: opts.host,
    "x-amz-date": amzDate,
    "x-amz-target": opts.target,
    ...(opts.sessionToken ? { "x-amz-security-token": opts.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonical = ["POST", "/", "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), sha256Hex(opts.body)].join("\n");
  const scope = `${day}/${opts.region}/${opts.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${opts.secretAccessKey}`, day), opts.region), opts.service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  const { host: _host, ...rest } = headers;
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

export function cloudwatchSource(opts: { region: string; logGroups: string[]; accessKeyId: string; secretAccessKey: string; sessionToken?: string }, f: Fetch = fetch): LogSource {
  const host = `logs.${opts.region}.amazonaws.com`;
  return {
    name: "cloudwatch",
    describe: () => `cloudwatch: log groups ${opts.logGroups.join(", ")} (CloudWatch filter pattern, e.g. "ERROR" or "\\"order 1042\\""; empty matches everything).`,
    async search(q) {
      const out: LogEntry[] = [];
      const end = Date.now();
      for (const group of opts.logGroups) {
        const body = JSON.stringify({ logGroupName: group, filterPattern: q.query, startTime: end - q.minutes * 60_000, endTime: end, limit: q.limit });
        const r = await getJson<{ events?: Array<{ timestamp: number; message: string; logStreamName?: string }> }>(f, "CloudWatch", `https://${host}/`, {
          method: "POST",
          headers: sigV4Headers({ region: opts.region, service: "logs", host, target: "Logs_20140328.FilterLogEvents", body, accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey, sessionToken: opts.sessionToken }),
          body,
        });
        for (const e of r.events ?? []) out.push({ time: new Date(e.timestamp).toISOString(), message: cut(e.message.trim()), meta: { group, stream: cut(e.logStreamName ?? "", 120) } });
      }
      return out.sort((a, b) => b.time.localeCompare(a.time)).slice(0, q.limit);
    },
  };
}

// ---- Grafana Loki ----

export function lokiSource(opts: { url: string; token: string; selector: string }, f: Fetch = fetch): LogSource {
  const base = opts.url.replace(/\/$/, "");
  // user:password means basic auth (Grafana Cloud: instance id and API key); otherwise a bearer token.
  const auth = opts.token.includes(":") ? `Basic ${Buffer.from(opts.token).toString("base64")}` : `Bearer ${opts.token}`;
  return {
    name: "loki",
    describe: () => `loki: logs selected by ${opts.selector}. Pass plain text to match lines, or a full LogQL query starting with "{".`,
    async search(q) {
      const text = q.query.trim();
      const logql = text.startsWith("{") ? text : `${opts.selector}${text ? ` |= ${JSON.stringify(text)}` : ""}`;
      const endNs = BigInt(Date.now()) * 1_000_000n;
      const startNs = endNs - BigInt(q.minutes) * 60_000_000_000n;
      const params = new URLSearchParams({ query: logql, start: String(startNs), end: String(endNs), limit: String(q.limit), direction: "backward" });
      const r = await getJson<{ data?: { result?: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> } }>(f, "Loki", `${base}/loki/api/v1/query_range?${params}`, { headers: { authorization: auth } });
      const out: LogEntry[] = [];
      for (const s of r.data?.result ?? []) {
        const labels = Object.entries(s.stream).slice(0, 4).map(([k, v]) => `${k}=${v}`).join(",");
        for (const [ns, line] of s.values) out.push({ time: new Date(Number(BigInt(ns) / 1_000_000n)).toISOString(), message: cut(line.trim()), meta: { labels: cut(labels, 200) } });
      }
      return out.sort((a, b) => b.time.localeCompare(a.time)).slice(0, q.limit);
    },
  };
}
