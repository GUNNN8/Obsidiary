import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  getUiLocale,
  getUiLocalePreference,
  initUiLocale,
  LOCALE_STORAGE_KEY,
  localizeBackendMessage,
  localizeDreamGateReason,
  normalizeLocaleTag,
  setUiLocalePreference,
} from '../src/ui/client/i18n.js';
import type { DreamGateView } from '../src/ui/client/types.js';

const GLOBAL_KEYS = ['window', 'document', 'localStorage', 'navigator'] as const;
type GlobalKey = (typeof GLOBAL_KEYS)[number];
const savedDescriptors = new Map<GlobalKey, PropertyDescriptor | undefined>();

function setMockGlobal(key: GlobalKey, value: unknown): void {
  if (!savedDescriptors.has(key)) {
    savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  if (value === undefined) {
    try {
      delete (globalThis as Record<string, unknown>)[key];
    } catch {
      Object.defineProperty(globalThis, key, {
        value: undefined,
        configurable: true,
        writable: true,
      });
    }
    return;
  }
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function restoreMockGlobals(): void {
  for (const [key, desc] of savedDescriptors.entries()) {
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
  savedDescriptors.clear();
}

function createMemoryStorage(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem(key: string): string | null {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.set(key, String(value));
    },
    removeItem(key: string): void {
      store.delete(key);
    },
  };
}

function createMockDocument() {
  const elements = new Map<
    string,
    { textContent: string | null; attrs: Record<string, string>; open?: boolean; setAttribute(k: string, v: string): void }
  >();
  return {
    documentElement: { lang: 'zh-CN' },
    title: '',
    elements,
    getElementById(id: string) {
      return elements.get(id) ?? null;
    },
  };
}

function createMockWindow(initialUrl: string) {
  const parsed = new URL(initialUrl, 'http://127.0.0.1:4190');
  const replaceCalls: string[] = [];
  const location = {
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  };
  const history = {
    replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
      const nextStr = String(url ?? '');
      replaceCalls.push(nextStr);
      const updated = new URL(nextStr, 'http://127.0.0.1:4190');
      location.pathname = updated.pathname;
      location.search = updated.search;
      location.hash = updated.hash;
    },
  };
  return { location, history, replaceCalls };
}

function makeGate(overrides: Partial<DreamGateView>): DreamGateView {
  return {
    eligible: false,
    reason: 'blocked',
    minHours: 24,
    scanThrottleMinutes: 10,
    changedNotesSinceLastDream: 1,
    minChangedNotes: 5,
    pendingDailyCount: 0,
    minPendingDaily: 3,
    quiescenceSeconds: 45,
    secondsSinceLastWrite: 12,
    hoursSinceLastDream: 3.5,
    lockHolderPid: 4242,
    ...overrides,
  };
}

afterEach(() => {
  restoreMockGlobals();
  setUiLocalePreference('zh-CN', { persist: false });
});

describe('normalizeLocaleTag', () => {
  it('normalizes BCP-47 and POSIX locale tags and rejects unsupported locales', () => {
    assert.equal(normalizeLocaleTag('zh'), 'zh-CN');
    assert.equal(normalizeLocaleTag('cn'), 'zh-CN');
    assert.equal(normalizeLocaleTag('zh-CN'), 'zh-CN');
    assert.equal(normalizeLocaleTag('zh_CN'), 'zh-CN');
    assert.equal(normalizeLocaleTag('  ZH_Hans_CN '), 'zh-CN');
    assert.equal(normalizeLocaleTag('en'), 'en');
    assert.equal(normalizeLocaleTag('en-US'), 'en');
    assert.equal(normalizeLocaleTag('en_US'), 'en');
    assert.equal(normalizeLocaleTag('EN_GB'), 'en');
    assert.equal(normalizeLocaleTag('fr'), null);
    assert.equal(normalizeLocaleTag('de_DE'), null);
    assert.equal(normalizeLocaleTag(''), null);
    assert.equal(normalizeLocaleTag('   '), null);
    assert.equal(normalizeLocaleTag(null), null);
    assert.equal(normalizeLocaleTag(undefined), null);
  });
});

describe('initUiLocale precedence', () => {
  it('follows ?lang > localStorage > navigator.languages > en', () => {
    const doc = createMockDocument();
    const storage = createMemoryStorage({ [LOCALE_STORAGE_KEY]: 'en' });
    setMockGlobal('document', doc);
    setMockGlobal('localStorage', storage);
    setMockGlobal('navigator', { languages: ['en-US'], language: 'en-US' });

    // 1. Valid ?lang overrides localStorage & navigator (including POSIX underscore)
    const fromQuery = initUiLocale('?tab=models&lang=zh_CN');
    assert.equal(fromQuery, 'zh-CN');
    assert.equal(getUiLocale(), 'zh-CN');
    assert.equal(getUiLocalePreference(), 'zh-CN');
    assert.equal(doc.documentElement.lang, 'zh-CN');
    assert.equal(doc.title, 'Obsidiary 控制面板');

    // 2. Unrecognized ?lang is ignored and falls back to localStorage over navigator
    storage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
    setMockGlobal('navigator', { languages: ['en-US'], language: 'en-US' });
    const ignoredQuery = initUiLocale('?lang=fr');
    assert.equal(ignoredQuery, 'zh-CN');
    assert.equal(getUiLocalePreference(), 'zh-CN');

    // 3. When localStorage is empty, falls back to navigator.languages (with POSIX tag)
    storage.removeItem(LOCALE_STORAGE_KEY);
    setMockGlobal('navigator', { languages: ['fr-FR', 'zh_CN'], language: 'en-US' });
    const fromNavZh = initUiLocale('');
    assert.equal(fromNavZh, 'zh-CN');
    assert.equal(getUiLocalePreference(), 'auto');

    setMockGlobal('navigator', { languages: ['de-DE', 'en_US', 'zh-CN'], language: 'zh-CN' });
    const fromNavEn = initUiLocale('');
    assert.equal(fromNavEn, 'en');
    assert.equal(doc.documentElement.lang, 'en');
    assert.equal(doc.title, 'Obsidiary Control Plane');

    // 4. Unsupported navigator languages default to en
    setMockGlobal('navigator', { languages: ['fr-FR', 'ja-JP'], language: 'ja-JP' });
    const fallbackEn = initUiLocale('');
    assert.equal(fallbackEn, 'en');
  });
});

describe('setUiLocalePreference clears ?lang= via history.replaceState', () => {
  it('removes ?lang= while preserving other query params and hash so reload keeps user choice', () => {
    const win = createMockWindow('/?tab=models&lang=zh-CN&vault=demo#section');
    const storage = createMemoryStorage();
    const doc = createMockDocument();
    setMockGlobal('window', win);
    setMockGlobal('localStorage', storage);
    setMockGlobal('document', doc);
    setMockGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' });

    assert.equal(initUiLocale(), 'zh-CN');

    const switched = setUiLocalePreference('en');
    assert.equal(switched, 'en');
    assert.equal(storage.getItem(LOCALE_STORAGE_KEY), 'en');
    assert.deepEqual(win.replaceCalls, ['/?tab=models&vault=demo#section']);
    assert.equal(win.location.search, '?tab=models&vault=demo');

    // Simulated reload reads updated window.location.search + localStorage and stays on 'en'
    assert.equal(initUiLocale(), 'en');
  });

  it('produces clean pathname without trailing ? when lang was the only param', () => {
    const win = createMockWindow('/control?lang=en');
    const storage = createMemoryStorage();
    setMockGlobal('window', win);
    setMockGlobal('localStorage', storage);
    setMockGlobal('document', createMockDocument());

    setUiLocalePreference('zh-CN');
    assert.deepEqual(win.replaceCalls, ['/control']);
    assert.equal(win.location.search, '');
  });

  it('does not call replaceState when ?lang= is absent or persist is false', () => {
    const winNoLang = createMockWindow('/?tab=overview');
    const storage = createMemoryStorage();
    setMockGlobal('window', winNoLang);
    setMockGlobal('localStorage', storage);
    setMockGlobal('document', createMockDocument());

    setUiLocalePreference('en');
    assert.deepEqual(winNoLang.replaceCalls, []);

    const winWithLang = createMockWindow('/?lang=zh-CN');
    setMockGlobal('window', winWithLang);
    setUiLocalePreference('en', { persist: false });
    assert.deepEqual(winWithLang.replaceCalls, []);

    // Switching to 'auto' removes stored locale and clears ?lang=
    setUiLocalePreference('auto');
    assert.equal(storage.getItem(LOCALE_STORAGE_KEY), null);
    assert.deepEqual(winWithLang.replaceCalls, ['/']);
  });
});

describe('localizeDreamGateReason', () => {
  it('localizes all 5 real DreamGateBlockReason values in en and preserves raw reason in zh-CN', () => {
    const cases: Array<{
      blockedBy: NonNullable<DreamGateView['blockedBy']>;
      zhReason: string;
      enExpectedSubstring: string;
    }> = [
      {
        blockedBy: 'write_quiescence',
        zhReason: '写入静默冷却中（距上次写入 12s，需静默 45s）',
        enExpectedSubstring: 'Write quiescence cooldown (12s since last write; requires 45s quiet).',
      },
      {
        blockedBy: 'time_gate',
        zhReason: '距上次 Dream 仅 3.5 小时（需满 24 小时）',
        enExpectedSubstring: 'Only 3.5h since last Dream (minimum 24h).',
      },
      {
        blockedBy: 'scan_throttle',
        zhReason: '距上次门控检查仅 4.2 分钟（节流窗口 10 分钟）',
        enExpectedSubstring: 'Last gate check was 4.2 min ago (throttle window: 10 min).',
      },
      {
        blockedBy: 'signal_gate',
        zhReason: '增量信号不足（变更笔记 1/5，待整理流水 0/3）',
        enExpectedSubstring: 'Insufficient incremental signal (1/5 changed notes, 0/3 pending daily logs).',
      },
      {
        blockedBy: 'lock_busy',
        zhReason: '已有 Dream 进程正在运行（PID 4242）',
        enExpectedSubstring: 'Another Dream worker is currently running (PID 4242).',
      },
    ];

    // Verify zh-CN returns original gate.reason verbatim
    setUiLocalePreference('zh-CN', { persist: false });
    for (const c of cases) {
      const gate = makeGate({ blockedBy: c.blockedBy, reason: c.zhReason });
      assert.equal(localizeDreamGateReason(gate), c.zhReason);
    }

    // Verify en matches BOTH by blockedBy enum alone (non-Chinese reason) AND with real Chinese reason
    setUiLocalePreference('en', { persist: false });
    for (const c of cases) {
      const gateWithZh = makeGate({ blockedBy: c.blockedBy, reason: c.zhReason });
      assert.equal(localizeDreamGateReason(gateWithZh), c.enExpectedSubstring);

      const gateByCodeOnly = makeGate({ blockedBy: c.blockedBy, reason: 'opaque-non-chinese-reason' });
      const localized = localizeDreamGateReason(gateByCodeOnly);
      assert.notEqual(localized, 'opaque-non-chinese-reason');
      if (c.blockedBy === 'scan_throttle') {
        assert.equal(localized, 'Last gate check was ? min ago (throttle window: 10 min).');
      } else {
        assert.equal(localized, c.enExpectedSubstring);
      }
    }

    // Verify eligible state in both locales
    const eligibleGate = makeGate({
      eligible: true,
      blockedBy: undefined,
      reason: '满足全部 4 道门控（变更 6 篇，待整理流水 2 篇）',
      changedNotesSinceLastDream: 6,
      pendingDailyCount: 2,
    });
    assert.equal(
      localizeDreamGateReason(eligibleGate),
      'All 4 gates satisfied (6 changed notes, 2 pending daily logs).',
    );
    setUiLocalePreference('zh-CN', { persist: false });
    assert.equal(localizeDreamGateReason(eligibleGate), eligibleGate.reason);
  });
});

describe('localizeBackendMessage', () => {
  it('returns raw messages unchanged in zh-CN and translates prefixed, URL, and workspace-vault errors in en', () => {
    setUiLocalePreference('zh-CN', { persist: false });
    assert.equal(
      localizeBackendMessage('[VAULT_NOT_FOUND] 未找到工作区专属库：alpha'),
      '[VAULT_NOT_FOUND] 未找到工作区专属库：alpha',
    );

    setUiLocalePreference('en', { persist: false });

    // Error-code prefixed and unprefixed VAULT_NOT_FOUND
    assert.equal(
      localizeBackendMessage('[VAULT_NOT_FOUND] 未找到工作区专属库：alpha'),
      'Workspace vault not found: alpha',
    );
    assert.equal(
      localizeBackendMessage('未找到工作区专属库：beta'),
      'Workspace vault not found: beta',
    );

    // URL validation errors
    assert.equal(
      localizeBackendMessage('不支持的 URL 协议 "ftp:"，仅允许 http:// 或 https:// 端点地址。'),
      'Unsupported URL protocol "ftp:". Only http:// and https:// endpoints are allowed.',
    );
    assert.equal(
      localizeBackendMessage('无效的端点 URL：not-a-valid-url'),
      'Invalid endpoint URL: not-a-valid-url',
    );

    // createWorkspaceVault errors (exact + nested path rejections)
    assert.equal(
      localizeBackendMessage('不能把全局公共 Vault 目录本身注册为工作区专属库'),
      'Cannot register the global public Vault directory itself as a workspace vault.',
    );
    assert.equal(
      localizeBackendMessage('不能把全局公共 Vault 目录或其上下级目录注册为工作区专属库'),
      'Cannot register or nest the global public Vault directory as a workspace vault.',
    );
    assert.equal(
      localizeBackendMessage('工作区专属库路径不能与全局公共 Vault 路径相同'),
      'Workspace vault path cannot be the same as the global public Vault path.',
    );
    assert.equal(
      localizeBackendMessage('工作区专属库路径不能与全局公共 Vault 路径相同或嵌套重叠'),
      'Workspace vault path cannot equal or nest with the global public Vault path.',
    );
    assert.equal(
      localizeBackendMessage('目标记忆库目录 "/tmp/v1" 已被专属库 "@alpha" 占用'),
      'Target vault directory "/tmp/v1" is already used by workspace vault "@alpha".',
    );
    assert.equal(
      localizeBackendMessage('目标记忆库目录 "/tmp/v1/sub" 与专属库 "@alpha" 的目录相同或存在嵌套重叠'),
      'Target vault directory "/tmp/v1/sub" overlaps or nests with workspace vault "@alpha".',
    );
    assert.equal(
      localizeBackendMessage(
        '工作区路径 "/tmp/ws/sub" 与已绑定工作区 "@alpha"（/tmp/ws）存在嵌套重叠，禁止创建嵌套或包含关系的工作区专属库',
      ),
      'Workspace path "/tmp/ws/sub" overlaps or nests with workspace vault "@alpha".',
    );

    // Controller security & Obsidian registry notes
    assert.match(
      localizeBackendMessage(
        '不支持的环境变量名 "DATABASE_URL"：仅允许标准模型 API Key 环境变量（如 OPENAI_API_KEY、DEEPSEEK_API_KEY、*_API_KEY）。',
      ),
      /Unsupported environment variable name "DATABASE_URL"/,
    );
    assert.match(
      localizeBackendMessage(
        '端点域名已变更，出于安全考虑不会向新地址复用旧的已保存 API Key；请重新填写 API Key 或环境变量名。',
      ),
      /Endpoint origin changed/,
    );
    assert.match(
      localizeBackendMessage(
        '已同步从 Obsidian 仓库列表移除（检测到 Obsidian 正在运行，若重启后仍残留，关闭 Obsidian 后再次移除或手动移除即可）。',
      ),
      /Obsidian is running/,
    );
    assert.equal(
      localizeBackendMessage('已同步从 Obsidian 仓库列表移除。'),
      'Removed from Obsidian vault list.',
    );

    // Unknown prefixed message passes through intact
    assert.equal(
      localizeBackendMessage('[FORBIDDEN] custom reason'),
      '[FORBIDDEN] custom reason',
    );
  });
});
