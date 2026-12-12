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

  const relCheck =
    process.platform === 'win32'
      ? path.relative(resolvedRoot.toLowerCase(), resolvedTarget.toLowerCase())
      : path.relative(resolvedRoot, resolvedTarget);

  if (
    (!options?.allowRoot && relCheck === '') ||
    relCheck === '..' ||
    relCheck.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relCheck)
  ) {
    throw new Error(`Refusing to ${action} outside vault: ${relPath}`);
  }

  const normalizedRel = toForwardSlash(path.relative(resolvedRoot, resolvedTarget));
  return { normalizedRel, absPath: resolvedTarget };
}

export function readParsedNote(vaultPath: string, relPath: string): ParsedMemoryNote | null {
  const { normalizedRel, absPath } = assertPathInsideVault(vaultPath, relPath, { action: 'read' });
  if (!fs.existsSync(absPath)) return null;
  const stat = fs.statSync(absPath);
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

  withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(absPath, serialized, { tmpDir: config.tmpDir });
    if (!options?.skipLastWriteMark) {
      recordVaultWriteActivity(config.vaultPath);
    }
  });

  const stat = fs.statSync(absPath);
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

  withVaultWriteLock(config.lockPath, () => {
    atomicWriteFileSync(dst.absPath, serialized, { tmpDir: config.tmpDir });
    if (src.absPath.toLowerCase() !== dst.absPath.toLowerCase() && fs.existsSync(src.absPath)) {
      fs.unlinkSync(src.absPath);
    }
    recordVaultWriteActivity(config.vaultPath);
  });

  const stat = fs.statSync(dst.absPath);
  return parseMemoryMarkdown(serialized, dst.normalizedRel, dst.absPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    birthtimeMs: stat.birthtimeMs,
  });
}

const execFileAsync = promisify(execFile);

export async function tryGitSnapshotAsync(config: ObsidiaryConfig, message: string): Promise<string | undefined> {
  if (!config.gitAutoSnapshot) return undefined;
  const gitDir = path.join(config.vaultPath, '.git');
  if (!fs.existsSync(gitDir)) return undefined;
  try {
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
      .then(() => tryGitSnapshotAsync(this.config, msg));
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
    return tryGitSnapshot(this.config, this.buildCoalescedMessage());
  }
}

export function tryGitSnapshot(config: ObsidiaryConfig, message: string): string | undefined {
  if (!config.gitAutoSnapshot) return undefined;
  const gitDir = path.join(config.vaultPath, '.git');
  if (!fs.existsSync(gitDir)) return undefined;
  try {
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
