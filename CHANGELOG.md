# Changelog

All notable changes to **Obsidiary** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-12

Initial open-source release of **Obsidiary** — local-first, Obsidian-backed, vendor-neutral long-term memory infrastructure for AI Agents.

### Added
- **Obsidian-Native Vault Core**:
  - Plain Markdown + lightweight YAML Frontmatter + Basic Memory-compatible `- [category]` observations and semantic relations;
  - Forgiving parser for plain hand-written notes without frontmatter (auto-upgrades `#private` / `private` paths to `visibility: private`);
  - Automatic Obsidian wikilink canonicalization (zero ghost nodes in Graph View) and 8-domain color-coded `.obsidian/graph.json` scaffold;
  - Cloud-sync-safe atomic writes staging through `.obsidiary/.tmp/` + cross-process write lock.
- **Zero-Compile SQLite Hybrid Retrieval & Knowledge Graph**:
  - Built on Node's native `node:sqlite` (`>=22.13.0`, Node 24 LTS recommended);
  - CJK 1+2-gram BM25 (`notes_fts`) + FTS5 Trigram (`notes_trigram`) + HippoRAG-style Personalized PageRank (PPR) + RRF fusion + ACT-R temporal activation;
  - Optional V2 semantic embeddings via native `fetch` supporting local Ollama (`/api/embed`) and OpenAI-compatible (`/v1/embeddings`) endpoints;
  - Isolated `entity_mentions` table for automatic implicit entity link suggestions;
  - Bi-temporal fact evolution (`valid_from`, `valid_until`, `superseded_by`, `as_of` point-in-time recall).
- **Cloud-Safe SQLite Version Snapshots**:
  - Out-of-vault gzip content-addressed snapshot database (`~/.obsidiary/history/<vaultHash>.sqlite`) with 3D quota pruning (revisions/age/total size), diff preview, and one-click resurrection of deleted or merged notes;
  - Optional `--with-git` / `git` / `both` snapshot modes for users who prefer Git history.
- **Auto-Dream 2.1 Background Consolidation**:
  - 4-stage cheap-to-expensive gates, write-quiescence cooldown, PID-checked lock with watermark rollback, and $O(\Delta \cdot \log N)$ incremental scanning;
  - 3-tier model routing (Tier 1 independent API / local Ollama → Tier 2 host lightweight subagent → Tier 3 manual);
  - 4-way semantic conflict resolution (`MERGE`, `SUPERSEDE`, `COEXIST`, `KEEP_SEPARATE`), CAS optimistic locking (`expected_content_hash`), and Evergreen Shrink Guard.
- **Workspace Vaults (1-to-1 Project Isolation)**:
  - Dedicated project-scoped Obsidian vaults stored outside project repos (`~/.obsidiary/vaults/<slug>/`) with automatic `obsidian.json` registration;
  - Bidirectional anti-contamination guards, explicit dual-vault routing (`memory://@<slug>/...`), invisible-by-default cross-workspace isolation, `strictLock`, and per-vault `dreamMode` / `embeddingMode` policies.
- **5 First-Class AI Client Integrations & Multi-Surface Control Plane**:
  - Unified adapter registry for **Antigravity**, **DeepSeek Harness (`dsh`)**, **Claude Code**, **Claude Desktop** (including 3-generation Windows MSIX detection), and **OpenAI Codex CLI**;
  - 14 MCP memory/vault tools + `memory_console` SEP-1865 MCP App + `obsidiary` MCP Prompt + standalone `packages/dsh-obsidiary` Cordis bundle with native left-sidebar UI;
  - Auto-hosted loopback Control Plane Web UI (`http://127.0.0.1:4319`) with CSRF/Origin guards, onboarding wizard, masked key management, Recall Lab, and archive/snapshot restore.
- **Security & Cross-Platform Hardening**:
  - Strict `path.relative` vault containment boundary preventing sibling-prefix traversal;
  - Shell-free Windows URL launching (`rundll32.exe`) preserving `&` query parameters;
  - Cross-shell portable `--vault` hook commands and `--node-bin` pinning for macOS GUI hosts;
  - POSIX `0600`/`0700` permissions for `~/.obsidiary/config.json`, HTTP/HTTPS endpoint protocol validation, ephemeral `_npx` warnings, and automated repository privacy gate (`npm run check:privacy`).
