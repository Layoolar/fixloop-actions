import { ReadOnlyDb, type Database, type DbSettings, type QueryOutput } from "./database.js";

// A Fixloop connector runs next to a private database (connector/ in this repo). The workflow's
// database URL is then https://fixloop:<token>@connector.example.com instead of postgres://…
// The connector checks the SQL again and runs it read-only, so the token alone can't write.

const TIMEOUT_MS = 30_000;

export class ConnectorError extends Error {}

/** Connector address and token from an https:// database URL. http:// only for localhost (tests, port forwards). */
export function parseConnectorUrl(raw: string): { base: string; token: string } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConnectorError("The connector URL is not a valid URL");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new ConnectorError("The connector URL must use https://");
  const token = decodeURIComponent(u.password || u.username);
  if (token.length < 32) throw new ConnectorError("The connector URL has no token: use https://fixloop:<token>@host");
  return { base: `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`, token };
}

export const isConnectorUrl = (url: string) => /^https?:\/\//i.test(url.trim());

export class ConnectorDb implements Database {
  private readonly base: string;
  private readonly token: string;

  constructor(
    url: string,
    private readonly settings: DbSettings,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    ({ base: this.base, token: this.token } = parseConnectorUrl(url));
  }

  private async call<T>(path: string, body: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new ConnectorError(`Connector not reachable: ${(err as Error).message}`);
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
    if (res.status === 401) throw new ConnectorError("The connector refused the token");
    if (!res.ok) throw new ConnectorError(String(data.error ?? `Connector answered ${res.status}`).slice(0, 500));
    return data;
  }

  /** Rules from .fixloop.yml; the connector applies them on top of its own (it can only narrow). */
  private rules() {
    const s = this.settings;
    return { schemas: s.schemas, row_limit: s.rowLimit, statement_timeout_ms: s.statementTimeoutMs, redact_columns: s.redactColumns };
  }

  async connect(): Promise<void> {
    await this.ping();
  }

  async close(): Promise<void> {}

  async ping(): Promise<void> {
    await this.call("/v1/ping", {});
  }

  async describeSchema(): Promise<string> {
    return (await this.call<{ text: string }>("/v1/schema", this.rules())).text;
  }

  async query(sql: string): Promise<QueryOutput> {
    const r = await this.call<QueryOutput>("/v1/query", { ...this.rules(), sql });
    return { columns: r.columns, rows: r.rows, rowCount: r.rowCount, truncated: r.truncated, durationMs: r.durationMs };
  }
}

/** A postgres:// URL connects directly; an https:// URL goes through a Fixloop connector. */
export function openDatabase(url: string, settings: DbSettings): Database {
  return isConnectorUrl(url) ? new ConnectorDb(url, settings) : new ReadOnlyDb(url, settings);
}
