# System Architecture

## 1. Layered Overview

Obsidiary keeps your local **Obsidian Markdown Vault** as the Single Source of Truth while maintaining fast, rebuildable local SQLite derived indexes, out-of-vault compressed snapshots, and a unified protocol surface for 5 first-class AI clients.

```mermaid
flowchart TD
    Obs["Obsidian App (Human Editor + 8-Domain Graph View)"]
    GlobalVault["Global Vault (~/ObsidiaryVault: Pure Markdown + YAML + [[Wikilinks]])"]
    WsVault["Workspace Vaults (~/.obsidiary/vaults/&lt;slug&gt;: 1-to-1 Isolated)"]

    subgraph Core["Local Memory Kernel (Node >= 22.13 · TypeScript ESM · node:sqlite)"]
        IO["Vault I/O (Forgiving Parser · Path Containment · Cross-Process Lock · .obsidiary/.tmp Atomic Write · CAS)"]
        Snap["Snapshot Engine (~/.obsidiary/history/&lt;vaultHash&gt;.sqlite · Gzip CAS · 3D Quota · Optional Git)"]
        Idx["SQLite Derived Index (FTS5 CJK BM25 · FTS5 Trigram · Bi-Temporal Edges · entity_mentions · V2 Vectors)"]
        Rank["Hybrid Retrieval &amp; Graph (RRF · HippoRAG PPR · ACT-R Decay · Pre-Recall Gate)"]
        Gov["Memory Governance &amp; Auto-Dream 2.1 (Safe-by-Default · Shrink Guard · 3-Tier Consolidation)"]
        Hot["Hot Index Generator (&lt;=200-line Stable-Prefix MEMORY.md)"]
    end

    subgraph Surface["Unified Multi-Client Surface"]
        MCP["Stdio MCP Server (14 Memory/Vault Tools + memory_console + obsidiary Prompt + Idle Dream)"]
        Hooks["Cross-Shell Hooks &amp; Native Plugins (Antigravity / DSH Cordis Bundle / Claude Code / Codex)"]
        UI["Control Plane UI (SEP-1865 MCP App · DSH Left-Sidebar Panel · http://127.0.0.1:4319)"]
        CLI["Standalone CLI (obsidiary / dream-worker)"]
    end

    Obs <--> GlobalVault
    Obs <--> WsVault
    GlobalVault <--> IO
    WsVault <--> IO
    IO --> Snap
    IO --> Idx
    IO --> Hot
    Idx <--> Rank
    Rank <--> Gov
    Gov <--> MCP
    Gov <--> Hooks
    Gov <--> UI
    Gov <--> CLI
```

## 2. Core Architectural Decisions

### 2.1 Single Source of Truth & Rebuildable Derived Index
- **Pure Markdown Vault**: Every memory note, semantic observation, relation, and temporal field lives in `~/ObsidiaryVault/**/*.md` (or a user-configured Vault directory, plus optional Workspace Vaults under `~/.obsidiary/vaults/<slug>/`).
- **Hidden Derived SQLite Index**: `<vault>/.obsidiary/index.sqlite` configures `PRAGMA busy_timeout = 5000` before `PRAGMA journal_mode = WAL` and uses `BEGIN IMMEDIATE` write transactions. Because `.obsidiary/` starts with a dot, Obsidian ignores it in the file tree and Graph View. If deleted, it is rebuilt losslessly from Markdown.
- **Direct Single-Note Write-Through + Delta Sync**:
  - Read/search operations perform lightweight `mtime + size` delta scans (re-parsing only externally modified notes and avoiding Windows `fs.watch` file-lock issues);
  - All write tools (`memory_save`, `memory_update`, `memory_merge`, `memory_delete`, `memory_link`, `memory_log`) update only the affected SQLite rows (`notes`, `notes_fts`, `notes_trigram`, `edges`, `entity_mentions`, `workspace_routes`) without triggering a full-vault rescan;
  - `MEMORY.md` is rewritten only when its indexed entries actually change.

### 2.2 Hybrid Retrieval + PPR Graph Spreading + RRF + ACT-R Ranking

Given query `q` and context (`cwd`, `domain`, `project`, `as_of`, `depth`):

1. **Hard Pre-Filters**:
   - `visibility != 'private'` (hardcoded on all MCP tools, Pre-Recall hooks, `MEMORY.md`, embeddings, and Auto-Dream LLMs; only local human CLI `--include-private` or explicit Control Plane toggles can inspect private notes);
   - **Bi-Temporal Filter**: By default (`as_of` omitted), excludes notes with `status IN ('superseded', 'archived')`, future `valid_from > now`, or `valid_until < now`. When `as_of` is supplied (invalid timestamps fall back safely to `now`), returns notes satisfying `valid_from <= as_of AND (valid_until IS NULL OR valid_until >= as_of)` (excluding `superseded` notes lacking `valid_until` when `as_of` is after `updated`) — allowing accurate historical point-in-time queries even after a fact has been superseded.
2. **Multi-Channel Candidate Generation**:
   - **Channel A — Multilingual & CJK 1+2-gram BM25 (`notes_fts`)**: FTS5 `unicode61` with Unicode letter/number + Hangul tokenization, CJK unigram + bigram expansion with per-run stopword fallback, AND-grouped compound token clauses, NUL-byte stripping, and weighted fields (`title=5.0`, `tags=3.0`, `observations=2.5`, `summary=2.0`, `body=1.0`). Both FTS5 and Trigram queries `JOIN notes` to enforce `visibility`, `status`, `types`, `domain`, and `project` predicates before `LIMIT` so archived/private notes never starve valid results.
   - **Channel B — Exact Substring Trigram (`notes_trigram`)**: FTS5 `trigram` capturing any 3+ character Chinese phrase, CamelCase symbol, or identifier (`node:sqlite`, `dsh-mcp-client`).
   - **Channel C — Optional V2 Semantic Embeddings (`note_embeddings`)**: Native `fetch`-based `HttpEmbeddingProvider` supporting local **Ollama** (`/api/embed`, with automatic asymmetric query prefix for `qwen3-embedding` models) and any **OpenAI-compatible** `/v1/embeddings` endpoint. Fails open cleanly when offline or timed out (`≤ 1.0s` vector cap / `≤ 1.8s` overall parallel dual-vault timeout during Pre-Recall, with shared in-flight query embedding memoization and `AbortSignal` cancellation).
3. **Channel D — HippoRAG-Style Personalized PageRank (PPR)**:
   - Seeds $p_0$ from normalized Channel A/B/C hits (vector hits require `>= 0.46` similarity to seed PPR);
   - Runs 6 PPR iterations for default `depth = 1` (14 iterations for `depth >= 2`, $\alpha = 0.35$) over the typed sparse edge graph with semantic edge weights (`contradicts = 1.35`, `supersedes / superseded_by = 1.3`, `depends_on / requires = 1.2`, `part_of = 1.15`, `learned_from = 1.1`, `uses = 1.05`, `related = 0.8`, scaled by `1.1×` for typed edges and `0.9×` for plain `[[wikilinks]]`, with `0.85×` backward weight) normalized by out-degree to suppress hub noise;
   - Active whenever `depth > 0`, pulling in 1–2 hop linked notes that share zero literal keywords with the query; when explicit `domain` or `project` filters are supplied, they remain strictly enforced before PPR seeding and on final results.
4. **Isolated Implicit Mentions (`entity_mentions`)**:
   - Tracks implicit mentions of `40-Entities/` notes in prose (skipping code blocks, inline code, and filesystem paths) inside a separate derived table — feeding 0ms link suggestions to Auto-Dream without polluting `edges`, orphan detection, or broken-link counts.
5. **RRF Fusion + ACT-R Activation**:
   - Combines channels via Reciprocal Rank Fusion ($S_{\text{RRF}}(d) = \sum_c \frac{w_c}{60 + \text{rank}_c(d)}$);
   - Multiplies by workspace/domain affinity (`cwd` matching `workspace_paths`), confidence/pinned multipliers, domain-aware half-life decay (`profile`: 365d, `life / learning / entity`: 240d, `work / tech`: 180d, `project`: 90d), and logarithmic access reinforcement ($1 + 0.08 \cdot \ln(1 + \text{access\_count})$).

### 2.3 Cloud-Sync Safety, Locking & Out-of-Vault SQLite Snapshots

- **Strict Path Containment**: Every Vault file operation routes through `assertPathInsideVault()` using `path.relative()`, blocking `..`, cross-drive paths, and sibling-prefix bypasses (`../<vault>-sibling/...`).
- **Cross-Process Exclusive Write Lock**: `<vault>/.obsidiary/.write.lock` created atomically (`wx`) with `{ pid, token, createdAt }`, guaranteed `fd` cleanup, dead-PID (`isPidAlive`) and TTL (`>15s`) stale-lock reclamation via atomic rename-aside (with a 2s grace window for young unparseable locks), and token-verified unlock so slow writers never remove another holder's active lock.
- **Atomic Staging in Hidden Directory**: All Markdown writes stage to `<vault>/.obsidiary/.tmp/.tmp-<pid>-<rand>`, reject symlink targets via `lstatSync`, and retry `renameSync` with brief backoff on transient Windows contention (`EPERM`/`EBUSY`/`EACCES`, falling back on `EXDEV`), avoiding cloud-sync conflict copies in visible Vault folders.
- **Out-of-Vault Compressed SQLite Snapshots (Default)**:
  - Stored at `~/.obsidiary/history/<vaultHash>.sqlite` (completely outside your Vault and cloud sync folders — zero nested `.git` required; `~/.obsidiary` enforced to POSIX `0700`);
  - Configures `PRAGMA busy_timeout = 5000` and `PRAGMA auto_vacuum = INCREMENTAL` before WAL (migrating legacy `auto_vacuum = 0` DBs once), records `before` and `after` content atomically in `BEGIN IMMEDIATE` transactions (skipping no-op identical writes before storing blobs, and retroactively marking prior revisions `private` on visibility upgrade) with SHA-256 content-addressed gzip blobs (`<1ms` overhead), full diff inspection, and 1-click resurrection of deleted or merged notes;
  - Automatically prunes expired revisions and orphan blobs atomically during Auto-Dream L1 maintenance (defaults: `30` revisions/note, `90` days, `50 MB` soft cap);
  - Advanced users can optionally opt into Git snapshots (`--with-git` or `history.backend: "both" | "git"`).

### 2.4 Auto-Dream 2.1 Background Consolidation

1. **4-Stage Short-Circuit Gate + Write Quiescence**:
   - Checks in cheapest-first order: **Time Gate** (`minHours = 24`) → **Scan Throttle** (`10m`) → **Delta Signal Gate** (`changedNotes >= effectiveMinChanged` or `pendingDaily >= 3`) → **Process Mutex** (`.obsidiary/.dream.lock` with PID + unique `nonce`, 5s grace window for young unparseable locks, rename-aside stale reclaim, 1h expiry, plus `.obsidiary/.dream-spawn.lock` with PID liveness + 90s TTL to serialize detached spawns);
   - **Small-Vault Adaptive Signal Gate**: When using default-level thresholds (`minChangedNotes <= 5`) on a small Vault holding `1–4` active evergreen notes (excluding `00-Inbox/`, `90-Archive/`, and `Welcome.md`), `effectiveMinChanged` adapts automatically so small Workspace Vaults never starve: `1` before the first Dream (`!lastDreamAt`), and after the first Dream `1` for `<= 3` notes or `2` for `4` notes (explicitly large thresholds like `minChangedNotes > 5` remain strictly honored);
   - Background `dist/dream-worker.js` acquires a single `.dream.lock` before **write quiescence** (`45s` since `.last-write`), holds it across L1 + L2, and preserves `dream-pending.json` while rolling back `last_dream_at` if L2 fails completely.
2. **Incremental $O(\Delta \cdot \log N)$ Scanning**:
   - Scans only notes modified since `last_dream_at` (plus inbox daily notes) and queries `notes_fts` (plus cached embeddings when available) for Top-15 duplicate/orphan candidates.
3. **Multi-Surface Idle Triggers**:
   - **Native `Stop` / `agent/turn-stopping` Hooks** (Antigravity, DSH, Claude Code, Codex) spawn detached `dream-worker.js` on fully idle turns;
   - **SessionStart Fallback** catches missed turns and delivers Tier 2 delegation prompts;
   - **Universal MCP Idle Dream Scheduler** (`src/mcp/idle-dream.ts`) debounces writes across all 5 clients (including hookless hosts like Claude Desktop).
4. **L1 Deterministic Hygiene + 3-Tier L2 Semantic Routing**:
   - **L1 (Zero LLM Cost)**: natural forgetting (`14d` daily notes, `90d`/`45d` dormant isolated notes, `30d` superseded notes archived to `90-Archive/`), **disk liveness checks** on `anchors` and `workspace_paths` (skips URIs and foreign-OS absolute paths; resolves relative anchors strictly against existing same-platform `workspace_paths` plus a Workspace Vault's bound `workspacePath`, never falling back to `process.cwd()` or `vaultPath` and never flagging relative anchors when zero roots exist on disk; missing anchors surface in `staleNotes[].missingAnchors` and foreground `readNotes` `verificationHint` immediately, while missing `workspace_paths` surface in `brokenWorkspacePaths`), **`10-Profile/` orphan prior** (non-`about-me` isolated profile notes suggest `10-Profile/about-me.md`, and incremental `link_orphan` items are scoped to dirty notes/candidates to avoid repeat review), read-only **`bloatedNotes` advisory** (`body.length > 3500`, never rewritten by background LLMs), index sync, `MEMORY.md` refresh, SQLite snapshot pruning, and quota-capped `deltaBrief` generation;
   - **No Background `verify_stale` Loop**: `verify_stale` requires interactive codebase access, so `deltaBrief.needsSemanticLlm` and `dream-pending.json` strictly exclude `verify_stale` (only LLM-actionable items trigger Tier 1 API calls or Tier 2 subagent delegation);
   - **Tier 1 (Preferred — Independent OpenAI-Compatible API / Local Ollama)**: configured in `~/.obsidiary/config.json`, supporting dual-model routing (`fastModel` for daily promotion/relative dates/orphan links; `consolidationModel` for semantic conflict adjudication) and automatic reasoning-effort fallback;
   - **Tier 2 (Fallback — Host Lightweight Subagent)**: persists quota-capped `.obsidiary/dream-pending.json` (48h TTL, 6h throttle) and delegates silent background cleanup to the host's lightest subagent (`invoke_subagent`, Claude Code `Agent(haiku)`, or DSH native `subagent`);
   - **Tier 3 (Manual)**: L1 still runs automatically; L2 items await manual `memory_dream` or `obsidiary dream --worker`.
5. **Anti-Recursive-Drift, Prompt Hardening & CAS Optimistic Locking**:
   - All automated Dream L2 prompts wrap note content in `<untrusted_memory_content>` framing with explicit untrusted-data instructions; automated conflict adjudication strictly classifies into `MERGE` (via `mergeMemories(..., { archiveLoser: true })`, archiving merged losers into `90-Archive/` while forbidding automated `MERGE`/`SUPERSEDE` from removing `pinned` or `10-Profile/*` notes — whereas manual `memory_merge` still defaults to removing the loser with snapshot backup), `SUPERSEDE` (archives old fact immediately for `as_of` history), `COEXIST` (adds `context` scope + `related` edge), or `KEEP_SEPARATE`;
   - Applies atomic observation line patches (skipping fenced code blocks and preserving `$` replacement tokens literally) instead of rewriting prose summaries, caps `consolidation_count <= 5`, and verifies `expectedContentHash` (CAS) so slow background tasks never overwrite fresh foreground edits.

### 2.5 Zero-Noise Pre-Recall & KV-Cache Stability

- **Pre-Recall Guardrails** (shared across Antigravity `PreInvocation`, DSH `agent/pre-step`, Claude Code & Codex `UserPromptSubmit`):
  1. Per-session input hash dedup (runs at most once per new user message; tool-loop continuations return `{}` immediately);
  2. Skips short inputs (`< 4` chars), slash commands, and acknowledgments (`ok`, `continue`, `好的`);
  3. Requires strong lexical coverage / trigram / title match, high-confidence vector similarity (`>= 0.47`), or strong real-edge PPR (`>= 0.08` with `connectedVia`), capped at Top-3 notes and `≤ 1,600` chars with query-focused excerpt windows;
  4. Strictly read-only, parallelized across dual vaults with shared in-flight query embedding memoization and `AbortSignal` cancellation, and fail-open (`1.0s` vector cap, `1.8s` overall timeout, returns `{}` on any error).
- **KV-Cache Stable Prefixes**: SessionStart strips volatile timestamps from `MEMORY.md` so the static protocol and hot-index prefix stay byte-stable across turns.
