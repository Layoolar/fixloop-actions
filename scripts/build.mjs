// Bundles src/main.ts into dist/index.mjs and src/connector/main.ts into dist/connector.mjs. dist/ is committed so GitHub can run it directly.
// Also checks that runtime-version.txt matches the installed Agent SDK, so the native
// binary installed on the runner always matches the bundled SDK code.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const sdkVersion = JSON.parse(
  readFileSync(new URL("../node_modules/@anthropic-ai/claude-agent-sdk/package.json", import.meta.url), "utf8"),
).version;
const pinned = readFileSync(new URL("../runtime-version.txt", import.meta.url), "utf8").trim();
if (sdkVersion !== pinned) {
  console.error(`runtime-version.txt (${pinned}) does not match installed Agent SDK (${sdkVersion}). Update it.`);
  process.exit(1);
}

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/index.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: false,
  sourcemap: false,
  legalComments: "eof",
  // Some dependencies are CommonJS and call require(); give the ESM bundle a real require.
  banner: {
    js: "import { createRequire as __fixloopCreateRequire } from 'node:module'; const require = __fixloopCreateRequire(import.meta.url);",
  },
  // pg optionally requires pg-native; we never use it.
  external: ["pg-native"],
  logLevel: "info",
});

// The database connector container (connector/Dockerfile): the same SQL guard and read-only
// runner, without the agent.
await build({
  entryPoints: ["src/connector/main.ts"],
  outfile: "dist/connector.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "eof",
  banner: {
    js: "import { createRequire as __fixloopCreateRequire } from 'node:module'; const require = __fixloopCreateRequire(import.meta.url);",
  },
  external: ["pg-native"],
  logLevel: "info",
});
