# MCP Tools, Control Plane & Client Adapters

## 1. Stdio MCP Server (`dist/mcp.js`)

All MCP-capable clients connect via standard stdio to `dist/mcp.js` (`obsidiary-mcp`). The server exposes **14 core memory & vault tools**, plus the **Control Plane MCP App** entry (`memory_console`), the standard MCP Prompt `obsidiary`, and the UI-only action channel `obsidiary_app_action`.

Every read/write/search tool supports optional `vault`, `cwd`, and `cross_workspace` scoping parameters (see [Workspace Vaults](workspace-vaults.md)).

| Tool | Purpose | Key Parameters |
|---|---|---|
| `memory_bootstrap` | Returns session hot index (`MEMORY.md` + `cwd`-matched project context + active principles; dual-column when inside a bound Workspace Vault) | `cwd?`, `domain?`, `vault?`, `cross_workspace?` |
| `memory_recall` | Hybrid retrieval (CJK BM25 + Trigram + V2 Vector + HippoRAG PPR + ACT-R), returning compact snippets & graph provenance; explicit `domain` and `project` filters remain strictly enforced even with PPR multi-hop enabled (`depth >= 1`) | `query`, `cwd?`, `domain?`, `project?`, `types?`, `depth?(0-2)`, `limit?(1-20)`, `as_of?`, `include_archived?`, `vault?`, `cross_workspace?` |
| `memory_read` | Reads 1–6 full notes with observations, `contentHash`, outgoing links, and backlinks (supports mixed `memory://@<slug>/...` and global `memory://...` in one call) | `targets[]`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_save` | Creates or safely merges long-term memory (`upsert` / `append` / `create` / `overwrite`). **Safe-by-Default**: shrinking `content` on existing evergreen/multi-item notes auto-merges losslessly instead of overwriting | `title`, `content?`, `observations?`, `why?`, `how_to_apply?`, `context?`, `type`, `domain`, `project?`, `workspace_paths?`, `anchors?`, `summary?`, `tags?`, `relations?`, `visibility?`, `pinned?`, `confidence?`, `mode?`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_update` | Updates an existing note or performs bi-temporal `supersede` (sets `valid_until` and archives immediately to `90-Archive/`). Supports surgical edits (`append_content`, `find_text`+`replace_text`, `section_heading`+`section_content`), metadata repair (`workspace_paths` / `anchors` accept `[]` to clear, `domain`, non-empty `project`), bidirectional cross-boundary checks (`assertWriteBoundary` on both global and workspace vaults), CAS (`expected_content_hash`), and Evergreen Shrink Guard (`allow_shrink`). Use `find_text`+`replace_text` for in-place changes to outdated facts inside an evergreen note instead of appending contradictions | `target`, `title?`, `content?`, `append_content?`, `find_text?`, `replace_text?`, `expected_replacements?`, `section_heading?`, `section_content?`, `allow_shrink?`, `summary?`, `context?`, `workspace_paths?`, `anchors?`, `domain?`, `project?`, `confidence?`, `expected_content_hash?`, `tags?`, `status?`, `visibility?`, `pinned?`, `verified?`, `superseded_by?`, `valid_until?`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_merge` | True deduplication (`MERGE`): merges unique observations, tags, anchors, and relations from `loser` into `winner` with optional dual CAS hashes, then deletes `loser` (backed up in `history.sqlite`, zero `90-Archive/` clutter) | `winner`, `loser`, `add_observations?`, `summary?`, `expected_winner_hash?`, `expected_loser_hash?`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_delete` | Permanently deletes (default) or archives (`mode: "archive"`) a memory note in one step with snapshot backup | `target`, `mode?("permanent"\|"archive")`, `reason?`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_link` | Adds or removes typed semantic edges between two notes and syncs YAML + body `[[wikilinks]]` | `from`, `to`, `relation_type`, `action?("add"\|"remove")`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_graph` | Explores an N-hop subgraph around a center node or lists top global hubs and domain counts | `center?`, `depth?(1-3)`, `domain?`, `limit?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_log` | Appends a quick episodic entry to `00-Inbox/daily/YYYY-MM-DD.md` | `content`, `domain?`, `tags?`, `source_agent?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_dream` | Runs Auto-Dream 2.1 gates, $O(\Delta)$ scan, L1 natural forgetting, and quota-capped `deltaBrief` generation | `apply_safe?`, `auto_forget?`, `respect_gate?`, `clear_pending?`, `scope?("incremental"\|"full")`, `min_hours?`, `min_changed?`, `max_items_per_category?`, `stale_days?`, `daily_expire_days?`, `dormant_expire_days?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_reindex` | Rebuilds SQLite FTS5/graph index, incremental V2 embeddings, and `MEMORY.md` (prunes orphaned `access_stats` and checkpoints WAL on `force: true`) | `force?`, `vault?`, `cwd?`, `cross_workspace?` |
| `memory_vault_list` | Lists visible registered local Workspace Vaults (hides cross-workspace `strictLock: true` vaults; invoked only when user explicitly asks about workspace vaults) | `cwd?` |
| `memory_vault_create` | Creates & binds a 1-to-1 isolated Workspace Vault for a project directory (returns `alreadyExists: true` if already bound) | `workspace_path`, `slug?`, `vault_path?`, `engine_mode?`, `dream_mode?`, `embedding_mode?`, `strict_lock?` |

> **Write & Update Discipline**:
> - **Add vs. Replace**: Use `memory_save(mode: "upsert")` when adding a genuinely new dimension to an existing evergreen note; when an existing fact inside the same note changes (status flip, repo/path move, version replacement), use `memory_update(find_text, replace_text)` in-place instead of appending conflicting lines.
> - **Conflict Resolution Gate (Ask User with Recommended Option)**: Routine non-conflicting facts remain 1-step silent saves. However, whenever a new preference, feedback rule, or architectural decision contradicts an existing active memory or a host external rule/instruction file (e.g., `rules/*.md`, `CLAUDE.md`, `AGENTS.md`, or referenced `anchors`), agents must **not** silently overwrite or create competing notes—instead, proactively ask the user how to resolve the conflict using the host's interactive question card (e.g., `ask_question` / `AskUserQuestion`, placing the `(Recommended)` choice first) or structured numbered options in prose with a `(Recommended)` top option (e.g., global supersede + sync external rule file, scoped `COEXIST` with `context`, or one-off session exception). On `memory_save`, the server also cross-checks `profile` / `work` / `tech` normative notes and returns enriched `similarNotes` (including `summary`, `context`, and `anchors`) plus an optional `potentialConflictHint` as a server-side safety net.
> - **Small-Model Server Guardrails & Hygiene**: Explicit `summary` values on `memory_save`, `memory_update`, and `memory_merge` are automatically normalized and cleanly converged to `<=115` chars (using CJK-aware punctuation-first truncation) so smaller models cannot produce broken `MEMORY.md` ellipses. Tool schemas and multi-client protocols also remind agents to attach 1–2 `relations` when creating notes (preventing isolated orphans), keep `anchors` for referenced local files, and keep rolling patch-version logs, one-off test/download counts, transient script logs, or unrelated incidental fixes out of evergreen notes.
> - **Source Attribution**: MCP writes infer a default `source_agent` from the MCP client handshake name (e.g. `dsh`, `antigravity`, `claude-code`, `codex`, `cursor`) when `source_agent` is omitted, falling back to `mcp`.
>
> **Security Invariant**: Every standard MCP tool — including read, search, write, `memory_save`, `memory_update`, `memory_merge`, `memory_delete`, `memory_link`, and `memory_dream` — hardcodes `includePrivate = false`. Notes marked `visibility: private`, `tags: [private]`, `#private`, or with `private` in their filename/path (with or without YAML frontmatter) cannot be read, enumerated, modified, or declassified by models.

### 1.1 Control Plane MCP App, Prompt & Auto-Hosted Web UI

- **UI Resource**: `ui://obsidiary/control-plane.html` (`text/html;profile=mcp-app`), served from single-file bundle `dist/ui/dashboard.html` with `_meta.ui` (`prefersBorder: false`, `preferredDisplayMode: "fullscreen"`).
- **Obsidian Prism Theme & Persistent Light/Dark Toggle**: Styled around Obsidiary's obsidian prism-refraction brand palette (deep obsidian night `#09080E` with violet highlights vs. crisp quartz paper `#F6F5FB`), with a single-line sticky topbar integrating the active Vault switcher, dual-state prism logo, and a persistent sun/moon toggle (standalone Web & DSH panel; MCP App hosts remain theme-governed by the host).
- **Interactive Obsidian Galaxy Knowledge Graph (`Graph` Tab)**: Zero-dependency Retina `<canvas>` force-directed knowledge graph (`src/ui/client/galaxy-graph.ts`, backed by `get_graph_snapshot`) featuring additive-blended ethereal starlight & aurora nebulae (dark) / watercolor opal star map (light), 8-domain luminous star nodes, gradient silk-thread edges with comet-tail pulses, toggleable **`#Tags`** virtual tag-diamond constellation & `entity_mentions` dashed links, hover/select spotlight with relation captions, floating glass node inspector, and live **HippoRAG PPR multi-hop activation ripples**.
- **Bilingual UI (CN / EN)**: Powered by `src/ui/client/i18n.ts`, the Control Plane supports instant client-side switching between **简体中文 (`zh-CN`)** and **English (`en`)** across all five views (`Overview`, `Graph`, `Models`, `Recall`, `Archive`), Workspace Vault Manager, dialogs, toasts, and dynamic Dream Gate / Client Detection / Pre-Recall status strings:
  - Precedence: `?lang=zh-CN|en` URL query override → `localStorage('obsidiary-locale')` (synced across browser tabs) → automatic browser/host language detection (`navigator.language`, falling back to `en` for non-`zh` locales);
  - Exposed via an accessible `中 / EN` toggle group in the top header (wrapping cleanly onto a 2-row narrow header below `940px` so all 5 tabs, Vault switcher, theme toggle, and language switch stay visible with zero clipping) and an `Auto / 简体中文 / English` selector in **Models → Snapshots, Sync & Appearance**;
  - Synchronizes `<html lang="...">`, `document.title`, static modal/toast labels, and preserves unsaved form inputs across switches; `open_web_ui` forwards the active `lang` query parameter when launching the standalone Web UI from an MCP App host.
- **Entry Tool `memory_console` & Standard Prompt `obsidiary`**:
  - `memory_console({ tab?, open_browser? })` opens or links directly to `http://127.0.0.1:4319/?tab=...`, exposing cross-host MCP App metadata (`_meta.ui.resourceUri`, `_meta["ui/resourceUri"]`, Antigravity `com.google.antigravity/ui.entrypoints`, OpenAI `_meta["openai/ui"].entrypoints`);
  - Zero-argument MCP Prompt `obsidiary` appears in host prompt pickers (e.g. Claude Desktop `+` menu) to open the Control Plane immediately.
- **Hidden App Channel `obsidiary_app_action`**: Internal MCP App dispatcher marked `_meta.ui.visibility = ["app"]` (invisible to LLMs) and gated by a per-session `obsidiary-app-token` injected only into `ui://obsidiary/control-plane.html` (direct model invocations without the valid session token are rejected). Handles Control Plane state, masked API key updates, connectivity probes, Recall Lab simulation, archive/snapshot restoration, and Workspace Vault management.
- **Auto-Hosted Loopback Web UI & Relay**: `runStdioMcpServer()` silently hosts `http://127.0.0.1:4319` (`OBSIDIARY_UI_PORT`, disable with `OBSIDIARY_DISABLE_AUTO_UI=1`). If another MCP instance holds port `4319`, standby instances monitor health and seamlessly take over when the leader exits.
- **Universal MCP Idle Dream Scheduler**: `src/mcp/idle-dream.ts` tracks writes across the 6 mutation tools and runs debounced background Auto-Dream gate checks for every connected client — including hosts without native hooks.

## 2. Cross-Shell Hook Protocol (`--vault`) & `--node-bin`

All command-based hooks (Antigravity, Claude Code, OpenAI Codex CLI) use a single portable, shell-safe command format generated by `buildPortableNodeHookCommand()`:

```text
# POSIX (macOS / Linux): single-quoted paths prevent shell expansion
node '<repo>/dist/<hook>.js' [--event <event>] --vault '<vaultPath>'

# Windows: double-quoted paths with metacharacter validation (space-containing --node-bin uses cmd.exe /d /c call)
node "<repo>/dist/<hook>.js" [--event <event>] --vault "<vaultPath>"
```

- Works identically across **Windows cmd.exe**, **Windows Git Bash**, **PowerShell**, **macOS zsh**, and **Linux bash** (no OS-specific `set VAR=... &&` or inline POSIX env prefixes);
- On POSIX (`darwin`/`linux`), path arguments are single-quoted (`'...'`) to neutralize `$(...)`, backticks, and `$VAR` expansion; on Windows (`win32`), unsafe shell metacharacters are rejected and space-containing custom `--node-bin` paths are wrapped via `cmd.exe /d /c call "<nodeBin>"` so both `cmd.exe /c` and PowerShell execute cleanly;
- `--vault` takes higher priority than `OBSIDIARY_VAULT_PATH` while remaining 100% backward-compatible with environment overrides;
- Pass `--node-bin <path|auto>` to `obsidiary connect` to pin a specific Node executable path (e.g. Homebrew or nvm `node` on macOS GUI clients).

## 3. First-Class Client Adapters (5 Supported Clients)

All adapters are registered in `src/adapters/connect.ts`, support `--dry-run`, create `.bak-<timestamp>` backups before modifying user files, and cleanly uninstall via `obsidiary disconnect --target <client|all>`. In Claude Code and Codex matcher groups, `obsidiary connect` / `disconnect` merges or removes only Obsidiary's own hook commands without removing unrelated user hooks.

### 3.1 Antigravity (`--target antigravity`)
Installs a self-contained native plugin bundle under `~/.gemini/config/plugins/obsidiary/`:
- `plugin.json` + `assets/logo.svg`
- `mcp_config.json` (Stdio MCP + Control Plane MCP App)
- `hooks.json` (`SessionStart`, `PreInvocation`, `Stop` using portable `--vault` commands)
- `rules/AGENTS.md` (Claude-Native proactive memory protocol + fast-path parameter reference + Tier 2 `invoke_subagent` delegation)
- `skills/obsidiary/SKILL.md` (4-phase Auto-Dream & graph curation skill)

### 3.2 DeepSeek Harness (`--target dsh`)
- **Global MCP**: Idempotently merges a fenced `# >>> OBSIDIARY-MCP:START/END` block into `~/.dsh/cordis.patch.yml` (preserving existing custom YAML tags such as `!!js`, escaping YAML single-quoted paths, rejecting newline/NUL injection, and cleanly round-tripping commented empty YAML lists back to `[]`).
- **Native Cordis Plugin Bundle (`packages/dsh-obsidiary/`)**: Automatically installed via `dsh plugin --profile <web|headless|agy-bridge> add` (with zero `@deepseek-ai/*` runtime dependencies):
  - 3 KV-cache-friendly `interpolate: false` `systemPrompt` sections (`obsidiary:protocol`, mtime-cached `obsidiary:hot-index`, real-time `workingDirectory`-aware `obsidiary:workspace-index`);
  - `agent/pre-step` dual-vault Pre-Recall as collapsible native `form: 'notice'` blocks + native `subagent` Tier 2 delegation;
  - `agent/turn-stopping` silent detached Auto-Dream (never steers foreground turns);
  - Native left-sidebar **Obsidiary** panel (`./client` + same-origin `/obsidiary-panel/` with explicit `auth: 'required'`, loopback `Host` validation, timing-safe `X-Obsidiary-Token` CSRF, per-request CSP nonce, un-overridden `syncDshAgentsMd`/`gitAutoSnapshot` config, and a live-Web guard refusing blocking `dsh` self-mutation; skipped automatically in `headless`/`agy-bridge` profiles) and `/obsidiary` slash command.
  - *Desktop profile*: left untouched while Desktop may be running; quit DSH Desktop first and run `dsh plugin --profile desktop add "<path>/packages/dsh-obsidiary"`.
- **Zero `AGENTS.md` Intrusion**: Automatically strips any legacy Obsidiary fence from `~/.dsh/AGENTS.md` while preserving all user text.
- **Shared Skill**: Installed at `~/.agents/skills/obsidiary/SKILL.md` (reference-counted with Codex on uninstall).

### 3.3 Claude Code (`--target claude-code`)
- **MCP**: Upserts `mcpServers.obsidiary` in `~/.claude.json`.
- **Native 3 Hooks**: Registers `SessionStart`, `UserPromptSubmit`, and `Stop` in `~/.claude/settings.json` pointing to `dist/hook-claude-code.js` (with native `Agent(haiku)` Tier 2 delegation; merges/removes only Obsidiary's own hook commands inside matcher groups without removing unrelated user hooks).
- **Zero `CLAUDE.md` Intrusion**: Writes standalone `~/.claude/rules/obsidiary.md` and auto-migrates/strips any legacy Obsidiary fence from `~/.claude/CLAUDE.md`.
- **Slash Command & Skill**: Installs `~/.claude/commands/obsidiary.md` (`/obsidiary`) and `~/.claude/skills/obsidiary/SKILL.md`.

### 3.4 Claude Desktop (`--target claude-desktop`)
- Auto-detects `claude_desktop_config.json` across platforms, including all 3 Windows installer generations:
  1. Modern Windows MSIX `Claude-Data\claude_*\claude_desktop_config.json`
  2. Earlier Store MSIX `Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json` (skipping migrated stubs containing `.user-data-left.*`)
  3. Classic `%APPDATA%\Claude\claude_desktop_config.json`
  4. macOS `~/Library/Application Support/Claude/claude_desktop_config.json` and Linux `~/.config/Claude/claude_desktop_config.json`
- Preserves existing user keys (`preferences`, `coworkUserFilesPath`) with `.bak` backup; supports MCP tools, inline/side-panel SEP-1865 MCP App, `+` menu `obsidiary` prompt, and MCP Idle Dream.

### 3.5 OpenAI Codex CLI (`--target codex`)
- **MCP**: Merges fenced `[mcp_servers.obsidiary]` block in `~/.codex/config.toml` with `JSON.stringify` TOML string escaping and newline/NUL guards (skipping with a warning when an unmanaged `[mcp_servers.obsidiary]` table already exists outside fences).
- **Native 3 Hooks**: Registers MatcherGroup entries (`SessionStart`, `UserPromptSubmit`, `Stop`) in `~/.codex/hooks.json` pointing to `dist/hook-codex.js` (merges/removes only Obsidiary's own hook commands inside matcher groups without removing unrelated user hooks).
  - *First-time activation*: Run `/hooks` inside Codex CLI once to trust and enable hooks.
- **Control Plane Prompt & Skill**: Installs `~/.codex/prompts/obsidiary.md` (`/prompts:obsidiary`) and shares `~/.agents/skills/obsidiary/SKILL.md`.
- **Zero `AGENTS.md` Intrusion**: Automatically strips any legacy Obsidiary fence from `~/.codex/AGENTS.md`.
