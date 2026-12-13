import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getObsidiaryProjectRoot } from '../governance/doctor.js';

export function resolveDashboardHtmlPath(projectRoot?: string): string {
  const override = process.env.OBSIDIARY_UI_HTML?.trim();
  if (override) {
    return path.resolve(override);
  }
  const root = projectRoot ?? getObsidiaryProjectRoot();
  return path.resolve(root, 'dist', 'ui', 'dashboard.html');
}

/**
 * Computes a deterministic build fingerprint for the compiled Control Plane backend & HTML bundle.
 * Captured once when a Control Plane HTTP server boots so `obsidiary ui` can detect stale
 * long-lived MCP processes after an upgrade instead of silently reusing an outdated panel.
 */
export function computeUiBuildFingerprint(projectRoot?: string): string {
  const root = projectRoot ?? getObsidiaryProjectRoot();
  const parts: string[] = [];

  const pkgPath = path.resolve(root, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    parts.push(`v:${pkg.version ?? '0.0.0'}`);
  } catch {
    parts.push('v:unknown');
  }

  const probeFiles = [
    resolveDashboardHtmlPath(root),
    path.resolve(root, 'dist', 'ui', 'controller.js'),
    path.resolve(root, 'dist', 'adapters', 'connect.js'),
  ];
  for (const fp of probeFiles) {
    try {
      const st = fs.statSync(fp);
      parts.push(`${path.basename(fp)}:${st.size}:${Math.floor(st.mtimeMs)}`);
    } catch {
      parts.push(`${path.basename(fp)}:missing`);
    }
  }

  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12);
}

export function loadDashboardHtml(options?: {
  projectRoot?: string;
  csrfToken?: string;
  appToken?: string;
  cspNonce?: string;
}): string {
  const htmlPath = resolveDashboardHtmlPath(options?.projectRoot);
  if (!fs.existsSync(htmlPath)) {
    throw new Error(
      `Control plane bundle not found at ${htmlPath}. Run "pnpm run build" to build dist/ui/dashboard.html.`,
    );
  }
  let html = fs.readFileSync(htmlPath, 'utf8');

  let metaTag: string | undefined;
  if (options?.appToken) {
    const safeToken = options.appToken.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safeToken) {
      metaTag = `<meta name="obsidiary-app-token" content="${safeToken}">`;
    }
  } else if (options?.csrfToken) {
    const safeToken = options.csrfToken.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safeToken) {
      metaTag = `<meta name="obsidiary-csrf" content="${safeToken}">`;
    }
  }

  if (metaTag) {
    // Inject right after <meta charset="utf-8"> (or <head>) so inline <head> boot scripts
    // can immediately detect meta[name="obsidiary-csrf"] / meta[name="obsidiary-app-token"].
    const injectedTag = metaTag;
    if (html.includes('<meta charset="utf-8">')) {
      html = html.replace('<meta charset="utf-8">', () => `<meta charset="utf-8">\n  ${injectedTag}`);
    } else if (html.includes('<head>')) {
      html = html.replace('<head>', () => `<head>\n  ${injectedTag}`);
    } else if (html.includes('</head>')) {
      html = html.replace('</head>', () => `  ${injectedTag}\n</head>`);
    } else {
      html = `${injectedTag}\n${html}`;
    }
  }

  if (options?.cspNonce) {
    const safeNonce = options.cspNonce.replace(/[^a-zA-Z0-9+/=_-]/g, '');
    if (safeNonce) {
      html = html.replace(
        /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi,
        (match, attrs: string | undefined, body: string) => {
          const attrStr = attrs ?? '';
          if (/\bnonce\s*=/i.test(attrStr)) {
            return match;
          }
          return `<script${attrStr} nonce="${safeNonce}">${body}</script>`;
        },
      );
    }
  }

  return html;
}
