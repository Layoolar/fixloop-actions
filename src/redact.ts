// Same patterns as fixloop-api/src/lib/redact.ts. A safety net for free text that leaves the
// runner (events, results, PR bodies); not a guarantee.

const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, "[REDACTED_ANTHROPIC_KEY]"],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED_API_KEY]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED_TELEGRAM_TOKEN]"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_JWT]"],
  [/\b(Bearer|token)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "$1 [REDACTED]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1$2:[REDACTED]@"],
  [/\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1$2[REDACTED]"],
];

const exact = new Set<string>();

/** Registers a secret value (API key, DB URL, token) so it is removed verbatim wherever it appears. */
export function addSecret(value: string | undefined): void {
  if (value && value.length >= 6) exact.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const s of exact) out = out.split(s).join("[REDACTED]");
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** Redacts every string inside a JSON value, keeping its shape. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

export function redactAndBound(text: string, maxChars: number): string {
  const r = redact(text);
  return r.length > maxChars ? `${r.slice(0, maxChars)}…[truncated]` : r;
}
