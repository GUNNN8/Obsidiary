# Contributing to Obsidiary

Thank you for your interest in contributing to **Obsidiary** — local-first, Obsidian-backed long-term memory infrastructure for AI Agents.

## Requirements

- **Node.js >= 22.13.0** (Node 24 LTS recommended for built-in `node:sqlite`)
- **pnpm** (recommended) or **npm**

## Development Setup & Verification

Both `pnpm` and `npm` work out of the box:

```bash
# With pnpm (recommended)
pnpm install
pnpm run check   # typecheck + build + single-file UI + unit tests + privacy gate
pnpm run eval    # offline retrieval, bi-temporal, privacy & Pre-Recall FPR benchmark

# Or with npm
npm install
npm run check
npm run eval
```

## Workflow Guidelines

1. **Align Design & Docs**: For behavioral, architectural, or schema changes, update the relevant guide under `docs/` (`architecture.md`, `vault-schema.md`, `mcp-and-adapters.md`, `workspace-vaults.md`, or `troubleshooting.md`) alongside your code.
2. **Keep Core Lightweight**: Write clean TypeScript ESM in `src/` with zero native C++ build dependencies and zero external database requirements.
3. **Add Regression Tests**: Place tests in `tests/` using `node:test` and `node:assert/strict`. Always isolate tests with temp directories, `OBSIDIARY_CONFIG_PATH`, and `OBSIDIARY_SKIP_OBSIDIAN_REGISTRY=1` so contributors' real vaults and Obsidian settings are never touched.
4. **Pass All Gates**: Ensure `pnpm run check` (including `npm run check:privacy`), `pnpm run eval`, and `npm pack --dry-run` pass cleanly before opening a PR.

## Engineering Guardrails

- **Privacy hard invariant**: `visibility: "private"` notes must never leave SQLite/Markdown via MCP, `MEMORY.md`, Pre-Recall, embeddings, or Auto-Dream LLM calls.
- **Cloud-sync safety**: All Vault writes must stage through `.obsidiary/.tmp/` with atomic replacement; never require `.git` inside a user's Vault.
- **Zero personal/machine-specific paths**: Never commit personal usernames, home directories, private project names, or real API keys in code, tests, or docs. Local scratch planning docs belong in `.local-docs/` (gitignored), and `node scripts/privacy-check.mjs` runs automatically as part of `check` and CI.
- **No silent retrieval regressions**: Changes to retrieval or Pre-Recall gating must keep `pnpm run eval` passing (`0` privacy leaks, `100%` bi-temporal accuracy, `<= 10%` negative FPR).
- **Line endings**: The repository enforces LF via `.gitattributes` (except `.bat`/`.cmd` files). Ensure compiled CLI entrypoints preserve `#!/usr/bin/env node\n`.
