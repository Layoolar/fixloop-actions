# Fixloop Action

Open-source GitHub Action that runs Fixloop (working name) jobs **inside your own GitHub Actions runner**, using **your own Anthropic API key or your own Claude subscription** (Pro, Max, Team or Enterprise).

- **Investigate** jobs read your code and run read-only SQL against your database. They have no shell and cannot edit files.
- **Fix** jobs edit code, run your configured test command and open a pull request. They never receive your database URL.

Fixloop's servers never receive your source code, your database password, your Anthropic key or your Claude token. What goes back: the diagnosis, the draft reply, the SQL text with row counts (rows only if you set `share_query_results: true`) and the list of files read.

## Setup

1. Copy [`templates/fixloop.yml`](templates/fixloop.yml) to `.github/workflows/fixloop.yml`. Replace `<FIXLOOP_ACTION_REF>` (this Action, pinned to a commit SHA) and `<FIXLOOP_API_URL>`.
2. Add secrets:
   - Claude, one of:
     - `CLAUDE_CODE_OAUTH_TOKEN`: use your Claude subscription. Run `claude setup-token` on your machine (needs Pro, Max, Team or Enterprise) and paste the token. It lasts one year, and runs count against the usage limits of the person who made it.
     - `ANTHROPIC_API_KEY`: an API key, billed per use. An org secret works for every repo.
     - If both are set, the API key is used. The API key is the default: you own the spend. Using a subscription token in a paid product needs Anthropic's approval.
   - `FIXLOOP_DATABASE_URL` in the investigation-home repo only. Use a **read-only** database user.
   - Optional, for log search: `SENTRY_AUTH_TOKEN` (scopes `event:read`, `project:read`), `DATADOG_API_KEY` + `DATADOG_APP_KEY` (`logs_read_data`), `LOKI_TOKEN` (`user:token` for Grafana Cloud), `FIXLOOP_AWS_ACCESS_KEY_ID` + `FIXLOOP_AWS_SECRET_ACCESS_KEY` (only `logs:FilterLogEvents` on your log groups). Investigate jobs only.
3. Optional: add `.fixloop.yml` to the repo root.

```yaml
version: 1
model: claude-opus-5-5        # optional
install: npm ci               # fix jobs: runs before the agent
test: npm test                # fix jobs: the only command they may run
test_timeout_minutes: 10
protected_paths: ["src/billing/**"]   # added to the built-in list
database:
  schemas: [public]
  allowed_tables: []          # empty = every table in the schemas
  redact_columns: ["users.email", "*.api_key"]
  row_limit: 50
  statement_timeout_ms: 5000
share_query_results: false
logs:                         # optional: which log tools investigations get
  lookback_hours: 24          # searches never go further back
  sentry: { org: acme, projects: [api] }
  datadog: { site: datadoghq.eu, query: "service:api" }
  cloudwatch: { region: eu-west-1, log_groups: [/aws/lambda/api] }
  loki: { url: "https://logs-prod-012.grafana.net", selector: '{app="api"}' }
```

Log search is read-only. Each search gets an id (`l1`, `l2`…) that facts must cite, like SQL queries. The query text and result count go back to Fixloop; the log lines do not, unless the agent quotes them in its findings. Secrets in results are masked.

## Private databases

If the database is only reachable inside your network, either:

- run the jobs on your own runner inside that network (repository variable `FIXLOOP_RUNS_ON`, e.g. `["self-hosted","fixloop"]`), or
- run the [connector](connector/README.md) next to the database and set `FIXLOOP_DATABASE_URL` to `https://fixloop:<token>@your-connector-host`.

## What protects your code and data

- **No Fixloop secret in your repo.** The job proves who it is with GitHub OIDC; Fixloop checks the repo ID, owner ID, event and workflow file, then issues a 45-minute token for that one task.
- **Locked-down agent.** Investigate: `Read`, `Glob`, `Grep` + two SQL tools. No shell, no web, no edits. Fix: `Read`, `Glob`, `Grep`, `Edit`, `Write` + one `run_tests` tool that runs only your configured `test` command (8 runs max). No shell, no web.
- **Fix jobs check the change before pushing.** No PR if nothing changed, if a protected path was touched (`.github/`, `.fixloop.yml`, `.env*`, keys, Dockerfiles, Terraform/k8s/Helm, your `protected_paths`), or if an added line looks like a secret. Tests run once more at the end; if they fail, the PR is opened as a **draft**. The PR goes to a new `fixloop/…` branch, never your default branch, and is never merged by Fixloop.
- **Install and tests get a clean environment.** No Anthropic key or Claude token, no GitHub token, no DB URL. The GitHub token is used only for the final `git push` and the PR call, passed per command (it is never written to `.git/config`).
- **GitHub setting needed for fix jobs:** Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests".
- **Path guard.** The agent can't read outside the checkout, `.git`, `.env*`, keys or credential files. Secret-looking files are moved out of the checkout for the duration of the run, so even content search can't surface them.
- **SQL, five layers.** (1) A parser accepts one plain `SELECT` / `WITH … SELECT` on allowed tables, with no side-effect functions. (2) Every query runs in `BEGIN READ ONLY` with a statement timeout, over Postgres's single-statement protocol. (3) Row limit. (4) Password, token, key, card and configured columns are redacted. (5) Your read-only DB user.
- **Evidence is checked.** SQL evidence must name a query that ran in this job; code evidence must name a real file. Anything else is downgraded to a hypothesis.
- **Redaction** of known secret shapes and of your own secret values on everything sent back.

## Agent SDK settings (verified against `@anthropic-ai/claude-agent-sdk` 0.3.354)

| Option | Value | Why |
|---|---|---|
| `settingSources` | `[]` | Never load `.claude/settings*.json` or `CLAUDE.md` from the repo or runner: they can define hooks that run shell commands |
| `tools` | exact list per mode | Only these built-in tools exist for the agent |
| `allowedTools` | same list + `mcp__fixloop__*` | Run without approval |
| `disallowedTools` | Bash, WebFetch, WebSearch, Task, Agent, … | Belt and braces |
| `permissionMode` | `dontAsk` | Anything not pre-approved is denied |
| `hooks.PreToolUse` | path guard, `onFailure: "block"` | A hook deny applies in every permission mode; a crashing hook blocks the call |
| `env` | PATH, HOME, TMPDIR, the Anthropic key or Claude subscription token (only one), a fresh `CLAUDE_CONFIG_DIR`, telemetry off | Replaces the whole environment: no GitHub token or DB URL reaches the agent process |
| `outputFormat` | JSON schema from Fixloop | Result arrives in `structured_output` and is validated again |
| `maxTurns`, timeout | from the task (investigate: 30 turns, 17 minutes; fix: 60 turns) | Bounded cost and time |
| `persistSession` | `false` | No transcript left on the runner |
| `pathToClaudeCodeExecutable` | the pinned runtime installed by `action.yml` | Runtime matches the bundled SDK |

Smoke-tested by starting the real runtime with these options (it reported an invalid key correctly).

## Development

```bash
pnpm install
pnpm test        # set FIXLOOP_TEST_PG_URL to a throwaway Postgres DB to run the database tests
pnpm typecheck
pnpm lint
pnpm build       # writes dist/index.mjs (committed)
```

Why a composite action: the Claude Agent SDK runs a native Claude Code binary shipped as a per-platform npm package. That binary can't be bundled, so `action.yml` installs the exact version pinned in `runtime-version.txt`, then runs `dist/index.mjs`. `pnpm build` fails if the pin and the bundled SDK version differ.

The task contract is copied from `fixloop-api/src/tasks/contract.ts` into `src/contract.ts`. Change both together.
