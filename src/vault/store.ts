import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  formatLocalDate,
  sanitizeNoteFilename,
  slugify,
  toForwardSlash,
  type ObsidiaryConfig,
} from '../config.js';
import type { MemoryDomain, MemoryFrontmatter, MemoryType, ParsedMemoryNote } from '../types.js';
import { parseMemoryMarkdown, serializeMemoryMarkdown } from './frontmatter.js';
import { atomicWriteFileSync, recordVaultWriteActivity, withVaultWriteLock } from './lock.js';

export interface VaultFileEntry {
  relPath: string;
  absPath: string;
  mtimeMs: number;
  size: number;
  birthtimeMs: number;
}

const IGNORED_ROOT_FILES = new Set(['memory.md', 'welcome.md']);

export function listVaultMarkdownFiles(vaultPath: string): VaultFileEntry[] {
  if (!fs.existsSync(vaultPath)) return [];
  const entries: VaultFileEntry[] = [];

  const walk = (dir: string, relPrefix: string): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      // Skip hidden folders (.obsidian, .obsidiary, .git, .trash) and node_modules
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      const abs = path.join(dir, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(abs, rel);
      } else if (d.isFile() && d.name.toLowerCase().endsWith('.md')) {
        if (!relPrefix && IGNORED_ROOT_FILES.has(d.name.toLowerCase())) continue;
        try {
          const stat = fs.statSync(abs);
          entries.push({
            relPath: toForwardSlash(rel),
            absPath: abs,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            birthtimeMs: stat.birthtimeMs,
          });
        } catch {
          // ignore transient vanished file
        }
      }
    }
  };

  walk(vaultPath, '');
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

function isOutsideRoot(rootDir: string, candidate: string, allowRoot: boolean): boolean {
  const relCheck =
    process.platform === 'win32'
      ? path.relative(rootDir.toLowerCase(), candidate.toLowerCase())
      : path.relative(rootDir, candidate);
  return (
    (!allowRoot && relCheck === '') ||
    relCheck === '..' ||
    relCheck.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relCheck)
  );
}

export function assertPathInsideVault(
  vaultPath: string,
  relPath: string,
  options?: { allowRoot?: boolean; action?: string },
): { normalizedRel: string; absPath: string } {
  const action = options?.action ?? 'access';
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`Refusing to ${action} invalid vault path: ${relPath}`);
  }
  const cleaned = toForwardSlash(relPath).replace(/^\/+/, '');
  const resolvedRoot = path.resolve(vaultPath);
  const resolvedTarget = path.resolve(resolvedRoot, cleaned);

  if (isOutsideRoot(resolvedRoot, resolvedTarget, Boolean(options?.allowRoot))) {
    throw new Error(`Refusing to ${action} outside vault: ${relPath}`);
  }

  const normalizedRel = toForwardSlash(path.relative(resolvedRoot, resolvedTarget));

  // Real filesystem containment check: block symlinks/junctions inside the vault
  // and verify the nearest existing ancestor resolves inside the real vault root.
  let realVault = resolvedRoot;
  let vaultExists = false;
  if (fs.existsSync(resolvedRoot)) {
    realVault = fs.realpathSync(resolvedRoot);
    vaultExists = true;
  }

  if (vaultExists && normalizedRel) {
    const segments = normalizedRel.split('/').filter(Boolean);
    let current = realVault;
    let nearestExisting = realVault;

    for (const seg of segments) {
      const next = path.join(current, seg);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(next);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          break;
        }
        throw new Error(`Refusing to ${action} unreadable vault path: ${relPath}`);
      }
      if (lstat.isSymbolicLink()) {
        throw new Error(
          `Refusing to ${action} via symlink/junction (potential escape outside vault): ${relPath}`,
        );
      }
      nearestExisting = next;
      current = next;
    }

    if (nearestExisting !== realVault) {
      const realAncestor = fs.realpathSync(nearestExisting);
      if (isOutsideRoot(realVault, realAncestor, Boolean(options?.allowRoot))) {
        throw new Error(
          `Refusing to ${action} outside vault via symlink/junction realpath escape: ${relPath}`,
        );
      }
    }
  }

  return { normalizedRel, absPath: resolvedTarget };
}

export function readParsedNote(vaultPath: string, relPath: string): ParsedMemoryNote | null {
  const { normalizedRel, absPath } = assertPathInsideVault(vaultPath, relPath, { action: 'read' });
  if (!fs.existsSync(absPath)) return null;
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) return null;
  const raw = fs.readFileSync(absPath, 'utf8');
  return parseMemoryMarkdown(raw, normalizedRel, absPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    birthtimeMs: stat.birthtimeMs,
  });
}

export function generateMemoryId(title: string): string {
  const datePart = formatLocalDate().replace(/-/g, '');
  const slugPart = slugify(title).replace(/[^a-z0-9-]/g, '').slice(0, 20);
  const rand = crypto.randomBytes(3).toString('hex');
  return slugPart ? `mem_${datePart}_${slugPart}_${rand}` : `mem_${datePart}_${rand}`;
}

export function resolveNoteRelativePath(params: {
  title: string;
  type: MemoryType;
  domain: MemoryDomain;
  project?: string;
}): string {
  const slug = slugify(params.title);
  const fileStem = sanitizeNoteFilename(params.title);
  if (params.type === 'episodic') {
    return `00-Inbox/daily/${formatLocalDate()}.md`;
  }
  if (params.type === 'profile' || params.domain === 'profile') {
    return `10-Profile/${fileStem}.md`;
  }
  if (params.type === 'preference') {
    return `10-Profile/${fileStem}.md`;
  }
  if (params.type === 'entity' || params.domain === 'entity') {
    return `40-Entities/${fileStem}.md`;
  }
  if (params.type === 'project' || params.domain === 'project' || params.project) {
    const projectSlug = slugify(params.project || params.title);
    if (params.type === 'project' && slug === projectSlug) {
      return `30-Projects/${projectSlug}/index.md`;
    }
    return `30-Projects/${projectSlug}/${fileStem}.md`;
  }
  const domainFolder =
    params.domain === 'life'
      ? 'life'
      : params.domain === 'learning'
        ? 'learning'
        : params.domain === 'work'
          ? 'work'
          : 'tech';
  return `20-Domains/${domainFolder}/${fileStem}.md`;
}

export function writeNoteAtomic(
  config: ObsidiaryConfig,
  relPath: string,
  meta: MemoryFrontmatter,
  body: string,
  options?: { skipLastWriteMark?: boolean },
): ParsedMemoryNote {
  const { normalizedRel, absPath } = assertPathInsideVault(config.vaultPath, relPath, { action: 'write' });
  const serialized = serializeMemoryMarkdown(meta, body);

  const stat = withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(absPath, serialized, { tmpDir: config.tmpDir });
    if (!options?.skipLastWriteMark) {
      recordVaultWriteActivity(config.vaultPath);
    }
    return fs.statSync(absPath);
  });

  return parseMemoryMarkdown(serialized, normalizedRel, absPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    birthtimeMs: stat.birthtimeMs,
  });
}

export function writeRawFileAtomic(config: ObsidiaryConfig, absPath: string, content: string): void {
  withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(absPath, content, { tmpDir: config.tmpDir });
  });
}

function resolveVaultFileSafe(vaultPath: string, relPath: string): { normalizedRel: string; absPath: string } {
  return assertPathInsideVault(vaultPath, relPath, { action: 'access' });
}

export function deleteNoteFile(config: ObsidiaryConfig, relPath: string): boolean {
  const { absPath } = resolveVaultFileSafe(config.vaultPath, relPath);
  let removed = false;
  withVaultWriteLock(config.lockPath, () => {
    if (fs.existsSync(absPath)) {
      fs.unlinkSync(absPath);
      removed = true;
      recordVaultWriteActivity(config.vaultPath);
    }
  });
  return removed;
}

export function moveNoteAtomic(
  config: ObsidiaryConfig,
  fromRelPath: string,
  toRelPath: string,
  meta: MemoryFrontmatter,
  body: string,
): ParsedMemoryNote {
  const src = resolveVaultFileSafe(config.vaultPath, fromRelPath);
  const dst = resolveVaultFileSafe(config.vaultPath, toRelPath);
  const serialized = serializeMemoryMarkdown(meta, body);

  const isCaseInsensitiveFs = process.platform === 'win32' || process.platform === 'darwin';
  const isCaseOnlyRename =
    isCaseInsensitiveFs &&
    src.absPath !== dst.absPath &&
    src.absPath.toLowerCase() === dst.absPath.toLowerCase();

  const stat = withVaultWriteLock(config.lockPath, () => {
    if (isCaseOnlyRename && fs.existsSync(src.absPath)) {
      // Two-step rename via a unique temp filename in the same directory so NTFS/APFS updates disk casing
      const pivotPath = path.join(
        path.dirname(dst.absPath),
        `.${path.basename(dst.absPath)}.case-rename-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
      );
      fs.renameSync(src.absPath, pivotPath);
      try {
        atomicWriteFileSync(dst.absPath, serialized, { tmpDir: config.tmpDir });
      } catch (err) {
        try {
          fs.renameSync(pivotPath, src.absPath);
        } catch {
          // ignore rollback failure
        }
        throw err;
      }
      try {
        fs.unlinkSync(pivotPath);
      } catch {
        // ignore cleanup error
      }
    } else {
      atomicWriteFileSync(dst.absPath, serialized, { tmpDir: config.tmpDir });
      const shouldUnlinkSrc = isCaseInsensitiveFs
        ? src.absPath.toLowerCase() !== dst.absPath.toLowerCase()
        : src.absPath !== dst.absPath;
      if (shouldUnlinkSrc && fs.existsSync(src.absPath)) {
        fs.unlinkSync(src.absPath);
      }
    }
    recordVaultWriteActivity(config.vaultPath);
    return fs.statSync(dst.absPath);
  });

  return parseMemoryMarkdown(serialized, dst.normalizedRel, dst.absPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    birthtimeMs: stat.birthtimeMs,
  });
}

const execFileAsync = promisify(execFile);

/**
 * Ensures `.obsidiary/` is excluded via local `.git/info/exclude` so legacy vaults
 * without `.gitignore` never stage derived SQLite/lock/tmp files, without causing
 * `git add -- :!.obsidiary` errors when `.gitignore` already ignores `.obsidiary/`.
 */
function ensureGitExcludesObsidiary(vaultPath: string): void {
  try {
    const infoDir = path.join(vaultPath, '.git', 'info');
    const excludePath = path.join(infoDir, 'exclude');
    let existing = '';
    if (fs.existsSync(excludePath)) {
      existing = fs.readFileSync(excludePath, 'utf8');
      if (/^\s*\.obsidiary\/?\s*$/m.test(existing)) {
        return;
      }
    } else {
      fs.mkdirSync(infoDir, { recursive: true });
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(excludePath, `${prefix}.obsidiary/\n`, 'utf8');
  } catch {
    // Non-fatal: .gitignore still covers standard vaults
  }
}

export async function tryGitSnapshotAsync(config: ObsidiaryConfig, message: string): Promise<string | undefined> {
  if (!config.gitAutoSnapshot) return undefined;
  const gitDir = path.join(config.vaultPath, '.git');
  if (!fs.existsSync(gitDir)) return undefined;
  try {
    ensureGitExcludesObsidiary(config.vaultPath);
    const { stdout: statusOut } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: config.vaultPath,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (!statusOut.trim()) return undefined;

    await execFileAsync('git', ['add', '-A'], {
      cwd: config.vaultPath,
      timeout: 5000,
    });
    await execFileAsync(
      'git',
      ['-c', 'user.name=Obsidiary', '-c', 'user.email=obsidiary@local', 'commit', '-m', message, '--no-gpg-sign'],
      {
        cwd: config.vaultPath,
        timeout: 5000,
      },
    );
    const { stdout: revOut } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: config.vaultPath,
      encoding: 'utf8',
      timeout: 2000,
    });
    return revOut.trim() || undefined;
  } catch {
    return undefined;
  }
}

export class GitSnapshotQueue {
  private readonly config: ObsidiaryConfig;
  private timer: NodeJS.Timeout | undefined;
  private pendingMessages: string[] = [];
  private inFlight: Promise<string | undefined> = Promise.resolve(undefined);
  private asyncActive = false;

  constructor(config: ObsidiaryConfig) {
    this.config = config;
  }

  canSnapshot(): boolean {
    if (!this.config.gitAutoSnapshot) return false;
    return fs.existsSync(path.join(this.config.vaultPath, '.git'));
  }

  enqueue(message: string, debounceMs = 1500): boolean {
    if (!this.canSnapshot()) return false;
    this.pendingMessages.push(message);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drainAsync();
    }, debounceMs);
    this.timer.unref();
    return true;
  }

  private buildCoalescedMessage(): string {
    const msgs = this.pendingMessages.splice(0, this.pendingMessages.length);
    if (msgs.length <= 1) return msgs[0] ?? 'memory: auto snapshot';
    return `memory(batch ${msgs.length}): ${msgs[msgs.length - 1]}`;
  }

  private drainAsync(): Promise<string | undefined> {
    if (this.pendingMessages.length === 0) return this.inFlight;
    const msg = this.buildCoalescedMessage();
    this.inFlight = this.inFlight
      .catch(() => undefined)
      .then(async () => {
        this.asyncActive = true;
        try {
          return await tryGitSnapshotAsync(this.config, msg);
        } finally {
          this.asyncActive = false;
        }
      });
    return this.inFlight;
  }

  async flushAsync(): Promise<string | undefined> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    return this.drainAsync();
  }

  flushSync(): string | undefined {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pendingMessages.length === 0) return undefined;
    // Avoid racing an in-flight async git commit on .git/index.lock
    if (this.asyncActive) {
      void this.drainAsync();
      return undefined;
    }
    return tryGitSnapshot(this.config, this.buildCoalescedMessage());
  }
}

export function tryGitSnapshot(config: ObsidiaryConfig, message: string): string | undefined {
  if (!config.gitAutoSnapshot) return undefined;
  const gitDir = path.join(config.vaultPath, '.git');
  if (!fs.existsSync(gitDir)) return undefined;
  try {
    ensureGitExcludesObsidiary(config.vaultPath);
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: config.vaultPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
    }).trim();
    if (!status) return undefined;

    execFileSync('git', ['add', '-A'], {
      cwd: config.vaultPath,
      stdio: 'ignore',
      timeout: 4000,
    });
    execFileSync(
      'git',
      ['-c', 'user.name=Obsidiary', '-c', 'user.email=obsidiary@local', 'commit', '-m', message, '--no-gpg-sign'],
      {
        cwd: config.vaultPath,
        stdio: 'ignore',
        timeout: 4000,
      },
    );
    const rev = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: config.vaultPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return rev || undefined;
  } catch {
    return undefined;
  }
}
