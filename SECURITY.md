# Security Policy

## Local-First Security Architecture

Obsidiary is designed from the ground up to keep your personal memories and credentials under your control:

1. **Privacy Hard Invariant (`visibility: private`)**:
   - Any note with `visibility: private` in frontmatter, `tags: [private]`, a `#private` tag, or `private` in its filename/path is classified as `private` regardless of whether YAML frontmatter is present. Frontmatter parsing strips leading UTF-8 BOMs, parses `visibility` case-insensitively, and fails closed as `private` when malformed YAML mentions `visibility: private`.
   - Private notes are strictly excluded (`includePrivate = false` hardcoded) across **all** MCP read/write/save/update/link/merge/delete/dream APIs (preventing models from reading, enumerating, modifying, or declassifying private notes), `MEMORY.md`, Pre-Recall hooks, V2 semantic embeddings, and Auto-Dream LLM prompts.
   - Git history list/detail/restore operations and Control Plane archive/delete/restore/preview mutations also enforce `includePrivate = false` by default; only explicit human local CLI flags (`--include-private`) or explicit human toggles in the local Control Plane UI can preview or act on private notes on your own machine.
   - Automated Auto-Dream L2 prompts wrap note content in explicit untrusted-data framing and forbid automated `MERGE` from deleting `pinned` or `10-Profile/*` notes (archiving merged losers to `90-Archive/`).
2. **Zero-Cloud-Egress Clamping (`local-only`) & Workspace Isolation**:
   - **Both** note-level `visibility: local-only` and Workspace Vault `local-only` policies (`dreamMode: local-only` / `embeddingMode: local-only`) block non-local Dream LLM endpoints (including `dream.llm.fastBaseUrl`) and non-local V2 Embedding endpoints. Policy clamping applies consistently across MCP, hooks, and CLI commands (including `obsidiary ui --vault @<slug>` and `obsidiary doctor --vault @<slug>`), and downgrades concurrent global Pre-Recall inside a `local-only` workspace so prompts are not sent to external endpoints.
   - `strictLock: true` vaults are hidden from cross-workspace `memory_vault_list` responses (and omit `workspacePath` from `STRICT_LOCK_FORBIDDEN` errors), reject cross-workspace access even when `cross_workspace: true` is passed, never treat note metadata `workspace_paths` as an access unlock, fall back consistently to `process.cwd()` on reads and writes when `cwd` is omitted, and reject caller-supplied `cwd` spoofing whenever the server process is running inside another bound workspace.
   - Bidirectional nested `vaultPath` and `workspacePath` bindings are forbidden so vaults and workspaces cannot overlap or absorb one another.
3. **Credential Isolation & File Permissions**:
   - API keys and model endpoints are stored exclusively in `~/.obsidiary/config.json` (never written into your Obsidian Vault Markdown files) and are redacted in all Control Plane responses.
   - Prefer environment variable references (`apiKeyEnv`, e.g. `OPENAI_API_KEY`) over inline keys whenever possible.
   - On POSIX systems (macOS / Linux), `~/.obsidiary` is enforced to mode `0700` across both config and SQLite history initialization, and `config.json` is written with mode `0600`.
   - Writes to `~/.obsidiary/config.json` are lock-protected and atomic, refusing to silently overwrite corrupt non-empty JSON.
4. **Local Control Plane Defenses**:
   - The local Web UI HTTP server binds strictly to loopback (`127.0.0.1`, `localhost`, or `::1`) and refuses non-loopback bind hosts.
   - Every HTML response enforces a per-request CSP nonce (`script-src 'nonce-<random>'`, with no `script-src 'unsafe-inline'`) and `frame-ancestors 'none'`.
   - Every `/api/action` request enforces loopback `Host` header validation, same-port loopback `Origin` checks, and a per-process random 192-bit `X-Obsidiary-Token` CSRF header.
   - The DSH-embedded Control Plane route (`/obsidiary-panel/`) also enforces `auth: 'required'`, loopback `Host` header validation, per-request CSP nonces, constant-time `X-Obsidiary-Token` verification, and refuses live `dsh` `web`-profile self-mutation from inside the running panel.
   - The internal MCP App action tool (`obsidiary_app_action`) is gated by a per-session `obsidiary-app-token` injected only into `ui://obsidiary/control-plane.html`; direct invocations without the valid session token are rejected.
   - All browser launch commands validate `http:` + loopback host and execute without invoking a command shell; portable hook commands use POSIX single-quoting (`'...'`) and Windows shell-metacharacter validation to prevent shell expansion or injection.
   - The repository privacy gate (`npm run check:privacy`) blocks banned paths (`.local-docs/`, non-source `vault/`, `.env*` except `.example`/`.sample`/`.template`, and SQLite database files), escaped/WSL/`file:///` local user paths, and vendor API key patterns across tracked and staged files.
   - Endpoint connectivity probes (`test_dream_llm`, `test_embedding`, `list_ollama_models`) and configuration saves strictly validate `http:` / `https:` URL protocols; connectivity probes enforce a strict API-key environment-variable naming allowlist, and both connectivity probes and config saves enforce same-origin checks before keeping a stored inline API key for a target endpoint.
5. **Vault Path Containment**:
   - All file read, write, move, delete, and snapshot/Git restore operations enforce both `path.relative()` containment and `fs.realpathSync` + `fs.lstatSync` symlink/Windows-junction containment inside the resolved Vault root, preventing `..`, sibling-prefix (`../<vault>-sibling`), symlink, and junction escapes.

## Supported Versions

| Version | Supported |
|---|---|
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as privacy boundary bypasses, path traversal, command injection, or credential exposure).

Instead:
1. Use **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab) to disclose privately;
2. Include reproduction steps, affected OS / Node version, and potential impact;
3. We will acknowledge reports promptly and coordinate a fix before public disclosure.
