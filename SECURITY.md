# Security Policy

## Local-First Security Architecture

Obsidiary is designed from the ground up to keep your personal memories and credentials under your control:

1. **Privacy Hard Invariant (`visibility: private`)**:
   - Any note with `visibility: private` in frontmatter, a `#private` tag, or `private` in its filename/path is strictly excluded from all MCP tools (`includePrivate = false` is hardcoded), `MEMORY.md`, Pre-Recall hooks, V2 semantic embeddings, and Auto-Dream LLM prompts.
   - Only explicit human local CLI flags (`--include-private`) or explicit human toggles in the local Control Plane UI can preview private notes on your own machine.
2. **Workspace Vault Zero-Cloud-Egress Clamping (`local-only`)**:
   - Workspace Vaults configured with `local-only` block remote embedding and remote Dream LLM calls — including downgrading concurrent global Pre-Recall inside that workspace so prompts are not sent to external endpoints.
   - `strictLock: true` prevents cross-workspace access even when `cross_workspace: true` is passed.
3. **Credential Isolation & File Permissions**:
   - API keys and model endpoints are stored exclusively in `~/.obsidiary/config.json` (never written into your Obsidian Vault Markdown files) and are redacted in all Control Plane responses.
   - Prefer environment variable references (`apiKeyEnv`, e.g. `OPENAI_API_KEY`) over inline keys whenever possible.
   - On POSIX systems (macOS / Linux), `~/.obsidiary` is created with mode `0700` and `config.json` is written with mode `0600`.
4. **Local Control Plane Defenses**:
   - The local Web UI HTTP server binds strictly to loopback (`127.0.0.1`, `localhost`, or `::1`) and refuses non-loopback bind hosts.
   - Every `/api/action` request enforces loopback `Host` header validation, same-port loopback `Origin` checks, and a per-process random 192-bit `X-Obsidiary-Token` CSRF header.
   - All browser launch commands validate `http:` + loopback host and execute without invoking a command shell.
   - Endpoint connectivity tests (`test_dream_llm`, `test_embedding`, `list_ollama_models`) strictly validate `http:` / `https:` URL protocols.
5. **Vault Path Containment**:
   - All file read, write, move, delete, and snapshot/Git restore operations enforce strict `path.relative()` containment inside the resolved Vault root, preventing `..` and sibling-prefix (`../<vault>-sibling`) path traversal.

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
