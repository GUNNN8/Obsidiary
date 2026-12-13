# Workspace Vaults (Dual-Scope Isolation)

## 1. Overview

In real multi-project workflows, a single global Vault is ideal for personal profile, cross-project preferences, and general knowledge — while sensitive or large standalone repositories often deserve **physical memory isolation**.

Obsidiary's **Workspace Vaults** introduce a clean dual-scope model (`global` + 1-to-1 project-bound `@<slug>` vaults) with zero repo clutter, zero duplicated API key forms, and hard server-side anti-contamination guards.

## 2. Core Design Contracts

### 2.1 1-to-1 Binding & Out-of-Repo Storage
- **Strict 1-to-1 Constraint**: Each workspace directory can bind to **at most 1** Workspace Vault. Calling `memory_vault_create` on an already-bound workspace returns `alreadyExists: true` with the existing vault metadata instead of creating duplicates.
- **Stored Outside Your Project Repo**:
  - Default path: `~/.obsidiary/vaults/<slug>/` (customizable via `--path` / `vault_path`);
  - **Zero Git pollution**: Your project repository never gets plaintext memory notes committed by mistake or scraped by repo-wide grep scripts.
- **Bidirectional Non-Nesting Rules (`vaultPath` & `workspacePath`)**:
  - A `vaultPath` must not equal, contain, or be nested inside the Global Vault or any existing Workspace Vault's `vaultPath` (and vice versa), preventing recursive scanning from cross-indexing another vault's notes.
  - A `workspacePath` must not equal, contain, or be nested inside the Global Vault or any existing Workspace Vault's `workspacePath` (and vice versa), preventing ambiguous `cwd` routing or cross-project boundary bleed. Canonical path resolution (`fs.realpathSync`) is applied so symlinks and Windows junctions cannot bypass nesting checks.
- **Full Native Obsidian Vault + Auto-Registration**:
  - Each Workspace Vault ships with its own `.obsidian/graph.json`, `.obsidian/app.json`, `.gitignore`, scoped `MEMORY.md` (`# MEMORY — Obsidiary 工作区专属热记忆索引（@<slug>）`), independent `.obsidiary/index.sqlite`, and independent `~/.obsidiary/history/<vaultHash>.sqlite` — without seeding global `10-Profile/` notes;
  - Global `OBSIDIARY_INDEX_PATH` and `OBSIDIARY_HISTORY_PATH` environment overrides are ignored when resolving isolated Workspace Vault configs so separate workspaces never collapse onto a single SQLite database;
  - Creating a Workspace Vault automatically registers it in Obsidian's `obsidian.json` vault switcher (Windows `%APPDATA%/obsidian/obsidian.json`, macOS `~/Library/Application Support/obsidian/obsidian.json`, Linux `~/.config/obsidian/obsidian.json`); unbinding removes the entry while leaving Markdown files intact on disk.
  - Bindings are stored only in `~/.obsidiary/config.json` (`workspaceVaults[]`), never inside your global Vault:
    ```json
    {
      "workspaceVaults": [
        {
          "slug": "acme-app",
          "workspacePath": "~/projects/acme-app",
          "vaultPath": "~/.obsidiary/vaults/acme-app",
          "engineMode": "inherit",
          "dreamMode": "inherit",
          "embeddingMode": "inherit",
          "strictLock": false,
          "createdAt": "2026-12-12T10:00:00+08:00",
          "updatedAt": "2026-12-12T10:00:00+08:00"
        }
      ]
    }
    ```

### 2.2 Per-Vault Auto-Dream & Embedding Policies (Zero Duplicated Keys)

By default, Workspace Vaults inherit your global Auto-Dream and V2 Embedding settings (`inherit`) — reusing your global credentials without re-entering API keys. For sensitive workspaces, you can switch policies independently at any time:

1. **Auto-Dream Policy (`dreamMode`, default `inherit`)**:
   - `inherit`: Reuses global Auto-Dream settings (Tier 1 / Tier 2 / Tier 3).
   - `host-tier2`: Blocks external cloud Tier 1 APIs and delegates silent L2 consolidation strictly to the host's own lightweight subagent while working inside this workspace (all instructions scoped to `vault: "<slug>"`).
   - `local-only`: Runs deterministic L1 maintenance locally (reusing globally configured local `localhost`/`127.0.0.1` Ollama endpoints only) and blocks all non-local Dream LLM endpoints — including `dream.llm.fastBaseUrl` — as well as Tier 2 delegation. Policy clamping applies consistently across MCP, hooks, and CLI commands targeting a workspace vault (including `obsidiary ui --vault @<slug>` and `obsidiary doctor --vault @<slug>`).
2. **V2 Embedding Policy (`embeddingMode`, default `inherit`)**:
   - `inherit`: Reuses global V2 semantic embeddings (Ollama or OpenAI-compatible).
   - `local-only`: Uses local lexical + Trigram + PPR (and reuses local `localhost`/`127.0.0.1` Ollama if configured); blocks cloud embeddings **and** downgrades concurrent global Pre-Recall inside this workspace so your prompts never leave your machine.
   - `off`: Disables embeddings completely for this vault (lexical + PPR only).
3. **Preset Shorthand (`engineMode`)**:
   - `inherit` → `dream=inherit, embedding=inherit`
   - `host-tier2` → `dream=host-tier2, embedding=local-only`
   - `local-only` → `dream=local-only, embedding=local-only`
4. **Note-Level Cloud-Egress Protection (`visibility: local-only`)**:
   - Independently of vault-level policies, any individual note marked `visibility: local-only` (in either the Global Vault or a Workspace Vault) is strictly excluded from non-local Dream LLM prompts and non-local V2 Embedding uploads; only local processing (lexical/Trigram/PPR and local loopback Ollama endpoints) is permitted.

### 2.3 Explicit Dual-Vault Routing & Bidirectional Anti-Contamination Guards

- **Scoped URIs**:
  - Global Vault: `memory://<relPathWithoutExt>`
  - Workspace Vault: `memory://@<slug>/<relPathWithoutExt>`
- **Hard Server-Side Guards Inside a Bound Workspace**:
  1. **Explicit `vault` Required on Writes**: Inside a bound workspace (`cwd` matches a binding), calling `memory_save`, `memory_update`, `memory_merge`, `memory_delete`, `memory_link`, or `memory_log` without specifying `vault: "<slug>"` or `vault: "global"` (or an `@<slug>` URI) is rejected so writes never land in the wrong vault by accident.
  2. **Local → Global Block**: Writing to `global` rejects notes whose `project`, `workspace_paths`, `anchors`, or content reference a registered Workspace Vault's path or slug.
  3. **Global → Local Block**: Writing to a Workspace Vault rejects `domain: "profile"` and `type: "profile" | "preference"` notes (cross-project identity belongs in `global`).
  4. **URI Scope Mismatch Block**: Passing `memory://@other/...` while targeting a different vault is rejected.
- **Dual-Vault Retrieval & Read**:
  - `SessionStart` hooks, DSH `systemPrompt`, and `memory_bootstrap({ cwd })` surface both the global hot index and the active workspace hot index side-by-side;
  - `Pre-Recall` and default `memory_recall({ cwd })` query both `global` and the active workspace vault (labeling hits `[GLOBAL]` vs `[LOCAL:@<slug>]`) while ignoring all other workspace vaults;
  - `memory_read({ targets, cwd })` automatically splits mixed `memory://@<slug>/...` and global `memory://...` URIs in a single batch call.

### 2.4 Invisible by Default & Controlled Cross-Workspace Unlock

- **Invisible Outside the Workspace**: When working outside a bound workspace, `MEMORY.md`, `SessionStart`, `Pre-Recall`, and default `memory_recall` completely ignore all other Workspace Vaults (no names, paths, or content exposed).
- **Explicit User Unlock**: Only when you explicitly ask an agent to inspect another project's vault may it pass `vault: "<slug>"` + `cross_workspace: true`.
- **Strict Lock (`strictLock: true`)**:
  - Enforces a hard workspace boundary: rejects `cross_workspace: true` overrides from outside the bound workspace, omits `workspacePath` from `STRICT_LOCK_FORBIDDEN` errors, never treats note metadata `workspace_paths` as an access unlock, falls back consistently to `process.cwd()` on reads and writes when `cwd` is omitted, and rejects caller-supplied `cwd` spoofing whenever the server process is running inside another bound workspace.
  - Hidden from cross-workspace `memory_vault_list` responses (which accept optional `cwd?`) so neither the slug nor `workspacePath` of a strictly locked vault is revealed outside its own workspace.

## 3. Managing Workspace Vaults

### CLI
```bash
obsidiary vault create [workspaceDir] [--name <slug>] [--path <vaultDir>] \
  [--mode inherit|host-tier2|local-only] \
  [--dream-mode inherit|host-tier2|local-only] \
  [--embedding-mode inherit|local-only|off] \
  [--strict-lock]

obsidiary vault list [--json]
obsidiary vault update <slug|dir> [--dream-mode ...] [--embedding-mode ...] [--strict-lock true|false]
obsidiary vault remove <slug|dir>        # Unbinds & removes from obsidian.json (keeps Markdown files on disk)
obsidiary vault sync-obsidian            # Idempotently syncs global + workspace vaults into Obsidian
```

### Control Plane UI & Natural Language
- Click the **Vault Switcher** in the Control Plane header (`http://127.0.0.1:4319` or MCP App) to switch between the Global Vault and any `@<slug>` Workspace Vault, or open the **Workspace Vaults** manager modal to create, adjust policies, sync to Obsidian, or unbind.
- In any connected agent chat, simply ask *"Create an isolated workspace memory vault for this repository"* — the agent confirms default settings with you and calls `memory_vault_create`.
