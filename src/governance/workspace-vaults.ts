import fs from 'node:fs';
import path from 'node:path';
import {
  formatLocalIsoTimestamp,
  getDefaultWorkspaceVaultPath,
  loadUserConfig,
  normalizeFsPath,
  parseMemoryTarget,
  resolveConfig,
  resolveEffectiveWorkspaceVaultPolicies,
  resolveWorkspaceVaultConfig,
  saveUserConfig,
  slugify,
  toForwardSlash,
  toMemoryUri,
  type ObsidiaryConfig,
} from '../config.js';
import {
  WORKSPACE_VAULT_DREAM_MODES,
  WORKSPACE_VAULT_EMBEDDING_MODES,
  WORKSPACE_VAULT_ENGINE_MODES,
  WorkspaceVaultAccessError,
  type MemoryDomain,
  type MemoryType,
  type ObsidianRegistryOpResult,
  type ObsidianRegistrySyncResult,
  type RecallHit,
  type StructuredObservationInput,
  type WorkspaceVaultBinding,
  type WorkspaceVaultCreateResult,
  type WorkspaceVaultDreamMode,
  type WorkspaceVaultEmbeddingMode,
  type WorkspaceVaultEngineMode,
  type WorkspaceVaultSummary,
} from '../types.js';
import {
  formatObsidianRegistryNote,
  registerObsidianVault,
  syncObsidianVaultRegistry,
  unregisterObsidianVault,
} from '../vault/obsidian-registry.js';
import { scaffoldWorkspaceVault } from '../vault/scaffold.js';
import { ObsidiaryService } from './service.js';

function normalizeBinding(raw: WorkspaceVaultBinding): WorkspaceVaultBinding {
  const policies = resolveEffectiveWorkspaceVaultPolicies(raw);
  return {
    slug: raw.slug.trim().toLowerCase(),
    workspacePath: toForwardSlash(path.resolve(raw.workspacePath)),
    vaultPath: toForwardSlash(path.resolve(raw.vaultPath)),
    engineMode: policies.engineMode,
    dreamMode: policies.dreamMode,
    embeddingMode: policies.embeddingMode,
    strictLock: Boolean(raw.strictLock),
    createdAt: raw.createdAt || formatLocalIsoTimestamp(),
    updatedAt: raw.updatedAt || raw.createdAt || formatLocalIsoTimestamp(),
  };
}

function canonicalizePathBestEffort(rawPath: string): string {
  const trimmed = rawPath.trim();
  // Preserve synthetic cross-OS Windows paths when running on POSIX
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimmed;
  }
  const resolved = path.resolve(trimmed);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isSameCanonicalPath(pathA: string, pathB: string): boolean {
  return (
    normalizeFsPath(canonicalizePathBestEffort(pathA)) ===
    normalizeFsPath(canonicalizePathBestEffort(pathB))
  );
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const normCand = normalizeFsPath(canonicalizePathBestEffort(candidate));
  const normRoot = normalizeFsPath(canonicalizePathBestEffort(root));
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

function pathsOverlap(pathA: string, pathB: string): boolean {
  return isPathInsideOrEqual(pathA, pathB) || isPathInsideOrEqual(pathB, pathA);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsWorkspacePath(text: string, workspacePath: string): boolean {
  if (!text.trim()) return false;
  const rawForward = toForwardSlash(path.resolve(workspacePath)).replace(/\/+$/, '');
  const canonForward = toForwardSlash(canonicalizePathBestEffort(workspacePath)).replace(/\/+$/, '');
  const variants = new Set<string>();
  for (const fwd of [rawForward, canonForward]) {
    if (fwd.length >= 4) {
      variants.add(fwd);
      variants.add(fwd.replace(/\//g, '\\'));
    }
  }
  const flags = process.platform === 'win32' ? 'i' : '';
  for (const variant of variants) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_])` + escapeRegExp(variant) + `(?=$|[\\s/\\\\,.;:)'"\`<>\\]，。、：；！？（）【】])`,
      flags,
    );
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

export function listWorkspaceVaults(): WorkspaceVaultBinding[] {
  const cfg = loadUserConfig();
  const raw = Array.isArray(cfg.workspaceVaults) ? cfg.workspaceVaults : [];
  const valid: WorkspaceVaultBinding[] = [];
  const seenSlugs = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.slug !== 'string' || !item.slug.trim()) continue;
    if (typeof item.workspacePath !== 'string' || !item.workspacePath.trim()) continue;
    if (typeof item.vaultPath !== 'string' || !item.vaultPath.trim()) continue;
    const norm = normalizeBinding(item);
    if (norm.slug === 'global' || seenSlugs.has(norm.slug)) continue;
    seenSlugs.add(norm.slug);
    valid.push(norm);
  }
  return valid;
}

export function findWorkspaceVaultByCwd(
  cwdOrPaths?: string | (string | undefined)[],
  bindings = listWorkspaceVaults(),
): WorkspaceVaultBinding | undefined {
  if (!cwdOrPaths || bindings.length === 0) return undefined;
  const list = (Array.isArray(cwdOrPaths) ? cwdOrPaths : [cwdOrPaths])
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p));
  if (list.length === 0) return undefined;

  let best: { binding: WorkspaceVaultBinding; len: number } | undefined;
  for (const candidate of list) {
    for (const b of bindings) {
      if (isPathInsideOrEqual(candidate, b.workspacePath)) {
        const len = normalizeFsPath(canonicalizePathBestEffort(b.workspacePath)).length;
        if (!best || len > best.len) {
          best = { binding: b, len };
        }
      }
    }
  }
  return best?.binding;
}

export function findWorkspaceVaultByRef(
  ref: string,
  bindings = listWorkspaceVaults(),
): WorkspaceVaultBinding | undefined {
  const clean = ref.trim();
  if (!clean || clean.toLowerCase() === 'global') return undefined;
  const strippedSlug = clean.replace(/^@+/, '').toLowerCase();
  const bySlug = bindings.find((b) => b.slug.toLowerCase() === strippedSlug);
  if (bySlug) return bySlug;

  // Match by workspacePath or vaultPath
  const looksLikePath = clean.includes('/') || clean.includes('\\') || /^[A-Za-z]:/.test(clean);
  if (looksLikePath) {
    const byExact = bindings.find(
      (b) => isSameCanonicalPath(b.workspacePath, clean) || isSameCanonicalPath(b.vaultPath, clean),
    );
    if (byExact) return byExact;
    return findWorkspaceVaultByCwd(clean, bindings);
  }
  return undefined;
}

export function findWorkspaceVaultByVaultPath(
  vaultPath: string,
  bindings = listWorkspaceVaults(),
): WorkspaceVaultBinding | undefined {
  return bindings.find((b) => isSameCanonicalPath(b.vaultPath, vaultPath));
}

export function createWorkspaceVault(input: {
  workspacePath: string;
  slug?: string;
  vaultPath?: string;
  engineMode?: WorkspaceVaultEngineMode;
  dreamMode?: WorkspaceVaultDreamMode;
  embeddingMode?: WorkspaceVaultEmbeddingMode;
  strictLock?: boolean;
  initGit?: boolean;
  globalConfig?: ObsidiaryConfig;
}): WorkspaceVaultCreateResult {
  const rawWs = input.workspacePath?.trim();
  if (!rawWs) {
    throw new Error('workspacePath is required to create a workspace vault');
  }
  const absWorkspace = toForwardSlash(path.resolve(rawWs));
  const existingBindings = listWorkspaceVaults();

  // Strict 1-to-1 invariant: each workspace can hold at most 1 bound vault
  const alreadyBound = existingBindings.find((b) =>
    isSameCanonicalPath(b.workspacePath, absWorkspace),
  );
  if (alreadyBound) {
    const p = resolveEffectiveWorkspaceVaultPolicies(alreadyBound);
    return {
      created: false,
      alreadyExists: true,
      binding: alreadyBound,
      appliedDefaults: {
        vaultPathDefaulted: false,
        engineModeDefaulted: false,
        dreamModeDefaulted: false,
        embeddingModeDefaulted: false,
        strictLockDefaulted: false,
      },
      message: `工作区 "${absWorkspace}" 已绑定专属记忆库 "@${alreadyBound.slug}"（路径：${alreadyBound.vaultPath}，Dream：${p.dreamMode}，向量：${p.embeddingMode}，strictLock：${alreadyBound.strictLock}）。每个工作区至多只能创建一个专属库，未重复创建。`,
    };
  }

  const overlappingWorkspace = existingBindings.find((b) =>
    pathsOverlap(absWorkspace, b.workspacePath),
  );
  if (overlappingWorkspace) {
    throw new Error(
      `工作区路径 "${absWorkspace}" 与已绑定工作区 "@${overlappingWorkspace.slug}"（${overlappingWorkspace.workspacePath}）存在嵌套重叠，禁止创建嵌套或包含关系的工作区专属库`,
    );
  }

  const globalCfg = input.globalConfig ?? resolveConfig({ syncDshAgentsMd: false });
  if (pathsOverlap(absWorkspace, globalCfg.vaultPath)) {
    throw new Error('不能把全局公共 Vault 目录或其上下级目录注册为工作区专属库');
  }

  const baseName = path.basename(absWorkspace) || 'workspace';
  let candidateSlug = slugify(input.slug?.trim() || baseName);
  if (!candidateSlug || candidateSlug === 'global' || candidateSlug === 'untitled') {
    candidateSlug = 'workspace-vault';
  }
  const usedSlugs = new Set(existingBindings.map((b) => b.slug.toLowerCase()));
  let finalSlug = candidateSlug;
  let suffix = 2;
  while (usedSlugs.has(finalSlug.toLowerCase()) || finalSlug.toLowerCase() === 'global') {
    finalSlug = `${candidateSlug}-${suffix}`;
    suffix++;
  }

  const vaultPathDefaulted = !input.vaultPath?.trim();
  const engineModeDefaulted = input.engineMode === undefined;
  const dreamModeDefaulted = input.dreamMode === undefined && input.engineMode === undefined;
  const embeddingModeDefaulted = input.embeddingMode === undefined && input.engineMode === undefined;
  const strictLockDefaulted = input.strictLock === undefined;

  const vaultPath = toForwardSlash(
    path.resolve(input.vaultPath?.trim() || getDefaultWorkspaceVaultPath(finalSlug)),
  );
  if (pathsOverlap(vaultPath, globalCfg.vaultPath)) {
    throw new Error('工作区专属库路径不能与全局公共 Vault 路径相同或嵌套重叠');
  }
  const collidingVault = existingBindings.find((b) => pathsOverlap(vaultPath, b.vaultPath));
  if (collidingVault) {
    throw new Error(
      `目标记忆库目录 "${vaultPath}" 与专属库 "@${collidingVault.slug}" 的目录相同或存在嵌套重叠`,
    );
  }

  const presetEngine: WorkspaceVaultEngineMode =
    input.engineMode && (WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(input.engineMode)
      ? input.engineMode
      : 'inherit';
  const policies = resolveEffectiveWorkspaceVaultPolicies({
    engineMode: presetEngine,
    dreamMode:
      input.dreamMode && (WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(input.dreamMode)
        ? input.dreamMode
        : undefined,
    embeddingMode:
      input.embeddingMode &&
      (WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(input.embeddingMode)
        ? input.embeddingMode
        : undefined,
  });
  const strictLock = Boolean(input.strictLock ?? false);
  const now = formatLocalIsoTimestamp();

  const binding: WorkspaceVaultBinding = {
    slug: finalSlug,
    workspacePath: absWorkspace,
    vaultPath,
    engineMode: policies.engineMode,
    dreamMode: policies.dreamMode,
    embeddingMode: policies.embeddingMode,
    strictLock,
    createdAt: now,
    updatedAt: now,
  };

  const wsCfg = resolveWorkspaceVaultConfig(binding, globalCfg);
  scaffoldWorkspaceVault(wsCfg, binding, { initGit: input.initGit });

  const svc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
  try {
    svc.ensureSynced(true);
    svc.refreshHotIndex({ forceWrite: true });
  } finally {
    svc.close();
  }

  saveUserConfig({
    workspaceVaults: [...existingBindings, binding],
  });

  const obsidianRegistry = registerObsidianVault(binding.vaultPath);
  const obsidianNote = formatObsidianRegistryNote(obsidianRegistry, 'create');

  return {
    created: true,
    alreadyExists: false,
    binding,
    appliedDefaults: {
      vaultPathDefaulted,
      engineModeDefaulted,
      dreamModeDefaulted,
      embeddingModeDefaulted,
      strictLockDefaulted,
    },
    obsidianRegistry,
    message: `已为工作区 "${absWorkspace}" 创建独立专属记忆库 "@${binding.slug}"（存放路径：${binding.vaultPath}，Dream：${policies.dreamMode}，向量：${policies.embeddingMode}，strictLock：${binding.strictLock}）。${obsidianNote}`,
  };
}

export function updateWorkspaceVault(
  ref: string,
  patch: {
    engineMode?: WorkspaceVaultEngineMode;
    dreamMode?: WorkspaceVaultDreamMode;
    embeddingMode?: WorkspaceVaultEmbeddingMode;
    strictLock?: boolean;
  },
): WorkspaceVaultBinding {
  const existing = listWorkspaceVaults();
  const target = findWorkspaceVaultByRef(ref, existing);
  if (!target) {
    throw new WorkspaceVaultAccessError('VAULT_NOT_FOUND', `未找到工作区专属库：${ref}`);
  }
  const prevPolicies = resolveEffectiveWorkspaceVaultPolicies(target);
  const validPreset =
    patch.engineMode && (WORKSPACE_VAULT_ENGINE_MODES as readonly string[]).includes(patch.engineMode)
      ? patch.engineMode
      : undefined;
  const validDream =
    patch.dreamMode && (WORKSPACE_VAULT_DREAM_MODES as readonly string[]).includes(patch.dreamMode)
      ? patch.dreamMode
      : undefined;
  const validEmb =
    patch.embeddingMode &&
    (WORKSPACE_VAULT_EMBEDDING_MODES as readonly string[]).includes(patch.embeddingMode)
      ? patch.embeddingMode
      : undefined;

  const nextPolicies = resolveEffectiveWorkspaceVaultPolicies({
    engineMode: validPreset ?? prevPolicies.engineMode,
    dreamMode: validDream ?? (validPreset ? undefined : prevPolicies.dreamMode),
    embeddingMode: validEmb ?? (validPreset ? undefined : prevPolicies.embeddingMode),
  });

  const updated: WorkspaceVaultBinding = {
    ...target,
    engineMode: nextPolicies.engineMode,
    dreamMode: nextPolicies.dreamMode,
    embeddingMode: nextPolicies.embeddingMode,
    ...(patch.strictLock !== undefined ? { strictLock: Boolean(patch.strictLock) } : {}),
    updatedAt: formatLocalIsoTimestamp(),
  };

  const next = existing.map((b) => (b.slug === target.slug ? updated : b));
  saveUserConfig({ workspaceVaults: next });
  return updated;
}

export function removeWorkspaceVault(
  ref: string,
  options?: { deleteFiles?: boolean; keepObsidianRegistration?: boolean },
): {
  removed: WorkspaceVaultBinding;
  filesDeleted: boolean;
  obsidianRegistry?: ObsidianRegistryOpResult;
} {
  const existing = listWorkspaceVaults();
  const target = findWorkspaceVaultByRef(ref, existing);
  if (!target) {
    throw new WorkspaceVaultAccessError('VAULT_NOT_FOUND', `未找到工作区专属库：${ref}`);
  }
  const remaining = existing.filter((b) => b.slug !== target.slug);
  saveUserConfig({ workspaceVaults: remaining });

  let filesDeleted = false;
  if (options?.deleteFiles === true && fs.existsSync(target.vaultPath)) {
    fs.rmSync(target.vaultPath, { recursive: true, force: true });
    filesDeleted = true;
  }

  const obsidianRegistry =
    options?.keepObsidianRegistration === true
      ? undefined
      : unregisterObsidianVault(target.vaultPath);

  return { removed: target, filesDeleted, ...(obsidianRegistry ? { obsidianRegistry } : {}) };
}

export function syncAllVaultsToObsidian(
  globalConfig?: ObsidiaryConfig,
): ObsidianRegistrySyncResult {
  const base = globalConfig ?? resolveConfig({ syncDshAgentsMd: false });
  const bindings = listWorkspaceVaults();
  return syncObsidianVaultRegistry([base.vaultPath, ...bindings.map((b) => b.vaultPath)]);
}

export function inspectWorkspaceVaultSummaries(
  globalConfig?: ObsidiaryConfig,
): WorkspaceVaultSummary[] {
  const bindings = listWorkspaceVaults();
  const base = globalConfig ?? resolveConfig({ syncDshAgentsMd: false });
  return bindings.map((binding) => {
    const policies = resolveEffectiveWorkspaceVaultPolicies(binding);
    const initialized =
      fs.existsSync(binding.vaultPath) && fs.existsSync(path.join(binding.vaultPath, 'MEMORY.md'));
    if (!initialized) {
      return {
        ...binding,
        dreamMode: policies.dreamMode,
        embeddingMode: policies.embeddingMode,
        initialized: false,
        activeNotes: 0,
        totalNotes: 0,
        totalEdges: 0,
      };
    }
    const wsCfg = resolveWorkspaceVaultConfig(binding, base);
    const svc = new ObsidiaryService(wsCfg, undefined, { asyncGit: false, asyncEmbeddings: false });
    try {
      svc.ensureSynced(false);
      const report = svc.dream({ applySafe: false });
      return {
        ...binding,
        dreamMode: policies.dreamMode,
        embeddingMode: policies.embeddingMode,
        initialized: true,
        activeNotes: report.stats.activeNotes,
        totalNotes: report.stats.totalNotes,
        totalEdges: report.stats.totalEdges,
      };
    } catch {
      return {
        ...binding,
        dreamMode: policies.dreamMode,
        embeddingMode: policies.embeddingMode,
        initialized,
        activeNotes: 0,
        totalNotes: 0,
        totalEdges: 0,
      };
    } finally {
      svc.close();
    }
  });
}

/**
 * Bidirectional anti-cross-contamination write guardrail:
 * 1) Local -> Global guard: rejects writing notes into `global` that reference any registered
 *    isolated workspace path (via workspacePaths, anchors, or note text) or match its project slug.
 * 2) Global -> Local guard: rejects writing universal personal profile/preferences (`domain=profile`
 *    or `type=profile|preference`) into a workspace-scoped local vault.
 */
export function assertWriteBoundary(params: {
  targetVaultSlug: 'global' | string;
  title?: string;
  content?: string;
  summary?: string;
  why?: string;
  howToApply?: string;
  observations?: StructuredObservationInput[];
  type?: MemoryType;
  domain?: MemoryDomain;
  project?: string;
  workspacePaths?: string[];
  anchors?: string[];
  bindings?: WorkspaceVaultBinding[];
}): void {
  const bindings = params.bindings ?? listWorkspaceVaults();

  if (params.targetVaultSlug === 'global') {
    if (bindings.length === 0) return;

    const projectLower = params.project?.trim().toLowerCase();
    const combinedText = [
      params.title ?? '',
      params.summary ?? '',
      params.content ?? '',
      params.why ?? '',
      params.howToApply ?? '',
      ...(params.observations ?? []).map((o) => `${o.text} ${o.context ?? ''}`),
    ].join('\n');

    for (const b of bindings) {
      if (projectLower && projectLower === b.slug.toLowerCase()) {
        throw new WorkspaceVaultAccessError(
          'CROSS_BOUNDARY_WRITE_BLOCKED',
          `拒绝写入全局公共库：project="${params.project}" 属于工作区专属库 "@${b.slug}"（${b.workspacePath}）。请显式传 vault: "${b.slug}" 写入该工作区专属库，严禁将隐私/局部项目知识混入全局库。`,
        );
      }

      for (const wp of params.workspacePaths ?? []) {
        if (wp.trim() && isPathInsideOrEqual(wp, b.workspacePath)) {
          throw new WorkspaceVaultAccessError(
            'CROSS_BOUNDARY_WRITE_BLOCKED',
            `拒绝写入全局公共库：workspace_paths 中的 "${wp}" 属于工作区专属库 "@${b.slug}"。请改用 vault: "${b.slug}"。`,
          );
        }
      }

      for (const anc of params.anchors ?? []) {
        if (anc.trim() && (anc.includes('/') || anc.includes('\\') || /^[A-Za-z]:/.test(anc))) {
          if (isPathInsideOrEqual(anc, b.workspacePath)) {
            throw new WorkspaceVaultAccessError(
              'CROSS_BOUNDARY_WRITE_BLOCKED',
              `拒绝写入全局公共库：anchors 中的 "${anc}" 位于工作区专属库 "@${b.slug}" 目录内。请改用 vault: "${b.slug}"。`,
            );
          }
        }
      }

      if (textMentionsWorkspacePath(combinedText, b.workspacePath)) {
        throw new WorkspaceVaultAccessError(
          'CROSS_BOUNDARY_WRITE_BLOCKED',
          `拒绝写入全局公共库：笔记内容包含工作区专属库 "@${b.slug}" 的目录路径（${b.workspacePath}）。请改用 vault: "${b.slug}"，避免将局部隐私项目内容污染到全局库。`,
        );
      }
    }
    return;
  }

  // Target is a workspace-scoped local vault
  if (
    params.domain === 'profile' ||
    params.type === 'profile' ||
    params.type === 'preference'
  ) {
    throw new WorkspaceVaultAccessError(
      'CROSS_BOUNDARY_WRITE_BLOCKED',
      `拒绝写入工作区专属库 "@${params.targetVaultSlug}"：个人画像/通用偏好（domain=${params.domain ?? '-'}, type=${params.type ?? '-'}）属于跨项目全局记忆，请显式传 vault: "global" 写入全局公共库；若为本项目特有规则，请使用 domain: "project"|"tech"|"work" 与 type: "decision"|"feedback"|"reference"|"fact"。`,
    );
  }
}

export function assertTargetUrisMatchVault(
  targets: (string | undefined)[],
  resolvedVaultSlug: 'global' | string,
): void {
  for (const raw of targets) {
    if (!raw?.trim()) continue;
    const parsed = parseMemoryTarget(raw);
    if (!parsed.vaultSlug) continue;
    if (parsed.vaultSlug.toLowerCase() !== resolvedVaultSlug.toLowerCase()) {
      throw new WorkspaceVaultAccessError(
        'URI_VAULT_MISMATCH',
        `目标 URI "${raw}" 属于工作区库 "@${parsed.vaultSlug}"，但当前操作指向库 "${resolvedVaultSlug}"，已拦截以防跨库误操作。`,
      );
    }
  }
}

export function scopeRecallHits(hits: RecallHit[], vaultSlug: 'global' | string): RecallHit[] {
  return hits.map((h) => ({
    ...h,
    vault: vaultSlug,
    uri: toMemoryUri(h.relPath, vaultSlug === 'global' ? undefined : vaultSlug),
  }));
}

export interface ResolvedVaultAccess {
  vaultSlug: 'global' | string;
  isGlobal: boolean;
  binding?: WorkspaceVaultBinding;
  service: ObsidiaryService;
  inBoundWorkspace: boolean;
  crossWorkspaceUnlocked: boolean;
}

/**
 * Manages the global ObsidiaryService alongside lazily cached isolated Workspace Vault services,
 * enforcing explicit dual-vault write routing, non-workspace invisibility, strictLock, and
 * hot config reload across all MCP tools and Control Plane actions.
 */
export class WorkspaceVaultRouter {
  readonly globalService: ObsidiaryService;
  private readonly localCache = new Map<string, { fingerprint: string; service: ObsidiaryService }>();

  constructor(globalService: ObsidiaryService) {
    this.globalService = globalService;
  }

  getServiceForBinding(binding: WorkspaceVaultBinding): ObsidiaryService {
    this.globalService.reloadConfigIfChanged();
    const wsCfg = resolveWorkspaceVaultConfig(binding, this.globalService.config);
    const fingerprint = JSON.stringify({
      vaultPath: wsCfg.vaultPath,
      engineMode: binding.engineMode,
      dreamMode: binding.dreamMode,
      embeddingMode: binding.embeddingMode,
      embedding: wsCfg.embedding,
      dream: wsCfg.dream,
      history: wsCfg.history,
    });
    const cached = this.localCache.get(binding.slug);
    if (cached && cached.fingerprint === fingerprint) {
      return cached.service;
    }
    if (cached) {
      try {
        cached.service.close();
      } catch {
        // ignore close error on hot reload
      }
      this.localCache.delete(binding.slug);
    }
    const svc = new ObsidiaryService(wsCfg, undefined, {
      asyncGit: false,
      asyncEmbeddings: wsCfg.embedding.enabled,
    });
    this.localCache.set(binding.slug, { fingerprint, service: svc });
    return svc;
  }

  evictCachedVault(slug: string): void {
    const clean = slug.trim().toLowerCase();
    const cached = this.localCache.get(clean);
    if (cached) {
      try {
        cached.service.close();
      } catch {
        // ignore
      }
      this.localCache.delete(clean);
    }
  }

  resolveAccess(params: {
    vault?: string;
    cwd?: string;
    workspacePaths?: string[];
    crossWorkspace?: boolean;
    operation: 'read' | 'write';
    targetUris?: (string | undefined)[];
    /** Control Plane / local human CLI can bypass non-workspace lock checks */
    bypassAccessControl?: boolean;
  }): ResolvedVaultAccess {
    this.globalService.reloadConfigIfChanged();
    const bindings = listWorkspaceVaults();
    const activeSlugs = new Set(bindings.map((b) => b.slug.toLowerCase()));
    for (const cachedSlug of [...this.localCache.keys()]) {
      if (!activeSlugs.has(cachedSlug.toLowerCase())) {
        this.evictCachedVault(cachedSlug);
      }
    }

    const serverCwdBinding = findWorkspaceVaultByCwd(process.cwd(), bindings);
    const explicitCwd = params.cwd?.trim() ? params.cwd.trim() : undefined;
    const explicitCwdBinding = explicitCwd ? findWorkspaceVaultByCwd(explicitCwd, bindings) : undefined;
    // Only `params.cwd` (or consistent fallback to `process.cwd()` when omitted) determines caller workspace;
    // note metadata `params.workspacePaths` MUST NEVER grant access to or unlock a workspace vault.
    const effectiveCwdBinding = explicitCwd ? explicitCwdBinding : serverCwdBinding;
    const writeMetadataBinding =
      !effectiveCwdBinding && params.workspacePaths && params.workspacePaths.length > 0
        ? findWorkspaceVaultByCwd(params.workspacePaths, bindings)
        : undefined;
    const writeGuardBinding = effectiveCwdBinding ?? writeMetadataBinding;

    // Check if any target URI explicitly carries `@slug`
    let inferredUriSlug: string | undefined;
    for (const t of params.targetUris ?? []) {
      if (!t?.trim()) continue;
      const parsed = parseMemoryTarget(t);
      if (parsed.vaultSlug) {
        if (inferredUriSlug && inferredUriSlug.toLowerCase() !== parsed.vaultSlug.toLowerCase()) {
          throw new WorkspaceVaultAccessError(
            'URI_VAULT_MISMATCH',
            `单次调用混入了不同工作区库的 URI（@${inferredUriSlug} 与 @${parsed.vaultSlug}），已拒绝以防跨库混淆。`,
          );
        }
        inferredUriSlug = parsed.vaultSlug;
      }
    }

    const rawVault = params.vault?.trim() || inferredUriSlug;

    // Explicit dual-vault write requirement inside a bound workspace when `vault` is omitted
    if (!rawVault) {
      if (params.operation === 'write' && writeGuardBinding && !params.bypassAccessControl) {
        throw new WorkspaceVaultAccessError(
          'VAULT_REQUIRED_IN_WORKSPACE',
          `当前工作区 "${writeGuardBinding.workspacePath}" 已绑定专属记忆库 "@${writeGuardBinding.slug}"。为防全局与局部库污染混淆，写入/修改/删除时必须显式指定 vault: "${writeGuardBinding.slug}"（本项目知识）或 vault: "global"（跨项目通用偏好/硬件/画像）。`,
        );
      }
      assertTargetUrisMatchVault(params.targetUris ?? [], 'global');
      return {
        vaultSlug: 'global',
        isGlobal: true,
        service: this.globalService,
        inBoundWorkspace: Boolean(effectiveCwdBinding),
        crossWorkspaceUnlocked: false,
      };
    }

    if (rawVault.toLowerCase() === 'global') {
      assertTargetUrisMatchVault(params.targetUris ?? [], 'global');
      return {
        vaultSlug: 'global',
        isGlobal: true,
        service: this.globalService,
        inBoundWorkspace: Boolean(effectiveCwdBinding),
        crossWorkspaceUnlocked: false,
      };
    }

    const targetBinding = findWorkspaceVaultByRef(rawVault, bindings);
    if (!targetBinding) {
      throw new WorkspaceVaultAccessError(
        'VAULT_NOT_FOUND',
        `未找到名为 "${rawVault}" 的工作区专属库。`,
      );
    }

    assertTargetUrisMatchVault(params.targetUris ?? [], targetBinding.slug);

    // Determine whether caller is physically inside the target binding's workspace
    let inTargetWorkspace = Boolean(
      effectiveCwdBinding && effectiveCwdBinding.slug === targetBinding.slug,
    );
    // Anti-spoofing for strictLock: if the server process itself is physically running inside
    // another bound workspace, NEVER allow caller-supplied `params.cwd` to unlock a strictLock vault.
    if (
      targetBinding.strictLock &&
      serverCwdBinding &&
      serverCwdBinding.slug !== targetBinding.slug
    ) {
      inTargetWorkspace = false;
    }

    let crossWorkspaceUnlocked = false;
    if (!inTargetWorkspace && !params.bypassAccessControl) {
      if (targetBinding.strictLock) {
        throw new WorkspaceVaultAccessError(
          'STRICT_LOCK_FORBIDDEN',
          `工作区专属库 "@${targetBinding.slug}" 已启用 strictLock 锁死模式，物理上仅允许在其绑定工作区内访问，已拒绝跨区请求。`,
        );
      }
      if (!params.crossWorkspace) {
        throw new WorkspaceVaultAccessError(
          'CROSS_WORKSPACE_FORBIDDEN',
          `工作区专属库 "@${targetBinding.slug}" 属于其他工作区（${targetBinding.workspacePath}），非本工作区默认不可读写。仅当用户明确主动要求查阅/操作该库时，方可传入 cross_workspace: true 解锁。`,
        );
      }
      crossWorkspaceUnlocked = true;
    }

    return {
      vaultSlug: targetBinding.slug,
      isGlobal: false,
      binding: targetBinding,
      service: this.getServiceForBinding(targetBinding),
      inBoundWorkspace: inTargetWorkspace,
      crossWorkspaceUnlocked,
    };
  }

  close(includeGlobal = false): void {
    for (const entry of this.localCache.values()) {
      try {
        entry.service.close();
      } catch {
        // ignore
      }
    }
    this.localCache.clear();
    if (includeGlobal) {
      this.globalService.close();
    }
  }

  async closeAsync(includeGlobal = false): Promise<void> {
    for (const entry of this.localCache.values()) {
      try {
        await entry.service.closeAsync();
      } catch {
        // ignore
      }
    }
    this.localCache.clear();
    if (includeGlobal) {
      await this.globalService.closeAsync();
    }
  }
}
