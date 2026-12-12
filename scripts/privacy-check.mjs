#!/usr/bin/env node
/**
 * Automated privacy and secret leakage gate for Obsidiary.
 * Scans all tracked and untracked non-ignored files in the repository and exits
 * non-zero if local user home paths, personal Windows drive paths, real secrets,
 * or non-placeholder email addresses are found.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const SKIP_FILES = new Set([
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'scripts/privacy-check.mjs',
]);

const SKIP_DIRS = new Set([
  '.git',
  '.local-docs',
  'node_modules',
  'dist',
  'dist-test',
  'vault',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp',
  '.woff', '.woff2', '.ttf', '.eot',
  '.sqlite', '.db', '.zip', '.tgz', '.tar', '.gz', '.pdf',
  '.exe', '.dll', '.so', '.dylib', '.node',
]);

const ALLOWED_USERNAMES = new Set([
  'alice',
  'bob',
  'charlie',
  'jane',
  'john',
  'user',
  'username',
  'your-user',
  'your_user',
  'yourname',
  'your-name',
  'you',
  'me',
  'name',
  'test',
  'testuser',
  'tester',
  'demo',
  'example',
  'dev',
  'developer',
  'runner',
  'runneradmin',
  'admin',
  'administrator',
  'default',
  'public',
  'foo',
  'bar',
  'ci',
  'ubuntu',
  'vscode',
  'node',
  'obsidiary',
]);

const ALLOWED_DRIVE_PATH_PREFIXES = [
  'd:/projects',
  'd:/work',
  'd:/workspace',
  'd:/acme',
  'd:/demo',
  'd:/temp',
  'd:/tmp',
  'd:/test',
  'd:/example',
  'd:/myapp',
  'd:/my-app',
  'd:/apps',
  'd:/dev',
  'd:/code',
  'd:/repo',
  'e:/projects',
  'e:/demo',
  'e:/temp',
  'e:/test',
];

const ALLOWED_SK_PREFIXES = [
  'sk-test-',
  'sk-probe-',
  'sk-local-',
  'sk-embed-',
  'sk-super-secret-',
  'sk-example-',
  'sk-demo-',
  'sk-mock-',
  'sk-fake-',
  'sk-dummy-',
  'sk-placeholder-',
  'sk-your-',
  'sk-xxx',
  'sk-ant-xxx',
  'sk-ant-api03-xxx',
  'sk-1234',
  'sk-0000',
];

const ALLOWED_BEARER_PREFIXES = [
  'test-',
  'demo-',
  'example-',
  'mock-',
  'fake-',
  'dummy-',
  'placeholder-',
  'your-',
  'xxx',
  ...ALLOWED_SK_PREFIXES,
];

const ALLOWED_EMAIL_DOMAINS = [
  'users.noreply.github.com',
  'noreply.github.com',
  'example.com',
  'example.org',
  'example.net',
  'localhost',
  'local',
  'test.local',
  'obsidiary.local',
  'obsidiary.dev',
  'invalid',
];

function walkFallback(dir, relBase = '') {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFallback(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function loadLocalBlocklist() {
  const overridePath = process.env.OBSIDIARY_PRIVACY_BLOCKLIST?.trim();
  const blocklistPath = overridePath
    ? path.resolve(overridePath)
    : path.join(rootDir, '.local-docs', 'privacy-blocklist.txt');
  if (!fs.existsSync(blocklistPath)) {
    return [];
  }
  const raw = fs.readFileSync(blocklistPath, 'utf8');
  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('re:')) {
      const pattern = trimmed.slice(3).trim();
      if (!pattern) continue;
      rules.push({ label: trimmed, regex: new RegExp(pattern, 'gi') });
    } else if (/^[A-Za-z0-9._-]+$/.test(trimmed)) {
      rules.push({ label: trimmed, regex: new RegExp(`\\b${escapeRegex(trimmed)}\\b`, 'gi') });
    } else {
      rules.push({ label: trimmed, regex: new RegExp(escapeRegex(trimmed), 'gi') });
    }
  }
  return rules;
}

function collectStagedFiles() {
  const out = execFileSync(
    'git',
    ['diff', '--cached', '-z', '--name-only', '--diff-filter=ACMR'],
    { cwd: rootDir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  return [...new Set(out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/')))].sort();
}

function readStagedBuffer(rel) {
  return execFileSync('git', ['show', `:${rel}`], {
    cwd: rootDir,
    maxBuffer: 32 * 1024 * 1024,
  });
}

function collectFiles() {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: rootDir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    const unique = new Set(out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/')));
    return [...unique].sort();
  } catch {
    return walkFallback(rootDir).sort();
  }
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 4096);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isAllowedDrivePath(rawPath) {
  const normalized = rawPath.replace(/\\+/g, '/').replace(/\/+/g, '/').toLowerCase();
  return ALLOWED_DRIVE_PATH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`) || normalized.startsWith(`${prefix}-`),
  );
}

function isAllowedSkToken(token) {
  const lower = token.toLowerCase();
  return ALLOWED_SK_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isAllowedBearerValue(value) {
  const lower = value.toLowerCase();
  return ALLOWED_BEARER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isAllowedEmail(email) {
  const at = email.lastIndexOf('@');
  if (at < 0) return true;
  const domain = email.slice(at + 1).toLowerCase();
  return ALLOWED_EMAIL_DOMAINS.some((allowed) => domain === allowed || domain.endsWith(`.${allowed}`));
}

function scanLine(file, lineNum, line, violations, blocklistRules = []) {
  // 1a. Windows user home path: C:/Users/<name> or C:\Users\<name>
  const winUserRe = /[A-Za-z]:[/\\]Users[/\\]([A-Za-z0-9._-]+)/gi;
  for (const m of line.matchAll(winUserRe)) {
    const user = m[1].toLowerCase();
    if (!ALLOWED_USERNAMES.has(user)) {
      violations.push({
        file,
        line: lineNum,
        rule: 'local-home-path',
        match: m[0],
        message: `Local Windows user path detected ("${m[0]}"). Use "~/" or an allowlisted placeholder (e.g. Alice, your-user).`,
      });
    }
  }

  // 1b. POSIX user home path: /Users/<name> or /home/<name> (excluding URLs)
  const posixUserRe = /(^|[\s"'`(\[=,:（【「《、：，；])(\/(?:Users|home)\/([A-Za-z0-9._-]+))/g;
  for (const m of line.matchAll(posixUserRe)) {
    const idx = m.index ?? 0;
    const prefixBefore = line.slice(Math.max(0, idx - 8), idx + m[1].length);
    if (/:\/\/$/.test(prefixBefore)) continue;
    const user = m[3].toLowerCase();
    if (!ALLOWED_USERNAMES.has(user)) {
      violations.push({
        file,
        line: lineNum,
        rule: 'local-home-path',
        match: m[2],
        message: `Local POSIX user path detected ("${m[2]}"). Use "~/" or an allowlisted placeholder (e.g. alice, your-user).`,
      });
    }
  }

  // 2. Non-C Windows drive paths (D:/..., E:\..., etc.)
  const driveRe = /(^|[\s"'`(\[=,:（【「《、：，；])([D-Z]:[/\\][^:\s"'`)\],;<>）】」》、：，；]+)/g;
  for (const m of line.matchAll(driveRe)) {
    const raw = m[2];
    if (!isAllowedDrivePath(raw)) {
      violations.push({
        file,
        line: lineNum,
        rule: 'personal-drive-path',
        match: raw,
        message: `Personal Windows drive path detected ("${raw}"). Replace with a cross-platform path ("~/...") or neutral fixture.`,
      });
    }
  }

  // 3a. API keys (sk-...)
  const skRe = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g;
  for (const m of line.matchAll(skRe)) {
    if (!isAllowedSkToken(m[0])) {
      violations.push({
        file,
        line: lineNum,
        rule: 'secret-token',
        match: `${m[0].slice(0, 10)}...`,
        message: 'Possible real API key detected. Use an explicit test placeholder such as "sk-test-...".',
      });
    }
  }

  // 3b. GitHub / Slack / AWS tokens
  const vendorTokenRe = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{15,}|AKIA[0-9A-Z]{16})\b/g;
  for (const m of line.matchAll(vendorTokenRe)) {
    violations.push({
      file,
      line: lineNum,
      rule: 'secret-token',
      match: `${m[0].slice(0, 10)}...`,
      message: 'Possible provider credential token detected.',
    });
  }

  // 3c. PEM private key header
  const pemRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
  for (const m of line.matchAll(pemRe)) {
    violations.push({
      file,
      line: lineNum,
      rule: 'private-key',
      match: m[0],
      message: 'PEM private key header detected.',
    });
  }

  // 3d. Long Bearer tokens
  const bearerRe = /\bBearer\s+([A-Za-z0-9._-]{24,})\b/g;
  for (const m of line.matchAll(bearerRe)) {
    if (!isAllowedBearerValue(m[1])) {
      violations.push({
        file,
        line: lineNum,
        rule: 'bearer-token',
        match: `Bearer ${m[1].slice(0, 8)}...`,
        message: 'Possible real Bearer token detected. Use a clearly synthetic test token.',
      });
    }
  }

  // 4. Non-placeholder email addresses
  const emailRe = /(^|[\s"'`(\[<,=:])([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
  for (const m of line.matchAll(emailRe)) {
    const email = m[2];
    if (!isAllowedEmail(email)) {
      violations.push({
        file,
        line: lineNum,
        rule: 'personal-email',
        match: email,
        message: `Non-placeholder email address detected ("${email}"). Use GitHub noreply or "@example.com".`,
      });
    }
  }

  // 5. Optional local-only blocklist (.local-docs/privacy-blocklist.txt, gitignored)
  for (const rule of blocklistRules) {
    rule.regex.lastIndex = 0;
    const match = rule.regex.exec(line);
    if (match) {
      violations.push({
        file,
        line: lineNum,
        rule: 'local-blocklist',
        match: match[0],
        message: `Blocked by local privacy blocklist ("${match[0]}"). Remove or replace with a synthetic fixture.`,
      });
    }
  }
}

function parseCliOptions(argv) {
  const staged = argv.includes('--staged');
  const explicitFiles = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file' && argv[i + 1]) {
      explicitFiles.push(argv[i + 1]);
      i++;
    }
  }
  return { staged, explicitFiles };
}

function main() {
  const { staged, explicitFiles } = parseCliOptions(process.argv.slice(2));
  const blocklistRules = loadLocalBlocklist();
  const violations = [];
  let scanned = 0;

  if (explicitFiles.length > 0) {
    for (const target of explicitFiles) {
      const abs = path.resolve(target);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      const buf = fs.readFileSync(abs);
      if (isBinaryBuffer(buf)) continue;
      scanned++;
      const label = path.relative(rootDir, abs).replace(/\\/g, '/');
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        scanLine(label, i + 1, lines[i], violations, blocklistRules);
      }
    }
  } else {
    const files = staged ? collectStagedFiles() : collectFiles();
    for (const rel of files) {
      if (rel.startsWith('.local-docs/')) {
        if (staged) {
          violations.push({
            file: rel,
            line: 1,
            rule: 'local-docs-staged',
            match: rel,
            message: 'Refusing to commit file inside .local-docs/ (internal/private workspace folder).',
          });
        }
        continue;
      }
      if (SKIP_FILES.has(rel)) continue;
      const ext = path.extname(rel).toLowerCase();
      if (BINARY_EXTS.has(ext)) continue;

      let buf;
      if (staged) {
        buf = readStagedBuffer(rel);
      } else {
        const abs = path.join(rootDir, rel);
        if (!fs.existsSync(abs)) continue;
        const stat = fs.statSync(abs);
        if (!stat.isFile()) continue;
        buf = fs.readFileSync(abs);
      }
      if (isBinaryBuffer(buf)) continue;

      scanned++;
      const content = buf.toString('utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        scanLine(rel, i + 1, lines[i], violations, blocklistRules);
      }
    }
  }

  const modeTag = staged ? ' (staged)' : '';
  const blocklistTag = blocklistRules.length > 0 ? ` [local blocklist: ${blocklistRules.length} rule(s)]` : '';

  if (violations.length > 0) {
    console.error(`[privacy-check] FAILED${modeTag}: ${violations.length} violation(s) found across ${scanned} file(s)${blocklistTag}:\n`);
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }

  console.log(`[privacy-check] OK${modeTag}: 0 violations across ${scanned} file(s)${blocklistTag}.`);
}

main();
