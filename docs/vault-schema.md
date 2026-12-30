# Vault Layout & Markdown Schema

## 1. Directory Structure

Default Vault path: **`~/ObsidiaryVault`** (configurable via `obsidiary init <path>`, `~/.obsidiary/config.json`, or `OBSIDIARY_VAULT_PATH`).

```text
~/ObsidiaryVault/
├── .obsidian/                # Pre-configured Obsidian settings (8-domain graph.json, excludes MEMORY & Welcome)
├── .obsidiary/               # [Hidden derived directory, gitignored, ignored by Obsidian]
│   ├── .tmp/                 # Atomic staging folder (prevents cloud-sync temp conflicts)
│   ├── index.sqlite          # Derived FTS5 + bi-temporal graph + V2 vectors + access stats (rebuildable)
│   ├── .write.lock           # Transient cross-process write mutex (PID + token ownership)
│   ├── .dream.lock           # Auto-Dream mutex (PID + nonce ownership + 1h expiry)
│   ├── .dream-spawn.lock     # Detached worker spawn serializer (PID + 90s TTL)
│   ├── .last-write           # Last write timestamp for quiescence cooldown
│   ├── dream-pending.json    # Tier 2 host subagent handoff payload (48h TTL)
│   └── dream-worker.log      # Compact JSONL background worker audit log (capped at 200 lines)
├── .gitignore                # Ignores .obsidiary/, workspace state, and OS junk
├── MEMORY.md                 # [Auto-generated] <=200-line pointer-only hot index
├── Welcome.md                # 1-minute human quick-start note + Control Plane link
├── 00-Inbox/                 # Ephemeral daily logs
│   └── daily/
│       └── YYYY-MM-DD.md     # Daily appended session notes
├── 10-Profile/               # Core evergreen identity & principles
│   ├── about-me.md           # Background, toolstack, long-term goals
│   ├── preferences.md        # Cross-agent communication & workflow preferences
│   └── principles.md         # Reusable engineering principles & feedback (Why + How to apply)
├── 20-Domains/               # Long-term domain knowledge
│   ├── life/                 # Health, habits, routines, personal logistics
│   ├── learning/             # Books, courses, mental models, study notes
│   ├── work/                 # Roles, team workflows, retrospectives
│   └── tech/                 # Architecture decisions, pitfalls, environment notes
├── 30-Projects/              # Project-scoped knowledge (supports cwd auto-routing)
│   └── <project-slug>/
│       ├── index.md          # Project index (optional workspace_paths)
│       └── ...               # Project decisions, architecture, runbooks
├── 40-Entities/              # Core graph entity nodes (tools, frameworks, people, concepts)
└── 90-Archive/               # Superseded historical facts & archived notes
```

> **Cloud-Sync Safe by Default**: `obsidiary init` does **not** create a `.git` folder unless you pass `--with-git`. Compressed automatic version snapshots are stored outside your Vault in `~/.obsidiary/history/<vaultHash>.sqlite`.

## 2. YAML Frontmatter Schema

Agent-managed notes use clean, human-readable YAML frontmatter:

```yaml
---
id: mem_20261207_obsidian_arch
title: Local Markdown Memory Architecture
type: decision                # profile | preference | feedback | project | decision | reference | concept | fact | entity | episodic
domain: tech                  # profile | life | learning | work | tech | project | entity
project: obsidiary            # Optional: project slug
workspace_paths:              # Optional: workspace directories for cwd auto-routing
  - ~/projects/my-app
visibility: shared            # shared (default) | local-only | private (strictly blocked from MCP/cloud)
status: active                # active | draft | superseded | archived
pinned: false                 # true pins the pointer into MEMORY.md's core section
confidence: high              # high | medium | low
summary: Concise one-line hook (<=115 chars normalized on save/update) shown in MEMORY.md and low-token recall results
context: Home workstation     # Optional: scope context enabling multi-context COEXIST
consolidation_count: 0        # Written only when > 0; caps recursive Auto-Dream merges
tags:
  - obsidian
  - agent-memory
anchors:                      # Optional: related file paths or URLs for freshness checks
  - src/index/db.ts
relations:                    # Optional: typed graph edges (synced with body wikilinks)
  - type: depends_on          # related | depends_on | requires | part_of | supersedes | superseded_by | contradicts | learned_from | uses
    target: "[[40-Entities/node-built-in-sqlite|Node Built-in SQLite]]"
valid_from: 2026-12-07T01:30:00+08:00
valid_until:                  # Empty while current; set when superseded
superseded_by:                # Target ID or [[New Note]] when superseded
source_agent: antigravity     # antigravity | dsh | claude-code | claude-desktop | codex | human | cli | dream-worker | console
created: 2026-12-07T01:30:00+08:00
updated: 2026-12-07T01:30:00+08:00
verified_at: 2026-12-07T01:30:00+08:00
---
```

## 3. Body Conventions & Obsidian Interoperability

### 3.1 `feedback` / `decision` Structure
```markdown
Clear, actionable rule or architectural conclusion.

**Why:** Motivation or pitfall that led to this decision.
**How to apply:** Where this rule applies and any explicit exceptions.
```

### 3.2 Semantic Observations & Inline Relations
The parser recognizes these patterns anywhere in a note (human-written or agent-written):
- **Observations**: `- [category] Concise fact or preference #optional-tag` (optional context prefix: `- [preference] (Office) Prefer quiet tactile keyboard`)
- **Typed Relations**: `- relation_type [[Target]]` or `- relation_type [[rel/path|Display Title]]`
- **Standard Wikilinks**: Any `[[Target]]` or `[[Target|Alias]]` outside fenced/inline code blocks creates a `related` edge.

### 3.3 Zero-Ghost-Node Wikilink Canonicalization
Obsidian resolves `[[wikilinks]]` by **filename stem** (case-insensitive), not YAML `title`:
- When the target's filename stem matches its `title` uniquely across the Vault, Obsidiary writes shortest native form `[[Title]]`.
- When the filename differs from `title` (e.g. `10-Profile/about-me.md` or `30-Projects/obsidiary/index.md`) or stems collide, Obsidiary automatically canonicalizes to `[[rel/path|Display Title]]` so Graph View links cleanly to the real node with zero ghost nodes.
- Non-private notes never resolve or expose `visibility: private` targets during canonicalization.
- Run `obsidiary reindex --fix-links` anytime to canonicalize links across an existing Vault (every modified note is snapshotted in `history.sqlite`).

### 3.4 Readable Filenames & Routing
- New notes use `sanitizeNoteFilename(title)` preserving original casing, CJK characters, and single spaces while stripping leading dots/spaces and unsafe filesystem / Obsidian link characters (`<>:"/\|?*#[]^`), guarding both bare and dotted Windows reserved device names (`CON` → `CON note`, `CON.txt` → `note-CON.txt`, `PRN`, `AUX`, `NUL`, etc.), and prefixing reserved Workspace Vault slugs with `ws-`.
- Project routing is unified: `type: project`, `domain: project`, or an explicit `project` field routes under `30-Projects/<project-slug>/`. Inside a Workspace Vault (`@<slug>`), omitted `project` defaults to `<slug>`.
- Inline `#tag` extraction preserves internal dotted version segments (e.g. `#v0.3`, `#python-3.14` without swallowing trailing sentence periods), strips trailing `/`, and ignores pure numbers / PR numbers like `#1713/`.

### 3.5 `memory://` URI Addressing
All read, update, link, and graph operations accept any of:
- Note ID: `mem_20261207_obsidian_arch`
- Relative path: `20-Domains/tech/obsidian-arch.md`
- Global URI: `memory://20-Domains/tech/obsidian-arch`, `memory://id/<id>`, `memory://title/<title>`
- Workspace Vault URI: `memory://@<slug>/30-Projects/<slug>/architecture` (see [Workspace Vaults](workspace-vaults.md))

## 4. Forgiving Parser & Privacy Normalization

Notes created directly in Obsidian **without any YAML frontmatter** are indexed seamlessly without modifying your file:
- `id`: deterministic hash of normalized relative path (`note_<hash>`)
- `title`: first `# H1` heading, otherwise filename stem
- `domain`: inferred from top-level folder (`20-Domains/life/` → `life`, etc.)
- `visibility`: defaults to `shared`; regardless of whether YAML frontmatter is present, any note whose path/filename contains `private`, whose YAML `tags` include `private`, or whose body contains `#private` / `#private/*` is unconditionally classified as **`private`**
- `status`: `archived` inside `90-Archive/`, otherwise `active`
- `valid_from` / `updated`: derived from filesystem `birthtime` / `mtime`

Frontmatter parsing enforces the following normalization and fail-closed rules across all notes:
- Strips leading UTF-8 BOMs (`\uFEFF`) before matching YAML frontmatter;
- Parses `visibility` and `status` case-insensitively (`trim().toLowerCase()`);
- Fails closed to `visibility: private` when malformed or unclosed YAML frontmatter mentions `visibility: private` or a `private` tag;
- Validates frontmatter timestamps (`created`, `updated`, `modified`, `valid_from`, `valid_until`, `verified_at`) against a strict ISO date/timestamp format, falling back to safe filesystem `mtime` / current ISO timestamps on invalid values.

## 5. `MEMORY.md` Hot Pointer Index

- **Hard Ceiling**: Strictly `<= 200` lines and `<= 16 KB` to protect model context budgets.
- **Summary & Hook Budget**: `normalizeSummaryHook`, `deriveSummary`, and `mergeSummaryOnAppend` default to `115` chars (stripping newlines, wikilink paths, and inline `#tags`, and enforcing explicit `summary` convergence across `memory_save`, `memory_update`, and `memory_merge`) so summaries fit inside both `MEMORY.md` (`128` chars) and DSH context cards (`120` chars) with zero mid-word ellipsis. `truncateSummaryCleanly` prioritizes strong punctuation/closing-bracket boundaries first, only falls back to ASCII word spaces when not immediately preceded by a CJK character (preventing CJK+ASCII spacing such as `返回 webm` from splitting mid-phrase), and drops unclosed trailing parenthetical groups cleanly. Incremental `saveMemory(mode: "upsert")` protects existing evergreen summaries by merging supplied `summary` hooks instead of overwriting them (except when the incoming summary already contains the existing primary clause); full replacement requires `memory_update({ summary })` or `mode: "overwrite"`.
- **Evergreen Anti-Changelog Hygiene**: Update changed facts in-place via `memory_update(find_text, replace_text)` rather than appending contradictory lines, and keep rolling patch changelogs, one-off test counts, or unrelated incidental fixes out of evergreen project notes.
- **Pointer-Only Format**: Each entry is a single concise line `- [[rel/path|Title]] (\`rel/path.md\`) — one-line hook`, never dumping full note prose into `MEMORY.md`.
- **Distinct Scope Titles**:
  - Global Vault: `# MEMORY — Obsidiary 全局热记忆指针索引`
  - Workspace Vault: `# MEMORY — Obsidiary 工作区专属热记忆索引（@<slug>）`
- **Built-in Control Plane Link**: Header includes a clickable `[控制面板](http://127.0.0.1:4319)` link.
