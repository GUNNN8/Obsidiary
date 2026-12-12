# dsh-obsidiary

Native DeepSeek Harness (`dsh`) Cordis Bundle for **Obsidiary**.

## Capabilities
- **KV-Cache-friendly 3-section `systemPrompt` injection (`interpolate: false`)**:
  - `obsidiary:protocol` (`order: 9100`): static Claude-Native proactive memory protocol (`mcp__obsidiary__*`).
  - `obsidiary:hot-index` (`order: 9110`): mtime-cached global `MEMORY.md` + `cwd` project routing.
  - `obsidiary:workspace-index` (`order: 9120`): real-time `workingDirectory`-aware `@<slug>` Workspace Vault hot index (empty when unbound).
- **Zero-turn `agent/pre-step` Pre-Recall**: injects calibrated dual-vault memory hits as native collapsible `form: 'notice'` messages (`kind: 'obsidiary-pre-recall'`), skipping tool continuations and subagent sessions.
- **Native Tier 2 `subagent` delegation**: hands off pending Auto-Dream 2.1 L2 consolidation once per session with 6-hour per-vault notification throttling and zero hardcoded model names.
- **Silent `agent/turn-stopping` Auto-Dream**: triggers detached background Dream workers without ever steering or extending foreground turns.
- **Native Left-Sidebar Control Plane Panel (`./client` + `/obsidiary-panel/`)**:
  - In DSH Web profiles (where `webServer` is active), registers a same-origin `/obsidiary-panel/` prefix route (inheriting DSH auth + per-process CSRF + `X-Frame-Options: SAMEORIGIN`) and a zero-bundler `./client` browser module contributing a native left-sidebar `Obsidiary` icon and full-height `main` panel.
  - Automatically skips `webServer` registration in `headless` / `agy-bridge` profiles with zero errors.
- **Native `/obsidiary` slash command**: registers `/obsidiary` (and `/obsidiary open`) via optional `commands` service injection.

## Manual Installation & Removal

Normally managed automatically by `obsidiary connect --target dsh` / `obsidiary disconnect --target dsh`.
To install or remove manually for a specific DSH profile (e.g. `web`, `headless`, `agy-bridge`, or `desktop` after quitting Desktop):

```bash
# Install into a profile
dsh plugin --profile web add /absolute/path/to/Obsidiary/packages/dsh-obsidiary

# Verify composed config
dsh --profile web --dump-config

# Remove from a profile
dsh plugin --profile web remove dsh-obsidiary
```

> Configuration (vault path, workspace vaults, Auto-Dream, embeddings) is read automatically from `~/.obsidiary/config.json`. You can optionally override `vaultPath` per profile via `cordis.patch.yml` on `id: obsidiary-bridge`.
