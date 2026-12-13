import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toForwardSlash, type ObsidiaryConfig } from '../config.js';
import {
  MANAGED_FENCE_START,
  removeManagedAgentsBlock,
  syncManagedAgentsFile,
} from '../vault/hot-index.js';
import { atomicWriteFileSync } from '../vault/lock.js';
import {
  buildAntigravityHooksJson,
  buildAntigravityLogoSvg,
  buildAntigravityMcpConfig,
  buildAntigravityPluginJson,
  buildAntigravityRulesMd,
  buildClaudeCodeHookCommand,
  buildCodexTomlBlock,
  buildControlPlaneCommandMd,
  buildDshCordisPatchBlock,
  buildPortableNodeHookCommand,
  buildSharedSkillMd,
  CODEX_TOML_FENCE_END,
  CODEX_TOML_FENCE_START,
  DSH_CORDIS_FENCE_END,
  DSH_CORDIS_FENCE_START,
  normalizeNodeBin,
} from './templates.js';

export const AGENT_TARGETS = [
  'antigravity',
  'dsh',
  'claude-code',
  'claude-desktop',
  'codex',
] as const;

export type AgentTarget = (typeof AGENT_TARGETS)[number];

export interface ConnectActionReport {
  target: AgentTarget;
  status: 'applied' | 'dry-run' | 'skipped' | 'removed';
  files: string[];
  backups: string[];
  notes: string[];
}

export interface AgentDetectionInfo {
  target: AgentTarget;
  label: string;
  detected: boolean;
  installed: boolean;
  capabilities: string[];
  detail: string;
  configPaths: string[];
}

export interface ClientHealthInfo {
  target: AgentTarget;
  label: string;
  detected: boolean;
  installed: boolean;
  ok: boolean;
  detail: string;
}

export type DshPluginCommandRunner = (params: {
  profile: string;
  action: 'add' | 'remove';
  target: string;
  dshHome: string;
}) => { ok: boolean; output?: string; error?: string };

export interface ConnectEnvironment {
  homeDir: string;
  dshHome: string;
  geminiConfigDir: string;
  agentsHomeDir: string;
  claudeDesktopConfigPath?: string;
  mcpEntryJs: string;
  hookEntryJs: string;
  preInvokeHookEntryJs?: string;
  stopHookEntryJs?: string;
  claudeHookEntryJs?: string;
  codexHookEntryJs?: string;
  dshBundleDir?: string;
  nodeBin?: string;
  runDshPluginCommand?: DshPluginCommandRunner;
  /** Set true when invoked from inside a live DSH Web process to refuse blocking spawnSync & in-process self-mutation. */
  insideDshWeb?: boolean;
}

export interface ClientAdapterContext {
  config: ObsidiaryConfig;
  env: ConnectEnvironment;
  hotMemoryMarkdown: string;
  dryRun: boolean;
}

export interface ClientAdapter {
  readonly target: AgentTarget;
  readonly label: string;
  readonly capabilities: readonly string[];
  readonly sharedSkillDir?: (env: ConnectEnvironment) => string;
  detect(env: ConnectEnvironment): AgentDetectionInfo;
  inspectHealth(env: ConnectEnvironment): { ok: boolean; detail: string };
  connect(ctx: ClientAdapterContext): ConnectActionReport;
  disconnect(env: ConnectEnvironment, dryRun: boolean): ConnectActionReport;
}

export function resolveDefaultClaudeDesktopConfigPath(
  homeDir = os.homedir(),
  options?: {
    platform?: NodeJS.Platform;
    appData?: string;
    localAppData?: string;
  },
): string {
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') {
    const isRealUserHome =
      path.resolve(homeDir).toLowerCase() === path.resolve(os.homedir()).toLowerCase();
    const appData =
      options?.appData ??
      (isRealUserHome && process.env.APPDATA
        ? process.env.APPDATA
        : path.join(homeDir, 'AppData', 'Roaming'));
    const localAppData =
      options?.localAppData ??
      (isRealUserHome && process.env.LOCALAPPDATA
        ? process.env.LOCALAPPDATA
        : path.join(homeDir, 'AppData', 'Local'));

    // 1. Modern Windows MSIX Claude Desktop (v18+): %LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json
    const claudeDataDir = path.join(localAppData, 'Claude-Data');
    if (fs.existsSync(claudeDataDir)) {
      try {
        const subdirs = fs
          .readdirSync(claudeDataDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^claude_/i.test(d.name))
          .map((d) => path.join(claudeDataDir, d.name));
        const withDesktopCfg = subdirs.find((dir) =>
          fs.existsSync(path.join(dir, 'claude_desktop_config.json')),
        );
        if (withDesktopCfg) {
          return path.join(withDesktopCfg, 'claude_desktop_config.json');
        }
        const withAnyCfg = subdirs.find((dir) => fs.existsSync(path.join(dir, 'config.json')));
        if (withAnyCfg) {
          return path.join(withAnyCfg, 'claude_desktop_config.json');
        }
        if (subdirs.length > 0) {
          return path.join(subdirs[0]!, 'claude_desktop_config.json');
        }
      } catch {
        // ignore unreadable Claude-Data dir
      }
    }

    // 2. Earlier Windows Store / MSIX virtualized Roaming: %LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude
    const packagesDir = path.join(localAppData, 'Packages');
    if (fs.existsSync(packagesDir)) {
      try {
        const roamingDirs = fs
          .readdirSync(packagesDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^Claude_/i.test(d.name))
          .map((d) => path.join(packagesDir, d.name, 'LocalCache', 'Roaming', 'Claude'));
        for (const roamingDir of roamingDirs) {
          if (!fs.existsSync(roamingDir)) continue;
          const cfgPath = path.join(roamingDir, 'claude_desktop_config.json');
          if (fs.existsSync(cfgPath)) {
            return cfgPath;
          }
          const entries = fs.readdirSync(roamingDir);
          const migratedOut = entries.some((name) => name.startsWith('.user-data-left'));
          if (!migratedOut) {
            return cfgPath;
          }
        }
      } catch {
        // ignore unreadable Packages dir
      }
    }

    // 3. Classic Win32 / Squirrel / NSIS installer fallback: %APPDATA%\Claude\claude_desktop_config.json
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
}

export function isEphemeralNpxPath(targetPath: string): boolean {
  const normalized = toForwardSlash(path.resolve(targetPath)).toLowerCase();
  return (
    normalized.includes('/_npx/') ||
    normalized.includes('/npx-cache/') ||
    normalized.includes('/.npm/_npx/') ||
    normalized.includes('/npm-cache/_npx/') ||
    normalized.includes('/pnpm/dlx/')
  );
}

export function resolveDefaultConnectEnv(
  projectRoot: string,
  options?: { nodeBin?: string },
): ConnectEnvironment {
  const homeDir = os.homedir();
  const nodeBin = options?.nodeBin ? normalizeNodeBin(options.nodeBin) : undefined;
  return {
    homeDir,
    dshHome: process.env.DSH_HOME || path.join(homeDir, '.dsh'),
    geminiConfigDir: path.join(homeDir, '.gemini', 'config'),
    agentsHomeDir: process.env.OBSIDIARY_AGENTS_HOME || process.env.DSH_AGENTS_HOME || path.join(homeDir, '.agents'),
    claudeDesktopConfigPath: resolveDefaultClaudeDesktopConfigPath(homeDir),
    mcpEntryJs: path.resolve(projectRoot, 'dist', 'mcp.js'),
    hookEntryJs: path.resolve(projectRoot, 'dist', 'hook-session-start.js'),
    preInvokeHookEntryJs: path.resolve(projectRoot, 'dist', 'hook-pre-invocation.js'),
    stopHookEntryJs: path.resolve(projectRoot, 'dist', 'hook-stop.js'),
    claudeHookEntryJs: path.resolve(projectRoot, 'dist', 'hook-claude-code.js'),
    codexHookEntryJs: path.resolve(projectRoot, 'dist', 'hook-codex.js'),
    dshBundleDir: path.resolve(projectRoot, 'packages', 'dsh-obsidiary'),
    ...(nodeBin ? { nodeBin } : {}),
  };
}

function getClaudeDesktopConfigPath(env: ConnectEnvironment): string {
  return env.claudeDesktopConfigPath ?? resolveDefaultClaudeDesktopConfigPath(env.homeDir);
}

function getClaudeHookEntryJs(env: ConnectEnvironment): string {
  return env.claudeHookEntryJs ?? path.resolve(path.dirname(env.hookEntryJs), 'hook-claude-code.js');
}

function getCodexHookEntryJs(env: ConnectEnvironment): string {
  return env.codexHookEntryJs ?? path.resolve(path.dirname(env.hookEntryJs), 'hook-codex.js');
}

function getDshBundleDir(env: ConnectEnvironment): string {
  return (
    env.dshBundleDir ??
    path.resolve(path.dirname(env.mcpEntryJs), '..', 'packages', 'dsh-obsidiary')
  );
}

const DSH_BUNDLE_NAME = 'dsh-obsidiary';
const DSH_DEFAULT_MANAGED_PROFILES = ['web', 'headless', 'agy-bridge'] as const;

function readDshProfileManifest(dshHome: string, profile: string): Record<string, unknown> | null {
  return readJsonObjectSafe(path.join(dshHome, 'profiles', profile, 'package.json'));
}

function getDshProfileBundles(manifest: Record<string, unknown> | null): string[] {
  const dshField = manifest?.dsh;
  if (!dshField || typeof dshField !== 'object' || Array.isArray(dshField)) return [];
  const profileField = (dshField as Record<string, unknown>).profile;
  if (!profileField || typeof profileField !== 'object' || Array.isArray(profileField)) return [];
  const bundles = (profileField as Record<string, unknown>).bundles;
  return Array.isArray(bundles) ? bundles.filter((b): b is string => typeof b === 'string') : [];
}

function hasDshBundleDependency(manifest: Record<string, unknown> | null): boolean {
  const deps = manifest?.dependencies;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) return false;
  return typeof (deps as Record<string, unknown>)[DSH_BUNDLE_NAME] === 'string';
}

function isDshBundleActiveInProfile(dshHome: string, profile: string): boolean {
  const manifest = readDshProfileManifest(dshHome, profile);
  if (!manifest) return false;
  return hasDshBundleDependency(manifest) && getDshProfileBundles(manifest).includes(DSH_BUNDLE_NAME);
}

function discoverDshProfiles(dshHome: string): {
  targets: string[];
  hasDesktopDir: boolean;
  desktopInitialized: boolean;
} {
  const profilesDir = path.join(dshHome, 'profiles');
  if (!fs.existsSync(profilesDir)) {
    return { targets: [], hasDesktopDir: false, desktopInitialized: false };
  }

  const targets: string[] = [];
  for (const profile of DSH_DEFAULT_MANAGED_PROFILES) {
    const manifest = readDshProfileManifest(dshHome, profile);
    if (!manifest) continue;
    if (profile === 'web') {
      targets.push(profile);
      continue;
    }
    const bundles = getDshProfileBundles(manifest);
    if (bundles.includes('@deepseek-ai/dsh-base')) {
      targets.push(profile);
    }
  }

  const desktopDir = path.join(profilesDir, 'desktop');
  const hasDesktopDir = fs.existsSync(desktopDir);
  const desktopInitialized = hasDesktopDir && readDshProfileManifest(dshHome, 'desktop') !== null;

  return { targets, hasDesktopDir, desktopInitialized };
}

function findProfilesWithDshBundle(dshHome: string): string[] {
  const profilesDir = path.join(dshHome, 'profiles');
  if (!fs.existsSync(profilesDir)) return [];
  const found: string[] = [];
  try {
    for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      const manifest = readDshProfileManifest(dshHome, entry.name);
      if (!manifest) continue;
      if (hasDshBundleDependency(manifest) || getDshProfileBundles(manifest).includes(DSH_BUNDLE_NAME)) {
        found.push(entry.name);
      }
    }
  } catch {
    // ignore unreadable dir
  }
  return found;
}

const VALID_DSH_PROFILE_REGEX = /^[a-zA-Z0-9._-]+$/;

export function isValidDshProfileName(profile: string): boolean {
  return VALID_DSH_PROFILE_REGEX.test(profile);
}

export function buildWin32DshPluginCommandLine(params: {
  profile: string;
  action: 'add' | 'remove';
  target: string;
}): string {
  if (!isValidDshProfileName(params.profile)) {
    throw new Error(`Invalid DSH profile name: ${params.profile}`);
  }
  if (/[\r\n"%!]/.test(params.target)) {
    throw new Error(`Unsafe characters in DSH plugin target path: ${params.target}`);
  }
  return `"dsh plugin --profile ${params.profile} ${params.action} "${params.target}""`;
}

function isInsideRunningDshWeb(env?: Pick<ConnectEnvironment, 'insideDshWeb'>): boolean {
  if (env?.insideDshWeb) return true;
  if (process.env.OBSIDIARY_INSIDE_DSH_WEB === '1') return true;
  if (process.env.DSH_PROFILE?.trim().toLowerCase() === 'web') return true;
  const entry = toForwardSlash(process.argv[1] ?? '').toLowerCase();
  if (entry.includes('/profiles/web/') && entry.includes('dsh')) return true;
  return false;
}

function runDefaultDshPluginCommand(params: {
  profile: string;
  action: 'add' | 'remove';
  target: string;
  dshHome: string;
}): { ok: boolean; output?: string; error?: string } {
  try {
    if (!isValidDshProfileName(params.profile)) {
      return { ok: false, error: `Invalid DSH profile name: ${params.profile}` };
    }
    if (params.profile === 'web' && isInsideRunningDshWeb()) {
      return {
        ok: false,
        error:
          'Refused to mutate the active DSH "web" profile in-process; stop DSH Web and run from an external terminal.',
      };
    }
    const childEnv = { ...process.env, DSH_HOME: params.dshHome };
    const args = ['plugin', '--profile', params.profile, params.action, params.target];
    const res =
      process.platform === 'win32'
        ? spawnSync('cmd.exe', ['/d', '/s', '/c', buildWin32DshPluginCommandLine(params)], {
            env: childEnv,
            encoding: 'utf8',
            timeout: 120_000,
            windowsHide: true,
            windowsVerbatimArguments: true,
          })
        : spawnSync('dsh', args, {
            env: childEnv,
            encoding: 'utf8',
            timeout: 120_000,
            windowsHide: true,
          });
    if (res.error) {
      return { ok: false, error: res.error.message };
    }
    const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    if (res.status !== 0) {
      return {
        ok: false,
        output: combined,
        error: `dsh plugin exited with code ${res.status ?? 'unknown'}${combined ? `: ${combined.slice(0, 300)}` : ''}`,
      };
    }
    return { ok: true, output: combined };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function getSharedAgentsSkillDir(env: ConnectEnvironment): string {
  return path.join(env.agentsHomeDir, 'skills', 'obsidiary');
}

function makeBackupStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backupFileIfExists(filePath: string, dryRun: boolean): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const backupPath = `${filePath}.bak-${makeBackupStamp()}`;
  if (!dryRun) {
    fs.copyFileSync(filePath, backupPath);
  }
  return backupPath;
}

function removeDirSafe(dirPath: string): void {
  fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function hasYamlContentLines(text: string): boolean {
  return text.split(/\r?\n/).some((line) => {
    const t = line.trim();
    return t.length > 0 && !t.startsWith('#') && t !== '---';
  });
}

function stripFencedSection(text: string, startMarker: string, endMarker: string): string {
  const s = text.indexOf(startMarker);
  const e = text.indexOf(endMarker);
  if (s === -1 || e === -1 || e < s) return text;
  return `${text.slice(0, s)}\n${text.slice(e + endMarker.length)}`;
}

function upsertFencedBlock(
  existing: string,
  startMarker: string,
  endMarker: string,
  block: string,
  options?: { yamlList?: boolean },
): string {
  const s = existing.indexOf(startMarker);
  const e = existing.indexOf(endMarker);
  if (s !== -1 && e !== -1 && e > s) {
    const before = existing.slice(0, s).trimEnd();
    const after = existing.slice(e + endMarker.length).trimStart();
    return `${[before, block, after].filter(Boolean).join('\n\n')}\n`;
  }

  if (options?.yamlList) {
    const lines = existing.split(/\r?\n/);
    const contentIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i]!.trim();
      if (t.length > 0 && !t.startsWith('#') && t !== '---') {
        contentIndices.push(i);
      }
    }
    if (contentIndices.length === 0) {
      const trimmed = existing.trimEnd();
      return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
    if (
      contentIndices.length === 1 &&
      /^\s*\[\s*\]\s*(?:#.*)?$/.test(lines[contentIndices[0]!]!)
    ) {
      const idx = contentIndices[0]!;
      const before = lines.slice(0, idx).join('\n').trimEnd();
      const after = lines.slice(idx + 1).join('\n').trimStart();
      return `${[before, block, after].filter(Boolean).join('\n\n')}\n`;
    }
    return `${existing.trimEnd()}\n\n${block}\n`;
  }

  const trimmed = existing.trim();
  if (!trimmed || trimmed === '[]') {
    return `${block}\n`;
  }
  return `${existing.trimEnd()}\n\n${block}\n`;
}

function removeFencedBlock(
  filePath: string,
  startMarker: string,
  endMarker: string,
  dryRun: boolean,
  options?: { yamlList?: boolean },
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, 'utf8');
  const s = existing.indexOf(startMarker);
  const e = existing.indexOf(endMarker);
  if (s === -1 || e === -1 || e < s) return false;
  if (!dryRun) {
    const before = existing.slice(0, s).trimEnd();
    const after = existing.slice(e + endMarker.length).trimStart();
    const next = [before, after].filter(Boolean).join('\n\n');
    if (options?.yamlList && !hasYamlContentLines(next)) {
      atomicWriteFileSync(filePath, next ? `${next}\n[]\n` : '[]\n');
    } else {
      atomicWriteFileSync(filePath, next ? `${next}\n` : '');
    }
  }
  return true;
}

function readJsonObjectStrict(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // throw below
  }
  throw new Error(`Refusing to overwrite malformed JSON at ${filePath}`);
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function hasObsidiaryMcpInJson(filePath: string): boolean {
  const obj = readJsonObjectSafe(filePath);
  if (!obj) return false;
  const servers = obj.mcpServers;
  return Boolean(servers && typeof servers === 'object' && !Array.isArray(servers) && 'obsidiary' in servers);
}

function isObsidiaryHookCommandItem(hookItem: unknown, scriptMarker: string): boolean {
  return Boolean(
    hookItem &&
      typeof hookItem === 'object' &&
      !Array.isArray(hookItem) &&
      typeof (hookItem as Record<string, unknown>).command === 'string' &&
      String((hookItem as Record<string, unknown>).command).includes(scriptMarker),
  );
}

/**
 * Non-destructively strips ONLY Obsidiary command items from each matcher group's `hooks` array.
 * Preserves all user-defined hooks in the same matcher group and removes a group ONLY when
 * its `hooks` array becomes empty after removing Obsidiary items.
 */
function stripObsidiaryFromMatcherGroups(
  groups: unknown[],
  scriptMarker: string,
): { nextGroups: unknown[]; changed: boolean } {
  let changed = false;
  const nextGroups: unknown[] = [];

  for (const entry of groups) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      nextGroups.push(entry);
      continue;
    }
    const rec = entry as Record<string, unknown>;
    if (!Array.isArray(rec.hooks)) {
      nextGroups.push(entry);
      continue;
    }
    const prevHooks = rec.hooks;
    const filteredHooks = prevHooks.filter((h) => !isObsidiaryHookCommandItem(h, scriptMarker));
    if (filteredHooks.length === prevHooks.length) {
      nextGroups.push(entry);
      continue;
    }
    changed = true;
    if (filteredHooks.length > 0) {
      nextGroups.push({ ...rec, hooks: filteredHooks });
    }
  }

  return { nextGroups, changed };
}

function isObsidiaryClaudeHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const rec = entry as Record<string, unknown>;
  const hooks = Array.isArray(rec.hooks) ? rec.hooks : [];
  return hooks.some((h) => isObsidiaryHookCommandItem(h, 'hook-claude-code.js'));
}

function claudeHooksStatus(settingsPath: string): {
  sessionStart: boolean;
  userPromptSubmit: boolean;
  stop: boolean;
  any: boolean;
  all: boolean;
} {
  const obj = readJsonObjectSafe(settingsPath);
  const hooksObj =
    obj?.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)
      ? (obj.hooks as Record<string, unknown>)
      : null;
  const has = (ev: string) =>
    Boolean(hooksObj && Array.isArray(hooksObj[ev]) && (hooksObj[ev] as unknown[]).some(isObsidiaryClaudeHookEntry));
  const sessionStart = has('SessionStart');
  const userPromptSubmit = has('UserPromptSubmit');
  const stop = has('Stop');
  return {
    sessionStart,
    userPromptSubmit,
    stop,
    any: sessionStart || userPromptSubmit || stop,
    all: sessionStart && userPromptSubmit && stop,
  };
}

function upsertClaudeSettingsHooks(
  settingsPath: string,
  claudeHookEntryJs: string,
  vaultPath: string,
  dryRun: boolean,
  nodeBin?: string,
): { backup?: string } {
  const backup = backupFileIfExists(settingsPath, dryRun);
  if (dryRun) return { backup };

  const parsed = readJsonObjectStrict(settingsPath);
  const hooksObj =
    parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)
      ? { ...(parsed.hooks as Record<string, unknown>) }
      : {};

  const specs: { eventName: string; cliEvent: 'session-start' | 'user-prompt-submit' | 'stop'; timeout: number }[] = [
    { eventName: 'SessionStart', cliEvent: 'session-start', timeout: 5 },
    { eventName: 'UserPromptSubmit', cliEvent: 'user-prompt-submit', timeout: 3 },
    { eventName: 'Stop', cliEvent: 'stop', timeout: 3 },
  ];

  for (const spec of specs) {
    const rawList = Array.isArray(hooksObj[spec.eventName])
      ? (hooksObj[spec.eventName] as unknown[])
      : [];
    const { nextGroups: existingList } = stripObsidiaryFromMatcherGroups(
      rawList,
      'hook-claude-code.js',
    );
    existingList.push({
      matcher: '',
      hooks: [
        {
          type: 'command',
          command: buildClaudeCodeHookCommand({
            claudeHookEntryJs,
            vaultPath,
            event: spec.cliEvent,
            nodeBin,
          }),
          timeout: spec.timeout,
        },
      ],
    });
    hooksObj[spec.eventName] = existingList;
  }

  parsed.hooks = hooksObj;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  atomicWriteFileSync(settingsPath, JSON.stringify(parsed, null, 2) + '\n');
  return { backup };
}

function removeClaudeSettingsHooks(settingsPath: string, dryRun: boolean): boolean {
  if (!fs.existsSync(settingsPath)) return false;
  const parsed = readJsonObjectStrict(settingsPath);
  const hooksObj =
    parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)
      ? { ...(parsed.hooks as Record<string, unknown>) }
      : null;
  if (!hooksObj) return false;

  let changed = false;
  for (const eventName of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    if (!Array.isArray(hooksObj[eventName])) continue;
    const prev = hooksObj[eventName] as unknown[];
    const { nextGroups: next, changed: eventChanged } = stripObsidiaryFromMatcherGroups(
      prev,
      'hook-claude-code.js',
    );
    if (eventChanged) {
      changed = true;
      if (next.length > 0) {
        hooksObj[eventName] = next;
      } else {
        delete hooksObj[eventName];
      }
    }
  }
  if (!changed) return false;
  if (!dryRun) {
    if (Object.keys(hooksObj).length > 0) {
      parsed.hooks = hooksObj;
    } else {
      delete parsed.hooks;
    }
    atomicWriteFileSync(settingsPath, JSON.stringify(parsed, null, 2) + '\n');
  }
  return true;
}

function isObsidiaryCodexHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const rec = entry as Record<string, unknown>;
  const hooks = Array.isArray(rec.hooks) ? rec.hooks : [];
  return hooks.some((h) => isObsidiaryHookCommandItem(h, 'hook-codex.js'));
}

function codexHooksStatus(hooksPath: string): {
  sessionStart: boolean;
  userPromptSubmit: boolean;
  stop: boolean;
  any: boolean;
  all: boolean;
} {
  const obj = readJsonObjectSafe(hooksPath);
  const hooksObj =
    obj?.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)
      ? (obj.hooks as Record<string, unknown>)
      : null;
  const has = (ev: string) =>
    Boolean(
      hooksObj && Array.isArray(hooksObj[ev]) && (hooksObj[ev] as unknown[]).some(isObsidiaryCodexHookEntry),
    );
  const sessionStart = has('SessionStart');
  const userPromptSubmit = has('UserPromptSubmit');
  const stop = has('Stop');
  return {
    sessionStart,
    userPromptSubmit,
    stop,
    any: sessionStart || userPromptSubmit || stop,
    all: sessionStart && userPromptSubmit && stop,
  };
}

function upsertCodexHooksJson(
  hooksPath: string,
  codexHookEntryJs: string,
  vaultPath: string,
  dryRun: boolean,
  nodeBin?: string,
): { backup?: string } {
  const backup = backupFileIfExists(hooksPath, dryRun);
  if (dryRun) return { backup };

  const parsed = readJsonObjectStrict(hooksPath);
  const hooksObj =
    parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)
      ? { ...(parsed.hooks as Record<string, unknown>) }
      : {};

  const specs: {
    eventName: 'SessionStart' | 'UserPromptSubmit' | 'Stop';
    cliEvent: 'session-start' | 'user-prompt-submit' | 'stop';
    timeout: number;
    matcher?: string;
  }[] = [
    { eventName: 'SessionStart', cliEvent: 'session-start', timeout: 5, matcher: 'startup|resume' },
    { eventName: 'UserPromptSubmit', cliEvent: 'user-prompt-submit', timeout: 3 },
    { eventName: 'Stop', cliEvent: 'stop', timeout: 3 },
  ];

  for (const spec of specs) {
    const rawList = Array.isArray(hooksObj[spec.eventName])
      ? (hooksObj[spec.eventName] as unknown[])
      : [];
    const { nextGroups: existingList } = stripObsidiaryFromMatcherGroups(
      rawList,
      'hook-codex.js',
    );
    const group: Record<string, unknown> = {
      ...(spec.matcher !== undefined ? { matcher: spec.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: buildPortableNodeHookCommand({
            entryJs: codexHookEntryJs,
            event: spec.cliEvent,
            vaultPath,
            nodeBin,
          }),
          timeout: spec.timeout,
        },
      ],
    };
    existingList.push(group);
    hooksObj[spec.eventName] = existingList;
  }

  parsed.hooks = hooksObj;
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  atomicWriteFileSync(hooksPath, JSON.stringify(parsed, null, 2) + '\n');
  return { backup };
}

function removeCodexHooksJson(hooksPath: string, dryRun: boolean): boolean {
  if (!fs.existsSync(hooksPath)) return false;
  const parsed = readJsonObjectStrict(hooksPath);
  const hooksObj =
    parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)
      ? { ...(parsed.hooks as Record<string, unknown>) }
      : null;
  if (!hooksObj) return false;

  let changed = false;
  for (const eventName of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
    if (!Array.isArray(hooksObj[eventName])) continue;
    const prev = hooksObj[eventName] as unknown[];
    const { nextGroups: next, changed: eventChanged } = stripObsidiaryFromMatcherGroups(
      prev,
      'hook-codex.js',
    );
    if (eventChanged) {
      changed = true;
      if (next.length > 0) {
        hooksObj[eventName] = next;
      } else {
        delete hooksObj[eventName];
      }
    }
  }
  if (!changed) return false;
  if (!dryRun) {
    parsed.hooks = hooksObj;
    atomicWriteFileSync(hooksPath, JSON.stringify(parsed, null, 2) + '\n');
  }
  return true;
}

function upsertJsonMcpServer(
  filePath: string,
  entry: Record<string, unknown>,
  dryRun: boolean,
): { backup?: string } {
  const backup = backupFileIfExists(filePath, dryRun);
  if (dryRun) return { backup };

  const parsed = readJsonObjectStrict(filePath);
  const mcpServers =
    parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? { ...(parsed.mcpServers as Record<string, unknown>) }
      : {};
  mcpServers.obsidiary = entry;
  parsed.mcpServers = mcpServers;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify(parsed, null, 2) + '\n');
  return { backup };
}

function removeJsonMcpServer(filePath: string, dryRun: boolean): boolean {
  if (!fs.existsSync(filePath)) return false;
  const parsed = readJsonObjectStrict(filePath);
  const mcpServers =
    parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? { ...(parsed.mcpServers as Record<string, unknown>) }
      : null;
  if (!mcpServers || !('obsidiary' in mcpServers)) return false;
  if (!dryRun) {
    delete mcpServers.obsidiary;
    parsed.mcpServers = mcpServers;
    atomicWriteFileSync(filePath, JSON.stringify(parsed, null, 2) + '\n');
  }
  return true;
}

function removeSharedSkillDirIfUnused(
  target: AgentTarget,
  skillDir: string,
  env: ConnectEnvironment,
  dryRun: boolean,
): boolean {
  if (!fs.existsSync(skillDir)) return false;
  const normalizedTarget = path.resolve(skillDir).toLowerCase();
  for (const other of CLIENT_ADAPTERS) {
    if (other.target === target || !other.sharedSkillDir) continue;
    const otherDir = path.resolve(other.sharedSkillDir(env)).toLowerCase();
    if (otherDir === normalizedTarget && other.detect(env).installed) {
      return false;
    }
  }
  if (!dryRun) {
    removeDirSafe(skillDir);
  }
  return true;
}

const antigravityAdapter: ClientAdapter = {
  target: 'antigravity',
  label: 'Antigravity',
  capabilities: ['MCP', 'MCP App', '3 Hooks', 'Rules', 'Skill'],
  detect(env) {
    const pluginDir = path.join(env.geminiConfigDir, 'plugins', 'obsidiary');
    const detected = fs.existsSync(env.geminiConfigDir) || fs.existsSync(path.dirname(env.geminiConfigDir));
    const installed =
      fs.existsSync(path.join(pluginDir, 'mcp_config.json')) &&
      fs.existsSync(path.join(pluginDir, 'hooks.json'));
    return {
      target: 'antigravity',
      label: this.label,
      detected,
      installed,
      capabilities: [...this.capabilities],
      detail: installed
        ? '已安装插件配置（MCP + MCP App + 3 钩子 + Rules + Skill）'
        : detected
          ? '检测到 ~/.gemini/config 目录'
          : '未检测到本机目录（勾选后仍可预创建）',
      configPaths: [toForwardSlash(pluginDir)],
    };
  },
  inspectHealth(env) {
    const pluginDir = path.join(env.geminiConfigDir, 'plugins', 'obsidiary');
    const hooksPath = path.join(pluginDir, 'hooks.json');
    const hooksContent = fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '';
    const ok =
      fs.existsSync(path.join(pluginDir, 'plugin.json')) &&
      fs.existsSync(path.join(pluginDir, 'mcp_config.json')) &&
      hooksContent.includes('PreInvocation') &&
      hooksContent.includes('"Stop"') &&
      fs.existsSync(path.join(pluginDir, 'skills', 'obsidiary', 'SKILL.md'));
    return {
      ok,
      detail: ok ? 'MCP+App+3Hooks+Rules+Skill' : 'missing plugin/hook/skill files (re-run connect)',
    };
  },
  connect({ config, env, dryRun }) {
    const pluginDir = path.join(env.geminiConfigDir, 'plugins', 'obsidiary');
    const filesToWrite: { file: string; content: string }[] = [
      { file: path.join(pluginDir, 'plugin.json'), content: buildAntigravityPluginJson() },
      {
        file: path.join(pluginDir, 'mcp_config.json'),
        content: buildAntigravityMcpConfig({
          mcpEntryJs: env.mcpEntryJs,
          vaultPath: config.vaultPath,
          nodeBin: env.nodeBin,
        }),
      },
      {
        file: path.join(pluginDir, 'hooks.json'),
        content: buildAntigravityHooksJson({
          hookEntryJs: env.hookEntryJs,
          preInvokeHookEntryJs:
            env.preInvokeHookEntryJs ??
            path.resolve(path.dirname(env.hookEntryJs), 'hook-pre-invocation.js'),
          stopHookEntryJs:
            env.stopHookEntryJs ?? path.resolve(path.dirname(env.hookEntryJs), 'hook-stop.js'),
          vaultPath: config.vaultPath,
          nodeBin: env.nodeBin,
        }),
      },
      {
        file: path.join(pluginDir, 'rules', 'AGENTS.md'),
        content: buildAntigravityRulesMd(config.vaultPath),
      },
      {
        file: path.join(pluginDir, 'assets', 'logo.svg'),
        content: buildAntigravityLogoSvg(),
      },
      {
        file: path.join(pluginDir, 'skills', 'obsidiary', 'SKILL.md'),
        content: buildSharedSkillMd(config.vaultPath),
      },
    ];
    if (!dryRun) {
      for (const item of filesToWrite) {
        atomicWriteFileSync(item.file, item.content);
      }
    }
    return {
      target: 'antigravity',
      status: dryRun ? 'dry-run' : 'applied',
      files: filesToWrite.map((f) => toForwardSlash(f.file)),
      backups: [],
      notes: [
        'Configured Antigravity plugin bundle (MCP + SEP-1865 Control Plane App + SessionStart/PreInvocation/Stop Hooks + Fast-Path Rules + Skill).',
      ],
    };
  },
  disconnect(env, dryRun) {
    const pluginDir = path.join(env.geminiConfigDir, 'plugins', 'obsidiary');
    if (!fs.existsSync(pluginDir)) {
      return {
        target: 'antigravity',
        status: 'skipped',
        files: [],
        backups: [],
        notes: ['No Obsidiary integration found for antigravity; nothing to remove.'],
      };
    }
    if (!dryRun) {
      removeDirSafe(pluginDir);
    }
    return {
      target: 'antigravity',
      status: dryRun ? 'dry-run' : 'removed',
      files: [toForwardSlash(pluginDir)],
      backups: [],
      notes: ['Removed Antigravity plugin directory ~/.gemini/config/plugins/obsidiary.'],
    };
  },
};

const dshAdapter: ClientAdapter = {
  target: 'dsh',
  label: 'DeepSeek Harness (dsh)',
  capabilities: ['MCP', 'Native Sidebar UI', 'Cordis Plugin', 'Pre-Recall', 'Auto-Dream', 'Skill'],
  sharedSkillDir: getSharedAgentsSkillDir,
  detect(env) {
    const cordis = path.join(env.dshHome, 'cordis.patch.yml');
    const detected = fs.existsSync(env.dshHome);
    const cordisInstalled =
      fs.existsSync(cordis) && fs.readFileSync(cordis, 'utf8').includes('obsidiary-mcp');
    const installedProfiles = findProfilesWithDshBundle(env.dshHome);
    const installed = cordisInstalled || installedProfiles.length > 0;
    const configPaths = [
      toForwardSlash(cordis),
      ...installedProfiles.map((p) =>
        toForwardSlash(path.join(env.dshHome, 'profiles', p, 'package.json')),
      ),
    ];
    return {
      target: 'dsh',
      label: this.label,
      detected,
      installed,
      capabilities: [...this.capabilities],
      detail: installed
        ? installedProfiles.length > 0
          ? `已接入 cordis.patch.yml、dsh-obsidiary 原生插件（${installedProfiles.join('/')}，左侧栏控制面板 + /obsidiary + 动态双轨热索引 + Pre-Recall + Auto-Dream + Tier 2）与共享 Skill（零侵入 AGENTS.md）`
          : '已接入 cordis.patch.yml 与共享 Skill（零侵入 AGENTS.md；运行 connect 将自动为已初始化 profile 安装 dsh-obsidiary 插件）'
        : detected
          ? '检测到 ~/.dsh 目录'
          : '未检测到本机目录',
      configPaths,
    };
  },
  inspectHealth(env) {
    const cordisPath = path.join(env.dshHome, 'cordis.patch.yml');
    const skillPath = path.join(getSharedAgentsSkillDir(env), 'SKILL.md');
    const cordisOk =
      fs.existsSync(cordisPath) &&
      (fs.readFileSync(cordisPath, 'utf8').includes(DSH_CORDIS_FENCE_START) ||
        fs.readFileSync(cordisPath, 'utf8').includes('obsidiary-mcp'));
    const skillOk = fs.existsSync(skillPath);
    const { targets } = discoverDshProfiles(env.dshHome);
    const registered = targets.filter((p) => isDshBundleActiveInProfile(env.dshHome, p));
    const missing = targets.filter((p) => !isDshBundleActiveInProfile(env.dshHome, p));
    const pluginOk = missing.length === 0;
    const ok = cordisOk && pluginOk && skillOk;
    return {
      ok,
      detail: ok
        ? registered.length > 0
          ? `MCP+CordisPlugin(${registered.join(',')})+Skill`
          : 'MCP+Skill'
        : `cordis:${cordisOk ? 'ok' : 'missing'}, plugin:${pluginOk ? 'ok' : `missing(${missing.join(',')})`}, skill:${skillOk ? 'ok' : 'missing'}`,
    };
  },
  connect({ config, env, dryRun }) {
    const bundleDir = getDshBundleDir(env);
    const bundleDirFwd = toForwardSlash(bundleDir);
    if (isInsideRunningDshWeb(env)) {
      return {
        target: 'dsh',
        status: 'skipped',
        files: [],
        backups: [],
        notes: [
          `Skipped modifying DeepSeek Harness from inside a running DSH Web process to avoid blocking the event loop or mutating the active web profile's node_modules. Stop DSH Web and run manually from an external terminal: obsidiary connect --target dsh (or: dsh plugin --profile web add "${bundleDirFwd}")`,
        ],
      };
    }

    const cordisPatchPath = path.join(env.dshHome, 'cordis.patch.yml');
    const dshAgentsPath = path.join(env.dshHome, 'AGENTS.md');
    const sharedSkillPath = path.join(getSharedAgentsSkillDir(env), 'SKILL.md');
    const runner = env.runDshPluginCommand ?? runDefaultDshPluginCommand;
    const backups: string[] = [];
    const files: string[] = [toForwardSlash(cordisPatchPath), toForwardSlash(sharedSkillPath)];
    const notes: string[] = [];

    const existingCordis = fs.existsSync(cordisPatchPath)
      ? fs.readFileSync(cordisPatchPath, 'utf8')
      : '';
    const cordisBlock = buildDshCordisPatchBlock({
      mcpEntryJs: env.mcpEntryJs,
      vaultPath: config.vaultPath,
      nodeBin: env.nodeBin,
    });
    const hasFence =
      existingCordis.includes(DSH_CORDIS_FENCE_START) && existingCordis.includes(DSH_CORDIS_FENCE_END);
    const outsideCordisFence = hasFence
      ? stripFencedSection(existingCordis, DSH_CORDIS_FENCE_START, DSH_CORDIS_FENCE_END)
      : existingCordis;
    const hasUnmanagedId = /^\s*(?:-\s*)?id:\s*['"]?obsidiary-mcp['"]?/m.test(outsideCordisFence);

    if (!hasUnmanagedId) {
      const bak = backupFileIfExists(cordisPatchPath, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      const nextCordis = upsertFencedBlock(
        existingCordis,
        DSH_CORDIS_FENCE_START,
        DSH_CORDIS_FENCE_END,
        cordisBlock,
        { yamlList: true },
      );
      if (!dryRun) {
        atomicWriteFileSync(cordisPatchPath, nextCordis);
      }
      notes.push('Merged obsidiary-mcp stdio entry into ~/.dsh/cordis.patch.yml.');
    } else {
      notes.push('Detected existing unmanaged obsidiary-mcp entry in ~/.dsh/cordis.patch.yml; left untouched.');
    }

    // Install standalone dsh-obsidiary Cordis Bundle into initialized managed DSH profiles
    const { targets, hasDesktopDir } = discoverDshProfiles(env.dshHome);
    if (targets.length === 0) {
      notes.push(
        `No initialized DSH profiles detected under ~/.dsh/profiles/; after initializing DSH, run: dsh plugin --profile web add "${bundleDirFwd}"`,
      );
    } else {
      for (const profile of targets) {
        const profilePkgPath = toForwardSlash(
          path.join(env.dshHome, 'profiles', profile, 'package.json'),
        );
        if (dryRun) {
          files.push(profilePkgPath);
          notes.push(`Dry-run: would run \`dsh plugin --profile ${profile} add "${bundleDirFwd}"\`.`);
          continue;
        }
        const res = runner({
          profile,
          action: 'add',
          target: bundleDirFwd,
          dshHome: env.dshHome,
        });
        if (res.ok) {
          files.push(profilePkgPath);
          notes.push(`Installed ${DSH_BUNDLE_NAME} Cordis bundle into DSH profile "${profile}".`);
        } else {
          notes.push(
            `Skipped auto-installing ${DSH_BUNDLE_NAME} into DSH profile "${profile}" (${res.error ?? 'command failed'}). Run manually: dsh plugin --profile ${profile} add "${bundleDirFwd}"`,
          );
        }
      }
    }

    if (hasDesktopDir) {
      notes.push(
        `DSH Desktop profile was not modified automatically to avoid locking a running app; quit Desktop first and run: dsh plugin --profile desktop add "${bundleDirFwd}"`,
      );
    }

    // Zero-intrusion migration: automatically strip legacy Obsidiary fence from ~/.dsh/AGENTS.md (preserving user text)
    if (fs.existsSync(dshAgentsPath) && fs.readFileSync(dshAgentsPath, 'utf8').includes(MANAGED_FENCE_START)) {
      const agentsBak = backupFileIfExists(dshAgentsPath, dryRun);
      if (agentsBak) backups.push(toForwardSlash(agentsBak));
      if (!dryRun) {
        removeManagedAgentsBlock(dshAgentsPath);
      }
      files.push(toForwardSlash(dshAgentsPath));
      notes.push(
        'Stripped legacy Obsidiary managed block from ~/.dsh/AGENTS.md (user content preserved; dynamic context now served via dsh-obsidiary Cordis plugin).',
      );
    }

    if (!dryRun) {
      atomicWriteFileSync(sharedSkillPath, buildSharedSkillMd(config.vaultPath));
    }
    notes.push('Installed shared skill at ~/.agents/skills/obsidiary/SKILL.md.');

    return {
      target: 'dsh',
      status: dryRun ? 'dry-run' : 'applied',
      files,
      backups,
      notes,
    };
  },
  disconnect(env, dryRun) {
    if (isInsideRunningDshWeb(env)) {
      return {
        target: 'dsh',
        status: 'skipped',
        files: [],
        backups: [],
        notes: [
          `Skipped disconnecting DeepSeek Harness from inside a running DSH Web process to avoid blocking the event loop or mutating the active web profile's node_modules. Stop DSH Web and run manually from an external terminal: obsidiary disconnect --target dsh (or: dsh plugin --profile web remove ${DSH_BUNDLE_NAME})`,
        ],
      };
    }

    const cordisPath = path.join(env.dshHome, 'cordis.patch.yml');
    const agentsPath = path.join(env.dshHome, 'AGENTS.md');
    const sharedSkillDir = getSharedAgentsSkillDir(env);
    const runner = env.runDshPluginCommand ?? runDefaultDshPluginCommand;
    const files: string[] = [];
    const backups: string[] = [];
    const notes: string[] = [];
    let touched = false;

    const installedProfiles = findProfilesWithDshBundle(env.dshHome);
    for (const profile of installedProfiles) {
      const profilePkgPath = toForwardSlash(
        path.join(env.dshHome, 'profiles', profile, 'package.json'),
      );
      if (dryRun) {
        touched = true;
        files.push(profilePkgPath);
        notes.push(`Dry-run: would run \`dsh plugin --profile ${profile} remove ${DSH_BUNDLE_NAME}\`.`);
        continue;
      }
      const res = runner({
        profile,
        action: 'remove',
        target: DSH_BUNDLE_NAME,
        dshHome: env.dshHome,
      });
      if (res.ok) {
        touched = true;
        files.push(profilePkgPath);
        notes.push(`Removed ${DSH_BUNDLE_NAME} Cordis bundle from DSH profile "${profile}".`);
      } else {
        notes.push(
          `Could not auto-remove ${DSH_BUNDLE_NAME} from DSH profile "${profile}" (${res.error ?? 'command failed'}). Run manually: dsh plugin --profile ${profile} remove ${DSH_BUNDLE_NAME}`,
        );
      }
    }

    if (fs.existsSync(cordisPath) && fs.readFileSync(cordisPath, 'utf8').includes(DSH_CORDIS_FENCE_START)) {
      const bak = backupFileIfExists(cordisPath, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (removeFencedBlock(cordisPath, DSH_CORDIS_FENCE_START, DSH_CORDIS_FENCE_END, dryRun, { yamlList: true })) {
        touched = true;
        files.push(toForwardSlash(cordisPath));
      }
    }
    if (fs.existsSync(agentsPath) && fs.readFileSync(agentsPath, 'utf8').includes(MANAGED_FENCE_START)) {
      const bak = backupFileIfExists(agentsPath, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (!dryRun) removeManagedAgentsBlock(agentsPath);
      touched = true;
      files.push(toForwardSlash(agentsPath));
    }
    if (removeSharedSkillDirIfUnused('dsh', sharedSkillDir, env, dryRun)) {
      touched = true;
      files.push(toForwardSlash(sharedSkillDir));
    }
    if (touched) {
      notes.push('Removed Obsidiary integration from DeepSeek Harness (shared skill removed only if unused by other clients).');
    }
    return {
      target: 'dsh',
      status: !touched ? 'skipped' : dryRun ? 'dry-run' : 'removed',
      files,
      backups,
      notes: touched ? notes : ['No Obsidiary integration found for dsh; nothing to remove.'],
    };
  },
};

const claudeCodeAdapter: ClientAdapter = {
  target: 'claude-code',
  label: 'Claude Code',
  capabilities: ['MCP', '3 Native Hooks', '/obsidiary Command', 'Modular Rule', 'Skill'],
  detect(env) {
    const claudeDir = path.join(env.homeDir, '.claude');
    const claudeJson = path.join(env.homeDir, '.claude.json');
    const claudeSettings = path.join(claudeDir, 'settings.json');
    const claudeRule = path.join(claudeDir, 'rules', 'obsidiary.md');
    const claudeCommand = path.join(claudeDir, 'commands', 'obsidiary.md');
    const claudeSkill = path.join(claudeDir, 'skills', 'obsidiary', 'SKILL.md');
    const detected = fs.existsSync(claudeDir) || fs.existsSync(claudeJson);
    const hooks = claudeHooksStatus(claudeSettings);
    const installed = hasObsidiaryMcpInJson(claudeJson) || hooks.any || fs.existsSync(claudeRule);
    return {
      target: 'claude-code',
      label: this.label,
      detected,
      installed,
      capabilities: [...this.capabilities],
      detail: installed
        ? `已接入 MCP${hooks.all ? ' + 原生 3 钩子（含 Pre-Recall 与 Auto-Dream 2.1）' : hooks.any ? ' + 部分钩子' : ''}、独立规则 rules/obsidiary.md（零侵入 CLAUDE.md）${fs.existsSync(claudeCommand) ? '、/obsidiary 面板命令' : ''}${fs.existsSync(claudeSkill) ? '与 Skill' : ''}`
        : detected
          ? '检测到 ~/.claude 配置目录（覆盖 CLI / VS Code / Desktop Code 模式）'
          : '未检测到本机目录',
      configPaths: [
        toForwardSlash(claudeJson),
        toForwardSlash(claudeSettings),
        toForwardSlash(claudeRule),
        toForwardSlash(claudeCommand),
        toForwardSlash(claudeSkill),
      ],
    };
  },
  inspectHealth(env) {
    const claudeJson = path.join(env.homeDir, '.claude.json');
    const claudeSettings = path.join(env.homeDir, '.claude', 'settings.json');
    const claudeRule = path.join(env.homeDir, '.claude', 'rules', 'obsidiary.md');
    const claudeCommand = path.join(env.homeDir, '.claude', 'commands', 'obsidiary.md');
    const claudeSkill = path.join(env.homeDir, '.claude', 'skills', 'obsidiary', 'SKILL.md');
    const mcpOk = hasObsidiaryMcpInJson(claudeJson);
    const hooksOk = claudeHooksStatus(claudeSettings).all;
    const rulesOk = fs.existsSync(claudeRule) && fs.readFileSync(claudeRule, 'utf8').includes(MANAGED_FENCE_START);
    const cmdOk = fs.existsSync(claudeCommand);
    const skillOk = fs.existsSync(claudeSkill);
    const ok = mcpOk && hooksOk && rulesOk && cmdOk && skillOk;
    return {
      ok,
      detail: ok
        ? 'MCP+3Hooks+Rules+/obsidiary+Skill'
        : `mcp:${mcpOk ? 'ok' : 'missing'}, hooks:${hooksOk ? 'ok' : 'partial'}, rules:${rulesOk ? 'ok' : 'missing'}, cmd:${cmdOk ? 'ok' : 'missing'}, skill:${skillOk ? 'ok' : 'missing'}`,
    };
  },
  connect({ config, env, hotMemoryMarkdown, dryRun }) {
    const claudeJsonPath = path.join(env.homeDir, '.claude.json');
    const claudeSettingsPath = path.join(env.homeDir, '.claude', 'settings.json');
    const claudeRulePath = path.join(env.homeDir, '.claude', 'rules', 'obsidiary.md');
    const claudeCommandPath = path.join(env.homeDir, '.claude', 'commands', 'obsidiary.md');
    const legacyClaudeMdPath = path.join(env.homeDir, '.claude', 'CLAUDE.md');
    const claudeSkillPath = path.join(env.homeDir, '.claude', 'skills', 'obsidiary', 'SKILL.md');
    const backups: string[] = [];
    const notes: string[] = [];

    const mcpRes = upsertJsonMcpServer(
      claudeJsonPath,
      {
        type: 'stdio',
        command: normalizeNodeBin(env.nodeBin),
        args: [toForwardSlash(env.mcpEntryJs)],
        env: {
          OBSIDIARY_VAULT_PATH: toForwardSlash(config.vaultPath),
        },
      },
      dryRun,
    );
    if (mcpRes.backup) backups.push(toForwardSlash(mcpRes.backup));

    const hooksRes = upsertClaudeSettingsHooks(
      claudeSettingsPath,
      getClaudeHookEntryJs(env),
      config.vaultPath,
      dryRun,
      env.nodeBin,
    );
    if (hooksRes.backup) backups.push(toForwardSlash(hooksRes.backup));

    if (!dryRun) {
      // Zero-intrusion modular user rule file (~/.claude/rules/obsidiary.md); never modifies user's CLAUDE.md!
      syncManagedAgentsFile(claudeRulePath, hotMemoryMarkdown, config.vaultPath, true, 'claude', '', {
        includeHotSnapshot: false,
      });
      atomicWriteFileSync(claudeCommandPath, buildControlPlaneCommandMd('claude'));
      atomicWriteFileSync(claudeSkillPath, buildSharedSkillMd(config.vaultPath));
    }

    // Automatically migrate & strip legacy Obsidiary fence from ~/.claude/CLAUDE.md if present from earlier version
    if (fs.existsSync(legacyClaudeMdPath) && fs.readFileSync(legacyClaudeMdPath, 'utf8').includes(MANAGED_FENCE_START)) {
      const bakLegacy = backupFileIfExists(legacyClaudeMdPath, dryRun);
      if (bakLegacy) backups.push(toForwardSlash(bakLegacy));
      if (!dryRun) {
        removeManagedAgentsBlock(legacyClaudeMdPath);
      }
      notes.push('Migrated legacy Obsidiary block out of ~/.claude/CLAUDE.md into standalone ~/.claude/rules/obsidiary.md.');
    }

    notes.unshift(
      'Configured ~/.claude.json mcpServers.obsidiary, registered native SessionStart/UserPromptSubmit/Stop hooks (incl. Pre-Recall & Auto-Dream), wrote zero-intrusion ~/.claude/rules/obsidiary.md, added /obsidiary slash command (~/.claude/commands/obsidiary.md), and installed ~/.claude/skills/obsidiary/SKILL.md.',
    );

    return {
      target: 'claude-code',
      status: dryRun ? 'dry-run' : 'applied',
      files: [
        toForwardSlash(claudeJsonPath),
        toForwardSlash(claudeSettingsPath),
        toForwardSlash(claudeRulePath),
        toForwardSlash(claudeCommandPath),
        toForwardSlash(claudeSkillPath),
      ],
      backups,
      notes,
    };
  },
  disconnect(env, dryRun) {
    const claudeJson = path.join(env.homeDir, '.claude.json');
    const claudeSettings = path.join(env.homeDir, '.claude', 'settings.json');
    const claudeRule = path.join(env.homeDir, '.claude', 'rules', 'obsidiary.md');
    const claudeCommand = path.join(env.homeDir, '.claude', 'commands', 'obsidiary.md');
    const legacyClaudeMd = path.join(env.homeDir, '.claude', 'CLAUDE.md');
    const claudeSkillDir = path.join(env.homeDir, '.claude', 'skills', 'obsidiary');
    const files: string[] = [];
    const backups: string[] = [];
    let touched = false;

    if (hasObsidiaryMcpInJson(claudeJson)) {
      const bak = backupFileIfExists(claudeJson, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (removeJsonMcpServer(claudeJson, dryRun)) {
        touched = true;
        files.push(toForwardSlash(claudeJson));
      }
    }
    if (fs.existsSync(claudeSettings)) {
      const bak = backupFileIfExists(claudeSettings, dryRun);
      if (removeClaudeSettingsHooks(claudeSettings, dryRun)) {
        if (bak) backups.push(toForwardSlash(bak));
        touched = true;
        files.push(toForwardSlash(claudeSettings));
      } else if (bak && !dryRun && fs.existsSync(bak)) {
        fs.rmSync(bak, { force: true });
      }
    }
    if (fs.existsSync(claudeRule)) {
      touched = true;
      files.push(toForwardSlash(claudeRule));
      if (!dryRun) fs.rmSync(claudeRule, { force: true });
    }
    if (fs.existsSync(claudeCommand)) {
      touched = true;
      files.push(toForwardSlash(claudeCommand));
      if (!dryRun) fs.rmSync(claudeCommand, { force: true });
    }
    if (fs.existsSync(legacyClaudeMd) && fs.readFileSync(legacyClaudeMd, 'utf8').includes(MANAGED_FENCE_START)) {
      const bak = backupFileIfExists(legacyClaudeMd, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (!dryRun) removeManagedAgentsBlock(legacyClaudeMd);
      touched = true;
      files.push(toForwardSlash(legacyClaudeMd));
    }
    if (fs.existsSync(claudeSkillDir)) {
      touched = true;
      files.push(toForwardSlash(claudeSkillDir));
      if (!dryRun) removeDirSafe(claudeSkillDir);
    }

    return {
      target: 'claude-code',
      status: !touched ? 'skipped' : dryRun ? 'dry-run' : 'removed',
      files,
      backups,
      notes: touched
        ? ['Removed Obsidiary MCP server, native hooks, ~/.claude/rules/obsidiary.md, /obsidiary command, and skill from Claude Code.']
        : ['No Obsidiary integration found for claude-code; nothing to remove.'],
    };
  },
};

const claudeDesktopAdapter: ClientAdapter = {
  target: 'claude-desktop',
  label: 'Claude Desktop',
  capabilities: ['MCP', 'MCP App'],
  detect(env) {
    const desktopConfigPath = getClaudeDesktopConfigPath(env);
    const desktopPathFwd = toForwardSlash(desktopConfigPath);
    const flavor = /Claude-Data\/claude_/i.test(desktopPathFwd)
      ? 'MSIX Claude-Data'
      : /Packages\/Claude_/i.test(desktopPathFwd)
        ? 'MSIX Packages'
        : 'Standard';
    const detected = fs.existsSync(path.dirname(desktopConfigPath)) || fs.existsSync(desktopConfigPath);
    const installed = hasObsidiaryMcpInJson(desktopConfigPath);
    return {
      target: 'claude-desktop',
      label: this.label,
      detected,
      installed,
      capabilities: [...this.capabilities],
      detail: installed
        ? `已写入 claude_desktop_config.json（${flavor}；支持 Chat 模式 MCP 与原生 SEP-1865 控制面板）`
        : detected
          ? `检测到 Claude Desktop 配置目录（${flavor}: ${desktopPathFwd}）`
          : '未检测到本机目录',
      configPaths: [desktopPathFwd],
    };
  },
  inspectHealth(env) {
    const ok = hasObsidiaryMcpInJson(getClaudeDesktopConfigPath(env));
    return { ok, detail: ok ? 'MCP+App' : 'missing claude_desktop_config.json entry' };
  },
  connect({ config, env, dryRun }) {
    const desktopPath = getClaudeDesktopConfigPath(env);
    const backups: string[] = [];
    const res = upsertJsonMcpServer(
      desktopPath,
      {
        command: normalizeNodeBin(env.nodeBin),
        args: [toForwardSlash(env.mcpEntryJs)],
        env: {
          OBSIDIARY_VAULT_PATH: toForwardSlash(config.vaultPath),
        },
      },
      dryRun,
    );
    if (res.backup) backups.push(toForwardSlash(res.backup));
    return {
      target: 'claude-desktop',
      status: dryRun ? 'dry-run' : 'applied',
      files: [toForwardSlash(desktopPath)],
      backups,
      notes: ['Merged mcpServers.obsidiary into Claude Desktop config (restart Claude Desktop to activate MCP & inline MCP App).'],
    };
  },
  disconnect(env, dryRun) {
    const desktopPath = getClaudeDesktopConfigPath(env);
    if (!hasObsidiaryMcpInJson(desktopPath)) {
      return {
        target: 'claude-desktop',
        status: 'skipped',
        files: [],
        backups: [],
        notes: ['No Obsidiary integration found for claude-desktop; nothing to remove.'],
      };
    }
    const backups: string[] = [];
    const bak = backupFileIfExists(desktopPath, dryRun);
    if (bak) backups.push(toForwardSlash(bak));
    removeJsonMcpServer(desktopPath, dryRun);
    return {
      target: 'claude-desktop',
      status: dryRun ? 'dry-run' : 'removed',
      files: [toForwardSlash(desktopPath)],
      backups,
      notes: ['Removed mcpServers.obsidiary from Claude Desktop config.'],
    };
  },
};

const codexAdapter: ClientAdapter = {
  target: 'codex',
  label: 'OpenAI Codex CLI',
  capabilities: ['MCP', '3 Native Hooks', '/prompts:obsidiary', 'Skill'],
  sharedSkillDir: getSharedAgentsSkillDir,
  detect(env) {
    const codexDir = path.join(env.homeDir, '.codex');
    const codexToml = path.join(codexDir, 'config.toml');
    const codexHooks = path.join(codexDir, 'hooks.json');
    const codexPrompt = path.join(codexDir, 'prompts', 'obsidiary.md');
    const detected = fs.existsSync(codexDir);
    const hooks = codexHooksStatus(codexHooks);
    const tomlInstalled =
      fs.existsSync(codexToml) && fs.readFileSync(codexToml, 'utf8').includes('[mcp_servers.obsidiary]');
    const installed = tomlInstalled || hooks.any;
    return {
      target: 'codex',
      label: this.label,
      detected,
      installed,
      capabilities: [...this.capabilities],
      detail: installed
        ? `已接入 config.toml${hooks.all ? ' + 原生 3 钩子（SessionStart / UserPromptSubmit / Stop，零侵入 AGENTS.md）' : hooks.any ? ' + 部分钩子' : ''}${fs.existsSync(codexPrompt) ? '、/prompts:obsidiary 面板指令' : ''}与共享 Skill；首次使用请在 Codex CLI 执行 /hooks 确认信任以激活自动热索引与预召回（未启用前仍可通过 MCP 协议指令与 memory_bootstrap 正常使用）`
        : detected
          ? '检测到 ~/.codex 目录（首次使用需在 Codex CLI 执行 /hooks 确认信任以激活钩子）'
          : '未检测到本机目录',
      configPaths: [
        toForwardSlash(codexToml),
        toForwardSlash(codexHooks),
        toForwardSlash(codexPrompt),
      ],
    };
  },
  inspectHealth(env) {
    const codexToml = path.join(env.homeDir, '.codex', 'config.toml');
    const codexHooks = path.join(env.homeDir, '.codex', 'hooks.json');
    const codexPrompt = path.join(env.homeDir, '.codex', 'prompts', 'obsidiary.md');
    const skillPath = path.join(getSharedAgentsSkillDir(env), 'SKILL.md');
    const tomlOk =
      fs.existsSync(codexToml) && fs.readFileSync(codexToml, 'utf8').includes('[mcp_servers.obsidiary]');
    const hooksOk = codexHooksStatus(codexHooks).all;
    const promptOk = fs.existsSync(codexPrompt);
    const skillOk = fs.existsSync(skillPath);
    const ok = tomlOk && hooksOk && promptOk && skillOk;
    return {
      ok,
      detail: ok
        ? 'MCP+3Hooks+Prompt+Skill'
        : `toml:${tomlOk ? 'ok' : 'missing'}, hooks:${hooksOk ? 'ok' : 'partial'}, prompt:${promptOk ? 'ok' : 'missing'}, skill:${skillOk ? 'ok' : 'missing'}`,
    };
  },
  connect({ config, env, dryRun }) {
    const codexTomlPath = path.join(env.homeDir, '.codex', 'config.toml');
    const codexHooksPath = path.join(env.homeDir, '.codex', 'hooks.json');
    const codexPromptPath = path.join(env.homeDir, '.codex', 'prompts', 'obsidiary.md');
    const codexAgentsPath = path.join(env.homeDir, '.codex', 'AGENTS.md');
    const sharedSkillPath = path.join(getSharedAgentsSkillDir(env), 'SKILL.md');
    const backups: string[] = [];
    const files: string[] = [
      toForwardSlash(codexHooksPath),
      toForwardSlash(codexPromptPath),
      toForwardSlash(sharedSkillPath),
    ];
    const notes: string[] = [];

    const existingToml = fs.existsSync(codexTomlPath) ? fs.readFileSync(codexTomlPath, 'utf8') : '';
    const hasCodexFence =
      existingToml.includes(CODEX_TOML_FENCE_START) && existingToml.includes(CODEX_TOML_FENCE_END);
    const outsideCodexFence = hasCodexFence
      ? stripFencedSection(existingToml, CODEX_TOML_FENCE_START, CODEX_TOML_FENCE_END)
      : existingToml;
    const hasUnmanagedCodexTable =
      /^\s*\[\s*mcp_servers\s*\.\s*(?:"obsidiary"|'obsidiary'|obsidiary)(?:\s*\.\s*[^\]]+)?\s*\]/m.test(
        outsideCodexFence,
      ) || /^\s*mcp_servers\s*\.\s*(?:"obsidiary"|'obsidiary'|obsidiary)\b/m.test(outsideCodexFence);

    if (!hasUnmanagedCodexTable) {
      const bakToml = backupFileIfExists(codexTomlPath, dryRun);
      if (bakToml) backups.push(toForwardSlash(bakToml));

      if (!dryRun) {
        const block = buildCodexTomlBlock({
          mcpEntryJs: env.mcpEntryJs,
          vaultPath: config.vaultPath,
          nodeBin: env.nodeBin,
        });
        const nextToml = upsertFencedBlock(
          existingToml,
          CODEX_TOML_FENCE_START,
          CODEX_TOML_FENCE_END,
          block,
        );
        atomicWriteFileSync(codexTomlPath, nextToml);
      }
      files.unshift(toForwardSlash(codexTomlPath));
    } else {
      notes.push(
        'Detected existing unmanaged [mcp_servers.obsidiary] entry in ~/.codex/config.toml; left untouched to avoid duplicate TOML table.',
      );
    }

    const hooksRes = upsertCodexHooksJson(
      codexHooksPath,
      getCodexHookEntryJs(env),
      config.vaultPath,
      dryRun,
      env.nodeBin,
    );
    if (hooksRes.backup) backups.push(toForwardSlash(hooksRes.backup));

    // Zero-intrusion migration: automatically strip legacy Obsidiary fence from ~/.codex/AGENTS.md (preserving user text)
    if (
      fs.existsSync(codexAgentsPath) &&
      fs.readFileSync(codexAgentsPath, 'utf8').includes(MANAGED_FENCE_START)
    ) {
      const bakMd = backupFileIfExists(codexAgentsPath, dryRun);
      if (bakMd) backups.push(toForwardSlash(bakMd));
      if (!dryRun) {
        removeManagedAgentsBlock(codexAgentsPath);
      }
      files.push(toForwardSlash(codexAgentsPath));
      notes.push(
        'Stripped legacy Obsidiary managed block from ~/.codex/AGENTS.md (user content preserved; dynamic context now served via ~/.codex/hooks.json).',
      );
    }

    if (!dryRun) {
      atomicWriteFileSync(codexPromptPath, buildControlPlaneCommandMd('codex'));
      atomicWriteFileSync(sharedSkillPath, buildSharedSkillMd(config.vaultPath));
    }

    notes.unshift(
      'Configured ~/.codex/config.toml [mcp_servers.obsidiary], registered native SessionStart/UserPromptSubmit/Stop hooks in ~/.codex/hooks.json (zero AGENTS.md intrusion), installed /prompts:obsidiary (~/.codex/prompts/obsidiary.md), and installed shared skill at ~/.agents/skills/obsidiary/SKILL.md.',
    );
    notes.push(
      '首次使用请在 Codex CLI 执行 `/hooks` 确认信任以激活自动热索引与预召回（未启用前仍可通过 MCP 协议指令与 `memory_bootstrap` 正常使用）。',
    );

    return {
      target: 'codex',
      status: dryRun ? 'dry-run' : 'applied',
      files,
      backups,
      notes,
    };
  },
  disconnect(env, dryRun) {
    const codexToml = path.join(env.homeDir, '.codex', 'config.toml');
    const codexHooks = path.join(env.homeDir, '.codex', 'hooks.json');
    const codexPrompt = path.join(env.homeDir, '.codex', 'prompts', 'obsidiary.md');
    const codexAgents = path.join(env.homeDir, '.codex', 'AGENTS.md');
    const sharedSkillDir = getSharedAgentsSkillDir(env);
    const files: string[] = [];
    const backups: string[] = [];
    let touched = false;

    if (fs.existsSync(codexToml) && fs.readFileSync(codexToml, 'utf8').includes(CODEX_TOML_FENCE_START)) {
      const bak = backupFileIfExists(codexToml, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (removeFencedBlock(codexToml, CODEX_TOML_FENCE_START, CODEX_TOML_FENCE_END, dryRun)) {
        touched = true;
        files.push(toForwardSlash(codexToml));
      }
    }
    if (fs.existsSync(codexHooks)) {
      const bak = backupFileIfExists(codexHooks, dryRun);
      if (removeCodexHooksJson(codexHooks, dryRun)) {
        if (bak) backups.push(toForwardSlash(bak));
        touched = true;
        files.push(toForwardSlash(codexHooks));
      } else if (bak && !dryRun && fs.existsSync(bak)) {
        fs.rmSync(bak, { force: true });
      }
    }
    if (fs.existsSync(codexPrompt)) {
      touched = true;
      files.push(toForwardSlash(codexPrompt));
      if (!dryRun) fs.rmSync(codexPrompt, { force: true });
    }
    if (fs.existsSync(codexAgents) && fs.readFileSync(codexAgents, 'utf8').includes(MANAGED_FENCE_START)) {
      const bak = backupFileIfExists(codexAgents, dryRun);
      if (bak) backups.push(toForwardSlash(bak));
      if (!dryRun) removeManagedAgentsBlock(codexAgents);
      touched = true;
      files.push(toForwardSlash(codexAgents));
    }
    if (removeSharedSkillDirIfUnused('codex', sharedSkillDir, env, dryRun)) {
      touched = true;
      files.push(toForwardSlash(sharedSkillDir));
    }

    return {
      target: 'codex',
      status: !touched ? 'skipped' : dryRun ? 'dry-run' : 'removed',
      files,
      backups,
      notes: touched
        ? ['Removed Obsidiary MCP block, native hooks, /prompts:obsidiary, and any legacy AGENTS.md block from Codex (shared skill removed only if unused by other clients).']
        : ['No Obsidiary integration found for codex; nothing to remove.'],
    };
  },
};

/**
 * Single Source of Truth registry of all 5 supported AI client adapters.
 */
export const CLIENT_ADAPTERS: readonly ClientAdapter[] = [
  antigravityAdapter,
  dshAdapter,
  claudeCodeAdapter,
  claudeDesktopAdapter,
  codexAdapter,
];

const ADAPTER_BY_TARGET = new Map<AgentTarget, ClientAdapter>(
  CLIENT_ADAPTERS.map((adapter) => [adapter.target, adapter]),
);

export function getClientAdapter(target: AgentTarget): ClientAdapter {
  const adapter = ADAPTER_BY_TARGET.get(target);
  if (!adapter) {
    throw new Error(`Unsupported agent target: ${target}`);
  }
  return adapter;
}

/**
 * Scans the local machine for all 5 supported AI Agent clients and reports detection & installation state.
 */
export function detectInstalledAgents(
  _config: ObsidiaryConfig,
  env: ConnectEnvironment,
): AgentDetectionInfo[] {
  return CLIENT_ADAPTERS.map((adapter) => adapter.detect(env));
}

/**
 * Inspects equal per-client health across all 5 registered adapters (used by `obsidiary doctor`).
 */
export function inspectConnectedAgentsHealth(
  _config: ObsidiaryConfig,
  env: ConnectEnvironment,
): ClientHealthInfo[] {
  return CLIENT_ADAPTERS.map((adapter) => {
    const info = adapter.detect(env);
    if (!info.installed) {
      return {
        target: adapter.target,
        label: adapter.label,
        detected: info.detected,
        installed: false,
        ok: true,
        detail: info.detected ? 'detected (not connected)' : 'not detected',
      };
    }
    const health = adapter.inspectHealth(env);
    return {
      target: adapter.target,
      label: adapter.label,
      detected: info.detected,
      installed: true,
      ok: health.ok,
      detail: health.detail,
    };
  });
}

// Named per-client helper exports preserved for backward compatibility
export function connectAntigravity(config: ObsidiaryConfig, env: ConnectEnvironment, dryRun: boolean): ConnectActionReport {
  return antigravityAdapter.connect({ config, env, hotMemoryMarkdown: '', dryRun });
}

export function connectDsh(config: ObsidiaryConfig, env: ConnectEnvironment, hotMemoryMarkdown: string, dryRun: boolean): ConnectActionReport {
  return dshAdapter.connect({ config, env, hotMemoryMarkdown, dryRun });
}

export function connectClaudeCode(config: ObsidiaryConfig, env: ConnectEnvironment, hotMemoryMarkdown: string, dryRun: boolean): ConnectActionReport {
  return claudeCodeAdapter.connect({ config, env, hotMemoryMarkdown, dryRun });
}

export function connectClaudeDesktop(config: ObsidiaryConfig, env: ConnectEnvironment, dryRun: boolean): ConnectActionReport {
  return claudeDesktopAdapter.connect({ config, env, hotMemoryMarkdown: '', dryRun });
}

export function connectCodex(config: ObsidiaryConfig, env: ConnectEnvironment, hotMemoryMarkdown: string, dryRun: boolean): ConnectActionReport {
  return codexAdapter.connect({ config, env, hotMemoryMarkdown, dryRun });
}

export function disconnectTarget(target: AgentTarget, env: ConnectEnvironment, dryRun: boolean): ConnectActionReport {
  return getClientAdapter(target).disconnect(env, dryRun);
}

export function disconnectTargets(params: {
  targets: AgentTarget[];
  projectRoot: string;
  env?: ConnectEnvironment;
  dryRun?: boolean;
}): ConnectActionReport[] {
  const env = params.env ?? resolveDefaultConnectEnv(params.projectRoot);
  const dryRun = Boolean(params.dryRun);
  return params.targets.map((target) => disconnectTarget(target, env, dryRun));
}

export function connectTargets(params: {
  config: ObsidiaryConfig;
  targets: AgentTarget[];
  hotMemoryMarkdown: string;
  projectRoot: string;
  env?: ConnectEnvironment;
  dryRun?: boolean;
}): ConnectActionReport[] {
  const env = params.env ?? resolveDefaultConnectEnv(params.projectRoot);
  const dryRun = Boolean(params.dryRun);
  const ephemeralNpx = isEphemeralNpxPath(params.projectRoot) || isEphemeralNpxPath(env.mcpEntryJs);
  const npxWarning = ephemeralNpx
    ? `Warning: detected ephemeral npx/dlx cache path (${toForwardSlash(params.projectRoot)}). Registered MCP/hook script paths may break once the temporary cache is cleared; install globally with \`npm install -g @gunnn8/obsidiary\` or clone from source, then re-run \`obsidiary connect\`.`
    : undefined;

  return params.targets.map((target) => {
    const report = getClientAdapter(target).connect({
      config: params.config,
      env,
      hotMemoryMarkdown: params.hotMemoryMarkdown,
      dryRun,
    });
    if (npxWarning) {
      report.notes.push(npxWarning);
    }
    return report;
  });
}
