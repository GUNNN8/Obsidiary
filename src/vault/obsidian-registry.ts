import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from '../config.js';
import type { ObsidianRegistryOpResult, ObsidianRegistrySyncResult } from '../types.js';
import { atomicWriteFileSync, withVaultWriteLock } from './lock.js';

interface ObsidianVaultEntry {
  path: string;
  ts: number;
  open?: boolean;
  [key: string]: unknown;
}

interface ObsidianConfigFile {
  vaults?: Record<string, ObsidianVaultEntry>;
  [key: string]: unknown;
}

export function getObsidianConfigPath(): string {
  const override = process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'obsidian', 'obsidian.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'obsidian', 'obsidian.json');
}

function isInsideTmpDir(targetPath: string): boolean {
  const normTarget = normalizeFsPath(targetPath);
  const normTmp = normalizeFsPath(os.tmpdir());
  return normTarget === normTmp || normTarget.startsWith(`${normTmp}/`);
}

function resolveSkipReason(vaultPath?: string): string | undefined {
  if (process.env.OBSIDIARY_SKIP_OBSIDIAN_REGISTRY === '1') {
    return 'disabled-by-env';
  }
  const hasExplicitObsidianOverride = Boolean(process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH?.trim());
  if (!hasExplicitObsidianOverride) {
    // Safety guard: isolated tests setting OBSIDIARY_CONFIG_PATH or temp vaults must never touch the user's real obsidian.json
    if (process.env.OBSIDIARY_CONFIG_PATH?.trim()) {
      return 'isolated-test-env';
    }
    if (vaultPath && isInsideTmpDir(vaultPath)) {
      return 'ephemeral-tmp-vault';
    }
  }
  return undefined;
}

export function isObsidianRunning(): boolean {
  const envMock = process.env.OBSIDIARY_OBSIDIAN_RUNNING?.trim();
  if (envMock === '1' || envMock === 'true') return true;
  if (envMock === '0' || envMock === 'false') return false;
  if (process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH?.trim()) {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq Obsidian.exe', '/NH', '/FO', 'CSV'], {
        timeout: 1500,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return /"Obsidian\.exe"/i.test(out);
    }
    const procName = process.platform === 'darwin' ? 'Obsidian' : 'obsidian';
    execFileSync('pgrep', ['-x', procName], {
      timeout: 1500,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

function readObsidianConfig(configPath: string): ObsidianConfigFile {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('obsidian.json root is not a JSON object');
  }
  return parsed as ObsidianConfigFile;
}

function writeObsidianConfigAtomic(configPath: string, data: ObsidianConfigFile): void {
  atomicWriteFileSync(configPath, JSON.stringify(data));
}

function getObsidianLockPath(configPath: string): string {
  return `${configPath}.obsidiary.lock`;
}

function generateVaultRegistryId(normVaultPath: string, existing: Record<string, unknown>): string {
  const deterministic = crypto.createHash('sha256').update(normVaultPath).digest('hex').slice(0, 16);
  if (!(deterministic in existing)) {
    return deterministic;
  }
  for (let i = 0; i < 8; i++) {
    const candidate = crypto.randomBytes(8).toString('hex');
    if (!(candidate in existing)) {
      return candidate;
    }
  }
  return crypto.randomBytes(8).toString('hex');
}

/**
 * Registers a local Obsidian vault directory in Obsidian's global `obsidian.json` registry
 * so it appears automatically in Obsidian's Vault Switcher (bottom-left corner).
 * Fail-open: never throws and never touches `obsidian.json` if Obsidian is not installed or in isolated tests.
 */
export function registerObsidianVault(vaultPath: string): ObsidianRegistryOpResult {
  const skipReason = resolveSkipReason(vaultPath);
  if (skipReason) {
    return { status: 'skipped', reason: skipReason, obsidianRunning: false };
  }

  const configPath = getObsidianConfigPath();
  if (!fs.existsSync(configPath)) {
    return { status: 'not-installed', configPath, obsidianRunning: false };
  }

  const obsidianRunning = isObsidianRunning();
  try {
    return withVaultWriteLock(getObsidianLockPath(configPath), () => {
      const data = readObsidianConfig(configPath);
      const vaults: Record<string, ObsidianVaultEntry> =
        data.vaults && typeof data.vaults === 'object' && !Array.isArray(data.vaults)
          ? { ...data.vaults }
          : {};

      const nativePath = path.resolve(vaultPath);
      const targetNorm = normalizeFsPath(nativePath);

      for (const [id, entry] of Object.entries(vaults)) {
        if (entry && typeof entry.path === 'string' && normalizeFsPath(entry.path) === targetNorm) {
          return {
            status: 'already-registered' as const,
            configPath,
            vaultId: id,
            obsidianRunning,
          };
        }
      }

      const vaultId = generateVaultRegistryId(targetNorm, vaults);
      vaults[vaultId] = {
        path: nativePath,
        ts: Date.now(),
      };

      writeObsidianConfigAtomic(configPath, { ...data, vaults });
      return {
        status: 'registered' as const,
        configPath,
        vaultId,
        obsidianRunning,
      };
    });
  } catch (err) {
    return {
      status: 'error',
      configPath,
      obsidianRunning,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Removes a vault directory entry from Obsidian's global `obsidian.json` registry
 * (leaving all Markdown files on disk untouched).
 */
export function unregisterObsidianVault(vaultPath: string): ObsidianRegistryOpResult {
  const skipReason = resolveSkipReason(vaultPath);
  if (skipReason) {
    return { status: 'skipped', reason: skipReason, obsidianRunning: false };
  }

  const configPath = getObsidianConfigPath();
  if (!fs.existsSync(configPath)) {
    return { status: 'not-installed', configPath, obsidianRunning: false };
  }

  const obsidianRunning = isObsidianRunning();
  try {
    return withVaultWriteLock(getObsidianLockPath(configPath), () => {
      const data = readObsidianConfig(configPath);
      const vaults: Record<string, ObsidianVaultEntry> =
        data.vaults && typeof data.vaults === 'object' && !Array.isArray(data.vaults)
          ? { ...data.vaults }
          : {};

      const targetNorm = normalizeFsPath(vaultPath);
      let removedCount = 0;
      for (const [id, entry] of Object.entries(vaults)) {
        if (entry && typeof entry.path === 'string' && normalizeFsPath(entry.path) === targetNorm) {
          delete vaults[id];
          removedCount++;
        }
      }

      if (removedCount === 0) {
        return {
          status: 'not-found' as const,
          configPath,
          removedCount: 0,
          obsidianRunning,
        };
      }

      writeObsidianConfigAtomic(configPath, { ...data, vaults });
      return {
        status: 'unregistered' as const,
        configPath,
        removedCount,
        obsidianRunning,
      };
    });
  } catch (err) {
    return {
      status: 'error',
      configPath,
      obsidianRunning,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Idempotently registers all provided existing Obsidiary vault directories (global + workspace vaults)
 * into Obsidian's `obsidian.json` in a single atomic write.
 */
export function syncObsidianVaultRegistry(vaultPaths: string[]): ObsidianRegistrySyncResult {
  const skipReason = resolveSkipReason();
  if (skipReason) {
    return {
      status: 'skipped',
      reason: skipReason,
      registered: [],
      alreadyPresent: [],
      skippedMissingDir: [],
      obsidianRunning: false,
    };
  }

  const configPath = getObsidianConfigPath();
  if (!fs.existsSync(configPath)) {
    return {
      status: 'not-installed',
      configPath,
      registered: [],
      alreadyPresent: [],
      skippedMissingDir: [],
      obsidianRunning: false,
    };
  }

  const obsidianRunning = isObsidianRunning();
  const hasExplicitObsidianOverride = Boolean(process.env.OBSIDIARY_OBSIDIAN_CONFIG_PATH?.trim());
  try {
    return withVaultWriteLock(getObsidianLockPath(configPath), () => {
      const data = readObsidianConfig(configPath);
      const vaults: Record<string, ObsidianVaultEntry> =
        data.vaults && typeof data.vaults === 'object' && !Array.isArray(data.vaults)
          ? { ...data.vaults }
          : {};

      const existingNorms = new Set<string>();
      for (const entry of Object.values(vaults)) {
        if (entry && typeof entry.path === 'string' && entry.path.trim()) {
          existingNorms.add(normalizeFsPath(entry.path));
        }
      }

      const registered: string[] = [];
      const alreadyPresent: string[] = [];
      const skippedMissingDir: string[] = [];
      const seen = new Set<string>();

      for (const rawPath of vaultPaths) {
        if (!rawPath?.trim()) continue;
        const nativePath = path.resolve(rawPath);
        const norm = normalizeFsPath(nativePath);
        if (seen.has(norm)) continue;
        seen.add(norm);

        if (!hasExplicitObsidianOverride && isInsideTmpDir(nativePath)) {
          continue;
        }
        if (!fs.existsSync(nativePath)) {
          skippedMissingDir.push(nativePath);
          continue;
        }
        if (existingNorms.has(norm)) {
          alreadyPresent.push(nativePath);
          continue;
        }
        const vaultId = generateVaultRegistryId(norm, vaults);
        vaults[vaultId] = {
          path: nativePath,
          ts: Date.now(),
        };
        existingNorms.add(norm);
        registered.push(nativePath);
      }

      if (registered.length > 0) {
        writeObsidianConfigAtomic(configPath, { ...data, vaults });
      }

      return {
        status: (registered.length > 0 ? 'synced' : 'up-to-date') as 'synced' | 'up-to-date',
        configPath,
        registered,
        alreadyPresent,
        skippedMissingDir,
        obsidianRunning,
      };
    });
  } catch (err) {
    return {
      status: 'error',
      configPath,
      registered: [],
      alreadyPresent: [],
      skippedMissingDir: [],
      obsidianRunning,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function formatObsidianRegistryNote(
  op: ObsidianRegistryOpResult | undefined,
  action: 'create' | 'remove',
): string {
  if (!op) return '';
  if (action === 'create') {
    if (op.status === 'registered') {
      return op.obsidianRunning
        ? ' 已自动写入 Obsidian 仓库列表（检测到 Obsidian 正在运行：退出时可能覆盖外部修改，若下次打开未看到，请关闭 Obsidian 后执行 `obsidiary vault sync-obsidian`）。'
        : ' 已自动注册到 Obsidian 仓库列表，打开 Obsidian 左下角即可直接切换。';
    }
    if (op.status === 'already-registered') {
      return ' Obsidian 仓库列表中已存在该目录。';
    }
    return '';
  }

  if (op.status === 'unregistered') {
    return op.obsidianRunning
      ? ' 已同步从 Obsidian 仓库列表移除（检测到 Obsidian 正在运行，若重启后仍残留，关闭 Obsidian 后再次移除或手动移除即可）。'
      : ' 已同步从 Obsidian 仓库列表移除。';
  }
  return '';
}
