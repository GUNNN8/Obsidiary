<div align="center">

<img src="assets/icon-dark.svg" alt="Obsidiary" width="96" height="96" />

# Obsidiary

**Local-first, Obsidian-backed, vendor-neutral long-term memory infrastructure for AI Agents.**

[English](README.md) | [简体中文](README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/%40gunnn8%2Fobsidiary.svg)](https://www.npmjs.com/package/@gunnn8/obsidiary)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22.13](https://img.shields.io/badge/Node-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/Protocol-MCP%20%2B%20MCP%20Apps-6366f1.svg)](https://modelcontextprotocol.io/)
[![GUNNN8/Obsidiary MCP server](https://glama.ai/mcp/servers/GUNNN8/Obsidiary/badges/score.svg)](https://glama.ai/mcp/servers/GUNNN8/Obsidiary)

</div>

---

**Obsidiary** turns a plain local **Obsidian Vault** (default `~/ObsidiaryVault`, plus optional 1-to-1 isolated **Workspace Vaults**) into a shared, human-readable long-term memory and knowledge graph for **Antigravity**, **DeepSeek Harness (`dsh`)**, **Claude Code**, **Claude Desktop**, **OpenAI Codex CLI**, and any MCP- or CLI-capable agent.

Zero Docker. Zero external graph databases. Zero native C++ build toolchains. Built on Node's built-in `node:sqlite`.

<p align="center">
  <img src="docs/media/demo-walkthrough-en.gif" alt="Obsidiary Control Plane Walkthrough: Obsidian Prism light/dark toggle, interactive Galaxy Knowledge Graph with live HippoRAG PPR ripples, Recall Lab, and zero-Git SQLite Snapshot Diff" width="100%" />
</p>

## Why Obsidiary?

- **Markdown as the Single Source of Truth**: Pure Obsidian-native Markdown + lightweight YAML Frontmatter + `[[wikilinks]]` + `- [category]` semantic observations. Plain hand-written notes without frontmatter are indexed forgivingly without rewriting your files. Pre-configured 8-domain color-coded Obsidian Graph View.
- **Hybrid Local Retrieval + PPR + V2 Semantic Embeddings**:
  - **CJK 1+2-gram BM25** (`notes_fts`) + **FTS5 Trigram** exact substring search (`notes_trigram`) for code identifiers, CamelCase, and Chinese phrases;
  - **HippoRAG-style Personalized PageRank (PPR)** multi-hop graph spreading activation with RRF fusion and ACT-R temporal activation;
  - **Optional V2 Semantic Vectors** via native `fetch` — works with free local **Ollama** (`/api/embed`, e.g. `qwen3-embedding:0.6b` or `bge-m3`) or any OpenAI-compatible `/v1/embeddings` endpoint;
  - **Calibrated Zero-Noise Pre-Recall**: strict lexical-coverage + similarity gates (`0.0%` false-positive rate on offline negative evals) with focused window excerpts (`≤ 1,600` chars).
- **Bi-Temporal Evolution & Cloud-Safe Snapshots**:
  - Non-destructive `valid_from` / `valid_until` + `superseded_by` fact evolution with historical `as_of` point-in-time queries;
  - **Zero nested `.git` required**: compressed content-addressed **SQLite Snapshots** stored outside your Vault (`~/.obsidiary/history/<vaultHash>.sqlite`) so Google Drive, iCloud, OneDrive, and Obsidian Sync never hit `.git` lock conflicts — with one-click restore for deleted or merged notes.
- **Claude-Native Proactive Memory + Auto-Dream 2.1**:
  - Agents silently persist cross-session value (preferences, principles, architectural decisions, environment facts) with **Safe-by-Default** lossless merging, CAS optimistic locking (`expected_content_hash`), and Evergreen Shrink Guards;
  - **Auto-Dream 2.1** background consolidation with 4 cheap-to-expensive gates, write-quiescence cooldown, 3-tier model routing (Tier 1 independent OpenAI-compatible API / local Ollama → Tier 2 host lightweight subagent → Tier 3 manual), and 4-way conflict resolution (`MERGE` / `SUPERSEDE` / `COEXIST` / `KEEP_SEPARATE`).
- **Workspace Vaults (Dual-Scope Isolation)**: Bind a dedicated, physically isolated Obsidian vault (`~/.obsidiary/vaults/<slug>/`) 1-to-1 to any sensitive or standalone project directory — invisible outside that workspace, protected by bidirectional anti-contamination guards, and configurable with independent `dreamMode` (`inherit` / `host-tier2` / `local-only`), `embeddingMode` (`inherit` / `local-only` / `off`), and `strictLock`.
- **Multi-Surface Visual Control Plane & Built-in Galaxy Graph**: One single-file UI (`dist/ui/dashboard.html`) with **Obsidian Prism** dark/light themes, instant **CN / EN (`中 / EN`)** bilingual switching, and a **zero-dependency interactive Galaxy Knowledge Graph** (8-domain gem nodes, directional energy pulses, `entity_mentions` links, glass node inspector, and live HippoRAG PPR multi-hop activation ripples) — powering the **SEP-1865 MCP App** (Antigravity & Claude Desktop), the **DeepSeek Harness native left-sidebar panel**, and the auto-hosted **Local Web UI** (`http://127.0.0.1:4319`).

## Screenshots

> All screenshots automatically adapt to your GitHub **Dark / Light** theme.

### Interactive Obsidian Galaxy Knowledge Graph (with Live PPR Activation Ripples)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/graph-en-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/graph-en-light.png" />
  <img src="docs/media/graph-en-dark.png" alt="Obsidiary Interactive Galaxy Knowledge Graph with HippoRAG PPR activation ripples and Glass Node Inspector" width="100%" />
</picture>

### Control Plane Overview — 5-Client Matrix, Hot Index Gauge & Auto-Dream Gate Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/overview-en-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/overview-en-light.png" />
  <img src="docs/media/overview-en-dark.png" alt="Obsidiary Control Plane Overview with 5-client integration matrix, hot-index gauge, and Auto-Dream 2.1 gate pipeline" width="100%" />
</picture>

<details>
<summary><strong>More Views: Hybrid Recall Lab &amp; Zero-Git SQLite Snapshot Diff Rollback</strong></summary>

#### Recall & Auto Pre-Recall Lab
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/recall-en-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/recall-en-light.png" />
  <img src="docs/media/recall-en-dark.png" alt="Obsidiary Hybrid Recall & Auto Pre-Recall Lab" width="100%" />
</picture>

#### Bi-Temporal Archive & Zero-Git SQLite Snapshot History
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/archive-en-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/archive-en-light.png" />
  <img src="docs/media/archive-en-dark.png" alt="Obsidiary Bi-Temporal Archive & SQLite Snapshot Line Diff Rollback" width="100%" />
</picture>

</details>

## Architecture

```mermaid
flowchart TD
    Obs["Obsidian App (Editor & Galaxy Graph)"]
    GV["Global Vault (~/ObsidiaryVault)"]
    WV["Workspace Vaults (~/.obsidiary/vaults/&lt;slug&gt;)"]

    subgraph Core["Obsidiary Local Engine (Node >= 22.13 · node:sqlite)"]
        IO["Vault I/O (Atomic Staging · Cross-Process Lock · SQLite History Snapshots)"]
        Idx["Derived Index (FTS5 BM25 · Trigram · Bi-Temporal Edges · V2 Vectors)"]
        Rank["Hybrid Retrieval (RRF · HippoRAG PPR · ACT-R Decay · Pre-Recall Gate)"]
        Gov["Governance & Auto-Dream 2.1 (Safe-by-Default · CAS · 3-Tier Consolidation)"]
    end

    subgraph Surfaces["Unified Protocol & Control Plane"]
        MCP["Stdio MCP Server (14 Memory/Vault Tools + memory_console + obsidiary Prompt)"]
        Hooks["Cross-Shell Hooks & Native Plugins (--vault · Zero AGENTS.md Intrusion)"]
        UI["Control Plane UI (MCP App · DSH Sidebar · http://127.0.0.1:4319)"]
        CLI["CLI (obsidiary init / connect / vault / ui / doctor)"]
    end

    C1["Antigravity"]
    C2["DeepSeek Harness (dsh)"]
    C3["Claude Code"]
    C4["Claude Desktop"]
    C5["OpenAI Codex CLI"]

    Obs <--> GV
    Obs <--> WV
    GV <--> IO
    WV <--> IO
    IO --> Idx --> Rank --> Gov
    Gov <--> MCP
    Gov <--> Hooks
    Gov <--> UI
    Gov <--> CLI
    MCP <--> C1 & C2 & C3 & C4 & C5
    Hooks <--> C1 & C2 & C3 & C5
    UI <--> C1 & C2 & C4
```

## Supported Clients (5 First-Class Integrations)

| Client | MCP Server | Session Hot Index & Pre-Recall | Background Auto-Dream | Control Plane Entry | Notes |
|---|---|---|---|---|---|
| **Antigravity** | Native plugin (`mcp_config.json`) | `SessionStart` + `PreInvocation` hooks | `Stop` hook + MCP Idle + `invoke_subagent` Tier 2 | Inline/Sidebar **MCP App** (`memory_console`) + `http://127.0.0.1:4319` | Zero-config plugin bundle under `~/.gemini/config/plugins/obsidiary/` |
| **DeepSeek Harness (`dsh`)** | `~/.dsh/cordis.patch.yml` (fenced) | Native `dsh-obsidiary` Cordis Bundle (`systemPrompt` + `agent/pre-step`) | `agent/turn-stopping` + MCP Idle + native `subagent` Tier 2 | **Native Left-Sidebar Panel** (`/obsidiary-panel/`) + `/obsidiary` command | Zero `AGENTS.md` intrusion; for `desktop` profile, quit Desktop first and run `dsh plugin --profile desktop add <bundle>` |
| **Claude Code** | `~/.claude.json` (`mcpServers.obsidiary`) | Native `SessionStart` + `UserPromptSubmit` hooks (`~/.claude/settings.json`) | `Stop` hook + MCP Idle + `Agent(haiku)` Tier 2 | `/obsidiary` slash command + `http://127.0.0.1:4319` | Modular `~/.claude/rules/obsidiary.md` (zero `CLAUDE.md` intrusion; auto-migrates legacy fences) |
| **Claude Desktop** | `claude_desktop_config.json` (auto-detects 3-gen Windows MSIX / macOS / Linux paths) | On-demand via MCP `memory_bootstrap` / `memory_recall` | MCP Idle Dream scheduler | Inline/Side-Panel **SEP-1865 MCP App** + `+` menu `obsidiary` prompt | Restart Claude Desktop after `connect`; preserves existing `preferences` & `.bak` backup |
| **OpenAI Codex CLI** | `~/.codex/config.toml` (fenced) | Native `SessionStart` + `UserPromptSubmit` hooks (`~/.codex/hooks.json`) | `Stop` hook + MCP Idle | `/prompts:obsidiary` command + `http://127.0.0.1:4319` | Zero `AGENTS.md` intrusion; **first time in Codex CLI, run `/hooks`** to trust and activate hooks |

## Quick Start (3 Minutes · Windows / macOS / Linux)

### Prerequisites

- **Node.js >= 22.13.0** (Node 24 LTS recommended — includes built-in `node:sqlite`)
- **pnpm** (recommended) or **npm**
- **Obsidian** (optional, for browsing and Graph View; Obsidiary works even when Obsidian is closed)

### Option 1: Global npm Install (Recommended)

```bash
npm install -g @gunnn8/obsidiary
```

> **Why not `npx @gunnn8/obsidiary connect`?**
> `connect` writes the absolute path of `dist/mcp.js` and hook scripts into your AI clients' config files. Running `connect` from an ephemeral `npx` / `pnpm dlx` cache directory (`_npx`) will break clients once npm clears its cache. Always install globally (`npm install -g @gunnn8/obsidiary`) or clone from source before running `connect`.

### Option 2: Install from Source

Works identically with either `pnpm` or `npm`:

```bash
git clone https://github.com/GUNNN8/Obsidiary.git
cd Obsidiary

# Using pnpm (recommended)
pnpm install
pnpm run build

# Or using npm
# npm install
# npm run build

# Register global `obsidiary` and `obsidiary-mcp` commands (optional)
npm link
```

### Initialize & Connect Clients

#### Visual Onboarding via Control Plane (Easiest)

```bash
obsidiary ui
# Or without npm link: node dist/cli.js ui
```

Open `http://127.0.0.1:4319` in your browser:
1. Confirm your Vault directory (default `~/ObsidiaryVault`) and click **Initialize Vault**;
2. Select your detected AI clients (Antigravity, DSH, Claude Code, Claude Desktop, Codex) and click **Connect / Sync Selected**;
3. Optionally configure **Models & Keys** (local Ollama or OpenAI-compatible embeddings & Auto-Dream LLM);
4. Open Obsidian → **Open folder as vault** → select `~/ObsidiaryVault` and press `Ctrl+G` (`Cmd+G` on macOS) for the color-coded Knowledge Graph.

#### Or Pure CLI Setup

```bash
# 1. Initialize a clean, cloud-safe Obsidian Vault (default: ~/ObsidiaryVault)
obsidiary init

# 2. Scan for local AI clients and connect all detected ones
obsidiary connect --scan
obsidiary connect --auto

# macOS GUI clients (Claude Desktop / Antigravity) using Homebrew/nvm Node:
# obsidiary connect --auto --node-bin auto

# 3. Verify health across Vault, SQLite FTS5, Snapshots, Embeddings & Clients
obsidiary doctor
```

## Everyday Usage

### Natural Language Interactions

Once connected, you don't need to memorize commands — just talk naturally:
- **Proactive persistence**: Mention long-term preferences, hardware setup, or architecture decisions and connected agents silently record them via `memory_save` (with safe lossless merge + instant snapshot rollback).
- **Recall & time-travel**: *"What did we decide about our database sharding?"* or *"What architecture were we using before December?"* (`as_of` bi-temporal query).
- **Explicit delete**: *"Forget that old proxy setting"* → agent runs `memory_delete` cleanly in one step.
- **Open Control Plane**: Ask *"Open the Obsidiary control panel"* (or run `/obsidiary` / `/prompts:obsidiary` / click the DSH sidebar icon).
- **Consolidate**: Ask *"Run Auto-Dream to clean up duplicates and orphan notes"*.

### Workspace Vaults (Project-Isolated Memory)

Create a physically separate Obsidian vault bound 1-to-1 to a private or standalone repo (stored outside the repo at `~/.obsidiary/vaults/<slug>/` so it never pollutes `git status`):

```bash
# Create a workspace vault (defaults to inheriting global Dream & Embedding config)
obsidiary vault create /path/to/my-app

# High-privacy zero-cloud-egress workspace vault (local-only + locked to this workspace)
obsidiary vault create /path/to/secret-app --mode local-only --strict-lock

# List, update, sync to Obsidian's vault switcher, or unbind (keeps Markdown files on disk)
obsidiary vault list
obsidiary vault update my-app --dream-mode host-tier2 --embedding-mode inherit
obsidiary vault sync-obsidian
obsidiary vault remove my-app
```

You can also simply tell your connected agent: *"Create a dedicated workspace memory vault for this project."*

### Models & Embeddings (Local Ollama vs. Cloud OpenAI-Compatible)

All credentials and endpoints live exclusively in `~/.obsidiary/config.json` (mode `0600` on POSIX) — **never inside your Obsidian Vault**.

```bash
# Option A: Free local Ollama semantic embeddings + local Dream LLM (zero cloud egress)
obsidiary embed-config --provider ollama --model qwen3-embedding:0.6b
obsidiary embed
obsidiary dream-config --base-url http://127.0.0.1:11434/v1 --model qwen2.5:7b

# Option B: Cloud OpenAI-compatible API (prefer env var reference over inline key)
obsidiary dream-config --base-url https://api.openai.com/v1 --model gpt-4o-mini --api-key-env OPENAI_API_KEY
obsidiary embed-config --provider openai --base-url https://api.openai.com/v1 --model text-embedding-3-small --api-key-env OPENAI_API_KEY
```

### Privacy Hard Invariants

- **Private Notes**: Any note with `visibility: private` in frontmatter, `tags: [private]`, a `#private` tag, or `private` in its filename/path (with or without YAML frontmatter) is **strictly blocked** from MCP read/write tools, `MEMORY.md`, embeddings, Pre-Recall, Auto-Dream LLMs, and default Git/Control Plane views.
- **Local-Only Cloud-Egress Protection**: Both note-level `visibility: local-only` and Workspace Vault `--mode local-only` (or `--embedding-mode local-only`) block remote cloud embedding and Dream LLM calls (including `fastBaseUrl`) — and downgrade concurrent global Pre-Recall inside a `local-only` workspace so your prompts and notes are never leaked to external endpoints.

## CLI Quick Reference

```bash
obsidiary init [vaultPath] [--with-git]                     # Initialize clean Obsidian Vault
obsidiary connect [--scan | --auto | --target <list|all>] [--node-bin <path|auto>] [--dry-run]
obsidiary disconnect --target <list|all> [--dry-run]        # Safely detach clients (auto .bak backups)
obsidiary ui [--port 4319] [--no-open] [--standalone]       # Launch / open local Control Plane Web UI
obsidiary doctor [--json]                                   # End-to-end health check
obsidiary vault <create|list|update|remove|sync-obsidian>   # Manage 1-to-1 Workspace Vaults
obsidiary recall "<query>" [--depth 2] [--as-of YYYY-MM-DD] # Hybrid BM25 + Trigram + PPR + Vector search
obsidiary bootstrap [--cwd <dir>]                           # Print hot index + matched project context
obsidiary dream [--check-gate | --worker --force]           # Inspect or run Auto-Dream 2.1
obsidiary reindex [--fix-links]                             # Rebuild SQLite index (+ canonicalize wikilinks)
obsidiary history [relPath] [--limit 20] [--prune]          # Inspect or prune compressed SQLite snapshots
obsidiary embed [--force]                                   # Incremental or full V2 embedding sync
```

## Troubleshooting & Clean Uninstall

- **macOS GUI apps (`Claude Desktop` / `Antigravity`) can't find `node`**: GUI apps don't inherit Homebrew/nvm shell `PATH`. Re-run `obsidiary connect --auto --node-bin auto` to pin your active Node binary path across all client configs.
- **Port `4319` already in use**: Connected MCP servers automatically host the Control Plane on `127.0.0.1:4319` and hand off leadership when clients exit. `obsidiary ui` automatically reuses a healthy matching instance or rolls over to another port.
- **Full uninstall**:
  ```bash
  obsidiary disconnect --target all   # Cleanly removes MCP/hooks/rules/skills with .bak backups
  npm uninstall -g @gunnn8/obsidiary  # Or: npm unlink -g @gunnn8/obsidiary
  # Optional: delete ~/.obsidiary/ (config & SQLite snapshots). Your Markdown Vault remains untouched!
  ```

See [docs/troubleshooting.md](docs/troubleshooting.md) for Windows MSIX Claude Desktop, Codex `/hooks`, Node 22/24 warnings, Obsidian vault sync, and snapshot recovery details.

## Development & Verification

```bash
pnpm run check          # typecheck + build + single-file UI + unit tests + privacy gate
pnpm run eval           # offline Recall@3, MRR, PPR, bi-temporal, privacy & Pre-Recall FPR benchmark
npm run check           # verified to work identically without pnpm
```

## Documentation

- [Architecture](docs/architecture.md) — Engine layers, Hybrid BM25/Trigram/Vector/PPR retrieval, bi-temporal model, SQLite snapshots, and Auto-Dream 2.1
- [Vault Schema](docs/vault-schema.md) — Directory layout, YAML Frontmatter, semantic observations, wikilink canonicalization, and forgiving parser
- [MCP & Client Adapters](docs/mcp-and-adapters.md) — 14 memory/vault tools, SEP-1865 Control Plane App, cross-shell hooks, and 5-client integrations
- [Workspace Vaults](docs/workspace-vaults.md) — 1-to-1 project isolation, bidirectional anti-contamination guards, and per-vault policies
- [Troubleshooting](docs/troubleshooting.md) — Platform fixes, macOS PATH, MSIX, Obsidian sync, recovery, and uninstallation
- [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
