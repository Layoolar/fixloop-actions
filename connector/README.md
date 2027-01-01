# Fixloop database connector

Lets investigations on GitHub's runners read a Postgres database that is only reachable inside your network. The connector runs next to the database; only its HTTPS port is exposed.

## What you do

1. Create a read-only database user (see the Fixloop docs, "Read-only Postgres user").
2. Build the image from the root of this repo:
   ```sh
   npm ci && npm run build        # or use the committed dist/connector.mjs
   docker build -f connector/Dockerfile -t fixloop-connector .
   ```
3. Make a token: `openssl rand -hex 32`.
4. Run it inside your network:
   ```sh
   docker run -d --name fixloop-connector -p 8080:8080 \
     -e DATABASE_URL='postgresql://support_readonly:PASSWORD@db.internal:5432/app' \
     -e CONNECTOR_TOKEN='<token>' \
     -e SCHEMAS=public \
     fixloop-connector
   ```
5. Put HTTPS in front (your load balancer or reverse proxy), or mount a certificate and set `TLS_CERT_FILE` and `TLS_KEY_FILE`.
6. In the investigation-home repo, set the secret `FIXLOOP_DATABASE_URL` to `https://fixloop:<token>@your-connector-host`.
7. Run the connection test on Fixloop's Setup page.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | Postgres URL of the read-only user |
| `CONNECTOR_TOKEN` | required | At least 32 characters |
| `SCHEMAS` | `public` | Schemas it will ever read (comma-separated) |
| `ALLOWED_TABLES` | all | Only these tables (`table` or `schema.table`) |
| `REDACT_COLUMNS` | none | Always hidden (`table.column`, `*.column`) |
| `ROW_LIMIT` | 200 | Most rows per query (max 1000) |
| `STATEMENT_TIMEOUT_MS` | 10000 | Longest query time |
| `REQUESTS_PER_MINUTE` | 120 | Over this, requests get 429 |
| `PORT` | 8080 | |

## What it enforces

- Token check on every request (`GET /health` is open, for health checks).
- One plain `SELECT` per request (the same check as the Action), in a read-only transaction with the timeout and row limit.
- Password, token, key and card columns are masked, plus `REDACT_COLUMNS`.
- The Action's `.fixloop.yml` rules can only narrow these settings.
- Each query is logged to stdout as JSON (text, row count, time). Rows are never logged.
- Connection errors go back without host names or users.
