import type { LogSecrets } from "../inputs.js";
import type { RepoConfig } from "../repo-config.js";
import { cloudwatchSource, datadogSource, lokiSource, sentrySource, type LogSource } from "./sources.js";

/**
 * The log sources this job can use: configured in .fixloop.yml and with a key in log-secrets.
 * AWS keys may also come from the job's environment (aws-actions/configure-aws-credentials).
 */
export function buildLogSources(cfg: RepoConfig["logs"], secrets: LogSecrets, env: NodeJS.ProcessEnv, warn: (message: string) => void): LogSource[] {
  const out: LogSource[] = [];
  if (cfg.sentry) {
    if (secrets.SENTRY_AUTH_TOKEN) out.push(sentrySource({ token: secrets.SENTRY_AUTH_TOKEN, org: cfg.sentry.org, projects: cfg.sentry.projects, url: cfg.sentry.url }));
    else warn("logs.sentry is configured but SENTRY_AUTH_TOKEN is not in log-secrets");
  }
  if (cfg.datadog) {
    if (secrets.DATADOG_API_KEY && secrets.DATADOG_APP_KEY) out.push(datadogSource({ apiKey: secrets.DATADOG_API_KEY, appKey: secrets.DATADOG_APP_KEY, site: cfg.datadog.site, baseQuery: cfg.datadog.query }));
    else warn("logs.datadog is configured but DATADOG_API_KEY and DATADOG_APP_KEY are not both in log-secrets");
  }
  if (cfg.cloudwatch) {
    const id = secrets.AWS_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
    const key = secrets.AWS_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
    const session = secrets.AWS_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN;
    if (id && key) out.push(cloudwatchSource({ region: cfg.cloudwatch.region, logGroups: cfg.cloudwatch.log_groups, accessKeyId: id, secretAccessKey: key, sessionToken: session || undefined }));
    else warn("logs.cloudwatch is configured but no AWS keys were found (log-secrets or the job's AWS credentials)");
  }
  if (cfg.loki) {
    if (secrets.LOKI_TOKEN) out.push(lokiSource({ url: cfg.loki.url, token: secrets.LOKI_TOKEN, selector: cfg.loki.selector }));
    else warn("logs.loki is configured but LOKI_TOKEN is not in log-secrets");
  }
  return out;
}
