import { ConfigError, configFromEnv, createConnector } from "./server.js";

// Entry point of the connector container (dist/connector.mjs).
try {
  const cfg = configFromEnv(process.env);
  const port = Number(process.env.PORT || 8080);
  createConnector(cfg).listen(port, () => {
    console.log(
      JSON.stringify({
        time: new Date().toISOString(),
        msg: `Fixloop connector listening on ${port} (${cfg.tls ? "https" : "http, put TLS in front"})`,
        schemas: cfg.schemas,
        allowed_tables: cfg.allowedTables.length ? cfg.allowedTables : "all in schemas",
        row_limit: cfg.rowLimit,
      }),
    );
  });
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(1);
}
