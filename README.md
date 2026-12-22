# Fixloop Action

Open-source GitHub Action that runs Fixloop (working name) jobs **inside your own GitHub Actions runner**, using **your own Anthropic API key**.

- **Investigate** jobs read your code and run read-only SQL against your database. They have no shell and cannot edit files.
- **Fix** jobs edit code, run your configured test command and open a pull request. They never receive your database URL.

Fixloop's servers never receive your source code, your database password or your Anthropic key. See the customer docs for exactly what is sent back.

This README will hold the full setup guide once the Action is implemented (Checklist Phase 6).

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm lint
pnpm build        # writes dist/index.mjs (committed)
```

Why a composite action: the Claude Agent SDK runs a native Claude Code binary shipped as a per-platform npm package. That binary can't be bundled, so `action.yml` installs the exact version pinned in `runtime-version.txt`, then runs `dist/index.mjs`. `pnpm build` fails if the pin and the bundled SDK version differ.
