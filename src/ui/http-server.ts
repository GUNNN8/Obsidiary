import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConnectEnvironment } from '../adapters/connect.js';
import { ObsidiaryService } from '../governance/service.js';
import { WorkspaceVaultRouter } from '../governance/workspace-vaults.js';
import { handleControlPlaneAction } from './controller.js';
import { computeUiBuildFingerprint, loadDashboardHtml } from './html-loader.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export interface LocalUiServerOptions {
  service: ObsidiaryService;
  router?: WorkspaceVaultRouter;
  port?: number;
  host?: string;
  projectRoot?: string;
  connectEnv?: ConnectEnvironment;
}

export interface RunningLocalUiServer {
  url: string;
  port: number;
  host: string;
  csrfToken: string;
  buildFingerprint: string;
  startedAt: string;
  server: http.Server;
  close(): Promise<void>;
}

export interface LocalUiHealthInfo {
  ok: boolean;
  surface?: string;
  pid?: number;
  vaultPath?: string;
  startedAt?: string;
  buildFingerprint?: string;
}

export interface OpenBrowserCommandSpec {
  command: string;
  args: string[];
  url: string;
}

/**
 * Validates that a Control Plane URL is strictly HTTP + loopback and builds a shell-free
 * OS command specification (avoiding Windows `cmd.exe` `&` truncation and metacharacter risks).
 */
export function buildOpenBrowserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): OpenBrowserCommandSpec | null {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (parsed.protocol !== 'http:' || !isLoopback) {
      return null;
    }
    const safeUrl = parsed.toString();
    if (platform === 'win32') {
      return {
        command: 'rundll32.exe',
        args: ['url.dll,FileProtocolHandler', safeUrl],
        url: safeUrl,
      };
    }
    if (platform === 'darwin') {
      return {
        command: 'open',
        args: [safeUrl],
        url: safeUrl,
      };
    }
    return {
      command: 'xdg-open',
      args: [safeUrl],
      url: safeUrl,
    };
  } catch {
    return null;
  }
}

/**
 * Safely opens a local loopback Control Plane URL in the OS default browser.
 * Refuses any non-loopback or non-HTTP URL.
 */
export function openBrowserUrl(url: string): boolean {
  const spec = buildOpenBrowserCommand(url);
  if (!spec) {
    return false;
  }
  try {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function probeLocalUiHealth(
  baseUrl: string,
  timeoutMs = 500,
): Promise<LocalUiHealthInfo | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as LocalUiHealthInfo | null;
    if (!data || typeof data !== 'object' || data.ok !== true) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  constructor() {
    super('Request payload exceeds 1 MiB limit');
    this.name = 'PayloadTooLargeError';
  }
}

function isLoopbackHostHeader(hostHeader: string | undefined, expectedPort?: number): boolean {
  if (!hostHeader) return false;
  const clean = hostHeader.trim().toLowerCase();
  const match = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/.exec(clean);
  if (!match) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && expectedPort > 0 && port !== expectedPort) return false;
  }
  return true;
}

function isAllowedOrigin(origin: string | undefined, expectedPort: number): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    const h = parsed.hostname.toLowerCase();
    const isLoopback = h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
    const portMatch = Number(parsed.port || 80) === expectedPort;
    return isLoopback && portMatch;
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

export async function startLocalUiServer(
  options: LocalUiServerOptions,
): Promise<RunningLocalUiServer> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`Refusing to bind Obsidiary Control Plane to non-loopback host: ${host}`);
  }

  const csrfToken = crypto.randomBytes(24).toString('hex');
  const buildFingerprint = computeUiBuildFingerprint(options.projectRoot);
  const startedAt = new Date().toISOString();
  const urlHost = host.includes(':') ? `[${host}]` : host;
  let boundPort = options.port ?? 4319;

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (!isLoopbackHostHeader(req.headers.host, boundPort)) {
          writeJson(res, 403, { ok: false, error: 'Forbidden host header' });
          return;
        }

        const reqUrl = new URL(req.url ?? '/', `http://${urlHost}:${boundPort}`);
        const method = (req.method ?? 'GET').toUpperCase();

        if (method === 'GET' && reqUrl.pathname === '/health') {
          writeJson(res, 200, {
            ok: true,
            surface: 'web-http',
            pid: process.pid,
            vaultPath: options.service.config.vaultPath,
            startedAt,
            buildFingerprint,
          });
          return;
        }

        if (method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html')) {
          const cspNonce = crypto.randomBytes(16).toString('base64');
          const html = loadDashboardHtml({
            projectRoot: options.projectRoot,
            csrfToken,
            cspNonce,
          });
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy':
              `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self';`,
          });
          res.end(html);
          return;
        }

        if (method === 'POST' && reqUrl.pathname === '/api/action') {
          const secFetchSite =
            typeof req.headers['sec-fetch-site'] === 'string'
              ? req.headers['sec-fetch-site'].trim().toLowerCase()
              : undefined;
          if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
            writeJson(res, 403, { ok: false, error: 'Cross-site request rejected' });
            return;
          }
          const origin = req.headers.origin;
          if (!isAllowedOrigin(origin, boundPort)) {
            writeJson(res, 403, { ok: false, error: 'Cross-origin request rejected' });
            return;
          }
          const suppliedToken = req.headers['x-obsidiary-token'];
          if (typeof suppliedToken !== 'string' || !timingSafeEqualString(suppliedToken, csrfToken)) {
            writeJson(res, 403, { ok: false, error: 'Invalid or missing X-Obsidiary-Token' });
            return;
          }

          const body = (await readJsonBody(req)) as { action?: unknown; params?: unknown };
          if (!body || typeof body !== 'object' || typeof body.action !== 'string') {
            writeJson(res, 400, { ok: false, error: 'Missing action name' });
            return;
          }

          const data = await handleControlPlaneAction(
            {
              service: options.service,
              router: options.router,
              projectRoot: options.projectRoot,
              connectEnv: options.connectEnv,
              surface: 'web-http',
            },
            body.action,
            body.params,
          );
          writeJson(res, 200, { ok: true, data });
          return;
        }

        writeJson(res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          writeJson(res, 413, { ok: false, error: err.message }, { Connection: 'close' });
          req.destroy();
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent && !res.writableEnded) {
          writeJson(res, 400, { ok: false, error: message });
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(boundPort, host, () => {
      server.off('error', reject);
      const addr = server.address() as AddressInfo | null;
      if (addr && typeof addr.port === 'number') {
        boundPort = addr.port;
      }
      resolve();
    });
  });

  const url = `http://${urlHost}:${boundPort}`;
  return {
    url,
    port: boundPort,
    host,
    csrfToken,
    buildFingerprint,
    startedAt,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      }),
  };
}
