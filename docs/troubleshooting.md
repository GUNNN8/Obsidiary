# Troubleshooting & Operations Guide

## 1. Installation & Runtime Issues

### Node.js Version Requirement (`>= 22.13.0`)
Obsidiary uses Node's built-in `node:sqlite` module to avoid native C++ build toolchains.
- Check your version: `node -v`
- Verify with `obsidiary doctor` — the **Node Runtime** check enforces `>= 22.13.0` (Node 24 LTS recommended).
- **Node 22 `ExperimentalWarning: SQLite is an experimental feature`**: On Node 22, Node prints this warning to `stderr` only. Obsidiary keeps all MCP stdio frames and Hook JSON strictly on `stdout`, so clients parse responses cleanly without disruption. Upgrading to Node 24 LTS eliminates the warning altogether.

### Warning: Ephemeral `npx` / `pnpm dlx` Cache Path
If `obsidiary connect` warns about an `_npx` or `pnpm/dlx` path:
- `connect` writes absolute paths to `dist/mcp.js` and hook scripts into client config files;
- Temporary `npx` caches are periodically evicted, which breaks MCP startup and hooks.
- **Fix**: Install globally (`npm install -g @gunnn8/obsidiary`) or clone from source and run `pnpm install && pnpm run build && npm link`, then re-run `obsidiary connect`.

### Pure `npm` Environment (Without `pnpm`)
Obsidiary works identically with `npm`:
```bash
npm install
npm run build
npm run check
```

## 2. Platform & Client-Specific Fixes

### macOS GUI Apps Cannot Find `node` (Homebrew / nvm / fnm)
macOS GUI applications (**Claude Desktop**, **Antigravity**) launch with a minimal system `PATH` (`/usr/bin:/bin`) that does not include `/opt/homebrew/bin` or `~/.nvm/versions/node/...`.
- **Fix**: Pin your active Node binary path across all client configs and hooks:
  ```bash
  obsidiary connect --auto --node-bin auto
  # Or specify an explicit binary path:
  obsidiary connect --auto --node-bin /opt/homebrew/bin/node
  ```
- Restart Claude Desktop / Antigravity after re-running `connect`.

### Windows Claude Desktop (MSIX vs Classic Installer)
Claude Desktop on Windows has used three different config locations across versions. `obsidiary connect` automatically resolves them in priority order:
1. `%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json` (modern MSIX v18+)
2. `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json` (earlier Store MSIX; automatically skips migrated stubs containing `.user-data-left.*`)
3. `%APPDATA%\Claude\claude_desktop_config.json` (classic Win32 installer)

Run `obsidiary connect --scan` to see exactly which path was detected, and always **fully quit and reopen Claude Desktop** (including system tray icon) after connecting.

### OpenAI Codex CLI Hooks Not Triggering
Codex CLI requires one-time explicit trust for user hooks:
1. Run `obsidiary connect --target codex`
2. Open Codex CLI and run **`/hooks`** once to review and trust the Obsidiary hook entries.
3. Even before trusting hooks, MCP tools (`memory_bootstrap`, `memory_recall`, `memory_save`, etc.) work immediately.

### DeepSeek Harness (`dsh`) Desktop Profile
`obsidiary connect --target dsh` automatically installs `packages/dsh-obsidiary` into `web`, `headless`, and `agy-bridge` profiles, while leaving `desktop` untouched to avoid locking a running Desktop instance.
- To enable the native plugin in DSH Desktop:
  1. Quit DSH Desktop completely;
  2. Run `dsh plugin --profile desktop add "/absolute/path/to/Obsidiary/packages/dsh-obsidiary"`;
  3. Reopen DSH Desktop.

### Windows Claude Code (Git Bash / WSL / cmd.exe)
Obsidiary generates portable cross-shell hook commands (`node "<hook>" --event ... --vault "<vault>"`) with zero `set VAR=... &&` syntax, so hooks work seamlessly whether Claude Code spawns Git Bash, cmd.exe, or PowerShell. If you upgraded from an older version, simply run `obsidiary connect` once to refresh hook commands.

## 3. Control Plane, Port `4319` & Obsidian Sync

### Port `4319` Already in Use or Stale UI After Upgrade
- Connected MCP server processes automatically host the Control Plane on `http://127.0.0.1:4319` (configurable via `OBSIDIARY_UI_PORT`, disable via `OBSIDIARY_DISABLE_AUTO_UI=1`).
- If you upgraded Obsidiary while an older AI client session is still running, `obsidiary ui` detects the build-fingerprint mismatch and automatically starts the latest UI on an adjacent port (`4320`). Restarting your AI client automatically hands port `4319` over to the new build.

### Newly Created Vault Not Appearing in Obsidian's Vault Switcher
Obsidian overwrites `obsidian.json` from memory when it exits. If Obsidian was open while you ran `obsidiary init` or `obsidiary vault create`:
1. Close Obsidian completely;
2. Run `obsidiary vault sync-obsidian` (or click **Sync to Obsidian List** in the Control Plane);
3. Reopen Obsidian — both your global Vault and all Workspace Vaults appear in the vault switcher.

## 4. Index Recovery & Snapshot Rollback

### Rebuilding Corrupted or Out-of-Sync Derived Indexes
Your Markdown files are the Single Source of Truth. You can safely rebuild the derived SQLite index anytime without losing any notes:
```bash
obsidiary reindex             # Rebuilds .obsidiary/index.sqlite + embeddings + MEMORY.md
obsidiary reindex --fix-links # Also canonicalizes Obsidian [[wikilinks]]
```

### Restoring Deleted, Overwritten, or Merged Notes
Every write, update, delete, and merge is recorded in `~/.obsidiary/history/<vaultHash>.sqlite`:
- **Via Control Plane UI**: Open `http://127.0.0.1:4319/?tab=archive`, search by title/path/source, inspect the line-by-line diff, and click **Restore Before** or **Restore After**.
- **Via CLI**:
  ```bash
  obsidiary history --limit 30          # Inspect recent compressed revisions
  obsidiary history --prune             # Prune revisions beyond configured quotas
  ```

## 5. Clean Uninstall

To cleanly remove all Obsidiary integrations while keeping your Obsidian Markdown Vault 100% intact:

```bash
# 1. Remove MCP entries, hooks, rules, commands, and skills from all connected clients (creates .bak backups)
obsidiary disconnect --target all

# 2. Remove the global CLI package/link
npm uninstall -g @gunnn8/obsidiary
# Or if linked from source:
# npm unlink -g @gunnn8/obsidiary

# 3. (Optional) Remove local runtime config and SQLite snapshot cache:
#    rm -rf ~/.obsidiary
#    Your Markdown notes in ~/ObsidiaryVault remain completely untouched.
```
